import { addMonths, addDays, flowBounds, fromDbDate, localDate, humanDate, quote, cardForFlowDay, flowDayNumber, startOfLocalDay, dayDeadline, formatRub } from '@thirty/domain';
import { DateTime } from 'luxon';
import { clock } from '../clock';
import { prisma } from '../db';
import { memberTz, memberWindow } from '../modules/flows';
import { pushNotification } from '../modules/notifications';
import { getSetting, feature } from '../settings';
import { JOIN_FOLLOWUP_WINDOW_MS, joinFollowupKey, sendTemplate } from '../modules/bot';
import { LIVE_STATUSES, startOffer } from '../modules/billing';
import { generateCard } from '../modules/cards';
import { nextMarketingStart, promoWindow, userMarketingStart } from '../modules/promos';
import { memberStats } from '../modules/rating';
import { chainTestUsers } from '../modules/chainTest';
import { trackerOfferDue } from '../modules/journey';

type Send = (userId: bigint, key: string, vars: Record<string, string | number>, dedupe: string) => Promise<unknown>;

const minutesAgo = (now: Date, m: number) => new Date(now.getTime() - m * 60_000);

async function templates() {
  const rows = await prisma.botMessageTemplate.findMany();
  return new Map(rows.map((t) => [t.key, t]));
}

const fmtPrice = (n: number) => n.toLocaleString('ru-RU');

/** Цены для текстов цепочки — из настроек тарифов, чтобы совпадали с фактической оплатой */
export async function priceVars() {
  const tariffs = await prisma.tariff.findMany({ where: { active: true } });
  const v: Record<string, string> = {};
  for (const t of tariffs) {
    v[`p${t.months}`] = fmtPrice(quote(t, true).price);
    v[`r${t.months}`] = fmtPrice(quote(t, false).price);
  }
  return v;
}

/** Кто уже купил по-настоящему или имеет действующую подписку — им цепочка не идёт */
async function payers(): Promise<Set<string>> {
  const [paid, live] = await Promise.all([
    // Тестовые оплаты (проверки владелицы, тестовый режим CloudPayments) покупкой не считаются — дожим идёт как обычно
    prisma.payment.findMany({ where: { status: 'paid', kind: 'initial', test: false }, select: { userId: true } }),
    prisma.subscription.findMany({ where: { status: { in: [...LIVE_STATUSES] }, test: false }, select: { userId: true } }),
  ]);
  return new Set([...paid, ...live].map((r) => r.userId.toString()));
}

const OFFER_STAGES = ['chain_02', 'chain_03', 'chain_04', 'chain_05', 'chain_06', 'chain_07'];
const AFTER_STAGES = ['chain_08', 'chain_09', 'chain_12', 'chain_13', 'chain_14'];
/** Сколько можно опоздать с сообщением (если сервер был недоступен): старое не досылаем */
const LATE_OFFER_MIN = 20;
const LATE_AFTER_MIN = 12 * 60;
const FLOW_EVE_HOUR = 12;
/** Кто нажал /start, но за это время не дошёл до тарифов — таймер скидки запускается сам, чтобы пошла цепочка 02–09 */
const AUTO_OFFER_AFTER_MIN = 10;
/** «Ознакомился, как вступить?» не нажали — второе сообщение приходит само через 7 минут после приветствия */
const AUTO_HOW_TO_JOIN_MIN = 7;
/** Давние /start (до появления правила) таймер не получают: им остаются сообщения 10–11 перед стартом потока */
const AUTO_OFFER_WINDOW_MIN = 24 * 60;

