import { TOPIC_CHATS, fromDbDate, addDays, flowBounds, localDate } from '@thirty/domain';
import { memberWindow } from './flows';
import type { TelegramChat } from '@prisma/client';
import { clock } from '../clock';
import { config } from '../config';
import { prisma, serializable } from '../db';
import { forbidden, notFound } from '../http';
import { getSetting } from '../settings';
import { openAppButton, tg, TelegramError } from '../lib/telegram';
import { track } from './analytics';
import { LIVE_STATUSES } from './billing';
import { BILLING_BLOCKED, clubBillingBlocked, grantedClubChatIds, hasClubBillingAccess } from './clubBillingAccess';

const FLOW_CHAT_GRACE_DAYS = 7;

/**
 * Какие закрытые чаты доступны пользователю:
 * — чат потока: только участникам этого потока (оплачен, не отозван), до +7 дней после финала;
 * — тематические чаты: любому с действующей оплаченной подпиской.
 */
export async function accessibleChats(userId: bigint, now = clock.now()): Promise<TelegramChat[]> {
  const granted = await grantedClubChatIds(userId);
  if (await clubBillingBlocked(userId)) return granted.length ? prisma.telegramChat.findMany({ where: { id: { in: granted }, active: true, telegramChatId: { not: null } } }) : [];
  const tz = await getSetting('flow.timezone');
  const today = localDate(now, tz);
  const accessUntil = { OR: [{ tributeExpiresAt: null }, { tributeExpiresAt: { gt: now } }] };
  const memberships = await prisma.flowMembership.findMany({
    where: { userId, status: { not: 'revoked' }, OR: [{ subscriptionId: null }, { subscription: accessUntil }] },
    include: { flow: true, subscription: { select: { giftFromChallengeStart: true, status: true } } },
  });
  const available = memberships.filter((m) => !m.subscription?.giftFromChallengeStart ||
    (m.subscription.status !== 'expired' && memberWindow(m, now).phase !== 'finished'));
  const flowIds = available
    .filter((m) => addDays(memberWindow(m, now).end, FLOW_CHAT_GRACE_DAYS) >= today)
    .map((m) => m.flowId);
  const activeSubscription = await prisma.subscription.findFirst({ where: { userId, status: { in: [...LIVE_STATUSES] }, ...accessUntil } });
  const live = activeSubscription?.giftFromChallengeStart && !available.some((m) => m.subscriptionId === activeSubscription.id) ? null : activeSubscription;
  // Тематические чаты — только по категориям целей участника (решение владельца 24.10)
  // + чаты, открытые вручную из админки (14.11)
  const extra = live ? (await prisma.user.findUnique({ where: { id: userId }, select: { extraTopics: true } }))?.extraTopics ?? [] : [];
  const categories = live
    ? (await prisma.goal.findMany({ where: { membership: { userId, status: { not: 'revoked' }, flowId: { in: flowIds } } }, select: { category: true }, orderBy: [{ membership: { flow: { startsOn: 'desc' } } }, { sort: 'asc' }] })).map((g) => g.category as string)
    : [];
  const allowedTopics = TOPIC_CHATS.map((topic) => topic.id as string);
  const topics = live?.tributeExpiresAt
    ? live.tariffId === 'm6' ? allowedTopics : [...new Set(categories.filter((category) => allowedTopics.includes(category)))].slice(0, live.tariffId === 'm3' ? 3 : 1)
    : [...new Set([...categories, ...extra])];
  const chats = await prisma.telegramChat.findMany({
    where: {
      active: true,
      telegramChatId: { not: null },
      OR: [
        ...(granted.length ? [{ id: { in: granted } }] : []),
        { kind: 'flow', flowId: { in: flowIds } },
        ...(topics.length ? [{ kind: 'topic' as const, topic: { in: topics } }] : []),
        // Информационный канал — всем с оплаченным доступом (действующая подписка или участие в потоке)
        ...(live || flowIds.length ? [{ kind: 'channel' }] : []),
      ],
    },
  });
  // Общий чат открыт сразу после оплаты: если к потоку участника группа ещё не привязана — последний привязанный чат потока
  if (flowIds.length && !chats.some((c) => c.kind === 'flow')) {
    const latest = await prisma.telegramChat.findFirst({ where: { kind: 'flow', active: true, telegramChatId: { not: null } }, orderBy: { createdAt: 'desc' } });
    if (latest) chats.push(latest);
  }
  return chats;
}

