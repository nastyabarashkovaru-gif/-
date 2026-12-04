import { localDate, startOfLocalDay } from '@thirty/domain';
import type { Prisma } from '@prisma/client';
import { clock } from '../clock';
import { config } from '../config';
import { prisma } from '../db';
import { LIVE_STATUSES } from '../modules/billing';
import { sendTemplate } from '../modules/bot';
import { HOLIDAY_BROADCASTS, holidayKey, holidayBroadcastHour } from '../modules/holidayBroadcasts';
import { DECEMBER_ANNOUNCEMENT_KEY, DECEMBER_CHALLENGE_BROADCASTS, DECEMBER_CHALLENGE_LAST_ANNOUNCEMENT_DAY, DECEMBER_CHALLENGE_START_DAY, DECEMBER_LATE_ANNOUNCEMENT_KEY, challengeBroadcastPrefix } from '../modules/decemberChallengeBroadcast';
import { priceVars } from './chains';

const MOSCOW = 'Europe/Moscow';
const BATCH_SIZE = 70;
const NEW_JOINERS_FROM = new Date('2026-12-04T00:00:00+03:00');
const ANNOUNCEMENT_DELAY_MS = 24 * 60 * 60 * 1000;
const botAudience = {
  deletedAt: null, botBlocked: false, allowsWrite: true,
  OR: [{ chainStartedAt: { not: null } }, { botLogs: { some: { templateKey: 'welcome' } } }],
} satisfies Prisma.UserWhereInput;

export async function runDecemberChallengeBroadcast(now = clock.now(), send = sendTemplate) {
  if (!config.HOLIDAY_BROADCASTS_ON || config.DEMO_MODE) return;
  const day = localDate(now, MOSCOW);
  const message = DECEMBER_CHALLENGE_BROADCASTS.find(({ scheduledAt, afterEntry }) =>
    !afterEntry && scheduledAt.startsWith(day) && now.getTime() >= Date.parse(scheduledAt),
  );
  if (message) {
    const requiredEvent = message.key === DECEMBER_ANNOUNCEMENT_KEY ? undefined : {
      dedupeKey: { startsWith: challengeBroadcastPrefix(DECEMBER_ANNOUNCEMENT_KEY) }, status: 'sent',
    };
    await sendDecemberChallengeBatch(message.key, send, requiredEvent);
  }

  const enteredBy = new Date(now.getTime() - ANNOUNCEMENT_DELAY_MS);
  if (enteredBy < NEW_JOINERS_FROM || day > DECEMBER_CHALLENGE_LAST_ANNOUNCEMENT_DAY) return;
  const key = day > DECEMBER_CHALLENGE_START_DAY ? DECEMBER_LATE_ANNOUNCEMENT_KEY : DECEMBER_ANNOUNCEMENT_KEY;
  // The unique welcome:<id> log records the first /start. Later starts do not reset this delay.
  await sendDecemberChallengeBatch(key, send, {
    templateKey: 'welcome', status: 'sent', dedupeKey: { startsWith: 'welcome:' },
    sentAt: { gte: NEW_JOINERS_FROM, lte: enteredBy },
  });
}

async function sendDecemberChallengeBatch(key: string, send: typeof sendTemplate, requiredEvent?: Prisma.BotMessageLogWhereInput) {
  const template = await prisma.botMessageTemplate.findUnique({ where: { key }, select: { approved: true, enabled: true } });
  if (!template?.approved || !template.enabled) return;

  const prefix = challengeBroadcastPrefix(key);
  const audience: Prisma.UserWhereInput = {
    ...botAudience,
    marketingOptIn: true,
    botLogs: {
      none: { dedupeKey: { startsWith: prefix } },
      some: requiredEvent,
    },
  };
  const users = await prisma.user.findMany({ where: audience, select: { id: true }, orderBy: { id: 'asc' }, take: BATCH_SIZE });
  if (!users.length) return;
  const counts = { sent: 0, skipped: 0, failed: 0 };
  for (const { id } of users) {
    const outcome = await send(id, key, {}, prefix + id.toString());
    counts[outcome]++;
  }
  console.info('[december-challenge-broadcast]', key, JSON.stringify(counts));
}

/** Рассылка по всем доступным пользователям бота, с отдельным поздравлением для действующих участниц. */
export async function runHolidayBroadcasts(now = clock.now(), send = sendTemplate) {
  if (!config.HOLIDAY_BROADCASTS_ON || config.DEMO_MODE) return;
  const day = localDate(now, MOSCOW);
  const broadcast = HOLIDAY_BROADCASTS.find((message) => message.day === day);
  if (!broadcast || now.getTime() < startOfLocalDay(day, MOSCOW).getTime() + holidayBroadcastHour(day) * 3_600_000) return;
  const live = { test: false, status: { in: [...LIVE_STATUSES] } };
  const prospects = {
    marketingOptIn: true,
    payments: { none: { test: false, status: { in: ['paid', 'refunded'] as ('paid' | 'refunded')[] }, kind: { not: 'upsell' as const } } },
    subscriptions: { none: { test: false, OR: [{ providerSubscriptionId: { not: null } }, { priceVariant: 'tribute' }, { status: live.status }] } },
  };
  const dedupePrefix = 'holiday:' + day + ':';
  const audience = {
    ...botAudience,
    botLogs: { none: { dedupeKey: { startsWith: dedupePrefix } } },
  };
  const vars = await priceVars();
  for (const [filter, key] of [
    [prospects, holidayKey(day)],
    ...(broadcast.greeting ? [[{ subscriptions: { some: live } }, holidayKey(day) + '_greeting'] as const] : []),
  ] as const) {
    const users = await prisma.user.findMany({
      where: { ...audience, ...filter },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
    });
    for (const { id } of users) {
      // Статус оплаты мог поменяться в процессе обработки партии.
      if (!(await prisma.user.findFirst({ where: { id, ...audience, ...filter }, select: { id: true } }))) continue;
      await send(id, key, vars, dedupePrefix + id.toString());
    }
  }
}