/** «Как вступить» отправляется в течение ограниченного окна после реального приветствия. */
export async function runWelcomeFollowups(now = clock.now(), send: Send = sendTemplate) {
  const summary = { due: 0, sent: 0, failed: 0 };
  if (!(await feature('chain_prepurchase'))) return summary;
  const excluded = await chainTestUsers();
  const visits = await prisma.user.findMany({
    where: {
      marketingOptIn: true, allowsWrite: true, botBlocked: false, deletedAt: null,
      chainStartedAt: { gt: new Date(now.getTime() - JOIN_FOLLOWUP_WINDOW_MS), lte: minutesAgo(now, AUTO_HOW_TO_JOIN_MIN) },
      payments: { none: { status: 'paid', kind: 'initial', test: false } },
      subscriptions: { none: { status: { in: [...LIVE_STATUSES] }, test: false } },
    },
    select: { id: true, chainStartedAt: true },
  });
  for (const visit of visits) {
    const startedAt = visit.chainStartedAt;
    if (!startedAt || excluded.has(String(visit.id))) continue;
    if (await prisma.botMessageLog.findFirst({ where: {
      userId: visit.id, templateKey: 'how_to_join', status: { in: ['sent', 'pending'] }, sentAt: { gte: startedAt },
    }, select: { id: true } })) continue;
    summary.due++;
    try {
      const result = await send(visit.id, 'how_to_join', {}, joinFollowupKey(visit.id, startedAt));
      if (result === 'sent') summary.sent++;
      if (result === 'failed') summary.failed++;
    } catch {
      summary.failed++;
    }
  }
  return summary;
}

