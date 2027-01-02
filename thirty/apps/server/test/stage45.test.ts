import { beforeEach, describe, expect, it } from 'vitest';
import { api, clock, getApp, grantMembership, prisma, resetDb, upload } from './helpers';
import { setTelegramTransport, webhookSecret, TelegramError } from '../src/lib/telegram';
import { seedTemplates, sendTemplate } from '../src/modules/bot';
import { autoMatch, runBuddyQueue } from '../src/modules/buddy';
import { hashPassword } from '../src/auth/admin';
import { refreshFlowStatuses } from '../src/modules/flows';
import { runFlowChains } from '../src/jobs/chains';
import { removeExpiredMembers } from '../src/modules/chats';
import { setPaymentProvider } from '../src/payments';
import { MockProvider } from '../src/payments/mock';
import { computeLeaderboard } from '../src/modules/rating';

const NOV = '2026-11-01';
let calls: { method: string; body: Record<string, any> }[] = [];

beforeEach(async () => {
  await resetDb();
  await seedTemplates();
  setPaymentProvider(new MockProvider());
  calls = [];
  setTelegramTransport(async (method, body) => {
    calls.push({ method, body });
    if (method === 'createChatInviteLink') return { invite_link: `https://t.me/+inv${calls.length}` } as never;
    if (method === 'getMe') return { id: 999, username: 'thirty_test_bot' } as never;
    // группа -1006 стала супергруппой -1001006: Telegram отвечает ошибкой с новым номером
    if (Number(body.chat_id) === -1006) throw new TelegramError(method, 400, 'Bad Request: group chat was upgraded to a supergroup chat', undefined, -1001006);
    // участницы Tribute (990–999): в чате или нет
    if (method === 'getChatMember' && Number(body.user_id) >= 990 && Number(body.user_id) < 1000) return { status: inChat.has(Number(body.user_id)) ? 'member' : 'left' } as never;
    if (method === 'getChatMember') return { status: 'administrator', can_invite_users: true, can_restrict_members: true } as never;
    if (method === 'sendMessage' && body.chat_id === 666) throw Object.assign(new Error('blocked'), { code: 403, description: 'Forbidden: bot was blocked by the user' });
    return { message_id: 1 } as never;
  });
});

async function paidUser(id: number, flow = NOV, tariff = 'm1', interests: string[] = []) {
  const m = await grantMembership(id, flow, tariff, { interests });
  await prisma.user.update({ where: { id: BigInt(id) }, data: { allowsWrite: true } });
  const sub = await prisma.subscription.create({ data: { userId: BigInt(id), tariffId: tariff, status: 'prestart', renewalPrice: 999, paidFromFlow: new Date(`${flow}T00:00:00Z`), paidThroughFlow: new Date(`${flow}T00:00:00Z`) } });
  await prisma.flowMembership.update({ where: { id: m.id }, data: { subscriptionId: sub.id } });
  return m;
}

async function fixDaily(id: number) {
  const g = await api('POST', '/api/goals', id, { category: 'habits', title: 'Привычка', pointA: 'старт', pointB: 'финиш', confirmMethod: 'daily_reports', successCriterion: 'Каждый день' });
  const t = await api('POST', `/api/goals/${g.body.id}/tasks`, id, { title: 'Сделать', frequency: 'daily' });
  await api('POST', '/api/membership/fix', id);
  return { goalId: g.body.id as string, taskId: t.body.id as string };
}

const inChat = new Set<number>();

describe('бот', () => {
  it('/start отвечает кнопкой web_app и разрешает писать; webhook проверяет секрет', async () => {
    clock.set('2026-11-12T09:00:00Z');
    const app = await getApp();
    const upd = { message: { message_id: 1, chat: { id: 100, type: 'private' }, from: { id: 100, first_name: 'Аня' }, text: '/start ref_abc' } };
    expect((await app.inject({ method: 'POST', url: '/api/telegram/webhook', payload: upd })).statusCode).toBe(401);
    const ok = await app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: upd });
    expect(ok.statusCode).toBe(200);
    const msg = calls.find((c) => c.method === 'sendPhoto')!; // приветствие — картинка с подписью
    expect(msg.body.photo).toMatch(/\/img\/bot-welcome-v3\.jpg$/);
    expect(msg.body).toMatchObject({ parse_mode: 'HTML' });
    expect(msg.body.caption).toContain('<b>ОТКРЫВАЙ <a href="https://youtu.be/IqQb4Ld2dlc">ВИДЕО</a></b>');
    expect(msg.body.caption).toMatch(/<a href="https?:\/\/[^"]+\/docs\/pravila-kluba\.pdf">ЭТОТ ФАЙЛ<\/a>/);
    expect(msg.body.caption).not.toContain('СМОТРЕТЬ ВИДЕО');
    // как в прежнем боте: «как вступить» — следующее сообщение, вопрос — поддержка, частые вопросы — лендинг
    expect(msg.body.reply_markup.inline_keyboard.map((r: { text: string }[]) => r[0])).toEqual([
      { text: 'Ознакомился, как вступить? 🔥', callback_data: 'how_to_join' },
      { text: 'Отзывы', url: 'https://t.me/+L6ES0lLCupFjYjk6' },
      { text: 'Задать вопрос', url: 'https://t.me/barashkova_a' },
    ]);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: 100n } })).allowsWrite).toBe(true);
    // 14.11: правила — ссылкой в тексте, отдельным файлом не приходят
    await new Promise((r) => setTimeout(r, 1300));
    expect(calls.find((c) => c.method === 'sendDocument')).toBeUndefined();

    // «Ознакомился, как вступить?» → условия с картинкой и кнопкой оплаты (открывает тарифы)
    calls.length = 0;
    const cb = { callback_query: { id: 'q1', from: { id: 100 }, data: 'how_to_join', message: { chat: { id: 100 } } } };
    expect((await app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: cb })).statusCode).toBe(200);
    expect(calls.find((c) => c.method === 'answerCallbackQuery')).toBeTruthy();
    const how = calls.find((c) => c.method === 'sendPhoto')!;
    expect(how.body.photo).toMatch(/\/img\/bot-rules\.jpg$/);
    expect(how.body.caption).toContain('Чтобы вступить в сообщество');
    const kb = how.body.reply_markup.inline_keyboard.map((r: { text: string }[]) => r[0]);
    expect(kb[0].text).toBe('КУПИТЬ ВХОД 🔥');
    expect(kb[0].callback_data).toMatch(/^choose_tariff:[0-9a-f]{32}$/); // 12.11: выбор тарифа прямо в боте (14.11 — с меткой сообщения для аналитики)
    expect(kb).toHaveLength(3);
    expect(kb[1]).toEqual({ text: 'ОТЗЫВЫ', url: 'https://t.me/+L6ES0lLCupFjYjk6' });
    expect(kb[2]).toEqual({ text: 'Поддержка', url: 'https://t.me/barashkova_a' });
  });

  it('/bind в группе регистрирует группу для привязки в админке', async () => {
    const app = await getApp();
    const upd = { message: { message_id: 5, chat: { id: -100777, type: 'supergroup', title: '30 дней — Ноябрь' }, from: { id: 1, first_name: 'A' }, text: '/bind@Dney30_bot' } };
    await app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: upd });
    const chat = await prisma.telegramChat.findUniqueOrThrow({ where: { telegramChatId: -100777n } });
    expect(chat).toMatchObject({ kind: 'pending', title: '30 дней — Ноябрь', active: false });
    expect(calls.find((c) => c.method === 'sendMessage')!.body.text).toContain('Группа найдена');
  });

  it('рекламные шаблоны: выключены до утверждения, требуют согласия, лимиты и журнал', async () => {
    await prisma.user.create({ data: { id: 200n, firstName: 'A', allowsWrite: true } });
    expect(await sendTemplate(200n, 'nudge_tariffs_no_select', {}, 'k1')).toBe('skipped'); // выключен
    await prisma.botMessageTemplate.update({ where: { key: 'nudge_tariffs_no_select' }, data: { enabled: true } });
    expect(await sendTemplate(200n, 'nudge_tariffs_no_select', {}, 'k2')).toBe('skipped'); // нет opt-in
    await prisma.user.update({ where: { id: 200n }, data: { marketingOptIn: true } });
    expect(await sendTemplate(200n, 'nudge_tariffs_no_select', {}, 'k3')).toBe('sent');
    expect(await sendTemplate(200n, 'nudge_tariffs_no_select', {}, 'k3')).toBe('skipped'); // дедупликация
    expect(await sendTemplate(200n, 'nudge_tariffs_no_select', {}, 'k4')).toBe('skipped'); // лимит частоты
    const sent = calls.filter((c) => c.method === 'sendMessage');
    expect(sent).toHaveLength(1);
    expect(sent[0].body.text).not.toContain('/stop');
    const log = await prisma.botMessageLog.findFirstOrThrow({ where: { status: 'sent' } });
    // клик по кнопке → bot_message_click
    const short = log.id.replace(/-/g, '');
    const a = await getApp();
    const { auth } = await import('./helpers');
    await a.inject({ method: 'GET', url: '/api/me', headers: { ...auth(200), 'x-start-param': `m_${short}_tariffs` } });
    expect((await prisma.botMessageLog.findUniqueOrThrow({ where: { id: log.id } })).clickedAt).not.toBeNull();
    expect(await prisma.analyticsEvent.count({ where: { eventName: 'bot_message_click' } })).toBe(1);
  });

  it('403 от Telegram помечает пользователя и пишет bot_message_failed', async () => {
    await prisma.user.create({ data: { id: 666n, firstName: 'B', allowsWrite: true } });
    expect(await sendTemplate(666n, 'buddy_matched', {}, 'x')).toBe('failed');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: 666n } })).botBlocked).toBe(true);
    expect(await prisma.analyticsEvent.count({ where: { eventName: 'bot_message_failed' } })).toBe(1);
  });

});

