import { createHash, randomUUID } from 'node:crypto';
import { addDays, localDate, startOfLocalDay } from '@thirty/domain';
import { clock } from '../clock';
import { config } from '../config';
import { prisma } from '../db';
import { badRequest } from '../http';
import { getSetting } from '../settings';
import { priceVars } from '../jobs/chains';
import { sendTemplate } from './bot';
import { payUrl, tributeUrl } from './botPay';
import { CAMPAIGN_PREVIEW_DATES, campaignPeriod, type CampaignPeriod } from './decemberCampaign';
import { HOLIDAY_BROADCAST_TEMPLATES } from './holidayBroadcasts';
import { DECEMBER_CHALLENGE_BROADCASTS } from './decemberChallengeBroadcast';

const MOSCOW = 'Europe/Moscow';
const OWNER = 'bar_barash';
const PERSONAL = ['chain_02', 'chain_03', 'chain_04', 'chain_05', 'chain_06', 'chain_07', 'chain_08', 'chain_12', 'chain_13', 'chain_14'];
const CALENDAR = ['chain_10', 'chain_11', 'chain_15'];

function previewOwner() {
  return prisma.user.findFirst({
    where: { username: { equals: OWNER, mode: 'insensitive' }, deletedAt: null, botBlocked: false, allowsWrite: true },
    orderBy: { createdAt: 'asc' }, select: { id: true },
  });
}

export async function sendCampaignPreview(period: CampaignPeriod, group: 'personal' | 'broadcasts' | 'december_challenge', run: string = randomUUID()) {
  const user = await previewOwner();
  if (!user) throw badRequest('preview_owner_not_available', `Открой бот «30 дней» с аккаунта @${OWNER} и нажми /start`);

  const base = config.PUBLIC_URL.replace(/\/$/, '');
  const vars = {
    ...await priceVars(),
    pay_m1: payUrl(user.id, 'm1'), pay_m3: payUrl(user.id, 'm3'), pay_m6: payUrl(user.id, 'm6'),
    pay_again: payUrl(user.id, 'm3'), pay_tribute: tributeUrl(user.id),
    offer_url: base + '/doc/offer', privacy_url: base + '/doc/privacy',
  };
  const date = CAMPAIGN_PREVIEW_DATES[period];
  const steps = group === 'december_challenge'
    ? DECEMBER_CHALLENGE_BROADCASTS.map(({ key, scheduledAt }) => ({ key, at: new Date(scheduledAt) }))
    : group === 'broadcasts'
    ? HOLIDAY_BROADCAST_TEMPLATES.map(({ key, day }) => ({ key, at: previewTime(day) }))
    : [
      'welcome', 'how_to_join', 'tariffs_pick', 'pay_retry', ...PERSONAL,
      ...(period === 'december' || period === 'standard' ? CALENDAR : []),
    ].map((key) => ({ key, at: previewTime(key === 'chain_11' ? addDays(date, 1) : key === 'chain_15' ? addDays(date, 2) : date) }));
  const counts = { sent: 0, skipped: 0, failed: 0 };
  for (const step of steps) {
    const outcome = await sendTemplate(user.id, step.key, vars, 'preview:holiday:' + run + ':' + step.key, step.at).catch(() => 'failed' as const);
    counts[outcome]++;
    // Не упираемся в ограничение Telegram для одного чата.
    await new Promise((resolve) => setTimeout(resolve, config.NODE_ENV === 'test' ? 0 : 1_100));
  }
  return counts;
}

/** Одно тестовое приветствие владелице для нового источника или заказанного предпросмотра. */
export async function sendInitialWelcomeVideoPreview() {
  const { NODE_ENV, DEMO_MODE, BOT_NEW_YEAR_WELCOME_VIDEO, BOT_WELCOME_PREVIEW_REVISION: revision } = config;
  if (NODE_ENV !== 'production' || DEMO_MODE) return;
  const link = await getSetting('bot.newYearWelcomeVideo');
  if (!link || (!revision && link !== BOT_NEW_YEAR_WELCOME_VIDEO)) return;
  const now = clock.now();
  if (!revision && campaignPeriod(localDate(now, MOSCOW), now) !== 'new_year') return;
  const user = await previewOwner();
  if (!user) {
    console.warn('[welcome-video-preview] owner unavailable');
    return;
  }
  const key = createHash('sha256').update(revision ? `${link}\n${revision}` : link).digest('hex');
  const status = await sendTemplate(user.id, 'welcome', {}, `preview:welcome-video:${key}`, now);
  console.info('[welcome-video-preview]', status);
}

function previewTime(day: string) {
  return new Date(startOfLocalDay(day, MOSCOW).getTime() + 13 * 3_600_000);
}

/** По просьбе владельца — первый предпросмотр после обновления, адресу из существующей проверки бота. */
export async function sendInitialCampaignPreview() {
  if (config.NODE_ENV !== 'production' || config.DEMO_MODE) return;
  const period = campaignPeriod(localDate(clock.now(), MOSCOW));
  const key = `maintenance.holidayCampaignOwnerPreview2026:${OWNER}`;
  if (period === 'standard' || await prisma.setting.findUnique({ where: { key } })) return;
  const result = await sendCampaignPreview(period, 'personal', key);
  await prisma.setting.upsert({ where: { key }, create: { key, value: result }, update: { value: result } });
  console.info('[holiday-preview]', result);
}