/** Отправляет личные сообщения от таймера предложения и календарные напоминания до покупки. */
export async function runPrePurchaseChains(now = clock.now(), send: Send = sendTemplate, includeWelcomeFollowups = true) {
  if (!(await feature('chain_prepurchase'))) return;
  if (includeWelcomeFollowups) await runWelcomeFollowups(now, send);
  const tpl = await templates();
  const on = (k: string) => Boolean(tpl.get(k)?.enabled);
  const paid = await payers();
  const vars = await priceVars();
  // В режиме проверки цепочки владельцу сообщения приходят по /start подряд — расписание их не дублирует
  for (const id of await chainTestUsers()) paid.add(id);

  // Оплата не завершилась (14.11): открыла оплату и за 5 минут не оплатила — «Оплатить ещё раз» (тот же тариф),
  // зарубежная карта, другой тариф, поддержка. Один раз в сутки; окно — час, старые незавершённые не трогаем
  if (on('pay_retry')) {
    const delay = tpl.get('pay_retry')!.delayMinutes;
    const pending = await prisma.payment.findMany({
      where: { kind: 'initial', status: { in: ['initiated', 'pending'] }, createdAt: { gt: minutesAgo(now, delay + 60), lte: minutesAgo(now, delay) } },
      orderBy: { createdAt: 'desc' },
      select: { userId: true, tariffId: true, createdAt: true },
    });
    const seen = new Set<string>();
    const { payUrl, tributeUrl } = await import('../modules/botPay');
    for (const p of pending) {
      const uid = p.userId.toString();
      if (seen.has(uid) || paid.has(uid) || !p.tariffId) continue;
      seen.add(uid);
      // после этой попытки была ещё одна (ждём её 5 минут) или оплата прошла — не пишем
      const later = await prisma.payment.findFirst({ where: { userId: p.userId, kind: 'initial', createdAt: { gt: p.createdAt } } });
      if (later) continue;
      await send(p.userId, 'pay_retry', { ...vars, pay_again: payUrl(p.userId, p.tariffId), pay_tribute: tributeUrl(p.userId) }, `pay_retry:${uid}:${localDate(now, 'Europe/Moscow')}`);
    }
  }

  // Таймер для тех, кто не дошёл до тарифов: от первого /start (приветствие в журнале бота)
  // (с 14.11 — от последнего /start: при новом заходе прежний таймер удаляется, и он запускается заново)
  const starters = await prisma.user.findMany({
    where: { chainStartedAt: { gt: minutesAgo(now, AUTO_OFFER_WINDOW_MIN), lte: minutesAgo(now, AUTO_OFFER_AFTER_MIN) }, offers: { none: { kind: 'intro' } } },
    select: { id: true },
  });
  for (const s of starters) if (!paid.has(s.id.toString())) await startOffer(s.id, now);

  // 02–09: персональный таймер
  const offers = await prisma.priceOffer.findMany({ where: { kind: 'intro', consumedAt: null, startedAt: { gt: minutesAgo(now, 10 * 24 * 60) } } });
  for (const o of offers) {
    const uid = o.userId.toString();
    if (paid.has(uid)) continue;
    const plan = [
      ...OFFER_STAGES.filter(on).map((k) => ({ key: k, due: o.startedAt.getTime() + tpl.get(k)!.delayMinutes * 60_000, late: LATE_OFFER_MIN })),
      ...AFTER_STAGES.filter(on).map((k) => ({ key: k, due: o.expiresAt.getTime() + tpl.get(k)!.delayMinutes * 60_000, late: LATE_AFTER_MIN })),
    ].sort((a, b) => a.due - b.due);
    // Только самое свежее наступившее сообщение и только если оно не устарело
    const idx = plan.findLastIndex((p) => p.due <= now.getTime());
    if (idx < 0) continue;
    const stage = plan[idx];
    const next = plan[idx + 1];
    if (now.getTime() > stage.due + stage.late * 60_000 || (next && now.getTime() >= next.due)) continue;
    // 02–06 имеют смысл, только пока акция действует
    if (OFFER_STAGES.slice(0, 5).includes(stage.key) && now >= o.expiresAt) continue;
    if (AFTER_STAGES.includes(stage.key)) {
      const promo = await prisma.priceOffer.findFirst({ where: { userId: o.userId, kind: 'promo', consumedAt: null, expiresAt: { gt: now } } });
      if (promo) continue;
    }
    await send(o.userId, stage.key, vars, `${stage.key}:${o.id}`);
  }

  // 10–11: ближайший поток
  const tz = await getSetting('flow.timezone');
  const today = localDate(now, tz);
  const hour = DateTime.fromJSDate(now, { zone: tz }).hour;
  if (hour < FLOW_EVE_HOUR) return;
  // Эти даты закрывает отдельная рассылка по базе. Личная цепочка от входа продолжает работать.
  if (['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-09', '2027-01-10', '2027-01-11'].includes(today)) return;
  // 10 — послезавтра, 11 — завтра + СТАРТ, 15 — сегодня
  const nextStart = nextMarketingStart(today, now);
  const startVars = { ...vars, start_date: humanDate(nextStart) };
  for (const key of ['chain_10', 'chain_11', 'chain_15']) {
    if (!on(key)) continue;
    const sendDay = addDays(nextStart, -Math.round(tpl.get(key)!.delayMinutes / (24 * 60)));
    if (sendDay !== today) continue;
    if (key === 'chain_11' || key === 'chain_15') {
      const start = await prisma.promo.findUnique({ where: { code: 'СТАРТ' } });
      if (!start || !(await promoWindow(start, now))) {
        console.warn('[chain] сообщение 11 пропущено: промокод СТАРТ сейчас не действует');
        continue;
      }
    }
    // Только те, кто пришёл в бот до дня отправки; в разгар личного таймера не мешаем цепочке 02–07
    const users = await prisma.user.findMany({
      where: { allowsWrite: true, botBlocked: false, marketingOptIn: true, deletedAt: null, createdAt: { lt: startOfLocalDay(sendDay, tz) } },
      select: { id: true, createdAt: true, chainStartedAt: true },
    });
    for (const u of users) {
      if (paid.has(u.id.toString())) continue;
      // Только свой старт — ближайший после последнего /start (14.11; раньше — после прихода в бот); не успела — дальше только основные дожимные
      const came = u.chainStartedAt ?? u.createdAt;
      if (came >= startOfLocalDay(sendDay, tz)) continue;
      if (userMarketingStart(localDate(came, tz)) !== nextStart) continue;
      const running = await prisma.priceOffer.findFirst({ where: { userId: u.id, kind: 'intro', consumedAt: null, expiresAt: { gt: now } } });
      if (running) continue;
      await send(u.id, key, startVars, `${key}:${nextStart}:${u.id}`);
    }
  }
}