describe('чаты (критерий №7)', () => {
  it('информационный канал: всем оплатившим; неоплатившим — заявка ждёт владелицу; заявки проверяет бот', async () => {
    clock.set('2026-10-21T09:00:00Z');
    await paidUser(11, NOV);
    await prisma.user.create({ data: { id: 12n, firstName: 'Гостья', allowsWrite: true } });
    const ch = await prisma.telegramChat.create({ data: { kind: 'channel', telegramChatId: -1007n, title: 'Канал 30 дней' } });
    expect((await api('GET', '/api/club', 11)).body).toMatchObject({ channel: { id: ch.id }, channelExists: true });
    expect((await api('GET', '/api/club', 12)).body).toMatchObject({ channel: null, channelExists: true });
    expect((await api('POST', `/api/chats/${ch.id}/invite`, 11)).status).toBe(200);
    expect((await api('POST', `/api/chats/${ch.id}/invite`, 12)).status).toBe(403);
    const app = await getApp();
    const join = (user: number) => app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: { chat_join_request: { chat: { id: -1007 }, from: { id: user }, invite_link: { invite_link: 'https://t.me/+ours', creator: { id: 123456, is_bot: true } } } } });
    calls = [];
    await join(11);
    await join(12);
    expect(calls.filter((c) => c.method === 'approveChatJoinRequest').map((c) => c.body.user_id)).toEqual([11]);
    // 14.11: в канале материалов без доступа не отклоняем — заявка висит, владелица решит сама
    expect(calls.filter((c) => c.method === 'declineChatJoinRequest')).toEqual([]);
    // заявка по чужой ссылке без доступа — не одобряем и не отклоняем (решит владелица)
    calls = [];
    const other = (user: number) => app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: { chat_join_request: { chat: { id: -1007 }, from: { id: user }, invite_link: { invite_link: 'https://t.me/+tribute', creator: { id: 999, is_bot: true } } } } });
    await other(12);
    expect(calls.filter((c) => /ChatJoinRequest/.test(c.method))).toEqual([]);
    // 14.11: с оплаченным доступом — одобряем по любой ссылке
    await other(11);
    expect(calls.filter((c) => c.method === 'approveChatJoinRequest').map((c) => c.body.user_id)).toEqual([11]);
  });

  it('чат потока — только его участникам; тематические — только по категориям целей; вступление через проверку заявки', async () => {
    clock.set('2026-10-21T09:00:00Z');
    await paidUser(1, NOV);
    await paidUser(2, '2026-12-01');
    const nov = await prisma.flow.findFirstOrThrow({ where: { startsOn: new Date(`${NOV}T00:00:00Z`) } });
    const flowChat = await prisma.telegramChat.create({ data: { kind: 'flow', flowId: nov.id, telegramChatId: -1001n, title: 'Ноябрь' } });
    const topic = await prisma.telegramChat.create({ data: { kind: 'topic', topic: 'money', telegramChatId: -1002n, title: 'Деньги' } });

    expect((await api('POST', `/api/chats/${flowChat.id}/invite`, 1)).status).toBe(200);
    // к декабрю чат ещё не привязан — общий чат открыт сразу после оплаты (последний привязанный)
    expect((await api('POST', `/api/chats/${flowChat.id}/invite`, 2)).status).toBe(200);
    // свой чат привязан — чужой потока больше недоступен
    const dec = await prisma.flow.findFirstOrThrow({ where: { startsOn: new Date('2026-12-01T00:00:00Z') } });
    await prisma.telegramChat.create({ data: { kind: 'flow', flowId: dec.id, telegramChatId: -1009n, title: 'Декабрь' } });
    expect((await api('POST', `/api/chats/${flowChat.id}/invite`, 2)).status).toBe(403);
    // тематический чат «Деньги» — только если среди целей есть «Деньги»
    const english = await prisma.telegramChat.create({ data: { kind: 'topic', topic: 'english', telegramChatId: -1003n, title: 'Английский' } });
    expect((await api('POST', `/api/chats/${topic.id}/invite`, 2)).status).toBe(403);
    await api('POST', '/api/goals', 2, { category: 'money', title: 'Накопить 50 000', pointA: '0', pointB: '50 000', confirmMethod: 'screenshot' });
    expect((await api('POST', `/api/chats/${topic.id}/invite`, 2)).status).toBe(200);
    expect((await api('POST', `/api/chats/${english.id}/invite`, 2)).status).toBe(403);
    const club = await api('GET', '/api/club', 2);
    expect(club.body.topicChats.filter((t: { available: boolean }) => t.available).map((t: { topic: string }) => t.topic)).toEqual(['money']);
    const link = calls.find((c) => c.method === 'createChatInviteLink')!;
    expect(link.body).toMatchObject({ chat_id: -1001, creates_join_request: true });
    // 14.11: ошиблась с категорией — админка открывает «Английский» вручную, бот сразу присылает ссылку
    const { setExtraTopic, topicAccess } = await import('../src/modules/chats');
    expect(await setExtraTopic(2n, 'english', true)).toMatchObject({ extraTopics: ['english'], sent: true });
    expect(calls.at(-1)!.body.text).toContain('Открыли тебе доступ к чату «Английский»');
    expect((await api('POST', `/api/chats/${english.id}/invite`, 2)).status).toBe(200);
    expect((await topicAccess(2n)).filter((t) => t.byGoal || t.manual).map((t) => [t.id, t.byGoal, t.manual])).toEqual([['money', true, false], ['english', false, true]]);
    await setExtraTopic(2n, 'english', false);
    expect((await api('POST', `/api/chats/${english.id}/invite`, 2)).status).toBe(403);

    const app = await getApp();
    const join = (chat: number, user: number) =>
      app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: { chat_join_request: { chat: { id: chat }, from: { id: user }, invite_link: { invite_link: 'https://t.me/+ours', creator: { id: 123456, is_bot: true } } } } });
    await join(-1001, 1);
    await join(-1001, 2); // переслали ссылку участнику другого потока
    expect(calls.filter((c) => c.method === 'approveChatJoinRequest').map((c) => c.body.user_id)).toEqual([1]);
    expect(calls.filter((c) => c.method === 'declineChatJoinRequest').map((c) => c.body.user_id)).toEqual([2]);

    // окончание прав → удаление из группы (ban + unban)
    await prisma.subscription.updateMany({ where: { userId: 1n }, data: { status: 'expired' } });
    await prisma.flowMembership.updateMany({ where: { userId: 1n }, data: { status: 'revoked' } });
    expect((await removeExpiredMembers()).removed).toBe(1);
    expect(calls.filter((c) => c.method === 'banChatMember')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'unbanChatMember')).toHaveLength(1);
  });
});

it('разовая сверка удаляет из общего чата только бывших платных участников без доступа', async () => {
  clock.set('2026-12-28T10:00:00Z');
  const { auditClubChatAccess, cleanUpExpiredClubMembers } = await import('../src/jobs/clubChatCleanup');
  const door = await prisma.telegramChat.create({ data: { kind: 'flow', title: '30 дней ЧАТ', telegramChatId: -10044n } });
  const topic = await prisma.telegramChat.create({ data: { kind: 'topic', topic: 'blog', title: 'Блог', telegramChatId: -10045n } });
  for (const [id, status, flow] of [[8120, 'expired', NOV], [8121, 'past_due', '2026-12-01'], [8122, 'expired', NOV], [8123, 'expired', NOV]] as const) {
    await prisma.user.create({ data: { id, firstName: 'Тест' } });
    const month = new Date(flow);
    const sub = await prisma.subscription.create({ data: { userId: id, tariffId: 'm1', status, renewalPrice: 999, paidFromFlow: month, paidThroughFlow: month } });
    await prisma.payment.create({ data: { userId: id, subscriptionId: sub.id, kind: 'initial', amount: 999, status: 'paid', paidAt: month, idempotencyKey: `club-cleanup-${id}` } });
    await prisma.chatMembership.create({ data: { userId: id, chatId: door.id, status: 'joined' } });
  }
  await prisma.payment.create({ data: { userId: 8122, kind: 'renewal', status: 'disputed', amount: 999, idempotencyKey: 'club-cleanup-disputed' } });
  await prisma.chatMembership.create({ data: { userId: 8120, chatId: topic.id, status: 'joined' } });
  const removed = new Set<number>();
  setTelegramTransport(async (method, body) => {
    calls.push({ method, body });
    if (method === 'getChat') return { type: 'supergroup', title: '30 дней ЧАТ' } as never;
    if (method === 'getChatMemberCount') return 10 as never;
    if (method === 'getMe') return { id: 999 } as never;
    if (method === 'unbanChatMember') { removed.add(Number(body.user_id)); return true as never; }
    if (Number(body.user_id) === 999 || Number(body.user_id) === 8123) return { status: 'administrator', can_restrict_members: true } as never;
    return { status: removed.has(Number(body.user_id)) ? 'left' : 'member' } as never;
  });
  const summary = { candidates: 2, removed: 1, alreadyAbsent: 0, protected: 1, failed: 0 };
  expect(await cleanUpExpiredClubMembers()).toEqual(summary);
  expect(await cleanUpExpiredClubMembers()).toEqual(summary);
  expect(calls.filter((c) => c.method === 'unbanChatMember')).toEqual([{ method: 'unbanChatMember', body: { chat_id: -10044, user_id: 8120, only_if_banned: false } }]);
  expect(await prisma.chatMembership.findUnique({ where: { chatId_userId: { chatId: topic.id, userId: 8120n } } })).toMatchObject({ status: 'joined' });

  await prisma.chatMembership.create({ data: { userId: 8124, chatId: door.id, status: 'joined' } });
  const audit = await auditClubChatAccess();
  expect(audit).toEqual({ total: 10, checkedAccounts: 5, matchedInChat: 4, adminsOrObservers: 1, currentSubscription: 1, paymentNeedsReview: 1, oldAppAccess: 0, noAccess: 1, checkErrors: 0 });
  expect(calls.filter((c) => c.method === 'unbanChatMember')).toHaveLength(1);
});

