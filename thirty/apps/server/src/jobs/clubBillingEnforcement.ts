import { addDays, localDate, startOfLocalDay } from '@thirty/domain';
import { clock } from '../clock';
import { prisma } from '../db';
import { tg, TelegramError } from '../lib/telegram';
import { BILLING_BLOCKED, grantedClubChatIds, hasClubBillingAccess } from '../modules/clubBillingAccess';
import { isGatewayCheckout } from '../modules/billing';
import { cloudPaymentsInvoiceStatus } from '../payments/cloudpayments';
import { getSetting } from '../settings';

type ChatMember = { status: string; is_member?: boolean; user?: { is_bot?: boolean } };
const CLUB_CHATS = ['flow', 'channel', 'topic'];
const BILLING_ABSENT = 'billing_absent';
const SWEEP_LOCK = 'club-billing-chat-sweep';
let running = false;

export async function enforceClubBilling() {
  if (running) return null;
  running = true;
  try {
    return await reconcileClubChats();
  } finally {
    running = false;
  }
}

async function reconcileClubChats() {
  const now = clock.now();
  const zone = await getSetting('flow.timezone');
  const recent = startOfLocalDay(addDays(localDate(now, zone), -2), zone);
  const [chats, recorded, participants, subscribers, unresolved] = await Promise.all([
    prisma.telegramChat.findMany({ where: { active: true, kind: { in: CLUB_CHATS }, telegramChatId: { not: null } }, orderBy: { kind: 'asc' } }),
    prisma.chatMembership.findMany({ where: { chat: { active: true, kind: { in: CLUB_CHATS } } }, select: { userId: true, chatId: true, status: true, updatedAt: true } }),
    prisma.flowMembership.findMany({ select: { userId: true }, distinct: ['userId'] }),
    prisma.subscription.findMany({ where: { test: false }, select: { userId: true }, distinct: ['userId'] }),
    prisma.payment.findMany({ where: { test: false, kind: { in: ['initial', 'upgrade', 'renewal', 'debt'] }, OR: [
      { status: 'disputed' }, { status: { in: ['initiated', 'pending', 'paid'] }, updatedAt: { gte: recent } },
    ] }, select: { userId: true }, distinct: ['userId'] }),
  ]);
  const pending = new Set(unresolved.map(({ userId }) => userId));
  const allUsers = new Set([...recorded, ...participants, ...subscribers].map(({ userId }) => userId));
  const membershipByChat = new Map(chats.map((chat) => [chat.id, new Map<bigint, typeof recorded[number]>()]));
  for (const row of recorded) membershipByChat.get(row.chatId)?.set(row.userId, row);
  const absenceCutoff = now.getTime() - 24 * 60 * 60_000;
  const unpaid = new Set<bigint>();
  const protectedChats = new Map<bigint, string[]>();
  for (const id of allUsers) {
    if (!pending.has(id) && !(await hasClubBillingAccess(id, now))) {
      unpaid.add(id);
      protectedChats.set(id, await grantedClubChatIds(id));
    }
  }

  const summary = {
    accountsChecked: allUsers.size, accountsBlocked: 0, paymentReview: [...allUsers].filter((id) => pending.has(id)).length,
    chats: [] as { title: string; removed: number; failed: number }[],
  };
  const blocked = new Set<bigint>();
  for (const chat of chats) {
    const counts = { title: chat.title, removed: 0, failed: 0 };
    const chatId = Number(chat.telegramChatId);
    for (const userId of unpaid) {
      if (protectedChats.get(userId)?.includes(chat.id)) continue;
      const recordedMembership = membershipByChat.get(chat.id)?.get(userId);
      if (recordedMembership?.status === BILLING_BLOCKED ||
        (recordedMembership?.status === BILLING_ABSENT && recordedMembership.updatedAt.getTime() > absenceCutoff)) continue;
      try {
        const target = { chat_id: chatId, user_id: Number(userId) };
        const member = await tg<ChatMember>('getChatMember', target).catch((error: unknown) => {
          if (error instanceof TelegramError && error.code === 400 && /user not found|participant_id_invalid/i.test(error.description)) return { status: 'left' } as ChatMember;
          throw error;
        });
        const ordinaryMember = member.status === 'member' || (member.status === 'restricted' && member.is_member === true);
        if (member.status === 'left' || member.status === 'kicked' || (member.status === 'restricted' && !member.is_member)) {
          if (recordedMembership) {
            await prisma.chatMembership.updateMany({ where: { chatId: chat.id, userId, updatedAt: recordedMembership.updatedAt }, data: { status: BILLING_ABSENT, inviteLink: null } });
          } else {
            await prisma.chatMembership.createMany({ data: { chatId: chat.id, userId, status: BILLING_ABSENT }, skipDuplicates: true });
          }
          continue;
        }
        if (!ordinaryMember || member.user?.is_bot || await hasClubBillingAccess(userId) || (await grantedClubChatIds(userId)).includes(chat.id)) continue;
        const where = { chatId_userId: { chatId: chat.id, userId } };
        const accepted = await tg<boolean>('banChatMember', { ...target, revoke_messages: false });
        if (!accepted) throw new Error('club_ban_rejected');
        const data = { status: BILLING_BLOCKED, inviteLink: null, removedAt: clock.now() };
        await prisma.chatMembership.upsert({ where, create: { userId, chatId: chat.id, ...data }, update: data });
        if ((await tg<ChatMember>('getChatMember', target)).status !== 'kicked') throw new Error('club_ban_unverified');
        counts.removed++;
        blocked.add(userId);
      } catch (error) {
        counts.failed++;
      }
    }
    summary.chats.push(counts);
  }
  summary.accountsBlocked = blocked.size;
  return summary;
}

