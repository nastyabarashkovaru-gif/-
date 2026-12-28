import { addDays, addMonths, daysBetween, fromDbDate, generateOccurrences, humanDate, isISODate, toDbDate, type ISODate } from '@thirty/domain';
import { clock } from '../clock';
import { prisma, serializable, type Tx } from '../db';
import { badRequest, forbidden, notFound } from '../http';
import { tg } from '../lib/telegram';
import { currentMembership, memberWindow } from './flows';

export const MAX_SELF_FREEZE_DAYS = 14;
type Membership = NonNullable<Awaited<ReturnType<typeof currentMembership>>>;

export function freezeOptions(m: Membership, hasReport: boolean, now = clock.now()) {
  const w = memberWindow(m, now);
  const remainingDays = Math.max(0, MAX_SELF_FREEZE_DAYS - m.pausedDays);
  const eligible = m.status === 'active' && w.phase === 'active' && !m.finalSubmittedAt;
  const from = hasReport ? addDays(w.today, 1) : w.today;
  return {
    remainingDays,
    from,
    canFreeze: eligible && !m.pausedFrom && remainingDays > 0 && from <= w.end,
    scheduled: m.pausedFrom && m.pausedUntil && !w.paused
      ? { from: fromDbDate(m.pausedFrom), until: fromDbDate(m.pausedUntil) }
      : null,
  };
}

async function pauseMembership(tx: Tx, membershipId: string, from: ISODate, until: ISODate) {
  const start = toDbDate(from);
  await tx.flowMembership.update({ where: { id: membershipId }, data: { pausedFrom: start, pausedUntil: toDbDate(until) } });
  await tx.taskOccurrence.deleteMany({ where: { membershipId, status: 'pending', windowEnd: { gte: start } } });
}

/** Участница ставит свой челлендж на паузу в пределах 14 дней за один челлендж. */
export async function freezeOwn(userId: bigint, days: number) {
  const current = await currentMembership(userId);
  if (!current) throw forbidden('no_challenge', 'Нет идущего челленджа');
  return serializable(async (tx) => {
    const m = await tx.flowMembership.findUniqueOrThrow({ where: { id: current.id }, include: { flow: true } });
    const now = clock.now();
    const today = memberWindow(m, now).today;
    const report = await tx.dailyReport.findUnique({ where: { membershipId_date: { membershipId: m.id, date: toDbDate(today) } }, select: { id: true } });
    const options = freezeOptions(m, Boolean(report), now);
    if (m.pausedFrom) throw badRequest('already_paused', 'Пауза уже запланирована');
    if (!Number.isInteger(days) || days < 1 || days > options.remainingDays) {
      throw badRequest('freeze_limit', options.remainingDays ? `Можно выбрать до ${options.remainingDays} дн. паузы` : 'Все 14 дней паузы уже использованы в этом челлендже');
    }
    if (!options.canFreeze) throw forbidden('no_challenge', 'Заморозка доступна во время челленджа');
    const until = addDays(options.from, days);
    await pauseMembership(tx, m.id, options.from, until);
    return { from: options.from, until };
  });
}

/**
 * Заморозка челленджа (18.11): с сегодняшнего дня челлендж на паузе до выбранной даты.
 * Прогресс, цели и отчёты сохраняются; задачи с сегодняшнего дня снимаются (пропусков нет), напоминаний нет.
 * Подписка сдвигается на длину паузы (округление вверх до месяца), чтобы не списать оплату во время паузы.
 * В дату окончания (или раньше — кнопкой «Продолжить челлендж») челлендж продолжается с того же дня.
 */