it('блокирует неоплаченный доступ во всех чатах и открывает приглашение после оплаты', async () => {
  clock.set('2026-12-28T10:00:00Z');
  const { enforceClubBilling } = await import('../src/jobs/clubBillingEnforcement');
  const { inviteLinkFor } = await import('../src/modules/chats');
  const base = await grantMembership(8130, NOV, 'm1');
  const month = new Date(NOV);
  const old = await prisma.subscription.create({ data: { userId: 8130, tariffId: 'm1', status: 'expired', renewalPrice: 999, paidFromFlow: month, paidThroughFlow: month } });
  await prisma.flowMembership.update({ where: { id: base.id }, data: { subscriptionId: old.id, startsOn: null, status: 'reserved' } });
  await prisma.user.create({ data: { id: 8132, firstName: 'Старая ссылка' } });
  await prisma.subscription.create({ data: { userId: 8132, tariffId: 'm1', status: 'expired', renewalPrice: 999, paidFromFlow: month, paidThroughFlow: month } });
  const current = await paidUser(8131, '2026-12-01');
  const chat = await prisma.telegramChat.create({ data: { kind: 'flow', flowId: current.flowId, title: 'Клуб', telegramChatId: -10051n } });
  const channel = await prisma.telegramChat.create({ data: { kind: 'channel', title: 'Материалы', telegramChatId: -10052n } });
  await prisma.chatMembership.createMany({ data: [
    { userId: 8130, chatId: chat.id, status: 'joined' }, { userId: 8130, chatId: channel.id, status: 'joined' },
    { userId: 8131, chatId: chat.id, status: 'joined' },
  ] });
  const bans = new Set<string>();
  setTelegramTransport(async (method, body) => {
    calls.push({ method, body });
    const target = `${body.chat_id}:${body.user_id}`;
    if (method === 'banChatMember') { bans.add(target); return true as never; }
    if (method === 'unbanChatMember') { bans.delete(target); return true as never; }
    if (method === 'createChatInviteLink') return { invite_link: 'https://t.me/+new_access' } as never;
    return { status: bans.has(target) ? 'kicked' : target === '-10052:8132' ? 'left' : 'member' } as never;
  });
  expect(await enforceClubBilling()).toMatchObject({ accountsChecked: 3, accountsBlocked: 2 });
  expect(calls.filter((c) => c.method === 'banChatMember').map((c) => Number(c.body.user_id)).sort()).toEqual([8130, 8130, 8132]);
  calls = [];
  expect(await enforceClubBilling()).toMatchObject({ accountsChecked: 3, accountsBlocked: 0 });
  expect(calls.filter((c) => c.method === 'getChatMember')).toHaveLength(0);
  expect((await api('GET', '/api/me', 8130)).body.membership).toBeNull();
  expect((await api('GET', '/api/me', 8131)).body.membership).not.toBeNull();
  await paidUser(8130, '2026-12-01');
  expect(await inviteLinkFor(8130n, channel.id, { fromApp: true })).toMatchObject({ url: 'https://t.me/+new_access' });
  expect(calls.find((c) => c.method === 'unbanChatMember')?.body).toMatchObject({ chat_id: -10052, user_id: 8130, only_if_banned: true });
});

it('ручной доступ к чатам выдаёт персональные приглашения без создания подписки', async () => {
  clock.set('2027-01-02T18:00:00Z');
  const { config } = await import('../src/config');
  const { sendInitialRequestedClubChatGrant, recoverInitiallyRequestedClubChatGrant } = await import('../src/modules/clubChatGrant');
  const { accessibleChats, onJoinRequest } = await import('../src/modules/chats');
  const { enforceClubBilling } = await import('../src/jobs/clubBillingEnforcement');
  await prisma.user.create({ data: { id: 8140, firstName: 'Роза', username: 'rozakhalilova' } });
  await prisma.user.create({ data: { id: 8141, firstName: 'Другой участник' } });
  for (const [kind, title, id] of [['flow', 'Общий', -10060], ['channel', 'Канал', -10061], ['topic', 'Блог', -10062], ['pending', 'Чужой чат', -10063]] as const) {
    await prisma.telegramChat.create({ data: { kind, title, telegramChatId: id } });
  }
  setTelegramTransport(async (method, body) => {
    calls.push({ method, body });
    if (method === 'getChat') return { username: 'rozakhalilova' } as never;
    if (method === 'getChatMember') return { status: 'left' } as never;
    if (method === 'createChatInviteLink') return { invite_link: `https://t.me/+grant${Math.abs(Number(body.chat_id))}` } as never;
    return true as never;
  });
  const strict = config.TRIBUTE_VERIFIED_ACCESS;
  const token = config.BOT_TOKEN;
  Object.assign(config, { TRIBUTE_VERIFIED_ACCESS: true, BOT_TOKEN: '999:test-token' });
  try {
    expect(await sendInitialRequestedClubChatGrant()).toEqual({ granted: 3, joined: 0, invitations: 3, failed: 0, delivered: true });
    expect(await sendInitialRequestedClubChatGrant()).toBeNull();
    expect(await prisma.subscription.count()).toBe(0);
    expect((await accessibleChats(8140n)).map((chat) => chat.title).sort()).toEqual(['Блог', 'Канал', 'Общий']);
    const invitation = { invite_link: 'https://t.me/+grant10061', creator: { id: 999 } };
    await onJoinRequest(-10061, 8141, invitation);
    await onJoinRequest(-10061, 8140, invitation);
    expect(calls.filter(({ method }) => method === 'approveChatJoinRequest').map(({ body }) => body.user_id)).toEqual([8140]);
    expect(await enforceClubBilling()).toMatchObject({ accountsBlocked: 0 });
    expect(calls.filter(({ method }) => method === 'banChatMember')).toHaveLength(0);

    let channelJoined = false;
    setTelegramTransport(async (method, body) => {
      calls.push({ method, body });
      if (method === 'getChatMember') return { status: body.chat_id === -10060 || (body.chat_id === -10061 && channelJoined) ? 'member' : 'left' } as never;
      if (method === 'approveChatJoinRequest') {
        if (body.chat_id === -10062) throw new TelegramError(method, 400, 'Bad Request: HIDE_REQUESTER_MISSING');
        channelJoined = true;
      }
      if (method === 'createChatInviteLink') return { invite_link: 'https://t.me/+new-grant' } as never;
      return true as never;
    });
    expect(await recoverInitiallyRequestedClubChatGrant()).toMatchObject({
      joined: 2, invitations: 1, delivered: true, failed: 0,
      statuses: expect.arrayContaining([{ chat: 'Канал', status: 'approved' }, { chat: 'Блог', status: 'new_invite' }]),
    });
    expect(calls.filter(({ method }) => method === 'sendMessage').at(-1)?.body.reply_markup).toEqual({ inline_keyboard: [[{ text: 'Блог', url: 'https://t.me/+new-grant' }]] });
    expect(await recoverInitiallyRequestedClubChatGrant()).toBeNull();
    expect(await prisma.subscription.count()).toBe(0);

    let attempts = 0;
    setTelegramTransport(async (method) => {
      if (method === 'approveChatJoinRequest' && ++attempts === 1) throw new TypeError('fetch failed');
      return true as never;
    });
    const app = await getApp();
    const join = () => app.inject({
      method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret },
      payload: { chat_join_request: { chat: { id: -10062 }, from: { id: 8140 }, invite_link: { invite_link: 'https://t.me/+new-grant', creator: { id: 999 } } } },
    });
    expect((await join()).statusCode).toBe(503);
    expect((await join()).statusCode).toBe(200);
    expect(attempts).toBe(2);
  } finally {
    Object.assign(config, { TRIBUTE_VERIFIED_ACCESS: strict, BOT_TOKEN: token });
  }
});

