import { addDays, localDate, startOfLocalDay } from '@thirty/domain';
import { clock } from '../clock';
import { prisma } from '../db';
import { tg, TelegramError } from '../lib/telegram';
import { BILLING_BLOCKED, hasClubBillingAccess } from '../modules/clubBillingAccess';
import { isGatewayCheckout } from '../modules/billing';
import { cloudPaymentsInvoiceStatus } from '../payments/cloudpayments';
import { getSetting } from '../settings';

type ChatMember = { status: string; is_member?: boolean; user?: { is_bot?: boolean } };
const CLUB_CHATS = ['flow', 'channel', 'topic'];
let running = false;

export async function enforceClubBilling(allKnownParticipants = false) {
  if (running) return null;
  running = true;
  try {
    return await reconcileClubChats(allKnownParticipants);
  } finally {
    running = false;
  }
}

async function reconcileClubChats(allKnownParticipants: boolean, review?: { userId: bigint; clearedOrders: string[] }) {
  const now = clock.now();
  const zone = await getSetting('flow.timezone');
  const recent = startOfLocalDay(addDays(localDate(now, zone), -2), zone);
  const [chats, recorded, participants, unresolved, reportedAccount] = await Promise.all([
    prisma.telegramChat.findMany({ where: { active: true, kind: { in: CLUB_CHATS }, telegramChatId: { not: null } }, orderBy: { kind: 'asc' } }),
    prisma.chatMembership.findMany({ where: { status: 'joined', chat: { active: true, kind: { in: CLUB_CHATS } } }, select: { userId: true, chatId: true } }),
    allKnownParticipants ? prisma.flowMembership.findMany({ select: { userId: true }, distinct: ['userId'] }) : [],
    prisma.payment.findMany({ where: { test: false, ...(review ? { id: { notIn: review.clearedOrders } } : {}), kind: { in: ['initial', 'upgrade', 'renewal', 'debt'] }, OR: [
      { status: 'disputed' }, { status: { in: ['initiated', 'pending', 'paid'] }, updatedAt: { gte: recent } },
    ] }, select: { userId: true }, distinct: ['userId'] }),
    allKnownParticipants ? prisma.user.findFirst({ where: { username: { equals: 'moringes', mode: 'insensitive' } }, select: { id: true } }) : null,
  ]);
  const pending = new Set(unresolved.map(({ userId }) => userId));
  const allUsers = new Set(review ? [review.userId] : [...recorded, ...participants].map(({ userId }) => userId));
  if (reportedAccount) allUsers.add(reportedAccount.id);
  const unpaid = new Set<bigint>();
  for (const id of allUsers) {
    if (!pending.has(id) && !(await hasClubBillingAccess(id, now))) unpaid.add(id);
  }

  const summary = {
    accountsChecked: allUsers.size, accountsBlocked: 0, paymentReview: [...allUsers].filter((id) => pending.has(id)).length, exampleBlockedIn: 0,
    chats: [] as { title: string; removed: number; blockedOutsideChat: number; alreadyBlocked: number; failed: number }[],
  };
  const blocked = new Set<bigint>();
  for (const chat of chats) {
    const counts = { title: chat.title, removed: 0, blockedOutsideChat: 0, alreadyBlocked: 0, failed: 0 };
    const chatId = Number(chat.telegramChatId);
    const candidates = allKnownParticipants || review ? unpaid : new Set(recorded.filter((row) => row.chatId === chat.id && unpaid.has(row.userId)).map((row) => row.userId));
    for (const userId of candidates) {
      try {
        const target = { chat_id: chatId, user_id: Number(userId) };
        const member = await tg<ChatMember>('getChatMember', target);
        if (review && member.status === 'kicked') {
          counts.alreadyBlocked++;
          continue;
        }
        const ordinaryMember = member.status === 'member' || (member.status === 'restricted' && member.is_member === true);
        const wasOutside = Boolean(review && member.status === 'left');
        if ((!ordinaryMember && !wasOutside) || member.user?.is_bot || await hasClubBillingAccess(userId)) continue;
        const where = { chatId_userId: { chatId: chat.id, userId } };
        const accepted = await tg<boolean>('banChatMember', { ...target, revoke_messages: false });
        if (!accepted) throw new Error('club_ban_rejected');
        const data = { status: BILLING_BLOCKED, inviteLink: null, removedAt: clock.now() };
        await prisma.chatMembership.upsert({ where, create: { userId, chatId: chat.id, ...data }, update: data });
        if ((await tg<ChatMember>('getChatMember', target)).status !== 'kicked') throw new Error('club_ban_unverified');
        if (wasOutside) counts.blockedOutsideChat++;
        else counts.removed++;
        blocked.add(userId);
        if (userId === reportedAccount?.id) summary.exampleBlockedIn++;
      } catch (error) {
        if (!(error instanceof TelegramError && error.code === 400 && /user not found|participant/i.test(error.description))) counts.failed++;
      }
    }
    summary.chats.push(counts);
    if (allKnownParticipants) console.log('[club-billing-enforcement-chat]', JSON.stringify(counts));
  }
  summary.accountsBlocked = blocked.size;
  return summary;
}

export async function runInitialClubBillingEnforcement() {
  const key = 'maintenance.clubBillingEnforcement.2026-12-28';
  if (await prisma.setting.findUnique({ where: { key }, select: { key: true } })) return null;
  const today = localDate(clock.now(), await getSetting('flow.timezone'));
  if (today !== '2026-12-28') return null;
  const result = await enforceClubBilling(true);
  if (result) await prisma.setting.create({ data: { key, value: result } });
  return result;
}

export async function reviewReportedPendingOrder() {
  const key = 'maintenance.clubBillingReportedOrder.2026-12-28.verification';
  if (await prisma.setting.findUnique({ where: { key }, select: { key: true } })) return null;
  if (localDate(clock.now(), await getSetting('flow.timezone')) !== '2026-12-28') return null;
  const user = await prisma.user.findFirst({ where: { username: { equals: 'moringes', mode: 'insensitive' } }, select: { id: true } });
  if (!user) return { outcome: 'account_not_found' };
  if (await hasClubBillingAccess(user.id)) return { outcome: 'active_access' };
  const orders = await prisma.payment.findMany({ where: { userId: user.id, test: false, kind: { in: ['initial', 'upgrade', 'renewal', 'debt'] }, status: { in: ['initiated', 'pending', 'disputed'] } } });
  if (orders.some((order) => order.provider !== 'cloudpayments' || order.createdAt.getTime() > clock.now().getTime() - 5 * 60_000)) return { outcome: 'requires_review' };
  const statuses = await Promise.all(orders.map((order) => cloudPaymentsInvoiceStatus(order.id, isGatewayCheckout(order))));
  if (statuses.some((status) => status !== 'no_transaction')) return { outcome: 'requires_review', statuses };
  const result = await reconcileClubChats(false, { userId: user.id, clearedOrders: orders.map((order) => order.id) });
  await prisma.setting.create({ data: { key, value: result } });
  return { outcome: 'no_transactions', checkedOrders: orders.length, result };
}