/** Персональная ссылка-заявка: вступление только через проверку оплаты ботом (chat_join_request) */
export async function inviteLinkFor(userId: bigint, chatId: string, { fromApp = false } = {}) {
  const granted = (await grantedClubChatIds(userId)).includes(chatId);
  if (config.TRIBUTE_VERIFIED_ACCESS && !fromApp && !granted) throw forbidden('miniapp_required', 'Запроси приглашение в разделе «Моё сообщество»');
  const chats = await accessibleChats(userId);
  const chat = chats.find((c) => c.id === chatId);
  if (!chat) throw forbidden('no_access', 'Чат доступен только участникам с оплаченным доступом');
  const where = { chatId_userId: { chatId, userId } };
  let existing = await prisma.chatMembership.findUnique({ where });
  if (existing?.status === BILLING_BLOCKED && chat.telegramChatId) {
    if (!granted && !(await hasClubBillingAccess(userId))) throw forbidden('no_access', 'Доступ к чату откроется после оплаты');
    await tg('unbanChatMember', { chat_id: Number(chat.telegramChatId), user_id: Number(userId), only_if_banned: true });
    await prisma.chatMembership.updateMany({ where: { chatId, userId, status: BILLING_BLOCKED }, data: { status: 'removed', inviteLink: null } });
    existing = await prisma.chatMembership.findUnique({ where });
  }
  if (existing?.status === 'joined') return { url: null, joined: true };
  // Демо: настоящих чатов нет, ссылку не создаём
  if (config.DEMO_MODE) return { url: null, joined: false, demo: true };
  const ttlHours = await getSetting('chats.inviteTtlHours');
  const reusableLink = (membership: typeof existing) => {
    if (!membership?.inviteLink || !isTelegramInvite(membership.inviteLink)) return null;
    if (config.TRIBUTE_VERIFIED_ACCESS && !membership.invitedFromApp && !granted) return null;
    return membership.updatedAt.getTime() > clock.now().getTime() - (ttlHours - 1) * 3600_000 ? membership.inviteLink : null;
  };
  let url = reusableLink(existing);
  if (!url) {
    const link = await tg<{ invite_link: string }>('createChatInviteLink', {
      chat_id: Number(chat.telegramChatId),
      name: `u${userId}`.slice(0, 32),
      creates_join_request: true,
      expire_date: Math.floor(clock.now().getTime() / 1000) + ttlHours * 3600,
    });
    if (!isTelegramInvite(link.invite_link)) throw new TelegramError('createChatInviteLink', 0, 'Недействительная ссылка-приглашение');
    const result = await serializable(async (tx) => {
      const current = await tx.chatMembership.findUnique({ where });
      if (current?.status === 'joined') return { joined: true, url: null };
      const saved = reusableLink(current);
      if (saved) return { joined: false, url: saved };
      const data = { inviteLink: link.invite_link, invitedFromApp: fromApp, status: 'invited' };
      await tx.chatMembership.upsert({ where, create: { chatId, userId, ...data }, update: data });
      return { joined: false, url: link.invite_link };
    });
    if (result.joined) return result;
    url = result.url;
  }
  await track({ userId, eventName: 'chat_link_open', screenId: 'S27', metadata: { chat: chat.kind, topic: chat.topic } });
  return { url, joined: false };
}

function isTelegramInvite(value: string) {
  return /^https:\/\/t\.me\/(?:\+|joinchat\/)[\w-]+$/.test(value);
}

/** id нашего бота — первая часть токена */
const ourBotId = () => Number((config.BOT_TOKEN ?? '').split(':')[0]) || null;

/**
 * Заявка на вступление: одобряем только при действующем праве на этот чат.
 * В чатах может быть второй бот-администратор (Tribute, 06.11): заявки по чужим ссылкам не трогаем —
 * их одобряет тот, кто выдал ссылку. Наш бот решает только по своим личным ссылкам.
 */