describe('бадди (критерий №8)', () => {
  it('админ может найти, вручную объединить и распустить пару без автоподбора', async () => {
    clock.set('2026-11-12T09:00:00Z');
    const first = await paidUser(880);
    const second = await paidUser(881, '2026-12-01');
    const third = await paidUser(882);
    await prisma.user.update({ where: { id: 880n }, data: { displayName: 'Анна Тестовая', username: 'test_buddy_a' } });
    const password = 'local-test-password';
    await prisma.adminUser.create({ data: { login: 'buddy-admin-test', role: 'owner', passwordHash: await hashPassword(password) } });
    const app = await getApp();
    const login = await app.inject({ method: 'POST', url: '/admin-api/auth/login', payload: { login: 'buddy-admin-test', password } });
    expect(login.statusCode).toBe(200);
    const cookies = Object.fromEntries(login.cookies.map((cookie) => [cookie.name, cookie.value]));
    const admin = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => app.inject({
      method, url, cookies, headers: { 'x-csrf-token': login.json().csrf }, payload,
    });

    const candidate = '/admin-api/buddy/candidates?q=%40TEST_BUDDY_A';
    expect((await admin('GET', candidate)).json()).toEqual([{ id: '880', name: 'Анна Тестовая', username: 'test_buddy_a', paired: false }]);
    expect((await admin('POST', '/admin-api/buddy', { a: '880', b: '880' })).statusCode).toBe(400);
    const result = await admin('POST', '/admin-api/buddy', { a: '880', b: '881' });
    expect(result.statusCode).toBe(200);
    const { id } = result.json();
    expect((await admin('GET', candidate)).json()[0].paired).toBe(true);
    expect((await admin('GET', `/admin-api/buddy?flowId=${second.flowId}&q=%40test_buddy_a`)).json().pairs)
      .toMatchObject([{ id, source: 'admin', participantA: { username: 'test_buddy_a' } }]);
    expect((await admin('POST', '/admin-api/buddy', { a: '880', b: '882' })).statusCode).toBe(409);
    expect(await prisma.buddyAssignment.findMany({ where: { pairId: id }, orderBy: { userId: 'asc' } }))
      .toMatchObject([{ userId: 880n, flowId: first.flowId }, { userId: 881n, flowId: second.flowId }]);

    await prisma.flowMembership.updateMany({
      where: { id: { in: [first.id, second.id, third.id] } },
      data: { buddyMode: 'auto', buddyQueuedAt: clock.now() },
    });
    const dissolve = () => admin('POST', `/admin-api/buddy/${id}/dissolve`, { reason: 'Ручной подбор', rematch: false });
    expect((await dissolve()).statusCode).toBe(200);
    await runBuddyQueue();
    expect(await prisma.buddyPair.findUnique({ where: { id } })).toMatchObject({ status: 'dissolved', dissolvedAt: clock.now() });
    expect(await prisma.buddyAssignment.count()).toBe(0);
    expect(await prisma.flowMembership.findMany({ where: { id: { in: [first.id, second.id] } } }))
      .toMatchObject([{ buddyMode: 'self', buddyQueuedAt: null }, { buddyMode: 'self', buddyQueuedAt: null }]);

    const next = await admin('POST', '/admin-api/buddy', { a: '880', b: '882' });
    expect(next.statusCode).toBe(200);
    expect((await dissolve()).statusCode).toBe(200);
    expect(await prisma.buddyAssignment.count({ where: { pairId: next.json().id } })).toBe(2);
  });

  it('пара по приглашению не перераспределяется, автоподбор идемпотентен, одному — один бадди', async () => {
    clock.set('2026-10-21T09:00:00Z');
    for (const [id, interests] of [[1, ['money']], [2, ['money']], [3, ['english']], [4, ['english']], [5, ['money']]] as const) await paidUser(id, NOV, 'm1', [...interests]);
    const inv = await api('POST', '/api/buddy/invite', 1);
    expect(inv.body.startParam).toMatch(/^bd_/);
    expect((await api('POST', '/api/buddy/accept', 3, { token: inv.body.token })).status).toBe(200);
    expect((await api('POST', '/api/buddy/accept', 4, { token: inv.body.token })).status).toBe(404);

    const flow = await prisma.flow.findFirstOrThrow();
    const r1 = await autoMatch(flow.id);
    expect(r1).toEqual({ created: 1, waiting: 1 });
    expect(await autoMatch(flow.id)).toEqual({ created: 0, waiting: 1 });
    const pairs = await prisma.buddyPair.findMany({ where: { status: 'active' } });
    expect(pairs).toHaveLength(2);
    expect(pairs.find((p) => p.source === 'invite')).toMatchObject({ userA: 1n, userB: 3n });
    expect(pairs.find((p) => p.source === 'auto')).toMatchObject({ matchReason: 'interests' });
    const card = await api('GET', '/api/buddy', 1);
    expect(card.body).toMatchObject({ state: 'paired', buddy: { id: '3' } });
    expect((await api('GET', '/api/buddy', 4)).body.state).toBe('waiting');

    // замена: по согласию нужны оба, затем пул и переподбор с ожидающим
    expect((await api('POST', '/api/buddy/replace', 1, { reason: 'mutual' })).body.state).toBe('waiting_partner');
    const res = await api('POST', '/api/buddy/replace', 3, { reason: 'mutual' });
    expect(['rematched', 'waiting_pool']).toContain(res.body.state);
    // бывшие в очереди автоподбора, вместе их не ставим; 4 выбирает автоподбор — получает пару сразу
    expect((await prisma.flowMembership.findFirstOrThrow({ where: { userId: 1n } })).buddyMode).toBe('auto');
    expect((await api('POST', '/api/buddy/mode', 4, { mode: 'auto' })).body.state).toBe('paired');
    expect(await prisma.buddyAssignment.count({ where: { userId: { in: [1n, 3n, 4n] } } })).toBe(2);
    // по отсутствию связи — не раньше 5 дней
    expect((await api('POST', '/api/buddy/replace', 2, { reason: 'no_contact_5d' })).status).toBe(403);
  });
});

describe('лента, участники, рейтинг', () => {
  it('отчёт виден в ленте, реакции и комментарии работают; анкеты всех участников видны всем', async () => {
    clock.set('2026-10-21T09:00:00Z');
    await paidUser(10, NOV);
    await paidUser(11, NOV);
    await prisma.user.update({ where: { id: 11n }, data: { visibility: 'hidden', city: 'Казань' } });
    await prisma.user.update({ where: { id: 10n }, data: { city: 'Москва' } });
    const { taskId } = await fixDaily(10);
    await fixDaily(11);
    clock.set('2026-11-01T09:00:00Z');
    await refreshFlowStatuses();
    await api('POST', '/api/reports', 10, { items: [{ taskId, done: true }], mediaIds: [(await upload(10)).body.id], publicAck: true, text: 'День 1!' });
    const f = await api('GET', '/api/feed', 11);
    expect(f.body.items).toHaveLength(1);
    expect(f.body.items[0]).toMatchObject({ text: 'День 1!', user: { id: '10' } });
    const rid = f.body.items[0].id;
    expect((await api('POST', `/api/reports/${rid}/react`, 11, { emoji: '🔥' })).body.active).toBe(true);
    expect((await api('POST', `/api/reports/${rid}/comments`, 11, { text: 'Так держать' })).status).toBe(200);
    const d = await api('GET', `/api/reports/${rid}`, 10);
    expect(d.body.report.reactions).toEqual([{ emoji: '🔥', count: 1 }]);
    expect(d.body.comments).toHaveLength(1);

    const all = await api('GET', '/api/participants', 10);
    expect(all.body.items.map((x: { id: string }) => x.id)).toEqual(['10', '11']);
    expect((await api('GET', '/api/participants/11', 10)).body.hidden).toBeUndefined();
    const byFlow = await api('GET', `/api/participants?flowStart=${NOV}&city=москва`, 11);
    expect(byFlow.body.items.map((x: { id: string }) => x.id)).toEqual(['10']);
    expect((await api('GET', '/api/participants?flowStart=2026-12-01', 11)).body.items).toHaveLength(0);

    // недельный рейтинг: в топе — после 7 дней участия, свой результат виден сразу
    const lb = await api('GET', '/api/leaderboard', 10);
    expect(lb.body.rows).toHaveLength(0);
    expect(lb.body.me).toMatchObject({ eligible: false, daysLeft: 7, done: 1 });
    clock.set('2026-11-08T09:00:00Z');
    const lb2 = await api('GET', '/api/leaderboard', 10);
    expect(lb2.body.week).toMatchObject({ from: '2026-11-02', to: '2026-11-08' });
    expect(lb2.body.rows).toHaveLength(2);
    expect(lb2.body.rows.find((r: { userId: string }) => r.userId === '11').name).not.toBe('Участник');
    expect(lb2.body.me.eligible).toBe(true);
    // история: прошлая неделя доступна
    expect((await api('GET', '/api/leaderboard?week=2026-10-26', 10)).body.week).toMatchObject({ from: '2026-10-26', to: '2026-11-01' });
  });
});

describe('общий чат отчётов', () => {
  it('сообщения и ответы видны только участникам потока; скрытое модератором не показывается', async () => {
    clock.set('2026-10-21T10:00:00Z');
    await grantMembership(50, '2026-11-01', 'm1');
    await grantMembership(51, '2026-11-01', 'm1');
    await prisma.user.create({ data: { id: 52n, firstName: 'Чужой' } });
    const { taskId } = await fixDaily(50);
    await fixDaily(51);
    clock.set('2026-11-01T09:00:00Z');
    await refreshFlowStatuses();
    await api('POST', '/api/reports', 50, { items: [{ taskId, done: true }], mediaIds: [(await upload(50)).body.id], publicAck: true, text: 'Сделала!' });
    const first = (await api('GET', '/api/feed/chat', 51)).body.messages[0];
    expect(first).toMatchObject({ text: 'Сделала!', mine: false, user: { id: '50' } });
    clock.set('2026-11-01T09:05:00Z');
    const reply = await api('POST', '/api/feed/chat', 51, { text: 'Умница!', replyToId: first.id });
    expect(reply.body).toMatchObject({ text: 'Умница!', replyTo: { id: first.id, text: 'Сделала!' } });
    const newer = await api('GET', `/api/feed/chat?after=${first.id}`, 50);
    expect(newer.body.messages.map((m: { text: string }) => m.text)).toEqual(['Умница!']);
    expect((await api('GET', '/api/feed/chat', 52)).status).toBe(403);
    expect((await api('POST', '/api/feed/chat', 52, { text: 'спам' })).status).toBe(403);
    await prisma.feedMessage.update({ where: { id: reply.body.id }, data: { hidden: true } });
    const after = (await api('GET', '/api/feed/chat', 50)).body.messages;
    expect(after[1]).toMatchObject({ hidden: true, text: null });
  });
});