/** После оплаты: незавершённая регистрация (B10), старт, конец периода (B11) */
export async function runPostPurchaseChains(now = clock.now(), send: Send = sendTemplate) {
  const tpl = await templates();
  const tz = await getSetting('flow.timezone');
  const today = localDate(now, tz);
  const reserved = await prisma.flowMembership.findMany({
    where: { status: { in: ['reserved', 'registered'] }, flow: { status: { not: 'finished' } } },
    include: { flow: true, user: true, subscription: true },
  });
  // 19.11: у 3/6 месяцев участия на следующие месяцы заведены заранее и «не заполнены» — это не повод напоминать.
  // Напоминаем об анкете только про текущее участие (идущий или ближайший челлендж), а не про будущие месяцы
  const { currentMembership } = await import('../modules/flows');
  const currentOf = new Map<string, string | null>();
  const isCurrent = async (userId: bigint, membershipId: string) => {
    const k = userId.toString();
    if (!currentOf.has(k)) currentOf.set(k, (await currentMembership(userId))?.id ?? null);
    return currentOf.get(k) === membershipId;
  };
  for (const m of reserved) {
    const uid = m.userId;
    const paidAt = m.createdAt;
    if (!(await isCurrent(uid, m.id))) continue;
    if (m.status === 'reserved') {
      const profileDone = m.user.interests.length > 0;
      const key = profileDone ? 'reg_goals' : 'reg_profile';
      if (paidAt < minutesAgo(now, tpl.get(key)?.delayMinutes ?? 120)) await send(uid, key, {}, `${key}:${m.id}:${today}`);
    } else {
      const hasBuddy = await prisma.buddyAssignment.findFirst({ where: { userId: uid, pair: { status: 'active' } } });
      const invited = await prisma.buddyInvite.findFirst({ where: { fromUserId: uid, status: 'pending' } });
      if (!hasBuddy && !invited && m.registeredAt && m.registeredAt < minutesAgo(now, tpl.get('reg_buddy')?.delayMinutes ?? 240)) await send(uid, 'reg_buddy', {}, `reg_buddy:${m.id}`);
    }
    // Напоминание о личном старте — только когда дата выбрана и анкета отправлена
    if (m.status === 'registered' && m.startsOn) {
      const startsOn = fromDbDate(m.startsOn);
      for (const daysBefore of [3, 1]) {
        if (addDays(startsOn, -daysBefore) === today) await send(uid, 'flow_start_soon', { flow: m.flow.title, date: humanDate(startsOn) }, `flow_start_soon:${m.id}:${daysBefore}`);
      }
    }
  }
  const ending = await prisma.subscription.findMany({ where: { status: 'canceled_at_period_end', giftFromChallengeStart: false } });
  for (const s of ending) {
    const paidUntil = addDays(flowBounds(fromDbDate(s.paidThroughFlow)).endsOn, 1);
    if (addDays(paidUntil, -7) === today) await send(s.userId, 'period_ending', { date: humanDate(paidUntil, true) }, `period_ending:${s.id}`);
  }
}

/**
 * Во время потока: напоминание об отчёте за 3 часа до дедлайна, поддержка после пропуска (утром),
 * карточки 7/14/21/28 дня (в полдень), отзыв на 14-й день, финал.
 */
