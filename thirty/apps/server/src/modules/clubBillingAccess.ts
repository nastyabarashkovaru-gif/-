import { localDate, startOfMonth, toDbDate } from '@thirty/domain';
import { clock } from '../clock';
import { prisma } from '../db';
import { getSetting } from '../settings';
import { LIVE_STATUSES } from './billing';
import { memberWindow } from './flows';

export const BILLING_BLOCKED = 'billing_blocked';

export const clubChatGrantKey = (userId: bigint) => `club.chatGrant.${userId}`;

export async function grantedClubChatIds(userId: bigint): Promise<string[]> {
  const saved = await prisma.setting.findUnique({ where: { key: clubChatGrantKey(userId) }, select: { value: true } });
  return Array.isArray(saved?.value) ? saved.value.filter((id): id is string => typeof id === 'string') : [];
}

/** Expired records and unstarted memberships from old monthly flows do not confer access. */
export async function hasClubBillingAccess(userId: bigint, now = clock.now()) {
  if ((await getSetting('flow.observers')).includes(String(userId))) return true;
  const month = toDbDate(startOfMonth(localDate(now, await getSetting('flow.timezone'))));
  const [subscription, tribute, memberships] = await Promise.all([
    prisma.subscription.findFirst({ where: {
      userId, test: false, status: { in: [...LIVE_STATUSES] }, giftFromChallengeStart: false,
      OR: [{ tributeExpiresAt: { gt: now } }, { tributeExpiresAt: null, paidThroughFlow: { gte: month } }],
    }, select: { id: true } }),
    prisma.tributeEntitlement.findFirst({ where: { userId, expiresAt: { gt: now } }, select: { userId: true } }),
    prisma.flowMembership.findMany({ where: { userId, status: { in: ['reserved', 'registered', 'active'] }, OR: [
      { subscription: { giftFromChallengeStart: true, test: false, status: { in: [...LIVE_STATUSES] } } },
      { subscriptionId: null, OR: [{ flow: { startsOn: { gte: month } } }, { startsOn: { not: null } }] },
    ] }, include: { flow: true } }),
  ]);
  return Boolean(subscription || tribute || memberships.some((membership) => memberWindow(membership, now).phase !== 'finished'));
}

export async function clubBillingBlocked(userId: bigint) {
  const now = clock.now();
  const month = toDbDate(startOfMonth(localDate(now, await getSetting('flow.timezone'))));
  const [marker, expired] = await Promise.all([
    prisma.chatMembership.findFirst({ where: { userId, status: BILLING_BLOCKED }, select: { userId: true } }),
    prisma.subscription.findFirst({ where: { userId, test: false, OR: [
      { status: 'expired' }, { tributeExpiresAt: { lte: now } },
      { tributeExpiresAt: null, giftFromChallengeStart: false, paidThroughFlow: { lt: month } },
    ] }, select: { id: true } }),
  ]);
  return Boolean((marker || expired) && !(await hasClubBillingAccess(userId, now)));
}