export async function onJoinRequest(tgChatId: number, tgUserId: number, link?: { invite_link: string; name?: string; creator?: { id: number } }) {
  const chat = await prisma.telegramChat.findUnique({ where: { telegramChatId: BigInt(tgChatId) } });
  const userId = BigInt(tgUserId);
  const mine = ourBotId();
  const ours = Boolean(link?.creator && mine && link.creator.id === mine);
  if (!chat || !chat.active) {
    console.warn(`[chats] заявка ${tgUserId} в ${tgChatId}: чат не привязан в админке — пропускаем`);
    return;
  }
  const where = { chatId_userId: { chatId: chat.id, userId } };
  const strict = config.TRIBUTE_VERIFIED_ACCESS;
  const personalInvite = strict && ours && link
    ? await prisma.chatMembership.findUnique({ where, select: { inviteLink: true, invitedFromApp: true } })
    : null;
  const allowedOrigin = !strict || Boolean(personalInvite && personalInvite.inviteLink === link?.invite_link &&
    (personalInvite.invitedFromApp || (await grantedClubChatIds(userId)).includes(chat.id)));
  const allowed = allowedOrigin && (await accessibleChats(userId)).some((c) => c.id === chat.id);
  // 14.11: Tribute чатами не управляет — оплатившим одобряем заявку по любой ссылке.
  // Без доступа: по нашей личной ссылке — отклоняем, по чужой — оставляем владелице (решит вручную)
  // Канал полезных материалов (14.11): без доступа никого не отклоняем — заявка висит, владелица смотрит сама
  const shouldDecline = strict || (ours && chat.kind !== 'channel');
  const action = allowed ? 'approve' : shouldDecline ? 'decline' : 'leave';
  if (action !== 'leave') {
    try {
      await tg(allowed ? 'approveChatJoinRequest' : 'declineChatJoinRequest', { chat_id: tgChatId, user_id: tgUserId });
    } catch (error) {
      if (!(error instanceof TelegramError) || error.code === 429 || error.code >= 500) throw error;
      if (!allowed || !/USER_ALREADY_PARTICIPANT|already a (?:participant|member)/i.test(error.description)) {
        console.warn('[chats] join request rejected by Telegram', error.code, error.description);
        return;
      }
    }
  }
  console.log(`[chats] заявка ${tgUserId} в «${chat.title}»: ссылка ${ours ? 'бота' : link?.creator ? `от ${link.creator.id}` : link ? 'без автора' : 'нет'}${link?.name ? ` (${link.name})` : ''} → ${action === 'approve' ? 'одобрена' : action === 'decline' ? 'отклонена (нет доступа)' : 'оставлена (нет доступа, чужая ссылка)'}`);
  if (action === 'leave') return;
  if (allowed) {
    await prisma.chatMembership.upsert({
      where,
      create: { chatId: chat.id, userId, status: 'joined', joinedAt: clock.now() },
      update: { status: 'joined', joinedAt: clock.now(), removedAt: null },
    });
  } else if (allowedOrigin) {
    await prisma.chatMembership.updateMany({ where: { chatId: chat.id, userId }, data: { status: 'declined' } });
  }
}

export async function onChatMemberUpdate(tgChatId: number, tgUserId: number, status: string) {
  const chat = await prisma.telegramChat.findUnique({ where: { telegramChatId: BigInt(tgChatId) } });
  if (!chat) return;
  const userId = BigInt(tgUserId);
  if (chat.active && ['flow', 'topic', 'channel'].includes(chat.kind) && status === 'member') {
    const data = { status: 'joined' as const, joinedAt: clock.now(), removedAt: null };
    await prisma.chatMembership.upsert({ where: { chatId_userId: { chatId: chat.id, userId } }, create: { chatId: chat.id, userId, ...data }, update: data });
  }
  if (status === 'left' || status === 'kicked') {
    await prisma.chatMembership.updateMany({ where: { chatId: chat.id, userId, status: { not: BILLING_BLOCKED } }, data: { status: 'removed', removedAt: clock.now() } });
    // Вышел из общего чата клуба: доступ по Tribute закрывается (07.11)
    if (chat.kind === 'flow') await (await import('./tribute')).onClubChatLeft(userId);
  }
}