export async function runFlowChains(now = clock.now(), send: Send = sendTemplate) {
  // Личные челленджи (ТЗ 02.11): у каждой участницы свои 30 дней — день и дедлайны считаем по её дате старта
  const observers = await (await import('../modules/observers')).observerIds();
  const all = (await prisma.flowMembership.findMany({ where: { status: { in: ['active', 'finished'] }, startsOn: { not: null } }, include: { flow: true } }))
    .filter((m) => !observers.has(m.userId.toString()));
  for (const m of all) {
    const w = memberWindow(m, now);
    const tz = memberTz(m);
    const today = w.today;
    const hour = DateTime.fromJSDate(now, { zone: tz }).hour;
    // на паузе (заморозка) — ни напоминаний, ни «после пропуска», ни карточек
    if (w.paused) continue;
    if (w.phase === 'active') {
      const dayNum = w.day;
      const hoursLeft = (dayDeadline(today, tz).getTime() - now.getTime()) / 3600_000;
      const report = await prisma.dailyReport.findUnique({ where: { membershipId_date: { membershipId: m.id, date: new Date(`${today}T00:00:00Z`) } } });
      if (!report && hoursLeft <= 3 && hoursLeft > 0.25) {
        await send(m.userId, 'report_reminder', { hours: Math.ceil(hoursLeft) }, `report_reminder:${m.id}:${today}`);
        await pushNotification(m.userId, 'report_due', { title: 'Пора сдать отчёт!', body: `До конца дня ${Math.ceil(hoursLeft)} ч. Отметь действия и прикрепи фото.`, link: '/?report=1' }, `report_due:${m.id}:${today}`);
      }
      if (hour >= 10 && today > w.start) {
        const yesterday = addDays(today, -1);
        const y = await prisma.dailyReport.findUnique({ where: { membershipId_date: { membershipId: m.id, date: new Date(`${yesterday}T00:00:00Z`) } } });
        if (!y && !report) await send(m.userId, 'report_missed_comeback', {}, `comeback:${m.id}:${yesterday}`);
      }
      // 14.11: карточка — когда неделя закончилась (8, 15, 22, 29-й день), вместе с окном итогов недели в приложении
      const week = cardForFlowDay(dayNum - 1);
      if (week && hour >= 12) {
        const card = await generateCard(m.userId, m.id, week).catch(() => null);
        if (card) await send(m.userId, 'weekly_card', { week, days: card.stats.successfulDays }, `weekly_card:${m.id}:${week}`);
      }
      // День 14: предложение получить трекеры за отзыв (кому подарок ещё не выдан и отзыв не на проверке)
      if (dayNum === 14 && hour >= 19 && (await trackerOfferDue(m.userId))) await send(m.userId, 'trackers_offer', {}, `trackers_offer:${m.id}`);
    }
    if (today === addDays(w.end, 1) && hour >= 10) {
      await generateCard(m.userId, m.id, 5).catch(() => null);
      await send(m.userId, 'flow_finished', { flow: 'твоих 30 дней' }, `flow_finished:${m.id}`);
      await send(m.userId, 'review_request', {}, `review_final:${m.id}`);
    }
  }
}

/** Напоминание за час до созвона и просьба об отзыве после него */
export async function runMeetingChains(now = clock.now(), send: Send = sendTemplate) {
  const soon = await prisma.meeting.findMany({ where: { status: 'scheduled', startsAt: { gt: new Date(now.getTime() + 45 * 60_000), lte: new Date(now.getTime() + 60 * 60_000) } } });
  const after = await prisma.meeting.findMany({ where: { status: { in: ['scheduled', 'done'] }, startsAt: { lt: new Date(now.getTime() - 60 * 60_000), gt: new Date(now.getTime() - 6 * 3600_000) } }, include: { attendances: true } });
  if (!soon.length && !after.length) return;
  const subs = await prisma.subscription.findMany({ where: { status: { in: [...LIVE_STATUSES] } }, include: { user: true } });
  for (const mt of soon) {
    for (const s of subs) {
      // Участникам с интересом к направлению (или без выбранных интересов)
      if (s.user.interests.length && !s.user.interests.includes(mt.direction)) continue;
      await send(s.userId, 'meeting_soon', { title: mt.title }, `meeting_soon:${mt.id}:${s.userId}`);
    }
  }
  for (const mt of after) {
    for (const a of mt.attendances) if (a.joinClickedAt) await send(a.userId, 'review_request', {}, `review_meeting:${mt.id}:${a.userId}`);
  }
}

export { startOfLocalDay, memberStats };
