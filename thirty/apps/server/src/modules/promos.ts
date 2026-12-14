import { addDays, localDate, startOfLocalDay, dayDeadline, addMonths, daysBetween, humanDate, type ISODate } from '@thirty/domain';
import type { Prisma, Promo } from '@prisma/client';
import { randomInt } from 'node:crypto';
import { clock } from '../clock';
import { prisma } from '../db';
import { badRequest, conflict, notFound } from '../http';
import { getSetting } from '../settings';
import { track } from './analytics';
import { JANUARY_FIRST_START, JANUARY_START, campaignPeriod, campaignPromoDates, campaignSalesWindow } from './decemberCampaign';

/**
 * Промокоды возвращают первоначальные акционные цены: открывают окно цены (PriceOffer kind=promo)
 * до конца срока промокода. Дополнительной скидки нет, со скидками не суммируются — цена та же, что в первые 3 часа.
 */

/** «старт», « START » → «СТАРТ»: латинские двойники кириллицы приводим к одному виду */
export function normalizeCode(raw: string): string {
  const up = raw.trim().toUpperCase().replace(/\s+/g, '');
  const ALIASES: Record<string, string> = { START: 'СТАРТ', CTAPT: 'СТАРТ' };
  return ALIASES[up] ?? up;
}

/**
 * Базовый календарь стартов в боте, промокоде СТАРТ и при выборе первого челленджа.
 * Первый старт — 11 ноября, дальше каждые 4 дня с учётом переносов и сезонных кампаний.
 */
export const MARKETING_START_ANCHOR = '2026-11-11' as ISODate;
export const MARKETING_START_EVERY = 4;
/** Перенесённые старты (владелица 12.11): 23.11 → 22.11. Следующие даты не сдвигаются */
export const MARKETING_START_MOVED: Record<string, ISODate> = { '2026-11-23': '2026-11-22' as ISODate };
/**
 * Набор на старт закрыт досрочно (места заняты): с этого момента ближайшим считается следующий старт.
 * Кто купил раньше — остаётся на своём старте (владелица 19.11: «на 19-е всё занято, продаём на 22-е»).
 */
export const MARKETING_START_CLOSED: Record<string, string> = { '2026-11-19': '2026-11-19T16:18:00Z' };