/**
 * Удаление из закрытых групп тех, у кого закончились права (кик = ban + сразу unban,
 * чтобы при новой оплате можно было вернуться по новой ссылке).
 */
export async function removeExpiredMembers() {
  const joined = await prisma.chatMembership.findMany({ where: { status: 'joined' }, include: { chat: true } });
  const cache = new Map<string, Set<string>>();
  let removed = 0;
  for (const cm of joined) {
    const key = cm.userId.toString();
    if (!cache.has(key)) cache.set(key, new Set((await accessibleChats(cm.userId)).map((c) => c.id)));
    if (cache.get(key)!.has(cm.chatId) || !cm.chat.telegramChatId) continue;
    try {
      await tg('banChatMember', { chat_id: Number(cm.chat.telegramChatId), user_id: Number(cm.userId), until_date: Math.floor(Date.now() / 1000) + 60 });
      await tg('unbanChatMember', { chat_id: Number(cm.chat.telegramChatId), user_id: Number(cm.userId), only_if_banned: true });
    } catch (e) {
      if (!(e instanceof TelegramError && /not found|not a member|PARTICIPANT/i.test(e.description))) {
        console.warn('[chats] remove', (e as Error).message);
        continue;
      }
    }
    await prisma.chatMembership.update({ where: { chatId_userId: { chatId: cm.chatId, userId: cm.userId } }, data: { status: 'removed', removedAt: clock.now() } });
    removed++;
  }
  return { removed };
}

/** Привязка группы админом: поток или тематический чат; проверяем, что бот — админ с нужными правами */
export async function bindChat(chatRowId: string, target: { kind: 'flow'; flowId: string } | { kind: 'topic'; topic: string } | { kind: 'channel' }) {
  const chat = await prisma.telegramChat.findUnique({ where: { id: chatRowId } });
  if (!chat || !chat.telegramChatId) throw notFound('chat_not_found');
  const me = await tg<{ id: number }>('getMe', {});
  const member = await tg<{ status: string; can_invite_users?: boolean; can_restrict_members?: boolean }>('getChatMember', { chat_id: Number(chat.telegramChatId), user_id: me.id });
  const problems: string[] = [];
  if (member.status !== 'administrator') problems.push('бот не администратор группы');
  if (!member.can_invite_users) problems.push('нет права приглашать участников');
  // В канале нет отдельного права «ограничивать», удаление подписчиков доступно администратору с правом приглашать
  if (target.kind !== 'channel' && !member.can_restrict_members) problems.push('нет права ограничивать участников (нужно для удаления после окончания доступа)');
  if (problems.length) throw forbidden('bot_rights', `Выдайте боту права: ${problems.join('; ')}`);
  if (target.kind === 'topic' && !TOPIC_CHATS.some((t) => t.id === target.topic)) throw notFound('topic');
  // Старую привязку того же назначения снимаем
  await prisma.telegramChat.updateMany({
    where:
      target.kind === 'flow' ? { kind: 'flow', flowId: target.flowId, id: { not: chat.id } }
      : target.kind === 'topic' ? { kind: 'topic', topic: target.topic, id: { not: chat.id } }
      : { kind: 'channel', id: { not: chat.id } },
    data: { active: false, kind: 'pending', flowId: null, topic: null },
  });
  return prisma.telegramChat.update({
    where: { id: chat.id },
    data:
      target.kind === 'flow' ? { kind: 'flow', flowId: target.flowId, topic: null, active: true }
      : target.kind === 'topic' ? { kind: 'topic', topic: target.topic, flowId: null, active: true }
      : { kind: 'channel', topic: null, flowId: null, active: true },
  });
}

/**
 * Открыть тематический чат вручную (админка, 14.11): тема добавляется к доступным, бот сразу присылает ссылку-заявку.
 * Закрыть — только то, что открыто вручную; чаты по целям остаются.
 */