export async function freezeChallenge(userId: bigint, until: ISODate, opts: { notify?: boolean } = {}) {
  const m = await currentMembership(userId);
  if (!m || !['active', 'registered'].includes(m.status) || !m.startsOn) throw forbidden('no_challenge', 'Нет идущего челленджа');
  const w = memberWindow(m);
  if (m.pausedFrom) throw badRequest('already_paused', 'Пауза уже запланирована');
  if (w.phase === 'finished') throw badRequest('finished', 'Челлендж уже завершён');
  const today = w.today;
  if (!isISODate(until) || until <= today) throw badRequest('bad_date', 'Выбери дату окончания паузы позже сегодняшнего дня');
  const gapDays = daysBetween(today, until);
  // ещё не начался — просто переносим старт
  if (w.phase === 'upcoming') {
    await prisma.flowMembership.update({ where: { id: m.id }, data: { startsOn: toDbDate(addDays(w.start, gapDays)) } });
  } else {
    await serializable(async (tx) => {
      const current = await tx.flowMembership.findUniqueOrThrow({ where: { id: m.id }, select: { pausedFrom: true } });
      if (current.pausedFrom) throw badRequest('already_paused', 'Пауза уже запланирована');
      await pauseMembership(tx, m.id, today, until);
    });
  }
  const months = Math.ceil(gapDays / 30);
  const subNote = await shiftSubscription(userId, months);
  console.log(`[freeze] ${userId}: пауза ${today} → ${until}, подписка: ${subNote}`);
  if (opts.notify !== false) {
    await tg('sendMessage', {
      chat_id: Number(userId),
      text: `❄️ Твой челлендж на паузе до ${humanDate(until)}.\n\nПрогресс, цели и отчёты сохранены. ${humanDate(until)} челлендж продолжится с того же дня, а подписка сдвинута — во время паузы оплата не спишется.\n\nЗахочешь вернуться раньше — нажми «Продолжить челлендж» на главной в приложении 💜`,
    }).catch(() => undefined);
  }
  return { from: today, until, subscription: subNote };
}

/** Сдвиг подписки на N месяцев: оплаченный период и дата автосписания (и у провайдера) */
async function shiftSubscription(userId: bigint, months: number) {
  if (months <= 0) return 'без изменений';
  const sub = await prisma.subscription.findFirst({ where: { userId, status: { in: ['prestart', 'active', 'past_due', 'canceled_at_period_end'] } }, orderBy: { createdAt: 'desc' } });
  if (!sub) return 'действующей подписки нет';
  if (sub.giftFromChallengeStart) return 'доступ продлится вместе с челленджем';
  if (sub.priceVariant === 'tribute') return 'подписка в Tribute — сдвинуть можно только там';
  await prisma.$transaction([
    prisma.subscription.update({
      where: { id: sub.id },
      data: {
        paidThroughFlow: toDbDate(addMonths(fromDbDate(sub.paidThroughFlow), months)),
        ...(sub.nextChargeDate ? { nextChargeDate: toDbDate(addMonths(fromDbDate(sub.nextChargeDate), months)) } : {}),
      },
    }),
  ]);
  const sched = await prisma.billingSchedule.findMany({ where: { subscriptionId: sub.id, status: { in: ['scheduled', 'synced'] } } });
  for (const b of sched) {
    await prisma.billingSchedule.update({ where: { id: b.id }, data: { dueDate: toDbDate(addMonths(fromDbDate(b.dueDate), months)), coversFromFlow: toDbDate(addMonths(fromDbDate(b.coversFromFlow), months)), status: 'scheduled' } });
  }
  if (sub.providerSubscriptionId && sub.autoRenew) {
    const { syncChargeDate } = await import('./billing');
    await syncChargeDate(sub.id).catch((e) => console.warn('[freeze] sync charge date', (e as Error).message));
  }
  return `оплаченный период и автосписание сдвинуты на ${months} мес.`;
}