export function startClubBillingEnforcement() {
  // Keep this sweep independent of the session lock and other jobs in the general scheduler.
  const run = async () => {
    if (running) return;
    const startedAt = new Date();
    const staleBefore = new Date(startedAt.getTime() - 14 * 60_000);
    const lease = await prisma.$queryRaw<{ key: string }[]>`
      INSERT INTO "JobRun" ("key", "ranAt") VALUES (${SWEEP_LOCK}, ${startedAt})
      ON CONFLICT ("key") DO UPDATE SET "ranAt" = EXCLUDED."ranAt"
      WHERE "JobRun"."ranAt" < ${staleBefore} RETURNING "key"`;
    if (!lease.length) return;
    try {
      const result = await enforceClubBilling();
      if (result) console.log('[club-billing-enforcement-scheduled]', JSON.stringify(result));
    } finally {
      await prisma.jobRun.deleteMany({ where: { key: SWEEP_LOCK, ranAt: startedAt } });
    }
  };
  const tick = () => void run().catch(() => console.warn('[club-billing-enforcement-scheduled] failed'));
  tick();
  const timer = setInterval(tick, 15 * 60_000);
  return () => clearInterval(timer);
}

export async function inspectReportedSabinaCharge() {
  const now = clock.now();
  const zone = await getSetting('flow.timezone');
  if (localDate(now, zone) !== '2026-12-29') return null;
  const chat = await prisma.telegramChat.findFirst({ where: { kind: 'flow', active: true, title: '30 дней ЧАТ', telegramChatId: { not: null } } });
  if (!chat?.telegramChatId) return { mainChat: false };
  const names = ['Sabina', 'Сабина'];
  const users = await prisma.user.findMany({ where: { OR: names.flatMap((name) => [
    { firstName: { equals: name, mode: 'insensitive' as const } }, { displayName: { equals: name, mode: 'insensitive' as const } },
  ]) }, select: { id: true } });
  const inMainChat = [];
  for (const user of users) {
    const member = await tg<ChatMember>('getChatMember', { chat_id: Number(chat.telegramChatId), user_id: Number(user.id) }).catch(() => null);
    if (!member || !(['member', 'administrator', 'creator'].includes(member.status) || (member.status === 'restricted' && member.is_member))) continue;
    const [access, orders, subscription] = await Promise.all([
      hasClubBillingAccess(user.id, now),
      prisma.payment.findMany({ where: { userId: user.id, test: false, updatedAt: { gte: startOfLocalDay('2026-12-28', zone) } }, orderBy: { updatedAt: 'desc' }, take: 6 }),
      prisma.subscription.findFirst({ where: { userId: user.id, test: false }, orderBy: { createdAt: 'desc' }, select: { status: true, autoRenew: true, paidThroughFlow: true } }),
    ]);
    const paymentRecords = orders.map(({ kind, status, amount, paidAt }) => ({ kind, status, amount, paidAt: paidAt?.toISOString() }));
    const providerResults = await Promise.all(orders.filter((p) => p.provider === 'cloudpayments' && ['pending', 'disputed'].includes(p.status)).map((p) => cloudPaymentsInvoiceStatus(p.id, isGatewayCheckout(p)).catch(() => 'unverified')));
    inMainChat.push({ access, paymentRecords, providerResults, subscription });
  }
  return { nameMatches: users.length, inMainChat };
}
