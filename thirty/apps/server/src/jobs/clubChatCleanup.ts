import { addDays, localDate, startOfLocalDay, startOfMonth, toDbDate } from '@thirty/domain';
import type { Prisma } from '@prisma/client';
import { clock } from '../clock';
import { prisma } from '../db';
import { tg } from '../lib/telegram';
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

export async function cleanUpExpiredClubMembers() {
  const stored = await prisma.setting.findUnique({ where: { key: RUN_KEY } });
  if (stored) return stored.value;

  const now = clock.now();
  const zone = await getSetting('flow.timezone');
  const today = localDate(now, zone);
  if (today !== '2026-12-28') return null;
  const chats = await prisma.telegramChat.findMany({ where: { kind: 'flow', title: CHAT_TITLE, active: true, telegramChatId: { not: null } } });
  if (chats.length !== 1 || !chats[0].telegramChatId) throw new Error('club_chat_not_unique');
  const chat = chats[0];
  const chatId = Number(chat.telegramChatId);
  const [liveChat, bot] = await Promise.all([tg<{ type: string; title: string }>('getChat', { chat_id: chatId }), tg<{ id: number }>('getMe', {})]);
  if (liveChat.type !== 'supergroup' || liveChat.title !== CHAT_TITLE) throw new Error('club_chat_not_verified');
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
