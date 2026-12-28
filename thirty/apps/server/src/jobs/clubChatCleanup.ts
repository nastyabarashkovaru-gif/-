import { addDays, localDate, startOfLocalDay, startOfMonth, toDbDate } from '@thirty/domain';
import type { Prisma } from '@prisma/client';
import { clock } from '../clock';
import { prisma } from '../db';
import { tg, TelegramError } from '../lib/telegram';
import { LIVE_STATUSES } from '../modules/billing';
import { accessibleChats } from '../modules/chats';
import { getSetting } from '../settings';

const CHAT_TITLE = '30 дней ЧАТ';
const RUN_KEY = 'maintenance.clubChatCleanup.2026-12-28';

type Result = { candidates: number; removed: number; alreadyAbsent: number; protected: number; failed: number };
type ChatMember = { status: string; is_member?: boolean; can_restrict_members?: boolean };

function isPresent(member: ChatMember) {
  return ['creator', 'administrator', 'member'].includes(member.status) || (member.status === 'restricted' && member.is_member === true);
}

async function findClubChat() {
  const chats = await prisma.telegramChat.findMany({ where: { kind: 'flow', title: CHAT_TITLE, active: true, telegramChatId: { not: null } } });
  if (chats.length !== 1 || !chats[0].telegramChatId) throw new Error('club_chat_not_unique');
  const chat = chats[0];
  const chatId = Number(chat.telegramChatId);
  const liveChat = await tg<{ type: string; title: string }>('getChat', { chat_id: chatId });
  if (liveChat.type !== 'supergroup' || liveChat.title !== CHAT_TITLE) throw new Error('club_chat_not_verified');
  return { chat, chatId };
}

export async function auditClubChatAccess() {
  const now = clock.now();
  const zone = await getSetting('flow.timezone');
  const today = localDate(now, zone);
  if (today !== '2026-12-28') return null;
  const { chat, chatId } = await findClubChat();
  const [total, recorded, participants, observers, live, unsettled] = await Promise.all([
    tg<number>('getChatMemberCount', { chat_id: chatId }),
    prisma.chatMembership.findMany({ where: { chatId: chat.id }, select: { userId: true } }),
    prisma.flowMembership.findMany({ select: { userId: true }, distinct: ['userId'] }),
    getSetting('flow.observers'),
    prisma.subscription.findMany({ where: { test: false, status: { in: [...LIVE_STATUSES] }, OR: [
      { giftFromChallengeStart: true }, { tributeExpiresAt: { gt: now } },
      { tributeExpiresAt: null, paidThroughFlow: { gte: toDbDate(startOfMonth(today)) } },
    ] }, select: { userId: true }, distinct: ['userId'] }),
    prisma.payment.findMany({ where: { test: false, kind: { in: ['initial', 'upgrade', 'renewal', 'debt'] }, OR: [
      { status: 'disputed' }, { status: { in: ['initiated', 'pending'] }, createdAt: { gte: startOfLocalDay(addDays(today, -2), zone) } },
    ] }, select: { userId: true }, distinct: ['userId'] }),
  ]);
  const ids = new Set([...recorded, ...participants, ...live].map(({ userId }) => userId));
  const protectedIds = new Set(observers);
  const liveIds = new Set(live.map(({ userId }) => userId));
  const unsettledIds = new Set(unsettled.map(({ userId }) => userId));
  const result = { total, checkedAccounts: ids.size, matchedInChat: 0, adminsOrObservers: 0, currentSubscription: 0, paymentNeedsReview: 0, oldAppAccess: 0, noAccess: 0, checkErrors: 0 };
  for (const id of ids) {
    try {
      const member = await tg<ChatMember>('getChatMember', { chat_id: chatId, user_id: Number(id) });
      if (!isPresent(member)) continue;
      result.matchedInChat++;
      if (protectedIds.has(String(id)) || ['creator', 'administrator'].includes(member.status)) result.adminsOrObservers++;
      else if (liveIds.has(id)) result.currentSubscription++;
      else if (unsettledIds.has(id)) result.paymentNeedsReview++;
      else if ((await accessibleChats(id, now)).some((entry) => entry.id === chat.id)) result.oldAppAccess++;
      else result.noAccess++;
    } catch (error) {
      if (!(error instanceof TelegramError && error.code === 400 && /user not found|participant/i.test(error.description))) result.checkErrors++;
    }
  }
  return result;
}