describe('уведомления и текущий результат', () => {
  it('отчёт бадди и ответ в чате создают уведомления; прочтение гасит точку; «текущий результат» считает прогресс', async () => {
    clock.set('2026-10-21T10:00:00Z');
    await grantMembership(60, '2026-11-01', 'm1');
    await grantMembership(61, '2026-11-01', 'm1');
    await prisma.user.update({ where: { id: 61n }, data: { allowsWrite: true } });
    const g = await api('POST', '/api/goals', 60, { category: 'weightloss', title: 'Минус 3 кг', pointA: '60 кг', pointB: '57 кг', confirmMethod: 'photo_video' });
    const t = await api('POST', `/api/goals/${g.body.id}/tasks`, 60, { title: 'Шаги', frequency: 'daily' });
    await api('POST', '/api/membership/fix', 60);
    await fixDaily(61);
    const flow = await prisma.flow.findFirstOrThrow({ where: { startsOn: new Date('2026-11-01T00:00:00Z') } });
    const pair = await prisma.buddyPair.create({ data: { flowId: flow.id, userA: 60n, userB: 61n, source: 'admin' } });
    await prisma.buddyAssignment.createMany({ data: [{ flowId: flow.id, userId: 60n, pairId: pair.id }, { flowId: flow.id, userId: 61n, pairId: pair.id }] });
    clock.set('2026-11-01T09:00:00Z');
    await refreshFlowStatuses();
    expect((await api('GET', '/api/notifications/unread', 61)).body.unread).toBe(0);
    const rep = await api('POST', '/api/reports', 60, { items: [{ taskId: t.body.id, done: true }], progress: [{ goalId: g.body.id, value: 58.5 }], mediaIds: [(await upload(60)).body.id], publicAck: true });
    expect(rep.status).toBe(200);
    const n61 = await api('GET', '/api/notifications', 61);
    expect(n61.body.unread).toBe(1);
    expect(n61.body.items[0]).toMatchObject({ kind: 'buddy_report', title: 'Твой бадди прислал отчёт!', link: '/buddy?tab=reports', read: false });
    // 15.11: и сообщение в бот с кнопкой «Посмотреть отчёт» → отчёты пары
    const botMsg = calls.find((c) => c.method === 'sendMessage' && Number(c.body.chat_id) === 61 && String(c.body.text).includes('прислал отчёт'))!;
    expect(String(botMsg.body.text)).toContain('Загляни, чтобы проверить и поддержать!');
    expect(botMsg.body.reply_markup.inline_keyboard[0][0].web_app.url).toMatch(/startapp=m_[0-9a-f]{32}_buddy_reports/);
    // отчёты пары: только эти двое
    const pairReports = await api('GET', '/api/buddy/reports', 61);
    expect(pairReports.body.buddy).toMatchObject({ id: '60' });
    expect(pairReports.body.messages.map((m: { user: { id: string }; mine: boolean }) => [m.user.id, m.mine])).toEqual([['60', false]]);
    const home = await api('GET', '/api/home', 60);
    expect(home.body.goals[0]).toMatchObject({ numeric: true, unit: 'кг', current: 58.5, progress: 50 });

    clock.set('2026-11-01T09:10:00Z');
    const reply = await api('POST', '/api/feed/chat', 61, { text: 'Так держать!', replyToId: rep.body.messageId });
    const n60 = await api('GET', '/api/notifications', 60);
    expect(n60.body.items[0]).toMatchObject({ kind: 'chat_reply', title: 'Тебе ответили в чате', link: `/feed?msg=${reply.body.id}` });
    // на свой собственный ответ уведомление не приходит
    await api('POST', '/api/feed/chat', 60, { text: 'Спасибо!', replyToId: reply.body.id });
    expect((await api('GET', '/api/notifications/unread', 60)).body.unread).toBe(1);
    expect((await api('GET', '/api/notifications/unread', 61)).body.unread).toBe(2);
    const read = await api('POST', `/api/notifications/${n60.body.items[0].id}/read`, 60);
    expect(read.body.unread).toBe(0);
    expect((await api('POST', `/api/notifications/${n60.body.items[0].id}/read`, 61)).status).toBe(404);

    // «Пора сдать отчёт!» — за 3 часа до конца дня тем, кто ещё не сдал (один раз в день)
    clock.set('2026-11-02T19:00:00Z'); // 22:00 МСК
    await runFlowChains(clock.now(), async () => undefined);
    await runFlowChains(clock.now(), async () => undefined);
    const due = await prisma.notification.findMany({ where: { kind: 'report_due' } });
    expect(due.map((d) => d.userId).sort()).toEqual([60n, 61n]);
    expect(due[0]).toMatchObject({ title: 'Пора сдать отчёт!', link: '/?report=1' });
  });
});

describe('финал, отзывы, карточки', () => {
  it('карточки 7/14/21/28 с реальными цифрами и QR; отзыв не влияет на рейтинг (№12, №13)', async () => {
    clock.set('2026-10-21T09:00:00Z');
    await paidUser(20, NOV);
    await prisma.user.update({ where: { id: 20n }, data: { allowsWrite: true } });
    const { taskId, goalId } = await fixDaily(20);
    for (let d = 1; d <= 7; d++) {
      if (d === 3) continue;
      clock.set(`2026-11-0${d}T09:00:00Z`);
      await refreshFlowStatuses();
      await api('POST', '/api/reports', 20, { items: [{ taskId, done: true }], mediaIds: [(await upload(20)).body.id], publicAck: true });
    }
    clock.set('2026-11-06T09:00:00Z');
    expect((await api('POST', '/api/cards/1', 20)).status).toBe(403); // ещё рано
    clock.set('2026-11-07T10:00:00Z'); // 13:00 МСК, 7-й день
    const card = await api('POST', '/api/cards/1', 20);
    expect(card.status).toBe(200);
    expect(card.body.stats).toMatchObject({ week: 1, successfulDays: 6, previous: 0, delta: 6 });
    expect(card.body.link).toMatch(/startapp=ref_/);
    const app = await getApp();
    const png = await app.inject({ method: 'GET', url: card.body.imageUrl.replace('https://thirty.example', '') });
    expect(png.statusCode).toBe(200);
    expect(png.headers['content-type']).toBe('image/png');
    expect(png.rawPayload.subarray(1, 4).toString()).toBe('PNG');
    expect((await app.inject({ method: 'GET', url: `/api/cards/img/${card.body.id}.png?s=bad` })).statusCode).toBe(403);

    // 14.11: неделя ещё идёт — итогов нет; карточка от бота — на 8-й день, когда неделя закончилась, один раз
    expect((await api('GET', '/api/week-result/latest', 20)).status).toBe(404);
    await runFlowChains();
    expect(calls.filter((c) => c.method === 'sendMessage' && /Неделя 1/.test(c.body.text))).toHaveLength(0);
    clock.set('2026-11-08T10:00:00Z');
    await runFlowChains();
    await runFlowChains();
    expect(calls.filter((c) => c.method === 'sendMessage' && /Неделя 1/.test(c.body.text))).toHaveLength(1);
    // окно «Твой прогресс» на главной — один раз; цифры за неделю; карточка для сторис из конструктора
    expect((await api('GET', '/api/home', 20)).body.prompts.weekResult).toBe(1);
    const wr = await api('GET', '/api/week-result/latest', 20);
    expect(wr.body).toMatchObject({ week: 1, of: 4, weeks: [1], percent: 86, done: 6, total: 7, activeDays: 6, label: 'ТВОЯ ПОБЕДА' });
    await api('POST', '/api/week-result/1/seen', 20, {});
    expect((await api('GET', '/api/home', 20)).body.prompts.weekResult).toBeNull();
    const wc = await api('POST', '/api/week-card', 20, { week: 1, showRank: true, name: 'Аня' });
    expect(wc.body.card.rows).toEqual(['86% выполнения за неделю', '6 из 7 задач выполнено', '6 из 7 дней с отчётами']);
    const wpng = await app.inject({ method: 'GET', url: wc.body.imageUrl.replace('https://thirty.example', '') });
    expect(wpng.headers['content-type']).toBe('image/png');
    expect((await api('POST', '/api/week-card', 20, { week: 2 })).status).toBe(404);

    const flow = await prisma.flow.findFirstOrThrow({ where: { startsOn: new Date(`${NOV}T00:00:00Z`) } });
    const before = (await computeLeaderboard(flow.id))[0];
    const rv = await api('POST', '/api/reviews', 20, { trigger: 'day14', rating: 9, changes: 'Бросила курить', allowText: true });
    expect(rv.status).toBe(200);
    expect(await prisma.consent.count({ where: { kind: 'case_text', context: rv.body.id } })).toBe(1);
    const after = (await computeLeaderboard(flow.id))[0];
    expect(after.ratio).toBe(before.ratio);
    await api('POST', `/api/reviews/${rv.body.id}/revoke`, 20);
    expect((await prisma.review.findUniqueOrThrow({ where: { id: rv.body.id } })).allowText).toBe(false);

    // итоговая анкета — только с последнего дня, ответ по каждой цели
    expect((await api('POST', '/api/membership/final', 20, { goals: [{ goalId, achieved: true }] })).status).toBe(403);
    clock.set('2026-11-30T12:00:00Z');
    expect((await api('POST', '/api/feedback', 20, {
      month: 'Занималась регулярно', helped: ['Поддержка напарника'], hindered: ['Нехватка времени'],
      benefit: 'Поддержка', change: 'Больше времени на созвонах', needHelp: 'Нет',
    })).status).toBe(200);
    expect((await api('POST', '/api/membership/final', 20, { goals: [{ goalId, achieved: true }] })).status).toBe(200);
    expect((await api('POST', '/api/membership/final', 20, { goals: [{ goalId, achieved: true }] })).status).toBe(403);
  });

  it('созвон: ссылка только оплатившим, клик пишется в посещаемость', async () => {
    clock.set('2026-10-21T09:00:00Z');
    await paidUser(30, NOV);
    await prisma.user.create({ data: { id: 31n, firstName: 'Гость' } });
    const mt = await prisma.meeting.create({ data: { direction: 'money', title: 'Финансовые цели', startsAt: new Date('2026-11-05T16:00:00Z'), joinUrl: 'https://telemost.yandex.ru/j/1' } });
    const club = await api('GET', '/api/club', 30);
    expect(club.body.meetings).toHaveLength(1);
    expect(club.body.topicChats).toHaveLength(5);
    expect((await api('POST', `/api/meetings/${mt.id}/join`, 31)).status).toBe(403);
    const j = await api('POST', `/api/meetings/${mt.id}/join`, 30);
    expect(j.body.url).toBe('https://telemost.yandex.ru/j/1');
    expect(await prisma.attendance.count()).toBe(1);
  });
});

describe('действия «X раз в неделю»', () => {
  it('можно любое число от 1 до 7, больше 7 — нельзя', async () => {
    clock.set('2026-10-25T09:00:00Z');
    await paidUser(880);
    const g = await api('POST', '/api/goals', 880, { category: 'habits', title: 'Спорт', pointA: 'старт', pointB: 'финиш', confirmMethod: 'daily_reports', successCriterion: 'Регулярно' });
    for (const n of [1, 2, 4, 5, 6, 7]) {
      const t = await api('POST', `/api/goals/${g.body.id}/tasks`, 880, { title: `Тренировка ${n}`, frequency: 'n_per_week', n });
      expect(t.status, String(n)).toBe(200);
      await api('DELETE', `/api/tasks/${t.body.id}`, 880);
    }
    expect((await api('POST', `/api/goals/${g.body.id}/tasks`, 880, { title: 'Тренировка 8', frequency: 'n_per_week', n: 8 })).status).toBe(400);
  });
});

