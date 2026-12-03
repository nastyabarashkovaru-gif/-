import { localDate, startOfLocalDay } from '@thirty/domain';
import { clock } from '../clock';
import { config } from '../config';
import { prisma } from '../db';
import { LIVE_STATUSES } from '../modules/billing';
import { sendTemplate } from '../modules/bot';
import { HOLIDAY_BROADCASTS, holidayKey, holidayBroadcastHour } from '../modules/holidayBroadcasts';
import { priceVars } from './chains';

const MOSCOW = 'Europe/Moscow';
const BATCH_SIZE = 70;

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
  const botAudience = {
    deletedAt: null, botBlocked: false, allowsWrite: true,
    AND: [{ OR: [{ chainStartedAt: { not: null } }, { botLogs: { some: { templateKey: 'welcome' } } }] }],
    botLogs: { none: { dedupeKey: { startsWith: dedupePrefix } } },
  };
  const vars = await priceVars();
  for (const [filter, key] of [
    [prospects, holidayKey(day)],
    ...(broadcast.greeting ? [[{ subscriptions: { some: live } }, holidayKey(day) + '_greeting'] as const] : []),
  ] as const) {
    const users = await prisma.user.findMany({
      where: { ...botAudience, ...filter },
      select: { id: true },
      orderBy: { id: 'asc' },
      take: BATCH_SIZE,
    });
    for (const { id } of users) {
      // Статус оплаты мог поменяться в процессе обработки партии.
      if (!(await prisma.user.findFirst({ where: { id, ...botAudience, ...filter }, select: { id: true } }))) continue;
      await send(id, key, vars, dedupePrefix + id.toString());
    }
  }
}