export async function auditReportedClubMember() {
  if (localDate(clock.now(), await getSetting('flow.timezone')) !== '2026-12-28') return null;
  const user = await prisma.user.findFirst({
    where: { username: { equals: 'moringes', mode: 'insensitive' } },
    select: { id: true, subscriptions: { where: { test: false }, orderBy: { createdAt: 'desc' }, take: 5, select: {
      status: true, priceVariant: true, cancelReason: true, paidThroughFlow: true, tributeExpiresAt: true, giftFromChallengeStart: true,
    } }, payments: { where: { test: false }, select: { kind: true, status: true, amount: true } } },
  });
  if (!user) return { found: false };
  const { chat, chatId } = await findClubChat();
  const [member, allowed] = await Promise.all([tg<ChatMember>('getChatMember', { chat_id: chatId, user_id: Number(user.id) }), accessibleChats(user.id)]);
  return {
    found: true, present: isPresent(member), groupRole: member.status,
    paidOrders: user.payments.filter((p) => p.status === 'paid' && p.amount > 0 && p.kind !== 'upsell').length,
    unresolvedOrders: user.payments.filter((p) => p.status === 'disputed' || p.status === 'pending').length,
    subscriptions: user.subscriptions.map((s) => ({
      status: s.status,
      source: ['gift', 'legacy', 'observer'].includes(s.cancelReason ?? '') ? s.cancelReason : s.priceVariant === 'tribute' ? 'tribute' : 'standard',
      paidThroughFlow: s.paidThroughFlow.toISOString().slice(0, 10), tributeExpiresAt: s.tributeExpiresAt?.toISOString(), giftFromChallengeStart: s.giftFromChallengeStart,
    })),
    appAllowsMainChat: allowed.some((entry) => entry.id === chat.id),
  };
}

export async function cleanUpExpiredClubMembers() {
  const stored = await prisma.setting.findUnique({ where: { key: RUN_KEY } });
  if (stored) return stored.value;

  const now = clock.now();
  const zone = await getSetting('flow.timezone');
  const today = localDate(now, zone);
  if (today !== '2026-12-28') return null;
  const { chat, chatId } = await findClubChat();
  const bot = await tg<{ id: number }>('getMe', {});
  const botMember = await tg<ChatMember>('getChatMember', { chat_id: chatId, user_id: bot.id });
  if (botMember.status !== 'creator' && (botMember.status !== 'administrator' || !botMember.can_restrict_members)) throw new Error('club_chat_missing_permission');

  const currentMonth = toDbDate(startOfMonth(today));
  const where: Prisma.UserWhereInput = {
    id: { notIn: (await getSetting('flow.observers')).map(BigInt) },
    subscriptions: {
      some: {
        test: false, status: 'expired',
        OR: [
          { paidThroughFlow: { lt: currentMonth }, payments: { some: { test: false, status: 'paid', amount: { gt: 0 } } } },
          { priceVariant: 'tribute', tributeExpiresAt: { lte: now }, providerSubscriptionId: { not: null } },
        ],
      },
      none: { test: false, OR: [{ status: { in: [...LIVE_STATUSES] } }, { tributeExpiresAt: null, paidThroughFlow: { gte: currentMonth } }, { tributeExpiresAt: { gt: now } }] },
    },
    payments: { none: { test: false, OR: [
      { status: 'disputed' },
      { status: { in: ['initiated', 'pending'] }, createdAt: { gte: startOfLocalDay(addDays(today, -2), zone) } },
      { status: 'paid', paidAt: { gte: startOfLocalDay(addDays(today, -2), zone) } },
    ] } },
  };
  const users = await prisma.user.findMany({ where, select: { id: true }, orderBy: { id: 'asc' } });
  const result: Result = { candidates: users.length, removed: 0, alreadyAbsent: 0, protected: 0, failed: 0 };
  for (const user of users) {
    try {
      const target = { chat_id: chatId, user_id: Number(user.id) };
      const member = await tg<ChatMember>('getChatMember', target);
      if (['creator', 'administrator'].includes(member.status)) {
        result.protected++;
        continue;
      }
      if (isPresent(member)) {
        const eligible = await prisma.user.findFirst({ where: { AND: [{ id: user.id }, where] }, select: { id: true } });
        if (!eligible || (await accessibleChats(user.id)).some((entry) => entry.id === chat.id)) {
          result.protected++;
          continue;
        }
        // Telegram can remove the current member with unbanChatMember and still allow a later rejoin.
        await tg('unbanChatMember', { ...target, only_if_banned: false });
        if (isPresent(await tg<ChatMember>('getChatMember', target))) throw new Error('club_member_still_present');
        result.removed++;
      } else {
        result.alreadyAbsent++;
      }
      await prisma.chatMembership.updateMany({ where: { chatId: chat.id, userId: user.id, status: 'joined' }, data: { status: 'removed', removedAt: clock.now() } });
    } catch {
      result.failed++;
    }
  }

  await prisma.setting.create({ data: { key: RUN_KEY, value: result } });
  return result;
}