describe('«X раз в неделю» во время потока', () => {
  it('после отправки анкеты: прошлые недели не меняются, с текущей — новая норма, сделанное сохраняется', async () => {
    clock.set('2026-10-25T09:00:00Z');
    await paidUser(890);
    const g = await api('POST', '/api/goals', 890, { category: 'habits', title: 'Спорт', pointA: 'старт', pointB: 'финиш', confirmMethod: 'daily_reports', successCriterion: 'Регулярно' });
    const t = await api('POST', `/api/goals/${g.body.id}/tasks`, 890, { title: 'Тренировка', frequency: 'n_per_week', n: 3 });
    expect((await api('POST', '/api/membership/fix', 890)).status).toBe(200);
    // обычное редактирование закрыто
    expect((await api('PATCH', `/api/tasks/${t.body.id}`, 890, { n: 4 })).status).toBe(403);
    clock.set('2026-11-11T09:00:00Z'); // среда третьей недели (9–15 ноября)
    const count = (from: string) => prisma.taskOccurrence.count({ where: { taskId: t.body.id, windowStart: new Date(`${from}T00:00:00Z`) } });
    expect(await count('2026-11-02')).toBe(3);
    const r = await api('POST', `/api/tasks/${t.body.id}/per-week`, 890, { n: 5 });
    expect(r.status).toBe(200);
    expect(await count('2026-11-02')).toBe(3); // прошлая неделя — как была
    expect(await count('2026-11-09')).toBe(5);
    expect(await count('2026-11-16')).toBe(5);
    // уменьшение: отмеченное не удаляется
    const one = await prisma.taskOccurrence.findFirstOrThrow({ where: { taskId: t.body.id, windowStart: new Date('2026-11-09T00:00:00Z') } });
    await prisma.taskOccurrence.update({ where: { id: one.id }, data: { status: 'done' } });
    expect((await api('POST', `/api/tasks/${t.body.id}/per-week`, 890, { n: 1 })).status).toBe(200);
    expect(await count('2026-11-09')).toBe(1);
    expect(await prisma.taskOccurrence.findUnique({ where: { id: one.id } })).not.toBeNull();
    expect((await api('POST', `/api/tasks/${t.body.id}/per-week`, 890, { n: 8 })).status).toBe(400);
  });
});

describe('отмена подписки по ссылке t.me/<бот>?start=cancel', () => {
  it('бот показывает подписку и кнопку; по нажатию автопродление отключается', async () => {
    clock.set('2026-10-25T09:00:00Z');
    await paidUser(895);
    await prisma.subscription.updateMany({ where: { userId: 895n }, data: { autoRenew: true, nextChargeDate: new Date('2026-11-28T00:00:00Z') } });
    const app = await getApp();
    const hook = (payload: object) => app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload });
    await hook({ message: { message_id: 1, chat: { id: 895, type: 'private' }, from: { id: 895, first_name: 'Оля' }, text: '/start cancel' } });
    const m = calls.find((c) => c.method === 'sendMessage')!;
    expect(m.body.text).toContain('Отмена автопродления');
    expect(calls.some((c) => c.method === 'sendPhoto')).toBe(false); // приветствие не шлём
    expect(m.body.reply_markup.inline_keyboard[0][0]).toEqual({ text: 'Отменить автопродление', callback_data: 'cancel_sub' });
    await hook({ callback_query: { id: 'c1', from: { id: 895 }, data: 'cancel_sub', message: { chat: { id: 895 } } } });
    expect(await prisma.subscription.findFirstOrThrow({ where: { userId: 895n } })).toMatchObject({ autoRenew: false, status: 'canceled_at_period_end' });
  });
});

describe('бадди: автоподбор по очереди и самостоятельный выбор (ТЗ 02.11)', () => {
  it('первая ждёт, вторая с автоподбором — сразу пара; цели не важны; свободные и фильтры', async () => {
    clock.set('2026-11-02T09:00:00Z');
    await paidUser(901, NOV, 'm1', ['money']);
    await paidUser(902, NOV, 'm1', ['english']);
    await paidUser(903, NOV, 'm1', ['money']);
    // самостоятельный выбор: свободные — все, кроме себя
    expect((await api('POST', '/api/buddy/mode', 903, { mode: 'self' })).body).toMatchObject({ state: 'waiting', mode: 'self' });
    await prisma.user.update({ where: { id: 903n }, data: { username: 'katya_fit' } });
    const free = await api('GET', '/api/buddy/free', 902);
    expect(free.body.items.map((x: { id: string }) => x.id).sort()).toEqual(['901', '903']);
    expect((await api('GET', '/api/buddy/free?q=@katya', 902)).body.items.map((x: { id: string }) => x.id)).toEqual(['903']);
    // автоподбор: Маша ждёт, Катя (другая цель) приходит — пара
    expect((await api('POST', '/api/buddy/mode', 901, { mode: 'auto' })).body).toMatchObject({ state: 'waiting', mode: 'auto' });
    calls = [];
    expect((await api('POST', '/api/buddy/mode', 902, { mode: 'auto' })).body.state).toBe('paired');
    const note = calls.find((c) => c.method === 'sendMessage' && String(c.body.text).includes('Ура! Мы нашли тебе бадди'));
    expect(note).toBeTruthy();
    // уже в паре — снова выбрать нельзя; пара исчезает из свободных
    expect((await api('POST', '/api/buddy/mode', 901, { mode: 'self' })).status).toBe(409);
    expect((await api('GET', '/api/buddy/free', 903)).body.items).toEqual([]);
    // фильтр участников: без пары / с бадди
    await prisma.user.updateMany({ where: { id: { in: [901n, 902n, 903n] } }, data: { visibility: 'public' } });
    await prisma.flowMembership.updateMany({ where: { userId: { in: [901n, 902n, 903n] } }, data: { status: 'active' } });
    const ids = async (f: string) => (await api('GET', `/api/participants?buddy=${f}`, 903)).body.items.map((x: { id: string }) => x.id).sort();
    expect(await ids('paired')).toEqual(['901', '902']);
    expect(await ids('free')).toEqual(['903']);
  });
});

describe('профиль участницы', () => {
  it('при оплате нескольких месяцев показывает текущий челлендж: цели, действия, старт и день', async () => {
    clock.set('2026-10-25T09:00:00Z');
    await paidUser(920);
    await grantMembership(920, '2026-12-01');
    await grantMembership(920, '2027-01-01');
    await fixDaily(920);
    await prisma.user.update({ where: { id: 920n }, data: { visibility: 'public' } });
    clock.set('2026-11-02T09:00:00Z');
    await paidUser(921);
    const p = await api('GET', '/api/participants/920', 921);
    expect(p.body.challenge).toMatchObject({ startsOn: '2026-11-01', day: 2, length: 30 });
    expect(p.body.goals[0]).toMatchObject({ title: 'Привычка', tasks: [{ title: 'Сделать', schedule: 'Ежедневно' }] });
  });
});

describe('личные даты старта (ТЗ 02.11)', () => {
  it('дата в прошлом нельзя; ожидание до старта; в дату старта — активна и бот поздравляет; ровно 30 дней', async () => {
    clock.set('2026-11-05T09:00:00Z');
    await paidUser(940, '2026-12-01');
    expect((await api('POST', '/api/membership/start', 940, { date: '2026-11-04' })).status).toBe(400);
    expect((await api('POST', '/api/membership/start', 940, { date: '2026-11-10' })).body).toEqual({ startsOn: '2026-11-10', endsOn: '2026-12-09' });
    await fixDaily(940);
    const h0 = await api('GET', '/api/home', 940);
    expect(h0.body.state).toBe('waiting');
    expect(h0.body.flow).toMatchObject({ startsOn: '2026-11-10', endsOn: '2026-12-09', days: 30, day: 0 });
    // дата старта: активна, бот поздравляет
    clock.set('2026-11-10T08:00:00Z');
    calls = [];
    await refreshFlowStatuses();
    expect((await prisma.flowMembership.findFirstOrThrow({ where: { userId: 940n } })).status).toBe('active');
    expect(calls.some((c) => String(c.body.text ?? c.body.caption).includes('Твой челлендж начался'))).toBe(true);
    const h1 = await api('GET', '/api/home', 940);
    expect(h1.body).toMatchObject({ state: 'active', flow: { day: 1 }, stats: { dayNumber: 1 } });
    // 30-й день — 9 декабря, 10-го — завершён
    clock.set('2026-12-09T08:00:00Z');
    expect((await api('GET', '/api/home', 940)).body.flow.day).toBe(30);
    clock.set('2026-12-10T08:00:00Z');
    await refreshFlowStatuses();
    expect((await prisma.flowMembership.findFirstOrThrow({ where: { userId: 940n } })).status).toBe('finished');
  });
});