/** Продолжить челлендж: с сегодняшнего дня, с того же дня челленджа; задачи — заново до нового конца */
export async function resumeChallenge(membershipId: string, opts: { notify?: boolean; now?: Date } = {}) {
  const now = opts.now ?? clock.now();
  const result = await serializable(async (tx) => {
    const m = await tx.flowMembership.findUnique({ where: { id: membershipId }, include: { flow: true, goals: { include: { tasks: true } } } });
    if (!m) throw notFound();
    if (!m.pausedFrom) return null;
    const { today } = memberWindow(m, now);
    const from = fromDbDate(m.pausedFrom);
    const until = m.pausedUntil ? fromDbDate(m.pausedUntil) : today;
    const resumeOn = today < until ? today : until;
    const gap = Math.max(0, daysBetween(from, resumeOn));
    const scheduleFrom = resumeOn < from ? from : resumeOn;
    const pauses = [...(Array.isArray(m.pauses) ? (m.pauses as { from: ISODate; to: ISODate }[]) : []), ...(gap > 0 ? [{ from, to: addDays(resumeOn, -1) }] : [])];
    const pausedDays = m.pausedDays + gap;
    const after = memberWindow({ ...m, pausedFrom: null, pausedUntil: null, pausedDays, pauses }, now);
    const done = await tx.taskOccurrence.findMany({ where: { membershipId, status: { not: 'pending' } }, select: { taskId: true } });
    const doneOnce = new Set(done.map((d) => d.taskId));
    const rows = m.goals.flatMap((g) => g.tasks.flatMap((t) => {
      if (t.frequency === 'once' && doneOnce.has(t.id)) return [];
      const due = t.dueDate ? fromDbDate(t.dueDate) : null;
      const shifted = t.frequency === 'once' && due ? (due >= from ? addDays(due, gap) : scheduleFrom) : null;
      const dueDate = shifted && shifted > after.end ? after.end : shifted;
      return generateOccurrences({ frequency: t.frequency, n: t.n, dueDate }, after.start, { startsOn: scheduleFrom, endsOn: after.end })
        .filter((o) => o.windowEnd >= scheduleFrom)
        .map((o) => ({ taskId: t.id, membershipId, windowStart: toDbDate(o.windowStart < scheduleFrom ? scheduleFrom : o.windowStart), windowEnd: toDbDate(o.windowEnd), slot: o.slot }));
    }));
    await tx.flowMembership.update({ where: { id: membershipId }, data: { pausedFrom: null, pausedUntil: null, pausedDays, pauses } });
    await tx.taskOccurrence.deleteMany({ where: { membershipId, status: 'pending', windowEnd: { gte: toDbDate(scheduleFrom) } } });
    await tx.taskOccurrence.createMany({ data: rows, skipDuplicates: true });
    return { userId: m.userId, day: after.day, endsOn: after.end };
  });
  if (!result) return { resumed: false as const };
  if (opts.notify !== false) {
    await tg('sendMessage', { chat_id: Number(result.userId), text: `🔥 С возвращением! Твой челлендж снова идёт — сегодня ${result.day}-й день из 30. Цели и прогресс на месте, вперёд 💜` }).catch(() => undefined);
  }
  return { resumed: true as const, day: result.day, endsOn: result.endsOn };
}

/** Участница сама нажала «Продолжить челлендж» */
export async function resumeOwn(userId: bigint) {
  const m = await currentMembership(userId);
  if (!m?.pausedFrom) throw badRequest('not_paused', 'Челлендж не на паузе');
  return resumeChallenge(m.id, { notify: false });
}

/** Каждый час: пауза закончилась — челлендж продолжается сам */
export async function resumeDueFreezes(now = clock.now()) {
  const list = await prisma.flowMembership.findMany({ where: { status: { in: ['active', 'registered'] }, pausedFrom: { not: null }, pausedUntil: { not: null } }, include: { flow: true } });
  let resumed = 0;
  for (const m of list) {
    const w = memberWindow(m, now);
    if (m.pausedUntil && w.today >= fromDbDate(m.pausedUntil)) {
      if ((await resumeChallenge(m.id, { now })).resumed) resumed++;
    }
  }
  return { resumed };
}