export function nextMarketingStart(today: ISODate, at: Date = clock.now()): ISODate {
  const seasonal = campaignSalesWindow(today, at);
  if (seasonal) return seasonal.start;
  if (today <= MARKETING_START_ANCHOR && !Object.values(MARKETING_START_MOVED).some((d) => d < MARKETING_START_ANCHOR)) return MARKETING_START_ANCHOR;
  const days = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${MARKETING_START_ANCHOR}T00:00:00Z`)) / 86_400_000);
  const k0 = Math.max(0, Math.floor(days / MARKETING_START_EVERY) - 1);
  // Ближайшие плановые даты с учётом переносов; берём первую не раньше сегодняшнего дня
  const candidates: ISODate[] = [];
  for (let k = k0; k < k0 + 4; k++) {
    const d = addDays(MARKETING_START_ANCHOR, k * MARKETING_START_EVERY);
    candidates.push(MARKETING_START_MOVED[d] ?? d);
  }
  return candidates.filter((d) => d >= today && !(MARKETING_START_CLOSED[d] && at.getTime() >= Date.parse(MARKETING_START_CLOSED[d]))).sort()[0];
}

/** Свой старт человека в боте: ближайший после дня, когда он пришёл в бот (на него — «послезавтра/завтра/сегодня») */
export function userMarketingStart(arrivedOn: ISODate): ISODate {
  // В сам день старта набор ещё идёт («вход закроется сегодня»); на следующий поток — только после окончания дня старта (14.11)
  return nextMarketingStart(arrivedOn);
}

/** «ЧЕРЕЗ 4 ДНЯ», «ЧЕРЕЗ 1 ДЕНЬ», в день старта — «СЕГОДНЯ» (для приветствия: «ВХОД ЗАКРОЕТСЯ {days_left}!») */
export function daysLeftText(n: number) {
  if (n <= 0) return 'СЕГОДНЯ';
  const m10 = n % 10, m100 = n % 100;
  const w = m10 === 1 && m100 !== 11 ? 'ДЕНЬ' : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? 'ДНЯ' : 'ДНЕЙ';
  return `ЧЕРЕЗ ${n} ${w}`;
}

export function salesMessageVars(today: ISODate, at: Date, templateKey?: string) {
  const window = campaignSalesWindow(today, at);
  const start = window?.start ?? nextMarketingStart(today, at);
  const daysUntilClose = daysBetween(today, window?.closesOn ?? start);
  const capWelcomeCountdown = templateKey === 'welcome' && (window?.start === JANUARY_FIRST_START || window?.start === JANUARY_START);
  return {
    start_date: humanDate(start).toUpperCase(),
    days_left: daysLeftText(capWelcomeCountdown ? Math.min(daysUntilClose, 3) : daysUntilClose),
  };
}

/** Окно действия промокода, в которое попадает момент now; null — сейчас не действует */
export async function promoWindow(p: Promo, now = clock.now()): Promise<{ from: Date; to: Date } | null> {
  if (!p.active) return null;
  if (p.window === 'flow_start') {
    const tz = await getSetting('flow.timezone');
    const today = localDate(now, tz);
    if (p.code === 'СТАРТ' && campaignPeriod(today, now) !== 'standard') {
      const dates = campaignPromoDates(today);
      return dates ? { from: startOfLocalDay(dates.from, tz), to: dayDeadline(dates.through, tz) } : null;
    }
    const start = nextMarketingStart(today, now);
    const from = startOfLocalDay(addDays(start, -p.daysBefore), tz);
    const to = dayDeadline(addDays(start, p.daysAfter), tz);
    return now >= from && now < to ? { from, to } : null;
  }
  if (p.validFrom && now < p.validFrom) return null;
  if (p.validTo && now >= p.validTo) return null;
  return { from: p.validFrom ?? p.createdAt, to: p.validTo ?? new Date(now.getTime() + 365 * 24 * 3600_000) };
}

export async function hasPaid(userId: bigint) {
  const paid = await prisma.payment.findFirst({ where: { userId, status: 'paid', kind: 'initial' }, select: { id: true } });
  return Boolean(paid);
}

/** Применить промокод: проверка на сервере, затем окно акционной цены до конца срока промокода */
export async function applyPromo(userId: bigint, raw: string) {
  const code = normalizeCode(raw);
  if (!code) throw badRequest('promo_empty', 'Введи промокод');
  const promo = await prisma.promo.findUnique({ where: { code } });
  if (!promo) throw notFound('promo_not_found', 'Такого промокода нет');
  if (promo.kind === 'personal' && promo.userId !== userId) throw notFound('promo_not_found', 'Такого промокода нет');
  if (promo.maxUses !== null && promo.uses >= promo.maxUses) throw conflict('promo_used', 'Промокод уже использован');
  const win = await promoWindow(promo);
  if (!win) throw conflict('promo_expired', 'Срок действия промокода истёк');
  if (await hasPaid(userId)) throw conflict('already_paid', 'Ты уже в клубе — промокод не нужен');
  const now = clock.now();
  await prisma.$transaction([
    prisma.priceOffer.upsert({
      where: { userId_kind: { userId, kind: 'promo' } },
      create: { userId, kind: 'promo', startedAt: now, expiresAt: win.to, promoId: promo.id },
      update: { startedAt: now, expiresAt: win.to, promoId: promo.id, consumedAt: null },
    }),
    prisma.promoRedemption.upsert({ where: { promoId_userId: { promoId: promo.id, userId } }, create: { promoId: promo.id, userId, appliedAt: now }, update: { appliedAt: now } }),
  ]);
  await track({ userId, eventName: 'screen_view', screenId: 'PROMO', metadata: { promo: promo.code, kind: promo.kind } });
  return { ok: true, code: promo.code, expiresAt: win.to.toISOString() };
}

/** При успешной оплате: фиксируем использование промокода (одноразовый персональный — гасим) */
export async function redeemOnPayment(tx: Prisma.TransactionClient, userId: bigint, paymentId: string, now: Date) {
  const offer = await tx.priceOffer.findFirst({ where: { userId, kind: 'promo', consumedAt: null, expiresAt: { gt: now }, promoId: { not: null } } });
  if (!offer?.promoId) return;
  await tx.promoRedemption.updateMany({ where: { promoId: offer.promoId, userId, paymentId: null }, data: { paymentId, paidAt: now } });
  const p = await tx.promo.update({ where: { id: offer.promoId }, data: { uses: { increment: 1 } } });
  if (p.maxUses !== null && p.uses >= p.maxUses) await tx.promo.update({ where: { id: p.id }, data: { active: false } });
}

/** Персональный одноразовый промокод (за сторис) */
export async function issuePersonalPromo(userId: bigint, note: string) {
  const days = await getSetting('promo.personalDays');
  const now = clock.now();
  for (let i = 0; i < 5; i++) {
    const code = `ВЕРНИ${randomInt(10000, 99999)}`;
    try {
      return await prisma.promo.create({ data: { code, kind: 'personal', window: 'dates', validFrom: now, validTo: new Date(now.getTime() + days * 24 * 3600_000), userId, maxUses: 1, note } });
    } catch (e) {
      if ((e as { code?: string }).code !== 'P2002') throw e;
    }
  }
  throw conflict('promo_generate_failed');
}

/** Начальные промокоды: СТАРТ — с 00:00 за день до старта потока до конца дня старта */
export async function seedPromos() {
  await prisma.promo.upsert({
    where: { code: 'СТАРТ' },
    create: { code: 'СТАРТ', kind: 'public', window: 'flow_start', daysBefore: 1, daysAfter: 0, note: 'Сообщение 11: за день до старта потока' },
    update: {},
  });
}