describe('смена даты старта в любой момент (05.11)', () => {
  it('до старта — перенос; посреди челленджа — заново с новой даты; анкету можно заполнить заново', async () => {
    clock.set('2026-11-03T09:00:00Z');
    await paidUser(950, '2026-12-01');
    expect((await api('GET', '/api/me', 950)).body.membership.canChangeStart).toBe(false); // анкета ещё не отправлена
    await fixDaily(950);
    expect((await api('GET', '/api/me', 950)).body.membership.canChangeStart).toBe(true);
    expect((await api('POST', '/api/membership/change-start', 950, { date: '2026-11-02' })).status).toBe(400);
    calls = [];
    expect((await api('POST', '/api/membership/change-start', 950, { date: '2026-11-03' })).body).toEqual({ startsOn: '2026-11-03', endsOn: '2026-12-02' });
    const m = await prisma.flowMembership.findFirstOrThrow({ where: { userId: 950n } });
    expect(m.status).toBe('active');
    expect(await prisma.taskOccurrence.count({ where: { membershipId: m.id } })).toBe(30);
    expect(calls.some((c) => String(c.body.text ?? c.body.caption).includes('Твой челлендж начался'))).toBe(true);
    // идёт 5-й день, много пропустила — начинает заново с 10-го
    clock.set('2026-11-07T09:00:00Z');
    expect((await api('GET', '/api/home', 950)).body.flow.day).toBe(5);
    expect((await api('POST', '/api/membership/change-start', 950, { date: '2026-11-10' })).body).toEqual({ startsOn: '2026-11-10', endsOn: '2026-12-09' });
    expect((await api('GET', '/api/home', 950)).body).toMatchObject({ state: 'waiting', flow: { startsOn: '2026-11-10' } });
    const occ = await prisma.taskOccurrence.findFirstOrThrow({ where: { membershipId: m.id }, orderBy: { windowStart: 'asc' } });
    expect(occ.windowStart.toISOString().slice(0, 10)).toBe('2026-11-10');
    // заполнить анкету заново: цели снова можно менять, дата — в конце анкеты
    expect((await api('POST', '/api/membership/refill', 950)).body).toEqual({ ok: true });
    const mm = (await api('GET', '/api/membership', 950)).body.membership;
    expect(mm).toMatchObject({ status: 'reserved', canEdit: true });
    expect(mm.goals).toHaveLength(1);
    expect((await api('GET', '/api/home', 950)).body.state).toBe('registration');
    await api('POST', '/api/membership/start', 950, { date: '2026-11-08' });
    expect((await api('POST', '/api/membership/fix', 950)).status).toBe(200);
    expect((await prisma.flowMembership.findFirstOrThrow({ where: { userId: 950n } })).startsOn!.toISOString().slice(0, 10)).toBe('2026-11-08');
  });
});

describe('местное время участницы (05.11)', () => {
  it('Киев: в 23:09 по Киеву (00:09 по Москве) идёт ещё прежний день — отчёт за него принимается', async () => {
    clock.set('2026-11-03T09:00:00Z');
    await paidUser(990, '2026-12-01');
    await api('POST', '/api/membership/start', 990, { date: '2026-11-03' });
    const { taskId } = await fixDaily(990);
    expect((await api('PATCH', '/api/me', 990, { timezone: 'Europe/Kyiv' })).status).toBe(200);
    // 4 ноября, 23:09 по Киеву = 00:09 5 ноября по Москве
    clock.set('2026-11-04T21:09:00Z');
    const h = (await api('GET', '/api/home', 990)).body;
    expect(h.flow).toMatchObject({ today: '2026-11-04', day: 2 });
    const media = await upload(990);
    const r = await api('POST', '/api/reports', 990, { items: [{ taskId, done: true }], mediaIds: [media.body.id], publicAck: true });
    expect(r.status).toBe(200);
    const rep = await prisma.dailyReport.findFirstOrThrow({ where: { membership: { userId: 990n } } });
    expect(rep.date.toISOString().slice(0, 10)).toBe('2026-11-04');
    // у участницы из Москвы в это же время уже 5 ноября
    await paidUser(991, '2026-12-01');
    await api('POST', '/api/membership/start', 991, { date: '2026-11-05' });
    await fixDaily(991);
    expect((await api('GET', '/api/home', 991)).body.flow).toMatchObject({ today: '2026-11-05', day: 1 });
  });
});

describe('оплата через Tribute (07.11)', () => {
  it('вход по ссылке: не в чате — отказ; в чате — выбор тарифа и анкета; вышла из чата — доступ закрыт', async () => {
    clock.set('2026-11-07T09:00:00Z');
    const flow = await prisma.flow.create({ data: { startsOn: new Date('2026-11-01T00:00:00Z'), endsOn: new Date('2026-11-30T00:00:00Z'), title: 'Ноябрь 2026' } });
    await prisma.telegramChat.create({ data: { kind: 'flow', flowId: flow.id, telegramChatId: -1005n, title: 'Общий чат клуба' } });
    await api('GET', '/api/me', 995);
    expect((await api('GET', '/api/tribute/status', 995)).body).toMatchObject({ hasAccess: false, inChat: false });
    expect((await api('POST', '/api/tribute/activate', 995, { tariffId: 'm3' })).status).toBe(403);
    inChat.add(995); // Tribute добавил в чат после оплаты
    expect((await api('POST', '/api/tribute/activate', 995, { tariffId: 'm3' })).body).toEqual({ ok: true });
    const me = (await api('GET', '/api/me', 995)).body;
    expect(me.membership).toMatchObject({ status: 'reserved', tariffId: 'm3' });
    expect((await api('GET', '/api/membership', 995)).body.membership.goalLimit).toBe(3);
    expect((await api('GET', '/api/tribute/status', 995)).body).toMatchObject({ hasAccess: true, viaTribute: true });
    // отменить в приложении нельзя — только в Tribute
    expect((await api('POST', '/api/subscription/cancel', 995, {})).status).toBe(400);
    // в следующем месяце всё ещё в чате — доступ продлевается
    clock.set('2026-12-02T09:00:00Z');
    const { syncTribute } = await import('../src/modules/tribute');
    expect(await syncTribute()).toEqual({ extended: 1, ended: 0 });
    // Tribute удалил из чата — доступ закрыт
    inChat.delete(995);
    const app = await getApp();
    await app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: { chat_member: { chat: { id: -1005 }, new_chat_member: { user: { id: 995 }, status: 'kicked' } } } });
    const sub = await prisma.subscription.findFirstOrThrow({ where: { userId: 995n } });
    expect(sub).toMatchObject({ status: 'expired', cancelReason: 'tribute_ended' });
    expect((await api('GET', '/api/tribute/status', 995)).body.hasAccess).toBe(false);
  });
});

describe('старт по умолчанию — ближайший старт из бота (07.11)', () => {
  it('купила 8.11 → старт 11.11 без вопроса в анкете; «Хочу начать раньше» — с сегодняшнего дня', async () => {
    clock.set('2026-11-08T09:00:00Z');
    await paidUser(980, '2026-12-01');
    await prisma.flowMembership.updateMany({ where: { userId: 980n }, data: { createdAt: new Date('2026-11-08T08:00:00Z') } });
    expect((await api('GET', '/api/membership', 980)).body.membership.flow.startsOn).toBe('2026-11-11');
    await fixDaily(980);
    expect((await api('GET', '/api/home', 980)).body).toMatchObject({ state: 'waiting', flow: { startsOn: '2026-11-11' } });
    expect((await api('POST', '/api/membership/change-start', 980, { date: '2026-11-08' })).body.startsOn).toBe('2026-11-08');
    expect((await api('GET', '/api/home', 980)).body).toMatchObject({ state: 'active', flow: { day: 1 } });
    // купила 12.11 (старт 11-го прошёл) — следующий, 15.11
    clock.set('2026-11-12T09:00:00Z');
    await paidUser(981, '2026-12-01');
    await prisma.flowMembership.updateMany({ where: { userId: 981n }, data: { createdAt: new Date('2026-11-12T08:00:00Z') } });
    expect((await api('GET', '/api/membership', 981)).body.membership.flow.startsOn).toBe('2026-11-15');
  });
});

describe('группа стала супергруппой (09.11)', () => {
  it('новый номер подхватывается сам, вход по Tribute проходит', async () => {
    clock.set('2026-11-09T09:00:00Z');
    const flow = await prisma.flow.create({ data: { startsOn: new Date('2026-11-01T00:00:00Z'), endsOn: new Date('2026-11-30T00:00:00Z'), title: 'Ноябрь 2026' } });
    const chat = await prisma.telegramChat.create({ data: { kind: 'flow', flowId: flow.id, telegramChatId: -1006n, title: '30 дней ЧАТ' } });
    await api('GET', '/api/me', 996);
    inChat.add(996);
    expect((await api('GET', '/api/tribute/status', 996)).body).toMatchObject({ inChat: true });
    expect((await prisma.telegramChat.findUniqueOrThrow({ where: { id: chat.id } })).telegramChatId).toBe(-1001006n);
    expect((await api('POST', '/api/tribute/activate', 996, { tariffId: 'm1' })).body).toEqual({ ok: true });
  });

  it('16.11: новый номер уже занят лишней «непривязанной» записью — она убирается, заявки идут в привязанный чат', async () => {
    const habits = await prisma.telegramChat.create({ data: { kind: 'topic', topic: 'habits', telegramChatId: -2006n, title: '30 дней ПРИВЫЧКИ' } });
    const dup = await prisma.telegramChat.create({ data: { kind: 'pending', telegramChatId: -1002006n, title: '30 дней ПРИВЫЧКИ', active: false } });
    await prisma.user.create({ data: { id: 3006n, firstName: 'Тест' } });
    await prisma.chatMembership.create({ data: { chatId: dup.id, userId: 3006n, status: 'joined' } });
    const { chatMigrated } = await import('../src/lib/telegram');
    await chatMigrated(-2006, -1002006);
    expect((await prisma.telegramChat.findUniqueOrThrow({ where: { id: habits.id } })).telegramChatId).toBe(-1002006n);
    expect(await prisma.telegramChat.findUnique({ where: { id: dup.id } })).toBeNull();
    expect(await prisma.chatMembership.findUnique({ where: { chatId_userId: { chatId: habits.id, userId: 3006n } } })).toMatchObject({ status: 'joined' });
  });
});