export async function setExtraTopic(userId: bigint, topic: string, open: boolean) {
  if (!TOPIC_CHATS.some((t) => t.id === topic)) throw notFound('topic_not_found');
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw notFound();
  const extraTopics = open ? [...new Set([...user.extraTopics, topic])] : user.extraTopics.filter((t) => t !== topic);
  await prisma.user.update({ where: { id: userId }, data: { extraTopics } });
  if (!open) return { extraTopics, sent: false };
  const chat = (await accessibleChats(userId)).find((c) => c.kind === 'topic' && c.topic === topic);
  if (!chat) throw forbidden('no_access', 'Чат не открылся: у участницы нет действующей подписки или этот тематический чат не привязан');
  const title = TOPIC_CHATS.find((t) => t.id === topic)!;
  if (config.TRIBUTE_VERIFIED_ACCESS) {
    const membership = await prisma.chatMembership.findUnique({ where: { chatId_userId: { chatId: chat.id, userId } }, select: { status: true } });
    if (membership?.status === 'joined') return { extraTopics, sent: false, joined: true };
    const sent = await tg('sendMessage', {
      chat_id: Number(userId),
      text: `Открыли тебе доступ к чату «${title.title}» ${title.emoji}\n\nЧтобы вступить, открой раздел «Моё сообщество» в приложении.`,
      reply_markup: { inline_keyboard: [[openAppButton('Открыть приложение')]] },
    }).then(() => true).catch(() => false);
    return { extraTopics, sent, joined: false };
  }
  const link = await inviteLinkFor(userId, chat.id).catch(() => null);
  let sent = false;
  if (link?.url) {
    await tg('sendMessage', {
      chat_id: Number(userId),
      text: `Открыли тебе доступ к чату «${title.title}» ${title.emoji}\n\nНажми кнопку ниже, чтобы вступить 👇🏼`,
      reply_markup: { inline_keyboard: [[{ text: `Вступить в чат «${title.title}»`, url: link.url }]] },
    }).then(() => (sent = true)).catch(() => undefined);
  }
  return { extraTopics, sent, joined: Boolean(link?.joined) };
}

/** Тематические чаты участницы для админки: по целям и открытые вручную */
export async function topicAccess(userId: bigint) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { extraTopics: true } });
  const fromGoals = [...new Set((await prisma.goal.findMany({ where: { membership: { userId, status: { not: 'revoked' } } }, select: { category: true } })).map((g) => g.category as string))];
  return TOPIC_CHATS.map((t) => ({ id: t.id, title: `${t.emoji} ${t.title}`, byGoal: fromGoals.includes(t.id), manual: Boolean(user?.extraTopics.includes(t.id)) }));
}

/**
 * Разово (14.11): одобрить уже висящие заявки тех, у кого есть доступ.
 * Список заявок боту недоступен — пробуем одобрить каждого с доступом во всех его чатах, где он ещё не состоит.
 */
export async function approvePendingRequests(kinds: string[] = ['flow', 'topic']) {
  if (config.TRIBUTE_VERIFIED_ACCESS) return { tried: 0, approved: 0 };
  const users = await prisma.user.findMany({
    where: { deletedAt: null, OR: [{ subscriptions: { some: { status: { in: [...LIVE_STATUSES] } } } }, { memberships: { some: { status: { not: 'revoked' } } } }] },
    select: { id: true },
  });
  let approved = 0;
  let tried = 0;
  for (const u of users) {
    const chats = await accessibleChats(u.id);
    for (const c of chats) {
      if (!c.telegramChatId || !kinds.includes(c.kind)) continue;
      const m = await prisma.chatMembership.findUnique({ where: { chatId_userId: { chatId: c.id, userId: u.id } } });
      if (m?.status === 'joined') continue;
      tried++;
      try {
        await tg('approveChatJoinRequest', { chat_id: Number(c.telegramChatId), user_id: Number(u.id) });
        approved++;
        await prisma.chatMembership.upsert({
          where: { chatId_userId: { chatId: c.id, userId: u.id } },
          create: { chatId: c.id, userId: u.id, status: 'joined', joinedAt: clock.now() },
          update: { status: 'joined', joinedAt: clock.now(), removedAt: null },
        });
        console.log(`[chats] висящая заявка ${u.id} в «${c.title}» одобрена`);
      } catch {
        /* заявки нет (HIDE_REQUESTER_MISSING) или уже в чате */
      }
      await new Promise((r) => setTimeout(r, 60));
    }
  }
  console.log(`[chats] разовое одобрение висящих заявок (${kinds.join(', ')}): проверено ${tried}, одобрено ${approved}`);
  return { tried, approved };
}
