import { config } from '../config';
import { clock } from '../clock';
import { isUniqueViolation, prisma, serializable } from '../db';
import { tg, TelegramError } from '../lib/telegram';
import { BILLING_BLOCKED, clubChatGrantKey, grantedClubChatIds } from './clubBillingAccess';
import { inviteLinkFor } from './chats';

const username = 'rozakhalilova';
const requestKey = 'maintenance.clubChatGrant.rozakhalilova.2027-01-02';

async function bindGrant(userId: bigint, telegramUsername?: string) {
  return serializable(async (tx) => {
    const saved = await tx.setting.findUnique({ where: { key: requestKey } });
    if (saved) return saved.value === String(userId);
    if (telegramUsername?.toLowerCase() !== username || clock.now().getTime() >= Date.parse('2027-01-10T00:00:00Z')) return false;
    const chats = await tx.telegramChat.findMany({ where: {
      active: true, kind: { in: ['flow', 'channel', 'topic'] }, telegramChatId: { not: null },
    }, select: { id: true } });
    if (!chats.length) return false;
    const key = clubChatGrantKey(userId);
    const existing = (await tx.setting.findUnique({ where: { key } }))?.value;
    const value = [...new Set([...(Array.isArray(existing) ? existing.filter((id): id is string => typeof id === 'string') : []), ...chats.map((c) => c.id)])];
    await tx.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
    await tx.setting.create({ data: { key: requestKey, value: String(userId) } });
    return true;
  });
}

async function sendInvites(userId: bigint) {
  const chats = await prisma.telegramChat.findMany({ where: { id: { in: await grantedClubChatIds(userId) }, active: true, telegramChatId: { not: null } }, orderBy: [{ kind: 'desc' }, { title: 'asc' }] });
  const buttons: { text: string; url: string }[][] = [];
  const result = { granted: chats.length, joined: 0, invitations: 0, failed: 0, delivered: false };
  for (const chat of chats) {
    try {
      const state = await tg<{ status: string; is_member?: boolean }>('getChatMember', { chat_id: Number(chat.telegramChatId), user_id: Number(userId) }).catch((error: unknown) => {
        if (error instanceof TelegramError && error.code === 400 && /user not found|participant_id_invalid/i.test(error.description)) return { status: 'left', is_member: false };
        throw error;
      });
      if (['member', 'administrator', 'creator'].includes(state.status) || (state.status === 'restricted' && state.is_member)) {
        result.joined++;
        continue;
      }
      const where = { chatId_userId: { chatId: chat.id, userId } };
      if (state.status === 'kicked' && (await prisma.chatMembership.findUnique({ where }))?.status !== BILLING_BLOCKED) {
        result.failed++;
        continue;
      }
      await prisma.chatMembership.updateMany({ where: { chatId: chat.id, userId, status: 'joined' }, data: { status: 'removed', inviteLink: null } });
      const invite = await inviteLinkFor(userId, chat.id);
      if (invite.joined) result.joined++;
      else if (invite.url) buttons.push([{ text: chat.title, url: invite.url }]);
      else result.failed++;
    } catch (error) {
      if (!(error instanceof TelegramError)) console.warn('[club-chat-grant] invite unavailable');
      result.failed++;
    }
  }
  result.invitations = buttons.length;
  if (buttons.length) {
    result.delivered = await tg('sendMessage', {
      chat_id: Number(userId), text: 'Тебе открыт доступ к чатам и каналу «30 дней» 💜 Нажми на название, чтобы вступить.',
      reply_markup: { inline_keyboard: buttons },
    }).then(() => true).catch(() => false);
  }
  return result;
}

export async function openGrantedClubChats(userId: bigint, telegramUsername?: string) {
  if (config.DEMO_MODE) return null;
  if (!(await grantedClubChatIds(userId)).length && !(await bindGrant(userId, telegramUsername))) return null;
  return sendInvites(userId);
}

export async function sendInitialRequestedClubChatGrant() {
  const completed = await prisma.jobRun.findUnique({ where: { key: requestKey } });
  if (completed) return null;
  const user = await prisma.user.findFirst({ where: { username: { equals: username, mode: 'insensitive' }, deletedAt: null }, select: { id: true } });
  if (!user) return { status: 'account_not_found' };
  const telegram = await tg<{ username?: string }>('getChat', { chat_id: Number(user.id) }).catch(() => null);
  if (!telegram || !(await bindGrant(user.id, telegram.username))) return { status: 'open_bot_to_verify' };
  try { await prisma.jobRun.create({ data: { key: requestKey } }); }
  catch (error) { if (isUniqueViolation(error)) return null; throw error; }
  const result = await sendInvites(user.id);
  await prisma.jobRun.update({ where: { key: requestKey }, data: { result } });
  return result;
}