describe('цель после анкеты (16.11)', () => {
  it('6 месяцев: «+ Добавить цель» после отправки анкеты, задачи — с сегодняшнего дня; 1 месяц — нельзя', async () => {
    clock.set('2026-11-01T09:00:00Z');
    await grantMembership(4001, '2026-11-01', 'm6');
    await grantMembership(4002, '2026-11-01', 'm1');
    await fixDaily(4001);
    await fixDaily(4002);
    clock.set('2026-11-10T09:00:00Z');
    await refreshFlowStatuses();
    expect((await api('GET', '/api/home', 4001)).body.canAddGoal).toBe(true);
    expect((await api('GET', '/api/home', 4002)).body.canAddGoal).toBe(false);
    const tasks = [
      ...Array.from({ length: 11 }, (_, i) => ({ title: `Рилс ${i + 1}`, frequency: 'daily' })),
      { title: 'Эфир', frequency: 'once', dueDate: '2026-11-20' },
    ];
    const body = { category: 'blog', title: 'Вести блог', pointA: '100 подписчиков', pointB: '1 000 подписчиков', tasks };
    expect((await api('POST', '/api/goals/later', 4002, body)).status).toBe(409);
    const r = await api('POST', '/api/goals/later', 4001, body);
    expect(r.status).toBe(200);
    expect(await prisma.task.count({ where: { goalId: r.body.id } })).toBe(12);
    const occ = await prisma.taskOccurrence.findMany({ where: { task: { goalId: r.body.id } }, orderBy: { windowEnd: 'asc' } });
    // прошлые дни (1–9 ноября) не добавлены — процент не портится задним числом
    expect(occ[0].windowEnd.toISOString().slice(0, 10)).toBe('2026-11-10');
    expect(occ.filter((o) => o.windowStart.getTime() === o.windowEnd.getTime()).length).toBeGreaterThan(15);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: 4001n } })).interests).toContain('blog');
    // 17.11: участие осталось с тарифом «1 месяц», а подписка — 6 месяцев: лимит берётся по подписке
    await prisma.subscription.create({ data: { userId: 4002n, tariffId: 'm6', status: 'active', renewalPrice: 3990, paidFromFlow: new Date('2026-11-01T00:00:00Z'), paidThroughFlow: new Date('2027-04-01T00:00:00Z') } });
    expect((await api('GET', '/api/home', 4002)).body.canAddGoal).toBe(true);
    // дата одноразовой задачи в прошлом — нельзя
    expect((await api('POST', '/api/goals/later', 4001, { ...body, tasks: [{ title: 'Эфир', frequency: 'once', dueDate: '2026-11-05' }] })).status).toBe(400);
  });
});

describe('заморозка челленджа (18.11)', () => {
  it('пауза: день стоит, задач и пропусков нет, отчёт нельзя; в дату окончания — продолжается с того же дня, конец сдвигается; подписка сдвигается', async () => {
    clock.set('2026-11-01T09:00:00Z');
    await paidUser(4101, NOV, 'm1');
    await prisma.subscription.updateMany({ where: { userId: 4101n }, data: { status: 'active', nextChargeDate: new Date('2026-11-28T00:00:00Z') } });
    const { taskId } = await fixDaily(4101);
    await prisma.flowMembership.updateMany({ where: { userId: 4101n }, data: { startsOn: new Date('2026-11-01T00:00:00Z') } });
    await api('POST', '/api/membership/fix', 4101);
    clock.set('2026-11-05T09:00:00Z');
    await refreshFlowStatuses();
    expect((await api('GET', '/api/home', 4101)).body.flow).toMatchObject({ day: 5, endsOn: '2026-11-30', paused: false });
    const { freezeChallenge, resumeDueFreezes } = await import('../src/modules/freeze');
    const f = await freezeChallenge(4101n, '2026-11-15' as never);
    expect(f.subscription).toContain('1 мес');
    const sub = await prisma.subscription.findFirstOrThrow({ where: { userId: 4101n } });
    expect(sub.nextChargeDate!.toISOString().slice(0, 10)).toBe('2026-12-28');
    expect(await prisma.taskOccurrence.count({ where: { taskId, windowEnd: { gte: new Date('2026-11-05T00:00:00Z') } } })).toBe(0);
    clock.set('2026-11-10T09:00:00Z');
    const home = (await api('GET', '/api/home', 4101)).body;
    expect(home.flow).toMatchObject({ paused: true, pausedUntil: '2026-11-15', day: 4 });
    expect((await api('POST', '/api/reports', 4101, { items: [{ taskId, done: true }], mediaIds: [(await upload(4101)).body.id], publicAck: true })).body.code).toBe('challenge_paused');
    // дни паузы — не пропуски
    expect(home.stats.days.filter((d: { state: string }) => d.state === 'missed').length).toBe(4);
    clock.set('2026-11-15T09:00:00Z');
    expect(await resumeDueFreezes()).toEqual({ resumed: 1 });
    const after = (await api('GET', '/api/home', 4101)).body;
    expect(after.flow).toMatchObject({ paused: false, day: 5, endsOn: '2026-12-10' });
    expect(await prisma.taskOccurrence.count({ where: { taskId, windowEnd: { gte: new Date('2026-11-15T00:00:00Z') } } })).toBe(26);
    expect((await api('POST', '/api/reports', 4101, { items: [{ taskId, done: true }], mediaIds: [(await upload(4101)).body.id], publicAck: true })).status).toBe(200);
  });

  it('самостоятельная пауза: 14 дней суммарно, ранний возврат и автоматическое продолжение', async () => {
    clock.set('2026-11-01T09:00:00Z');
    const m = await paidUser(4102);
    await prisma.flowMembership.update({ where: { id: m.id }, data: { startsOn: new Date('2026-11-01') } });
    await fixDaily(4102);
    const subscription = await prisma.subscription.findFirstOrThrow({ where: { userId: 4102n } });
    clock.set('2026-11-05T09:00:00Z');
    await refreshFlowStatuses();
    expect((await api('GET', '/api/home', 4102)).body.freeze).toMatchObject({ canFreeze: true, remainingDays: 14 });
    expect((await api('POST', '/api/challenge/freeze', 4102, { days: 15 })).body.code).toBe('freeze_limit');
    const attempts = await Promise.all([api('POST', '/api/challenge/freeze', 4102, { days: 3 }), api('POST', '/api/challenge/freeze', 4102, { days: 3 })]);
    expect(attempts.map(({ status }) => status).sort()).toEqual([200, 400]);
    expect(attempts.find(({ status }) => status === 200)?.body).toMatchObject({ from: '2026-11-05', until: '2026-11-08' });

    clock.set('2026-11-07T09:00:00Z');
    expect((await api('POST', '/api/challenge/resume', 4102)).body).toMatchObject({ resumed: true, day: 5 });
    expect((await api('GET', '/api/home', 4102)).body.freeze.remainingDays).toBe(12);
    expect((await api('POST', '/api/challenge/freeze', 4102, { days: 13 })).body.code).toBe('freeze_limit');
    expect((await api('POST', '/api/challenge/freeze', 4102, { days: 12 })).body.until).toBe('2026-11-19');
    expect((await api('GET', '/api/home', 4102)).body.flow.day).toBe(4);

    clock.set('2026-11-20T09:00:00Z');
    const home = (await api('GET', '/api/home', 4102)).body;
    expect(home.flow).toMatchObject({ paused: false, endsOn: '2026-12-14', day: 6 });
    expect(home.freeze).toMatchObject({ remainingDays: 0, canFreeze: false });
    expect((await prisma.subscription.findUniqueOrThrow({ where: { id: subscription.id } })).paidThroughFlow).toEqual(subscription.paidThroughFlow);
  });

  it('сданный отчёт сохраняется: пауза начинается завтра, запланированную паузу можно отменить', async () => {
    clock.set('2026-11-01T09:00:00Z');
    const m = await paidUser(4103);
    await prisma.flowMembership.update({ where: { id: m.id }, data: { startsOn: new Date('2026-11-01') } });
    const { taskId } = await fixDaily(4103);
    clock.set('2026-11-05T09:00:00Z');
    await refreshFlowStatuses();
    expect((await api('POST', '/api/reports', 4103, { items: [{ taskId, done: true }], mediaIds: [(await upload(4103)).body.id], publicAck: true })).status).toBe(200);
    expect((await api('POST', '/api/challenge/freeze', 4103, { days: 14 })).body).toMatchObject({ from: '2026-11-06', until: '2026-11-20' });
    const scheduled = (await api('GET', '/api/home', 4103)).body;
    expect(scheduled.freeze.scheduled).toEqual({ from: '2026-11-06', until: '2026-11-20' });
    expect(scheduled.flow.paused).toBe(false);
    expect(scheduled.todayReported).toBe(true);
    expect((await api('POST', '/api/challenge/resume', 4103)).body.resumed).toBe(true);
    const after = (await api('GET', '/api/home', 4103)).body;
    expect(after.freeze).toMatchObject({ remainingDays: 14, canFreeze: true, scheduled: null });
    expect(after.todayReported).toBe(true);
    expect(await prisma.taskOccurrence.count({ where: { taskId, status: 'done' } })).toBe(1);
  });
});

describe('напоминание «Анкета ещё не заполнена» (19.11)', () => {
  it('3 месяца, анкета текущего месяца заполнена — про будущие месяцы не напоминаем; не заполнила — напоминаем', async () => {
    clock.set('2026-11-01T09:00:00Z');
    await paidUser(4201, NOV, 'm3');
    await paidUser(4202, NOV, 'm3');
    // будущие месяцы подписки — участия «не заполнены»
    for (const uid of [4201, 4202]) for (const f of ['2026-12-01', '2027-01-01']) await grantMembership(uid, f, 'm3');
    await prisma.user.updateMany({ where: { id: { in: [4201n, 4202n] } }, data: { interests: ['habits'], allowsWrite: true } });
    await fixDaily(4201);
    // время создания участия — по часам базы, ставим явно
    await prisma.flowMembership.updateMany({ where: { userId: { in: [4201n, 4202n] } }, data: { createdAt: new Date('2026-11-01T09:00:00Z') } });
    clock.set('2026-11-02T12:00:00Z');
    calls.length = 0;
    const { runPostPurchaseChains } = await import('../src/jobs/chains');
    await runPostPurchaseChains();
    const to = (uid: number) => calls.filter((c) => c.method === 'sendMessage' && Number(c.body.chat_id) === uid && String(c.body.text).includes('Анкета ещё не заполнена'));
    expect(to(4201)).toHaveLength(0);
    expect(to(4202)).toHaveLength(1);
  });
});
