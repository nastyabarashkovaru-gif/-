import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { api, clock, getApp, grantMembership, prisma, resetDb } from './helpers';
import { setTelegramTransport, TelegramError, webhookSecret } from '../src/lib/telegram';
import { seedTemplates, sendTemplate } from '../src/modules/bot';
import { TOGETHER_LINE } from '../src/modules/templates';
import { seedPromos } from '../src/modules/promos';
import { runPrePurchaseChains } from '../src/jobs/chains';
import { runDecemberChallengeBroadcast, runHolidayBroadcasts } from '../src/jobs/holidayBroadcasts';
import { DECEMBER_ANNOUNCEMENT_KEY, DECEMBER_CHALLENGE_BROADCASTS, DECEMBER_LATE_ANNOUNCEMENT_KEY, challengeBroadcastPrefix } from '../src/modules/decemberChallengeBroadcast';
import { HOLIDAY_BROADCAST_TEMPLATES } from '../src/modules/holidayBroadcasts';
import { sendCampaignPreview, sendInitialWelcomeVideoPreview } from '../src/modules/campaignPreview';
import { hashPassword } from '../src/auth/admin';
import { decideStoryRequest } from '../src/modules/stories';
import { paymentProvider, setPaymentProvider } from '../src/payments';
import { MockProvider, signMock } from '../src/payments/mock';
import { handleWebhook } from '../src/modules/billing';
import { deliverPaymentAccess } from '../src/modules/paymentAccess';
import { dashboard } from '../src/modules/adminAnalytics';
import { CloudPaymentsProvider } from '../src/payments/cloudpayments';
import { adminBotLinkCode, adminBotSecret, setAdminBotTransport } from '../src/modules/adminBot';
import { config } from '../src/config';
import { TRIBUTE_CHECKOUT_URL } from '../src/modules/botPay';

let calls: { method: string; body: Record<string, any> }[] = [];
let adminCalls: { method: string; body: Record<string, any> }[] = [];
const sent = () => calls.filter((c) => c.method === 'sendMessage' || c.method === 'sendPhoto').map((c) => String(c.body.text ?? c.body.caption ?? '').replace(/[\u00a0\u202f]/g, ' ').replace(/<\/?b>/g, ''));

beforeEach(async () => {
  await resetDb();
  await seedTemplates();
  await seedPromos();
  setPaymentProvider(new MockProvider());
  calls = [];
  adminCalls = [];
  config.ADMIN_BOT_TOKEN = '1:ADMIN_TEST';
  setAdminBotTransport(async (method, body) => {
    adminCalls.push({ method, body });
    return { message_id: 1 } as never;
  });
  setTelegramTransport(async (method, body) => {
    calls.push({ method, body });
    return { message_id: 1 } as never;
  });
});

async function start(id: number) {
  const app = await getApp();
  await app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: { message: { message_id: 1, chat: { id, type: 'private' }, from: { id, first_name: 'Аня' }, text: '/start' } } });
}

it('показывает декабрьские сообщения и переключает набор на 1 и 11 января по Москве', async () => {
  clock.set('2026-12-14T18:44:00Z');
  const { nextMarketingStart, promoWindow, salesMessageVars } = await import('../src/modules/promos');
  expect(['2026-12-01', '2026-12-02', '2026-12-05', '2026-12-06', '2026-12-09', '2026-12-10', '2026-12-13', '2026-12-14', '2026-12-15', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-11', '2027-01-12'].map((day) => nextMarketingStart(day))).toEqual([
    '2026-12-01', '2026-12-05', '2026-12-05', '2026-12-09', '2026-12-09', '2026-12-14', '2026-12-14', '2026-12-14', '2027-01-01', '2027-01-01', '2027-01-11', '2027-01-11', '2027-01-11', '2027-01-14',
  ]);
  const promo = await prisma.promo.findUniqueOrThrow({ where: { code: 'СТАРТ' } });
  expect(await promoWindow(promo, new Date('2026-12-13T09:00:00Z'))).not.toBeNull();
  expect(await promoWindow(promo, new Date('2026-12-17T09:00:00Z'))).toBeNull();
  expect(await promoWindow(promo, new Date('2026-12-31T09:00:00Z'))).not.toBeNull();
  expect(await promoWindow(promo, new Date('2027-01-10T09:00:00Z'))).not.toBeNull();
  for (const [day, expected] of [
    ['2026-12-25', 'ЧЕРЕЗ 3 ДНЯ'], ['2026-12-28', 'ЧЕРЕЗ 3 ДНЯ'], ['2026-12-29', 'ЧЕРЕЗ 2 ДНЯ'],
    ['2026-12-30', 'ЧЕРЕЗ 1 ДЕНЬ'], ['2026-12-31', 'СЕГОДНЯ'],
    ['2027-01-01', 'ЧЕРЕЗ 3 ДНЯ'], ['2027-01-07', 'ЧЕРЕЗ 3 ДНЯ'], ['2027-01-08', 'ЧЕРЕЗ 3 ДНЯ'],
    ['2027-01-09', 'ЧЕРЕЗ 2 ДНЯ'], ['2027-01-10', 'ЧЕРЕЗ 1 ДЕНЬ'], ['2027-01-11', 'СЕГОДНЯ'],
  ] as const) {
    expect(salesMessageVars(day, new Date(`${day}T10:00:00Z`), 'welcome').days_left).toBe(expected);
  }

  clock.set('2026-11-30T20:59:00Z');
  await start(339);
  expect(calls.at(-1)?.body.photo).toMatch(/bot-welcome-v3\.jpg$/);
  clock.set('2026-11-30T21:00:00Z');
  await start(340);
  const welcome = calls.at(-1)!;
  expect(welcome).toMatchObject({ method: 'sendPhoto', body: { photo: expect.stringMatching(/bot-welcome-december-2026\.jpg$/) } });
  expect(welcome.body.caption).toContain('<b>спокойно подготовить себя и свою жизнь к 2027 году</b>');
  expect(welcome.body.caption).toContain('<b>СТАРТ УЖЕ 1 ДЕКАБРЯ 🔥‼️</b>');
  expect(welcome.body.caption).toContain('<b>ОТКРЫВАЙ <a href="https://youtu.be/IqQb4Ld2dlc">ВИДЕО</a></b>');
  expect(welcome.body.caption).toMatch(/\/docs\/pravila-kluba\.pdf">ЭТОТ ФАЙЛ<\/a>/);

  clock.set('2026-12-14T18:37:00Z');
  await start(341);
  expect(calls.at(-1)?.body.photo).toMatch(/bot-welcome-december-2026\.jpg$/);
  expect(calls.at(-1)?.body.caption).toContain('<b>СТАРТ УЖЕ 14 ДЕКАБРЯ 🔥‼️</b>');
  const app = await getApp();
  const click = await app.inject({
    method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret },
    payload: { callback_query: { id: 'december-join', from: { id: 340 }, data: 'how_to_join', message: { chat: { id: 340 } } } },
  });
  expect(click.statusCode).toBe(200);
  const join = calls.at(-1)!;
  expect(join).toMatchObject({ method: 'sendPhoto', body: { photo: expect.stringMatching(/bot-join-december-2026\.jpg$/) } });
  expect(join.body.caption).toContain('<b>ВХОД СЕЙЧАС — ВСЕГО 33/день (999₽ /мес)</b>');
  expect(join.body.caption).toContain('<b>ЖМИ КНОПКУ НИЖЕ:</b>');
  expect(join.body.reply_markup.inline_keyboard[0][0]).toMatchObject({ text: 'КУПИТЬ ВХОД 🔥', callback_data: expect.stringMatching(/^choose_tariff:/) });

  clock.set('2026-12-14T18:44:00Z');
  await runPrePurchaseChains();
  expect(calls.some(({ body }) => body.chat_id === 341 && String(body.photo).endsWith('/img/bot-join-december-2026.jpg'))).toBe(true);

  clock.set('2026-12-14T18:45:00Z');
  await start(342);
  const newYearWelcome = calls.at(-1)!;
  expect(newYearWelcome.body.photo).toMatch(/holiday-new-year\.jpg$/);
  expect(newYearWelcome.body.caption).toContain('<b>«1 месяц = 1 челлендж»</b>');
  expect(newYearWelcome.body.caption).toContain('4️⃣ <b>Нетворкаем</b>');
  expect(newYearWelcome.body.caption).toContain('СТАРТУЕМ УЖЕ 1 ЯНВАРЯ');
  expect(newYearWelcome.body.caption).toContain('Вход закроется ЧЕРЕЗ 3 ДНЯ');
  expect(newYearWelcome.body.caption).toContain('<a href="https://youtu.be/IqQb4Ld2dlc">Смотри видео</a>');
  expect(newYearWelcome.body.caption).toMatch(/\/docs\/pravila-kluba\.pdf">ЭТОТ ФАЙЛ<\/a><\/b>, и жми кнопку, чтоб вступить! 👇🏼$/);
  expect(newYearWelcome.body.reply_markup.inline_keyboard).toEqual([
    [{ text: 'ХОЧУ ВСТУПИТЬ! 😍', callback_data: 'how_to_join' }],
    [{ text: 'Читать отзывы', url: expect.stringMatching(/^https:\/\/t\.me\/\+/) }],
    [{ text: 'Задать вопрос', url: expect.stringMatching(/^https:\/\/t\.me\//) }],
  ]);
  const tap = (data: string, userId = 342) => app.inject({
    method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret },
    payload: { callback_query: { id: 'campaign-join', from: { id: userId }, data, message: { chat: { id: userId } } } },
  });
  expect((await tap('how_to_join')).statusCode).toBe(200);
  const newYearJoin = calls.at(-1)!;
  expect(newYearJoin.body.photo).toMatch(/holiday-gift\.jpg$/);
  expect(newYearJoin.body.caption).toContain('чтобы начать год с новых привычек и новых людей!');
  expect(newYearJoin.body.caption).toContain('ВХОД СЕЙЧАС —\nВСЕГО 33/день (999₽ /мес)');
  expect(newYearJoin.body.caption).toContain('к челленджу открываются сразу после оплаты');
  expect(newYearJoin.body.reply_markup.inline_keyboard).toEqual([
    [{ text: 'КУПИТЬ ВХОД 🔥', callback_data: expect.stringMatching(/^choose_tariff:/) }],
    [{ text: 'Отзывы', url: expect.stringMatching(/^https:\/\/t\.me\/\+/) }],
    [{ text: 'Поддержка', url: expect.stringMatching(/^https:\/\/t\.me\//) }],
  ]);
  expect((await tap(newYearJoin.body.reply_markup.inline_keyboard[0][0].callback_data)).statusCode).toBe(200);
  expect(sent().at(-1)).toMatch(/выбери свой тариф/i);
  expect((await api('GET', '/api/checkout/preview?tariff=m1', 342)).body).toMatchObject({
    startsOn: '2027-01-01', tariff: { price: 999 }, flows: [{ startsOn: '2027-01-01' }],
  });
  clock.set('2026-12-14T21:00:01Z');
  expect((await tap('holiday_inside')).statusCode).toBe(200);
  expect(sent().at(-1)).toMatch(/выбери свой тариф/i);
  expect(sent().some((text) => text.includes('у тебя будет доступ к коммьюнити'))).toBe(false);
  clock.set('2026-12-30T20:59:00Z');
  await start(343);
  expect(calls.at(-1)?.body.caption).toContain('Вход закроется ЧЕРЕЗ 1 ДЕНЬ');
  clock.set('2026-12-31T20:59:00Z');
  await start(346);
  expect(calls.at(-1)?.body.photo).toMatch(/holiday-new-year\.jpg$/);
  expect(calls.at(-1)?.body.caption).toContain('Вход закроется СЕГОДНЯ');
  expect((await tap('how_to_join', 346)).statusCode).toBe(200);
  expect(calls.at(-1)?.body.photo).toMatch(/holiday-gift\.jpg$/);
  clock.set('2026-12-31T21:00:00Z');
  await start(344);
  const januaryWelcome = calls.findLast((c) => c.body.chat_id === 344 && String(c.body.caption ?? c.body.text).includes('СТАРТУЕМ УЖЕ'))!;
  expect(januaryWelcome.body.caption ?? januaryWelcome.body.text).toContain('СТАРТУЕМ УЖЕ 11 ЯНВАРЯ');
  expect(calls.find((c) => c.body.chat_id === 344 && c.method === 'sendPhoto')?.body.photo).toMatch(/bot-welcome-january-2027\.jpg$/);
  expect((await tap('how_to_join', 344)).statusCode).toBe(200);
  const januaryJoin = calls.at(-1)!;
  expect(januaryJoin.body.photo).toMatch(/bot-join-january-2027\.jpg$/);
  expect(januaryJoin.body.caption).toContain('дай себе слово, что ты:');
  expect(januaryJoin.body.caption).toContain('<b>маленькие ежедневные действия к своей цели</b>');
  expect(januaryJoin.body.caption).toContain('<b>ВХОД СЕЙЧАС - ВСЕГО 33р/день (999р/мес)</b>');
  expect(januaryJoin.body.reply_markup.inline_keyboard[0][0].callback_data).toMatch(/^choose_tariff:/);
  clock.set('2027-01-08T10:00:00Z');
  expect((await api('GET', '/api/checkout/preview?tariff=m1', 344)).body).toMatchObject({
    startsOn: '2027-01-11', tariff: { price: 999 }, flows: [{ startsOn: '2027-01-01' }],
  });
  clock.set('2027-01-11T21:00:00Z');
  await start(345);
  expect(calls.at(-1)?.body.photo).toMatch(/bot-welcome-v3\.jpg$/);
  expect(calls.at(-1)?.body.caption).toContain('СТАРТ УЖЕ 14 ЯНВАРЯ');
});

it('владелица может поставить видео в приветствия всех периодов и вернуть карточки', async () => {
  clock.set('2026-12-15T13:00:00Z');
  const password = 'local-test-password';
  await prisma.adminUser.create({ data: { login: 'owner-welcome-video', role: 'owner', passwordHash: await hashPassword(password) } });
  const app = await getApp();
  const login = await app.inject({ method: 'POST', url: '/admin-api/auth/login', payload: { login: 'owner-welcome-video', password } });
  expect(login.statusCode).toBe(200);
  const cookies = Object.fromEntries(login.cookies.map(({ name, value }) => [name, value]));
  const update = (link: string) => app.inject({
    method: 'PUT', url: '/admin-api/bot/welcome-video', cookies, headers: { 'x-csrf-token': login.json().csrf }, payload: { link },
  });
  expect((await update('https://youtu.be/IqQb4Ld2dlc')).statusCode).toBe(400);
  const link = 'https://t.me/c/1234567890/42?single';
  expect((await update(link)).json()).toEqual({ link });
  await start(386);
  expect(calls.at(-1)).toMatchObject({
    method: 'copyMessage', body: {
      chat_id: 386, from_chat_id: -1001234567890, message_id: 42, parse_mode: 'HTML',
      caption: expect.stringContaining('СТАРТУЕМ УЖЕ 1 ЯНВАРЯ'),
      reply_markup: { inline_keyboard: expect.arrayContaining([[{ text: 'ХОЧУ ВСТУПИТЬ! 😍', callback_data: 'how_to_join' }]]) },
    },
  });
  expect(calls.at(-1)?.body.caption).toContain('😍 <b>ЧТО ИМЕННО МЫ ДЕЛАЕМ ВНУТРИ:</b>');
  expect(calls.at(-1)?.body.caption).toContain('<b>Смотри видео</b> или читай');
  expect(calls.at(-1)?.body.caption).toContain('/docs/pravila-kluba.pdf">ЭТОТ ФАЙЛ');
  expect(calls.at(-1)?.body.caption).not.toMatch(/youtu\.be|youtube\.com/);
  expect(calls.some(({ method }) => method === 'sendPhoto')).toBe(false);
  expect(await sendTemplate(386n, 'welcome', {}, 'test:video-preview', new Date('2026-12-30T10:00:00Z'))).toBe('sent');
  expect(calls.at(-1)).toMatchObject({
    method: 'copyMessage', body: {
      message_id: 42, caption: expect.stringContaining('ЭТОТ ФАЙЛ'),
      reply_markup: { inline_keyboard: expect.arrayContaining([[{ text: 'ХОЧУ ВСТУПИТЬ! 😍', callback_data: 'how_to_join' }]]) },
    },
  });

  for (const [at, text, id] of [
    ['2026-12-10T10:00:00Z', 'СТАРТ УЖЕ 14 ДЕКАБРЯ', 389],
    ['2027-01-02T10:00:00Z', 'СТАРТУЕМ УЖЕ 11 ЯНВАРЯ', 390],
    ['2027-01-12T10:00:00Z', 'СТАРТ УЖЕ 14 ЯНВАРЯ', 391],
  ] as const) {
    calls = [];
    clock.set(at);
    await start(id);
    expect(calls).toContainEqual(expect.objectContaining({ method: 'copyMessage', body: expect.objectContaining({ chat_id: id, message_id: 42 }) }));
    const welcomeText = calls.map(({ body }) => String(body.caption ?? body.text ?? '')).join('\n');
    expect(welcomeText).toContain(text);
    expect(welcomeText).toContain('/docs/pravila-kluba.pdf">ЭТОТ ФАЙЛ');
    expect(welcomeText).not.toMatch(/youtu\.be|youtube\.com/);
    expect(calls.some(({ method }) => method === 'sendPhoto')).toBe(false);
  }
  clock.set('2026-12-15T13:00:00Z');

  await prisma.user.update({ where: { id: 386n }, data: { username: 'bar_barash' } });
  const previous = {
    NODE_ENV: config.NODE_ENV, BOT_NEW_YEAR_WELCOME_VIDEO: config.BOT_NEW_YEAR_WELCOME_VIDEO,
    BOT_WELCOME_PREVIEW_REVISION: config.BOT_WELCOME_PREVIEW_REVISION,
  };
  try {
    Object.assign(config, { NODE_ENV: 'production', BOT_NEW_YEAR_WELCOME_VIDEO: link });
    const beforePreview = calls.length;
    await sendInitialWelcomeVideoPreview();
    await sendInitialWelcomeVideoPreview();
    expect(calls.slice(beforePreview)).toMatchObject([{ method: 'copyMessage', body: { chat_id: 386, message_id: 42 } }]);
    config.BOT_WELCOME_PREVIEW_REVISION = 'updated-welcome';
    await sendInitialWelcomeVideoPreview();
    await sendInitialWelcomeVideoPreview();
    expect(calls.slice(beforePreview + 1)).toMatchObject([{
      method: 'copyMessage', body: {
        chat_id: 386, message_id: 42, caption: expect.stringContaining('Вход закроется ЧЕРЕЗ 3 ДНЯ!'),
      },
    }]);
  } finally {
    Object.assign(config, previous);
  }

  setTelegramTransport(async (method, body) => {
    if (method === 'copyMessage') throw new TelegramError(method, 403, 'source unavailable');
    calls.push({ method, body });
    return { message_id: 1 } as never;
  });
  await start(387);
  expect(calls.at(-1)).toMatchObject({ method: 'sendPhoto', body: { photo: expect.stringMatching(/holiday-new-year\.jpg$/) } });
  expect(await sendTemplate(386n, 'welcome', {}, 'test:unavailable-video', new Date('2026-12-30T10:00:00Z'))).toBe('failed');
  expect(await prisma.user.findUniqueOrThrow({ where: { id: 386n } })).toMatchObject({ botBlocked: false });
  expect((await update('')).json()).toEqual({ link: '' });
  await start(388);
  expect(calls.at(-1)).toMatchObject({ method: 'sendPhoto', body: { photo: expect.stringMatching(/holiday-new-year\.jpg$/) } });
});

it('обновляет старую фразу в сохранённых шаблонах и отключает сообщение «Что внутри?»', async () => {
  await prisma.setting.delete({ where: { key: 'maintenance.holidayJoinRevisionV1' } });
  await prisma.botMessageTemplate.createMany({ data: [
    { key: 'holiday_inside', title: 'Что внутри?', text: 'Прежнее сообщение', enabled: true },
    { key: 'saved_copy', title: 'Сохранённый шаблон', text: 'Начало\n\n<b>А самое главное — тебе не придётся проходить этот путь одной.</b>\n\nКонец' },
    { key: 'other_copy', title: 'Другой шаблон', text: 'Тебе не придется проходить этот путь одной' },
  ] });
  await seedTemplates();
  const templates = await prisma.botMessageTemplate.findMany({ where: { key: { in: ['holiday_inside', 'saved_copy', 'other_copy'] } } });
  expect(templates.find((t) => t.key === 'holiday_inside')?.enabled).toBe(false);
  expect(templates.find((t) => t.key === 'saved_copy')?.text).toBe(`Начало\n\n<b>${TOGETHER_LINE}</b>\n\nКонец`);
  expect(templates.find((t) => t.key === 'other_copy')?.text).toBe(TOGETHER_LINE);
});

it('прикрепляет файлы карточек на /start и в предпросмотре всех личных периодов', async () => {
  const previousStaticDir = config.STATIC_MINIAPP_DIR;
  config.STATIC_MINIAPP_DIR = resolve(process.cwd(), '../miniapp/public');
  try {
    clock.set('2027-01-05T13:00:00Z');
    await start(361);
    await prisma.user.update({ where: { id: 361n }, data: { username: 'bar_barash' } });
    const welcome = calls.find(({ method }) => method === 'sendPhoto')?.body.photo;
    expect(welcome?.filename).toBe('bot-welcome-january-2027.jpg');
    expect(welcome?.file.equals(await readFile(resolve(config.STATIC_MINIAPP_DIR, 'img', welcome.filename)))).toBe(true);

    const firstCards = {
      standard: ['bot-welcome-v3.jpg', 'bot-rules.jpg'],
      december: ['bot-welcome-december-2026.jpg', 'bot-join-december-2026.jpg'],
      new_year: ['holiday-new-year.jpg', 'holiday-gift.jpg'],
      january: ['bot-welcome-january-2027.jpg', 'bot-join-january-2027.jpg'],
    } as const;
    for (const period of ['standard', 'december', 'new_year', 'january'] as const) {
      calls = [];
      expect(await sendCampaignPreview(period, 'personal')).toMatchObject({ skipped: 0, failed: 0 });
      const photos = calls.filter(({ method }) => method === 'sendPhoto').map(({ body }) => body.photo);
      expect(photos.map((photo) => photo.filename)).toEqual([...firstCards[period], 'tariffs-compare-h.jpg', 'chain-value.png']);
      for (const photo of photos) {
        expect(photo.file.equals(await readFile(resolve(config.STATIC_MINIAPP_DIR, 'img', photo.filename)))).toBe(true);
      }
    }
  } finally {
    config.STATIC_MINIAPP_DIR = previousStaticDir;
  }
});

it('праздничная рассылка соблюдает своё время, исключает покупателей из продаж и не дублирует', async () => {
  clock.set('2026-08-20T09:00:00Z');
  for (const id of [350, 351, 352]) await start(id);
  await prisma.user.update({ where: { id: 352n }, data: { marketingOptIn: false } });
  clock.set('2026-12-28T13:00:00Z');
  await buy(351);
  calls = [];

  clock.set('2026-12-31T10:59:00Z');
  await runHolidayBroadcasts();
  expect(calls).toHaveLength(0);
  clock.set('2026-12-31T11:00:00Z');
  await runHolidayBroadcasts();
  await runHolidayBroadcasts();
  expect(calls.map((c) => c.body.chat_id)).toEqual([350, 351]);
  expect(calls[0].body.caption).toContain('ЗАКРОЕТСЯ ВХОД');
  expect(calls[0].body.reply_markup.inline_keyboard[0][0].callback_data).toMatch(/^choose_tariff:/);
  expect(calls[1].body.caption).toContain('С НАСТУПАЮЩИМ 2027 ГОДОМ');
  expect(calls[1].body.reply_markup.inline_keyboard[0][0]).toMatchObject({
    text: 'Открыть сообщество 💜', web_app: { url: expect.stringMatching(/_club$/) },
  });
});

it('переоформляет сохранённые рассылки, включая поздравления без кнопки', async () => {
  const key = 'holiday_2027-01-07_greeting';
  await prisma.setting.delete({ where: { key: 'maintenance.holidayBroadcastCardsV1' } });
  await prisma.botMessageTemplate.update({ where: { key }, data: { imageUrl: null, text: 'Прежнее поздравление', buttons: [] } });
  await seedTemplates();
  const template = await prisma.botMessageTemplate.findUniqueOrThrow({ where: { key } });
  expect(template.text).toContain('<b>Жми кнопку и заходи в наше сообщество!</b>');
  expect(template.imageUrl).toContain('/img/holiday-broadcasts/2027-01-07-greeting.jpg?v=2');
  expect(template.buttons).toEqual([{ text: 'Открыть сообщество 💜', screen: 'club' }]);
  await prisma.botMessageTemplate.update({ where: { key }, data: { title: 'Правка в админке' } });
  await seedTemplates();
  expect((await prisma.botMessageTemplate.findUniqueOrThrow({ where: { key } })).title).toBe('Правка в админке');
});

it('заменяет текст 25 декабря в сохранённой рассылке', async () => {
  const key = 'holiday_2026-12-25';
  await prisma.setting.delete({ where: { key: 'maintenance.december25BroadcastCopyV1' } });
  const old = await prisma.botMessageTemplate.update({ where: { key }, data: { text: 'Прежний текст' } });
  await seedTemplates();
  const updated = await prisma.botMessageTemplate.findUniqueOrThrow({ where: { key } });
  expect(updated.text).toContain('Помнишь меня?)');
  expect(updated.text).toContain('ВХОД ЗАКРОЕТСЯ {days_left}');
  expect(updated.imageUrl).toBe(old.imageUrl);
  expect(updated.buttons).toEqual(old.buttons);
});

it('анонс челленджа получают и покупатели, дожим — после утверждения и только получателям анонса', async () => {
  clock.set('2026-08-20T09:00:00Z');
  for (const id of [356, 357, 358]) await start(id);
  await prisma.user.update({ where: { id: 358n }, data: { marketingOptIn: false } });
  await buy(357);
  calls = [];

  clock.set('2026-12-03T14:34:59Z');
  await runDecemberChallengeBroadcast();
  expect(calls).toHaveLength(0);
  clock.set('2026-12-03T14:35:00Z');
  await runDecemberChallengeBroadcast();
  await runDecemberChallengeBroadcast();
  expect(calls.map(({ method, body }) => [method, body.chat_id])).toEqual([
    ['sendPhoto', 356], ['sendMessage', 356], ['sendPhoto', 357], ['sendMessage', 357],
  ]);
  expect(calls[0].body.photo).toMatch(/challenge-prep-2027\.jpg$/);
  for (const c of [calls[1], calls[3]]) {
    expect(c.body.text).toContain('<b>УЖЕ 7 ДЕКАБРЯ</b>');
    expect(c.body.reply_markup.inline_keyboard).toEqual([[{
      text: 'ХОЧУ ВСТУПИТЬ!', callback_data: expect.stringMatching(/^choose_tariff:/),
    }]]);
  }
  const app = await getApp();
  const tap = await app.inject({
    method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret },
    payload: { callback_query: { id: 'challenge-tariffs', from: { id: 357 }, data: calls[3].body.reply_markup.inline_keyboard[0][0].callback_data, message: { chat: { id: 357 } } } },
  });
  expect(tap.statusCode).toBe(200);
  expect(sent().at(-1)).toMatch(/выбери свой тариф/i);

  await start(359);
  await start(360);
  await prisma.botMessageLog.createMany({ data: [
    { userId: 359n, templateKey: DECEMBER_ANNOUNCEMENT_KEY, dedupeKey: 'preview:holiday:challenge:359', status: 'sent' },
    { userId: 360n, templateKey: DECEMBER_ANNOUNCEMENT_KEY, dedupeKey: challengeBroadcastPrefix(DECEMBER_ANNOUNCEMENT_KEY) + '360', status: 'failed' },
  ] });
  calls = [];
  clock.set('2026-12-04T15:00:00Z');
  await runDecemberChallengeBroadcast();
  expect(calls).toHaveLength(0);
  await prisma.botMessageTemplate.update({ where: { key: DECEMBER_CHALLENGE_BROADCASTS[1].key }, data: { approved: true } });
  await runDecemberChallengeBroadcast();
  await runDecemberChallengeBroadcast();
  expect(calls.map(({ body }) => body.chat_id)).toEqual([356, 357]);
  expect(sent().every((text) => text.includes('А что ты хочешь оставить в 2026?'))).toBe(true);
});

it('через сутки отправляет анонс после первого входа, меняет его с 8 декабря и выключает после 14 декабря', async () => {
  clock.set('2026-12-03T09:00:00Z');
  await start(370);
  clock.set('2026-12-04T09:00:00Z');
  for (const id of [370, 371, 372, 373, 374]) await start(id);
  await buy(372);
  await prisma.user.update({ where: { id: 373n }, data: { marketingOptIn: false } });
  await prisma.botMessageLog.create({ data: {
    userId: 374n, templateKey: DECEMBER_ANNOUNCEMENT_KEY,
    dedupeKey: challengeBroadcastPrefix(DECEMBER_ANNOUNCEMENT_KEY) + '374', status: 'sent',
  } });
  clock.set('2026-12-04T19:00:00Z');
  await start(371);
  calls = [];

  clock.set('2026-12-05T08:59:59Z');
  await runDecemberChallengeBroadcast();
  expect(calls).toHaveLength(0);
  clock.set('2026-12-05T09:00:00Z');
  await runDecemberChallengeBroadcast();
  await runDecemberChallengeBroadcast();
  expect(calls.map(({ method, body }) => [method, body.chat_id])).toEqual([
    ['sendPhoto', 371], ['sendMessage', 371], ['sendPhoto', 372], ['sendMessage', 372],
  ]);
  expect(calls[0].body.photo).toMatch(/challenge-prep-2027\.jpg$/);
  expect(calls[1].body.text).toContain('СТАРТ УЖЕ В ПОНЕДЕЛЬНИК!');
  expect(calls[1].body.reply_markup.inline_keyboard[0][0]).toMatchObject({
    text: 'ХОЧУ ВСТУПИТЬ!', callback_data: expect.stringMatching(/^choose_tariff:/),
  });

  clock.set('2026-12-06T09:00:00Z');
  await start(375);
  clock.set('2026-12-06T21:00:00Z');
  await start(376);
  calls = [];
  clock.set('2026-12-07T09:00:00Z');
  await runDecemberChallengeBroadcast();
  expect(calls.map(({ body }) => body.chat_id)).toEqual([375, 375]);
  expect(calls[1].body.text).toContain('СЕГОДНЯ, 7 ДЕКАБРЯ,');
  expect(calls[1].body.text).toContain('СТАРТ СЕГОДНЯ!');
  calls = [];
  clock.set('2026-12-07T21:00:00Z');
  await runDecemberChallengeBroadcast();
  await runDecemberChallengeBroadcast();
  expect(calls.map(({ body }) => body.chat_id)).toEqual([376, 376]);
  expect(calls[0].body.photo).toMatch(/challenge-prep-2027\.jpg$/);
  expect(calls[1].body.text).toContain('<b>СЕЙЧАС</b> в клубе стартует тематический челлендж:');
  expect(calls[1].body.text).toContain('<b>ТЫ ЕЩЕ УСПЕЕШЬ ПОПАСТЬ!</b>');
  expect(calls[1].body.reply_markup.inline_keyboard[0][0]).toMatchObject({
    text: 'ХОЧУ ВСТУПИТЬ!', callback_data: expect.stringMatching(/^choose_tariff:/),
  });
  expect(await prisma.botMessageLog.findUnique({
    where: { dedupeKey: challengeBroadcastPrefix(DECEMBER_ANNOUNCEMENT_KEY) + '376' },
  })).toMatchObject({ templateKey: DECEMBER_LATE_ANNOUNCEMENT_KEY, status: 'sent' });

  clock.set('2026-12-13T09:00:00Z');
  await start(377);
  clock.set('2026-12-13T21:00:00Z');
  await start(378);
  calls = [];
  clock.set('2026-12-14T09:00:00Z');
  await runDecemberChallengeBroadcast();
  expect(calls.map(({ body }) => body.chat_id)).toEqual([377, 377]);
  calls = [];
  clock.set('2026-12-14T21:00:00Z');
  await runDecemberChallengeBroadcast();
  expect(calls).toHaveLength(0);
});

it('владелица может отправить себе выбранный период и рассылки по базе без смены подписки', async () => {
  await start(353);
  await start(354);
  await buy(353);
  await prisma.user.update({ where: { id: 353n }, data: { username: 'bar_barash', allowsWrite: true, marketingOptIn: false } });
  await prisma.user.update({ where: { id: 354n }, data: { username: 'barashkova_a' } });
  const before = await prisma.subscription.findFirstOrThrow({ where: { userId: 353n } });
  const password = 'local-test-password';
  await prisma.adminUser.create({ data: { login: 'owner-preview', role: 'owner', passwordHash: await hashPassword(password) } });
  const app = await getApp();
  const login = await app.inject({ method: 'POST', url: '/admin-api/auth/login', payload: { login: 'owner-preview', password } });
  expect(login.statusCode).toBe(200);
  const cookies = Object.fromEntries(login.cookies.map((cookie) => [cookie.name, cookie.value]));
  const preview = (group: 'personal' | 'broadcasts' | 'december_challenge') => app.inject({
    method: 'POST', url: '/admin-api/bot/campaign-preview', cookies, headers: { 'x-csrf-token': login.json().csrf },
    payload: { period: 'new_year', group },
  });
  calls = [];
  expect((await preview('personal')).json()).toEqual({ sent: 14, skipped: 0, failed: 0 });
  expect(sent().some((text) => text.includes(TOGETHER_LINE))).toBe(true);
  expect(sent().some((text) => text.includes('у тебя будет доступ к коммьюнити'))).toBe(false);
  expect(sent().some((text) => text.includes('СТАРТУЕМ УЖЕ 1 ЯНВАРЯ'))).toBe(true);
  expect(sent().some((text) => text.includes('ТВОЯ СКИДКА СКОРО СГОРИТ'))).toBe(true);
  const beforeBroadcasts = calls.length;
  expect((await preview('broadcasts')).json()).toEqual({ sent: 17, skipped: 0, failed: 0 });
  const broadcasts = calls.slice(beforeBroadcasts);
  expect(broadcasts).toHaveLength(HOLIDAY_BROADCAST_TEMPLATES.length);
  expect(new Set(broadcasts.map(({ body }) => body.photo)).size).toBe(17);
  for (const [index, template] of HOLIDAY_BROADCAST_TEMPLATES.entries()) {
    const { method, body } = broadcasts[index];
    expect(method).toBe('sendPhoto');
    expect(body.photo).toBe(template.imageUrl.replace('{public_url}', config.PUBLIC_URL));
    expect(body.caption).toMatch(/👇🏼 <b>Жми кнопку[^<]+<\/b>$/);
    expect(body.reply_markup.inline_keyboard.flat()).toHaveLength(1);
    const button = body.reply_markup.inline_keyboard[0][0];
    if (template.isMarketing) expect(button.callback_data).toMatch(/^choose_tariff:/);
    else expect(button.web_app.url).toMatch(/_club$/);
  }
  expect(broadcasts[0].body.caption).toContain('двигаться вместе всегда быстрее и легче');
  expect(broadcasts[0].body.caption).toContain('<b>Помнишь меня?)</b> я тут по делу.');
  expect(broadcasts[0].body.caption).toContain('ВХОД ЗАКРОЕТСЯ ЧЕРЕЗ 6 ДНЕЙ');
  expect(broadcasts[0].body.caption).toMatch(/😍👇🏼 <b>Жми кнопку и попадай к нам!<\/b>$/);
  expect(broadcasts[1].body.caption).toContain('спящие особы');
  expect(broadcasts[1].body.caption).toContain('<b>ты и сам начнёшь расти!</b> 😍');
  expect(broadcasts.every(({ body }) => !body.caption.includes('ты и сам начнёшь расти.'))).toBe(true);
  expect(broadcasts.every(({ body }) => !body.caption.includes('спящие совы'))).toBe(true);
  expect(broadcasts[2].body.photo).toMatch(/2026-12-27\.jpg\?v=3$/);
  expect(broadcasts[1].body.caption).toContain('всего 999 ₽ в месяц');
  expect(broadcasts[1].body.caption).toContain('станешь таким.\n\nА если');
  expect(broadcasts.find(({ body }) => body.photo.endsWith('/2027-01-07.jpg?v=2'))?.body.caption).toMatch(/^<b>С Рождеством тебя!<\/b>/);
  expect((await preview('december_challenge')).json()).toEqual({ sent: 5, skipped: 0, failed: 0 });
  expect(sent().some((text) => text.includes('Сегодня стартуем!'))).toBe(true);
  expect(sent().some((text) => text.includes('ТЫ ЕЩЕ УСПЕЕШЬ ПОПАСТЬ!'))).toBe(true);
  const templates = await app.inject({ method: 'GET', url: '/admin-api/bot/templates', cookies });
  expect(templates.json().find((t: { key: string }) => t.key === DECEMBER_ANNOUNCEMENT_KEY)).toMatchObject({
    scheduledAt: '2026-12-03T17:35:00+03:00', stats: { sent: 0 },
  });
  expect(templates.json().find((t: { key: string }) => t.key === DECEMBER_LATE_ANNOUNCEMENT_KEY)).toMatchObject({
    afterEntry: true, stats: { sent: 0 },
  });
  expect(calls.every((c) => c.body.chat_id === 353)).toBe(true);
  expect(await prisma.subscription.findUnique({ where: { id: before.id } })).toEqual(before);
});

async function buy(userId: number) {
  await api('POST', '/api/consents', userId, { kinds: ['offer', 'personal_data'] });
  const co = await api('POST', '/api/checkout', userId, { tariffId: 'm1', idempotencyKey: `buy-${userId}-${Date.now()}` });
  expect(co.status).toBe(200);
  const data = { order_num: co.body.paymentId, order_id: `pd-${co.body.paymentId}`, sum: `${co.body.amount}.00`, payment_status: 'success', customer_extra: `tg:${userId}`, subscription_id: 'pd-sub' };
  await handleWebhook(paymentProvider().parseWebhook({ sign: signMock(data) }, data), JSON.stringify(data));
  return co.body.amount as number;
}

describe('после оплаты', () => {
  it('сообщение: анкета до старта + личная ссылка в общий чат (чат открыт сразу, даже если привязан к другому потоку)', async () => {
    clock.set('2026-10-21T09:00:00Z');
    const other = await prisma.flow.create({ data: { startsOn: new Date('2026-10-01T00:00:00Z'), endsOn: new Date('2026-10-31T00:00:00Z'), title: 'Октябрь 2026' } });
    await prisma.telegramChat.create({ data: { kind: 'flow', flowId: other.id, telegramChatId: -100777n, title: 'Чат «Ноябрь»' } });
    setTelegramTransport(async (method, body) => {
      calls.push({ method, body });
      return (method === 'createChatInviteLink' ? { invite_link: 'https://t.me/+invite777' } : { message_id: 1 }) as never;
    });
    await prisma.user.create({ data: { id: 950n, firstName: 'Аня', allowsWrite: true } });
    await buy(950);
    await deliverPaymentAccess();
    const msg = calls.find((c) => c.method === 'sendMessage' && Number(c.body.chat_id) === 950 && String(c.body.text).includes('Скорее заполняй анкету'))!;
    expect(msg).toBeTruthy();
    expect(String(msg.body.text)).not.toContain('определена в пару'); // 14.11: без скобок про пару
    expect(String(msg.body.text)).toContain('https://t.me/+invite777');
    expect(String(msg.body.text)).toContain('Добро пожаловать');
    const kb = (msg.body.reply_markup as { inline_keyboard: { text: string; url?: string; web_app?: unknown }[][] }).inline_keyboard.flat();
    expect(kb.find((b) => b.text.startsWith('Зайти в чат'))?.url).toBe('https://t.me/+invite777');
    expect(kb.find((b) => b.text.startsWith('Заполнить анкету'))?.web_app).toBeTruthy();
    // в разделе «Сообщество» чат потока открыт
    expect((await api('GET', '/api/club', 950)).body.flowChat).toMatchObject({ title: 'Чат «Ноябрь»' });
  });
});

describe('проверка на себе', () => {
  it('купила → «Начать путь заново» → снова тарифы → дожим приходит', async () => {
    const { startOver } = await import('../src/modules/startOver');
    clock.set('2026-10-21T09:00:00Z');
    await start(960);
    await api('POST', '/api/offer/start', 960);
    await buy(960);
    await startOver(960n);
    calls = [];
    clock.set('2026-10-21T12:00:00Z');
    await api('POST', '/api/offer/start', 960);
    await runPrePurchaseChains(new Date('2026-10-21T12:11:00Z'));
    expect(sent().some((t) => t.includes('получилось посмотреть'))).toBe(true);
  });
});

describe('дожимная цепочка до оплаты', () => {
  it('сообщение 1 — на каждый /start; 2–7 по таймеру из реальных цен; пропущенные не досылаются; после оплаты — тишина', async () => {
    clock.set('2026-10-21T09:00:00Z');
    await start(300);
    await start(300);
    expect(sent()[0]).toContain('на связи Настя');
    expect(sent()[1]).toContain('на связи Настя');
    const app0 = await getApp();
    await app0.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: { message: { message_id: 3, chat: { id: 300, type: 'private' }, from: { id: 300 }, text: '/start hello' } } });
    expect(sent()[2]).toContain('на связи Настя');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: 300n } })).marketingOptIn).toBe(true);
    calls = [];

    await api('POST', '/api/offer/start', 300); // первый показ предложения: таймер на сервере
    const at = (m: number) => new Date(Date.parse('2026-10-21T09:00:00Z') + m * 60_000);
    // нажала «Ознакомился, как вступить?» сама — автоматически второе сообщение не приходит
    await prisma.botMessageLog.create({ data: { userId: 300n, templateKey: 'how_to_join', dedupeKey: 'how_to_join:300:click', status: 'sent', sentAt: at(1) } });
    await runPrePurchaseChains(at(5));
    expect(sent()).toHaveLength(0);
    await runPrePurchaseChains(at(11));
    await runPrePurchaseChains(at(12));
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain('получилось посмотреть');
    await runPrePurchaseChains(at(61));
    const photo = calls.find((c) => c.method === 'sendPhoto')!;
    expect(photo.body.photo).toMatch(/\/img\/chain-value\.png$/);
    expect(photo.body.caption).toContain('всего за 999 ₽ в месяц');
    // сервер «лежал» с 61-й по 152-ю минуту: 04 не досылаем, приходит только актуальное 05
    await runPrePurchaseChains(at(152));
    expect(sent().at(-1)).toContain('ЧТО Ж, Я ВИЖУ');
    await runPrePurchaseChains(at(171));
    expect(sent().at(-1)).toContain('2 990 ₽ → 8 970 ₽');
    await runPrePurchaseChains(at(181));
    expect(sent().at(-1)).toContain('ТВОЯ СКИДКА СГОРЕЛА');
    expect(sent()).toHaveLength(5);
    expect(sent().join('\n')).not.toContain('ОСТАЛСЯ ВСЕГО ЧАС');
    // кнопки ведут на тарифы
    // 14.11: кнопка дожимного — не в приложение, а следующим сообщением «Выбери свой тариф» в боте; клик засчитан сообщению
    const btn = calls.at(-1)!.body.reply_markup.inline_keyboard[0][0];
    expect(btn.web_app).toBeUndefined();
    expect(btn.callback_data).toMatch(/^choose_tariff:[0-9a-f]{32}$/);
    const app1 = await getApp();
    await app1.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: { callback_query: { id: 'q7', from: { id: 300 }, data: btn.callback_data, message: { chat: { id: 300 } } } } });
    expect(sent().at(-1)).toContain('Выбери свой тариф');
    expect(await prisma.botMessageLog.count({ where: { userId: 300n, templateKey: 'chain_07', clickedAt: { not: null } } })).toBe(1);

    await runPrePurchaseChains(at(180 + 1 * 24 * 60 + 1));
    expect(sent().at(-1)).toMatch(/^спишь?/);
    expect(sent().at(-1)).not.toContain('👀');
    // «вернуть скидку через сторис» выключено (02.11): скидка и так возвращается при новом заходе
    await runPrePurchaseChains(at(180 + 2 * 24 * 60 + 1));
    expect(sent().join('\n')).not.toContain('ВЕРНУТЬ СКИДКУ');
    // 03.11: ещё три коротких — каждые сутки после «спишь?»
    expect(sent().at(-1)).toContain('Ты опять это сделал');
    await runPrePurchaseChains(at(180 + 3 * 24 * 60 + 1));
    expect(sent().at(-1)).toContain('Я все еще жду тебя');
    clock.set(at(180 + 4 * 24 * 60 + 1).toISOString());
    await runPrePurchaseChains(at(180 + 4 * 24 * 60 + 1));
    expect(sent().at(-1)).toContain('Неожиданно');
    expect(await prisma.botMessageLog.count({ where: { userId: 300n, templateKey: { startsWith: 'chain_' }, status: 'sent' } })).toBe(9);
    // статистика в админке: оплата после «Неожиданно…» засчитывается этому сообщению
    await prisma.payment.create({ data: { userId: 300n, kind: 'initial', status: 'paid', amount: 999, paidAt: at(180 + 4 * 24 * 60 + 30), idempotencyKey: 'bot-stat-300' } });
    const { homeBot } = await import('../src/modules/adminHome');
    const stat = await homeBot({ from: '2026-10-20', to: '2026-10-31' } as never);
    expect(stat.top[0]).toMatchObject({ key: 'chain_14', paid: 1 });
    expect(stat.all.find((x) => x.key === 'chain_02')).toMatchObject({ sent: 1, paid: 0 });
    await prisma.payment.deleteMany({ where: { idempotencyKey: 'bot-stat-300' } });

    // тестовая оплата (проверка владелицы после «Начать путь заново») покупкой не считается — цепочка идёт
    clock.set('2026-10-21T09:00:00Z');
    await start(302);
    await api('POST', '/api/offer/start', 302);
    await prisma.payment.create({ data: { userId: 302n, kind: 'initial', status: 'paid', amount: 999, test: true, paidAt: at(1), idempotencyKey: 'test-pay-302' } });
    calls = [];
    await runPrePurchaseChains(at(12));
    expect(sent().some((t) => t.includes('получилось посмотреть'))).toBe(true);
    await prisma.priceOffer.updateMany({ where: { userId: 302n }, data: { consumedAt: at(13) } });

    // оплатившему цепочка не идёт
    clock.set('2026-10-21T09:00:00Z');
    await start(301);
    await api('POST', '/api/offer/start', 301);
    clock.set(at(30));
    await buy(301);
    calls = [];
    await runPrePurchaseChains(at(61));
    await runPrePurchaseChains(at(181));
    expect(sent()).toHaveLength(0);

    // тестовая оплата (TestMode у CloudPayments или пометка в админке) не входит в выручку и подписки
    const range = { from: new Date('2026-10-01T00:00:00Z'), to: new Date('2026-11-01T00:00:00Z') };
    expect((await dashboard(range)).revenue).toBeGreaterThan(0);
    await prisma.payment.updateMany({ where: { userId: 301n }, data: { test: true } });
    await prisma.subscription.updateMany({ where: { userId: 301n }, data: { test: true } });
    const d = await dashboard(range);
    expect(d).toMatchObject({ revenue: 0, payments: 0, liveSubscriptions: 0, mrr: 0 });
    const cp = new CloudPaymentsProvider();
    expect(cp.parseWebhook({}, { __kind: 'pay', TestMode: '1', InvoiceId: 'x' }).test).toBe(true);
    expect(cp.parseWebhook({}, { __kind: 'pay', TestMode: '0', InvoiceId: 'x' }).test).toBe(false);
  });

  it('не дошла до тарифов за 10 минут после /start — таймер запускается сам и цепочка идёт; давним /start — нет', async () => {
    clock.set('2026-10-21T09:00:00Z');
    await start(310);
    clock.set('2026-10-19T09:00:00Z');
    await start(311); // нажала /start двое суток назад — таймер задним числом не включаем
    calls = [];
    const at = (m: number) => new Date(Date.parse('2026-10-21T09:00:00Z') + m * 60_000);
    await runPrePurchaseChains(at(5));
    expect(await prisma.priceOffer.count({ where: { userId: 310n } })).toBe(0);
    expect(sent()).toHaveLength(0);
    // 12.11: «Ознакомился, как вступить?» не нажала — через 7 минут «как вступить» приходит само, один раз
    await runPrePurchaseChains(at(7));
    await runPrePurchaseChains(at(8));
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain('Ого, смело');
    await runPrePurchaseChains(at(10));
    const offer = await prisma.priceOffer.findFirstOrThrow({ where: { userId: 310n, kind: 'intro' } });
    expect(offer.startedAt).toEqual(at(10));
    expect(sent()).toHaveLength(1);
    await runPrePurchaseChains(at(21));
    expect(sent()).toHaveLength(2);
    expect(sent()[1]).toContain('получилось посмотреть');
    expect(await prisma.priceOffer.count({ where: { userId: 311n } })).toBe(0);
    // открыла тарифы позже — таймер тот же, не сбрасывается
    clock.set(at(40));
    expect((await api('POST', '/api/offer/start', 310)).status).toBe(200);
    expect((await prisma.priceOffer.findFirstOrThrow({ where: { userId: 310n, kind: 'intro' } })).startedAt).toEqual(at(10));
  });

  it('через семь минут без клика присылает второе сообщение во всех четырёх периодах', async () => {
    const { runWelcomeFollowups } = await import('../src/jobs/chains');
    const app = await getApp();
    const periods = [
      ['2026-12-04T09:00:00Z', 313, 'bot-join-december-2026.jpg'],
      ['2026-12-28T09:00:00Z', 314, 'holiday-gift.jpg'],
      ['2027-01-04T09:00:00Z', 315, 'bot-join-january-2027.jpg'],
      ['2027-01-12T09:00:00Z', 316, 'bot-rules.jpg'],
    ] as const;
    for (const [date, id, photo] of periods) {
      clock.set(date);
      await start(id);
      calls = [];
      clock.set(new Date(Date.parse(date) + 419_000));
      expect((await runWelcomeFollowups()).sent).toBe(0);
      expect(calls).toHaveLength(0);
      clock.set(new Date(Date.parse(date) + 420_000));
      expect((await runWelcomeFollowups()).sent).toBe(1);
      const offer = calls.find(({ method, body }) => method === 'sendPhoto' && body.chat_id === id)!;
      expect(offer.body.photo).toContain(photo);
      expect(offer.body.reply_markup.inline_keyboard[0][0]).toMatchObject({ text: 'КУПИТЬ ВХОД 🔥', callback_data: expect.stringMatching(/^choose_tariff:/) });
      expect((await runWelcomeFollowups()).sent).toBe(0);
      await app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: {
        callback_query: { id: `join-after-auto-${id}`, from: { id }, data: 'how_to_join', message: { chat: { id } } },
      } });
      expect(calls.filter(({ method }) => method === 'sendPhoto')).toHaveLength(1);
    }
  });

  it('каждый новый /start некупившей — цепочка заново с нуля; купившей — не трогаем (14.11)', async () => {
    clock.set('2026-10-21T09:00:00Z');
    await start(320);
    const at = (m: number) => new Date(Date.parse('2026-10-21T09:00:00Z') + m * 60_000);
    calls = [];
    await runPrePurchaseChains(at(7));
    await runPrePurchaseChains(at(10));
    await runPrePurchaseChains(at(21));
    expect(sent()).toHaveLength(2);
    const first = await prisma.priceOffer.findFirstOrThrow({ where: { userId: 320n, kind: 'intro' } });
    // через двое суток снова нажала /start — всё сначала: «как вступить», новый таймер, 02
    const day2 = (m: number) => new Date(Date.parse('2026-10-23T09:00:00Z') + m * 60_000);
    clock.set(day2(0));
    await start(320);
    expect(await prisma.priceOffer.count({ where: { userId: 320n, kind: 'intro' } })).toBe(0);
    calls = [];
    await runPrePurchaseChains(day2(7));
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toContain('Ого, смело');
    await runPrePurchaseChains(day2(10));
    const second = await prisma.priceOffer.findFirstOrThrow({ where: { userId: 320n, kind: 'intro' } });
    expect(second.id).not.toBe(first.id);
    expect(second.startedAt).toEqual(day2(10));
    await runPrePurchaseChains(day2(21));
    expect(sent()).toHaveLength(2);
    expect(sent()[1]).toContain('получилось посмотреть');
    // купила — /start цепочку не перезапускает
    await prisma.payment.create({ data: { userId: 320n, kind: 'initial', status: 'paid', amount: 999, tariffId: 'm1', paidAt: day2(30), idempotencyKey: 'restart-320' } });
    const before = (await prisma.user.findUniqueOrThrow({ where: { id: 320n } })).chainStartedAt;
    clock.set(day2(60));
    await start(320);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: 320n } })).chainStartedAt).toEqual(before);
  });

  it('/stop прекращает цепочку; старты в боте 11.11 и дальше каждые 4 дня: послезавтра, завтра + СТАРТ, сегодня', async () => {
    const { nextMarketingStart } = await import('../src/modules/promos');
    expect(['2026-11-07', '2026-11-11', '2026-11-12', '2026-11-15', '2026-11-16'].map((d) => nextMarketingStart(d as never, new Date('2026-11-01T00:00:00Z')))).toEqual(['2026-11-11', '2026-11-11', '2026-11-15', '2026-11-15', '2026-11-19']);
    // 12.11: старт 23.11 перенесён на 22.11, дальше 27.11 как было
    const before = new Date('2026-11-19T10:00:00Z');
    expect(['2026-11-19', '2026-11-20', '2026-11-22', '2026-11-23', '2026-11-27', '2026-11-28'].map((d) => nextMarketingStart(d as never, before))).toEqual(['2026-11-19', '2026-11-22', '2026-11-22', '2026-11-27', '2026-11-27', '2026-12-01']);
    // 19.11: набор на 19-е закрыт досрочно — с этого момента ближайший старт 22-е; купившие раньше остаются на 19-м
    expect(['2026-11-15', '2026-11-19'].map((d) => nextMarketingStart(d as never, new Date('2026-11-19T17:00:00Z')))).toEqual(['2026-11-15', '2026-11-22']);
    expect(nextMarketingStart('2026-11-17' as never, new Date('2026-11-19T17:00:00Z'))).toBe('2026-11-22');
    expect(nextMarketingStart('2026-11-17' as never, new Date('2026-11-17T09:00:00Z'))).toBe('2026-11-19');
    clock.set('2026-11-01T09:00:00Z');
    await start(400);
    expect(String(calls.at(-1)!.body.caption ?? calls.at(-1)!.body.text)).toContain('СТАРТ УЖЕ 11 НОЯБРЯ 🔥‼️\nВХОД ЗАКРОЕТСЯ ЧЕРЕЗ 10 ДНЕЙ!');
    await start(401);
    await start(402);
    const app = await getApp();
    await app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: { message: { message_id: 2, chat: { id: 402, type: 'private' }, from: { id: 402 }, text: '/stop' } } });
    clock.set('2026-11-09T08:00:00Z');
    await start(403); // пришёл в день отправки — «послезавтра» ему не положено
    const to = (needle: string) => calls.filter((c) => String(c.body.text ?? c.body.caption).includes(needle)).map((c) => Number(c.body.chat_id)).sort();
    calls = [];
    await runPrePurchaseChains(new Date('2026-11-09T08:30:00Z')); // 11:30 МСК — ещё рано
    expect(to('СТАРТ УЖЕ ПОСЛЕЗАВТРА')).toEqual([]);
    await runPrePurchaseChains(new Date('2026-11-09T09:30:00Z'));
    await runPrePurchaseChains(new Date('2026-11-09T10:30:00Z'));
    expect(to('СТАРТ УЖЕ ПОСЛЕЗАВТРА — 11 ноября')).toEqual([400, 401]);
    calls = [];
    await runPrePurchaseChains(new Date('2026-11-10T09:30:00Z'));
    expect(to('ЗАВТРА, 11 ноября, СТАРТУЕМ')).toEqual([400, 401, 403]);
    expect(to('ВЕРНУЛА ТВОЮ СКИДКУ')).toEqual([400, 401, 403]);
    expect(sent().join(' ')).toContain('1 месяц: 2 990 ₽ → 999 ₽');

    // промокод СТАРТ: действует с 10.11 до конца 11.11, только акционная цена
    clock.set('2026-11-10T12:00:00Z');
    expect((await api('POST', '/api/promo/apply', 400, { code: ' старт ' })).body).toMatchObject({ ok: true, code: 'СТАРТ' });
    const st = await api('GET', '/api/offer', 400);
    expect(st.body.offer).toMatchObject({ active: true, kind: 'promo', promoCode: 'СТАРТ' });
    expect(st.body.tariffs.map((t: { price: number }) => t.price)).toEqual([999, 2990, 3990]);
    expect(await buy(400)).toBe(999);
    const red = await prisma.promoRedemption.findFirstOrThrow({ where: { userId: 400n } });
    expect(red.paymentId).not.toBeNull();
    // день старта: «Сегодня старт» — всем, кто ещё не купил
    calls = [];
    await runPrePurchaseChains(new Date('2026-11-11T09:30:00Z'));
    expect(to('СЕГОДНЯ СТАРТ — 11 ноября')).toEqual([401, 403]);
    clock.set('2026-11-12T09:00:00Z');
    expect((await api('POST', '/api/promo/apply', 401, { code: 'СТАРТ' })).body.code).toBe('promo_expired');
    expect((await api('POST', '/api/promo/apply', 401, { code: 'НЕТТАКОГО' })).body.code).toBe('promo_not_found');
    // не успела к своему старту — про следующие старты (15.11) уже не пишем; новичок 12.11 получает свой 15.11
    clock.set('2026-11-12T09:00:00Z');
    await start(404);
    expect(String(calls.at(-1)!.body.caption ?? calls.at(-1)!.body.text)).toContain('СТАРТ УЖЕ 15 НОЯБРЯ 🔥‼️\nВХОД ЗАКРОЕТСЯ ЧЕРЕЗ 3 ДНЯ!');
    calls = [];
    await runPrePurchaseChains(new Date('2026-11-12T09:30:00Z'));
    expect(to('ПОСЛЕЗАВТРА')).toEqual([]);
    await runPrePurchaseChains(new Date('2026-11-13T09:30:00Z'));
    expect(to('СТАРТ УЖЕ ПОСЛЕЗАВТРА — 15 ноября')).toEqual([404]);
    // 14.11: в сам день старта набор ещё идёт — «ВХОД ЗАКРОЕТСЯ СЕГОДНЯ!»; на следующий поток — со следующего дня
    clock.set('2026-11-15T09:00:00Z');
    await start(405);
    expect(String(calls.at(-1)!.body.caption ?? calls.at(-1)!.body.text)).toContain('СТАРТ УЖЕ 15 НОЯБРЯ 🔥‼️\nВХОД ЗАКРОЕТСЯ СЕГОДНЯ!');
    clock.set('2026-11-16T09:00:00Z');
    await start(406);
    expect(String(calls.at(-1)!.body.caption ?? calls.at(-1)!.body.text)).toContain('СТАРТ УЖЕ 19 НОЯБРЯ 🔥‼️\nВХОД ЗАКРОЕТСЯ ЧЕРЕЗ 3 ДНЯ!');
  });

  it('«Вернуть скидку»: заявка на сторис → проверка → одноразовый персональный промокод', async () => {
    clock.set('2026-10-21T09:00:00Z');
    await start(500);
    await start(501);
    const card = await (await getApp()).inject({ method: 'GET', url: '/api/public/story-card.png' });
    expect(card.statusCode).toBe(200);
    expect(card.headers['content-type']).toBe('image/png');
    const shot = async (ownerId: number) => (await prisma.mediaFile.create({ data: { ownerId: BigInt(ownerId), storageKey: `media/test-${ownerId}.jpg`, mime: 'image/jpeg', size: 1 } })).id;
    const shot500 = await shot(500);
    expect((await api('POST', '/api/story-requests', 500, { instagram: 'anya.fit' })).status).toBe(400); // без скриншота нельзя
    expect((await api('POST', '/api/story-requests', 500, { mediaId: shot500, instagram: 'not a nick!' })).status).toBe(400);
    expect((await api('POST', '/api/story-requests', 501, { mediaId: shot500 })).body.code).toBe('media_not_found'); // чужой файл
    const req = await api('POST', '/api/story-requests', 500, { mediaId: shot500, instagram: '@anya.fit' });
    expect(req.body.request).toMatchObject({ status: 'pending', instagram: 'anya.fit' });
    expect((await api('POST', '/api/story-requests', 500, { mediaId: shot500 })).body.code).toBe('story_pending');
    // владелец получает заявку в служебном боте (подписка по секретной ссылке) и одной кнопкой высылает промокод
    expect(adminCalls).toHaveLength(0); // никто не подписан
    const admin = await getApp();
    const hook = (payload: object) => admin.inject({ method: 'POST', url: '/api/telegram/admin-webhook', headers: { 'x-telegram-bot-api-secret-token': adminBotSecret() }, payload });
    expect((await admin.inject({ method: 'POST', url: '/api/telegram/admin-webhook', payload: {} })).statusCode).toBe(401);
    await hook({ message: { chat: { id: 77, type: 'private' }, text: '/start wrong' } });
    await hook({ message: { chat: { id: 77, type: 'private' }, text: `/start ${adminBotLinkCode()}` } });
    const req2 = await api('POST', '/api/story-requests', 501, { mediaId: await shot(501), instagram: 'masha' });
    const adminCard = adminCalls.find((c) => c.method === 'sendPhoto' && String(c.body.caption).includes('@masha'))!;
    expect(adminCard.body.photo).toMatch(/\/api\/media\/.+sig=/);
    expect(adminCard.body.chat_id).toBe(77);
    expect(adminCard.body.reply_markup.inline_keyboard[0][0]).toMatchObject({ text: '✅ Выслать промокод', callback_data: `sa:${req2.body.request.id}` });
    await hook({ callback_query: { id: 'q0', from: { id: 99 }, data: `sa:${req2.body.request.id}`, message: { chat: { id: 99 }, message_id: 5 } } }); // чужой чат
    expect((await api('GET', '/api/story-requests/mine', 501)).body.request.status).toBe('pending');
    await hook({ callback_query: { id: 'q1', from: { id: 77 }, data: `sa:${req2.body.request.id}`, message: { chat: { id: 77 }, message_id: 5, caption: 'заявка', photo: [{}] } } });
    const mine2 = (await api('GET', '/api/story-requests/mine', 501)).body.request;
    expect(mine2.status).toBe('approved');
    expect(sent().at(-1)).toContain(mine2.promo.code);
    expect(adminCalls.find((c) => c.method === 'editMessageCaption')!.body.caption).toContain('отправлен');
    const { code } = await decideStoryRequest(req.body.request.id, 'approve', 'owner');
    expect(code).toMatch(/^ВЕРНИ\d{5}$/);
    expect(sent().at(-1)).toContain(code);
    expect((await api('GET', '/api/story-requests/mine', 500)).body.request.promo.code).toBe(code);
    // чужой персональный код не работает
    expect((await api('POST', '/api/promo/apply', 501, { code })).body.code).toBe('promo_not_found');
    expect((await api('POST', '/api/promo/apply', 500, { code: code!.toLowerCase() })).body.ok).toBe(true);
    expect(await buy(500)).toBe(999);
    const promo = await prisma.promo.findUniqueOrThrow({ where: { code: code! } });
    expect(promo).toMatchObject({ uses: 1, active: false });
  });

  it('предложение стать парой: пуш в боте, подтверждение или отказ в приложении', async () => {
    clock.set('2026-10-21T09:00:00Z');
    for (const id of [801, 802, 803]) {
      await start(id);
      await grantMembership(id, '2026-11-01', 'm1');
    }
    calls = [];
    const p1 = await api('POST', '/api/buddy/propose/802', 801);
    expect(p1.body).toMatchObject({ matched: false });
    expect(sent().at(-1)).toContain('предлагает тебе стать бадди');
    // «Принять / Отклонить» прямо в боте
    expect(calls.at(-1)!.body.reply_markup.inline_keyboard[0].map((b: { text: string }) => b.text)).toEqual(['Принять', 'Отклонить']);
    expect((await api('GET', '/api/participants/802', 801)).body.buddy.state).toBe('sent');
    const prof = await api('GET', '/api/participants/801', 802);
    expect(prof.body.buddy).toMatchObject({ state: 'incoming' });
    const inc = await api('GET', '/api/buddy/proposals', 802);
    expect(inc.body.incoming[0].user.id).toBe('801');
    expect((await api('POST', `/api/buddy/proposals/${inc.body.incoming[0].id}`, 803, { accept: true })).status).toBe(404); // не ему
    expect((await api('POST', `/api/buddy/proposals/${inc.body.incoming[0].id}`, 802, { accept: true })).body).toMatchObject({ accepted: true });
    expect((await api('GET', '/api/buddy', 801)).body.state).toBe('paired');
    expect((await api('GET', '/api/participants/802', 801)).body.buddy.state).toBe('paired');
    expect((await api('POST', '/api/buddy/propose/801', 803)).body.code).toBe('target_paired');
    // отказ
    await grantMembership(804, '2026-11-01', 'm1');
    const p2 = await api('POST', '/api/buddy/propose/804', 803);
    expect((await api('POST', `/api/buddy/proposals/${p2.body.proposalId}`, 804, { accept: false })).body).toEqual({ accepted: false });
    const n = await api('GET', '/api/notifications', 803);
    expect(n.body.items[0].title).toContain('отклонено');
    expect(sent().some((t) => t.includes('пока не готова стать парой'))).toBe(true);
    // ответ кнопкой в боте
    await grantMembership(805, '2026-11-01', 'm1');
    const p3 = await api('POST', '/api/buddy/propose/805', 803);
    const app = await getApp();
    await app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: { callback_query: { id: 'q9', from: { id: 805 }, data: `bp:a:${p3.body.proposalId}`, message: { chat: { id: 805 } } } } });
    expect((await api('GET', '/api/buddy', 803)).body.state).toBe('paired');
    expect(sent().some((t) => t.includes('Ура! Мы нашли тебе бадди'))).toBe(true);
  });

  it('режим проверки цепочки: /start сбрасывает покупку и присылает 02–11 подряд', async () => {
    process.env.CHAIN_TEST = '777';
    process.env.CHAIN_TEST_STEP_SEC = '1';
    try {
      await buy(777);
      const me0 = (await api('GET', '/api/me', 777)).body;
      expect(me0.subscription).not.toBeNull();
      const firstStart = me0.membership.flow.startsOn;
      calls = [];
      await start(777);
      expect((await api('GET', '/api/me', 777)).body.subscription).toBeNull();
      await new Promise((r) => setTimeout(r, 16_500));
      const texts = sent();
      expect(texts.length).toBe(14); // 09 «вернуть скидку» выключено; 12–14 (03.11), 10–11 и 15 — старты каждые 4 дня (07.11)
      expect(texts[1]).toContain('получилось посмотреть');
      // Обычное расписание владельцу ничего не дублирует
      calls = [];
      await api('POST', '/api/offer/start', 777);
      await runPrePurchaseChains(new Date(clock.now().getTime() + 11 * 60_000));
      expect(sent().length).toBe(0);
      // Повторная покупка после сброса возвращает ближайший поток, а не следующий
      await buy(777);
      const me1 = (await api('GET', '/api/me', 777)).body;
      expect(me1.membership).toMatchObject({ status: 'reserved', flow: { startsOn: firstStart } });
    } finally {
      delete process.env.CHAIN_TEST;
      delete process.env.CHAIN_TEST_STEP_SEC;
    }
  }, 30_000);
});


describe('повышение тарифа из анкеты (05.11)', () => {
  it('1 месяц → 3 месяца: доплата разницы, автопродление по цене 3 месяцев, старая подписка закрывается только после оплаты', async () => {
    const { mockCalls } = await import('../src/payments/mock');
    clock.set('2026-11-05T09:00:00Z');
    await start(970);
    await api('POST', '/api/offer/start', 970);
    const paid = await buy(970);
    expect(paid).toBe(999);
    const g = await api('POST', '/api/goals', 970, { category: 'habits', title: 'Первая цель', pointA: 'а', pointB: 'б' });
    expect(g.status).toBe(200);
    // вторую цель на 1 месяце не добавить
    expect((await api('POST', '/api/goals', 970, { category: 'blog', title: 'Вторая цель', pointA: 'а', pointB: 'б' })).status).toBe(409);
    const offer = (await api('GET', '/api/upgrade', 970)).body;
    expect(offer).toMatchObject({ available: true, amount: 1991, paid: 999, price: 2990, to: { goalLimit: 3 }, renewal: { amount: 2990, date: '2027-02-28', months: 3 } });
    // с 1 месяца можно сразу и на 6 (15.11)
    expect(offer.options.map((o: { to: { id: string }; amount: number }) => [o.to.id, o.amount])).toEqual([['m3', 1991], ['m6', 2991]]);
    const co = await api('POST', '/api/upgrade/checkout', 970, { idempotencyKey: 'upgrade-970-1' });
    expect(co.body.amount).toBe(1991);
    // пока не оплачено — прежняя подписка жива
    const before = await prisma.subscription.findFirstOrThrow({ where: { userId: 970n } });
    expect(before.status).not.toBe('expired');
    mockCalls.length = 0;
    const data = { order_num: co.body.paymentId, order_id: `pd-${co.body.paymentId}`, sum: '1991.00', payment_status: 'success', customer_extra: 'tg:970', subscription_id: 'pd-sub-up' };
    expect(await handleWebhook(paymentProvider().parseWebhook({ sign: signMock(data) }, data), JSON.stringify(data))).toMatchObject({ upgraded: true });
    const subs = await prisma.subscription.findMany({ where: { userId: 970n }, orderBy: { createdAt: 'asc' } });
    expect(subs).toHaveLength(2);
    expect(subs[0]).toMatchObject({ status: 'expired', autoRenew: false, cancelReason: 'upgraded' });
    expect(subs[1]).toMatchObject({ tariffId: 'm3', renewalPrice: 2990, autoRenew: true, providerSubscriptionId: 'pd-sub-up' });
    expect(subs[1].paidThroughFlow.toISOString().slice(0, 10)).toBe('2027-02-01'); // куплен декабрь → декабрь–февраль
    expect(subs[1].nextChargeDate!.toISOString().slice(0, 10)).toBe('2027-02-28');
    // автопродление прежней подписки выключено у провайдера
    expect(mockCalls.some((c) => c.method === 'setActive' && c.arg === false)).toBe(true);
    // теперь можно до 3 целей; оплачены три месяца
    expect((await api('GET', '/api/membership', 970)).body.membership.goalLimit).toBe(3);
    expect((await api('POST', '/api/goals', 970, { category: 'blog', title: 'Вторая цель', pointA: 'а', pointB: 'б' })).status).toBe(200);
    expect(await prisma.flowMembership.count({ where: { userId: 970n, tariffId: 'm3' } })).toBe(3);
    expect((await api('GET', `/api/payments/${co.body.paymentId}`, 970)).body).toMatchObject({ kind: 'upgrade', status: 'paid', tariff: { title: '3 месяца', goalLimit: 3 } });
    // 15.11: в любой момент дальше — 3 месяца → 6: доплата разницы, срок от начала оплаченного периода
    const up6 = (await api('GET', '/api/upgrade', 970)).body;
    expect(up6.options.map((o: { to: { id: string }; amount: number }) => [o.to.id, o.amount])).toEqual([['m6', 1000]]);
    const co6 = await api('POST', '/api/upgrade/checkout', 970, { idempotencyKey: 'upgrade-970-6', tariffId: 'm6' });
    expect(co6.body.amount).toBe(1000);
    const d6 = { order_num: co6.body.paymentId, order_id: `pd-${co6.body.paymentId}`, sum: '1000.00', payment_status: 'success', customer_extra: 'tg:970', subscription_id: 'pd-sub-up6' };
    expect(await handleWebhook(paymentProvider().parseWebhook({ sign: signMock(d6) }, d6), JSON.stringify(d6))).toMatchObject({ upgraded: true });
    const live = await prisma.subscription.findFirstOrThrow({ where: { userId: 970n, status: { not: 'expired' } } });
    expect(live).toMatchObject({ tariffId: 'm6', renewalPrice: 3990 });
    expect(live.paidThroughFlow.toISOString().slice(0, 10)).toBe('2027-05-01'); // декабрь–май
    // выше 6 месяцев повышать некуда
    expect((await api('GET', '/api/upgrade', 970)).body.available).toBe(false);
  });
});

describe('выдать доступ вручную (11.11)', () => {
  it('3 месяца без оплаты: подписка без автопродления, участие в текущем месяце, до 3 целей; разово по нику', async () => {
    clock.set('2026-11-11T09:00:00Z');
    await start(1970);
    await prisma.user.update({ where: { id: 1970n }, data: { username: 'Curly_Bob' } });
    const { grantOnceByUsername } = await import('../src/modules/grant');
    await grantOnceByUsername('curly_bob', 'm3', 3, 'тест');
    await grantOnceByUsername('curly_bob', 'm3', 3, 'тест'); // второй раз не выдаётся
    const subs = await prisma.subscription.findMany({ where: { userId: 1970n } });
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({ tariffId: 'm3', autoRenew: false, renewalPrice: 0, cancelReason: 'gift', status: 'canceled_at_period_end' });
    expect(subs[0].paidThroughFlow.toISOString().slice(0, 10)).toBe('2027-01-01');
    const me = (await api('GET', '/api/me', 1970)).body;
    expect(me.membership).toMatchObject({ status: 'reserved', tariffId: 'm3' });
    expect((await api('GET', '/api/membership', 1970)).body.membership.goalLimit).toBe(3);
  });
});

describe('подарочная ссылка (11.11)', () => {
  it('новенькой — 3 месяца; с действующей подпиской на 1 месяц — продление и тариф «3 месяца»; второй раз не работает', async () => {
    clock.set('2026-11-11T09:00:00Z');
    const { createGiftLink } = await import('../src/modules/grant');
    const a = await createGiftLink('m3', 3, 'тест');
    await start(1980);
    expect((await api('POST', '/api/gift/redeem', 1980, { code: a })).body).toMatchObject({ ok: true, until: '2027-02-01' });
    expect((await api('GET', '/api/me', 1980)).body.membership).toMatchObject({ tariffId: 'm3' });
    await start(1981);
    expect((await api('POST', '/api/gift/redeem', 1981, { code: a })).status).toBe(403); // уже использована
    // купила 1 месяц через CloudPayments — продлеваем
    const b = await createGiftLink('m3', 3, 'тест2');
    await api('POST', '/api/offer/start', 1981);
    await buy(1981);
    const before = await prisma.subscription.findFirstOrThrow({ where: { userId: 1981n } });
    expect(before.tariffId).toBe('m1');
    expect((await api('POST', '/api/gift/redeem', 1981, { code: b })).body).toMatchObject({ ok: true, extended: true, until: '2027-02-01' });
    const after = await prisma.subscription.findUniqueOrThrow({ where: { id: before.id } });
    expect(after).toMatchObject({ tariffId: 'm3', autoRenew: true });
    expect(after.paidThroughFlow.toISOString().slice(0, 10)).toBe('2027-01-01');
    expect(after.nextChargeDate!.toISOString().slice(0, 10)).toBe('2027-01-28');
    expect((await api('GET', '/api/membership', 1981)).body.membership.goalLimit).toBe(3);
  });

  it('открывает доступ одному участнику на 30 дней от выбранного старта', async () => {
    clock.set('2026-12-28T09:00:00Z');
    const { giftLinkOnce } = await import('../src/modules/grant');
    const label = 'one-month-from-challenge-test';
    await giftLinkOnce(label, 'm1', 1, 1, undefined, true);
    const invite = await prisma.setting.findUniqueOrThrow({ where: { key: `gift.once.${label}` } });
    const { code } = invite.value as { code: string };
    await start(1982);
    await start(1983);

    expect((await api('POST', '/api/gift/redeem', 1982, { code })).body).toMatchObject({ ok: true, until: null });
    expect((await api('GET', '/api/me', 1982)).body.membership).toMatchObject({ status: 'reserved', tariffId: 'm1', startChosen: false });
    expect((await api('POST', '/api/gift/redeem', 1983, { code })).status).toBe(403);

    const { refreshSubscriptionStatuses } = await import('../src/modules/billing');
    clock.set('2027-01-12T09:00:00Z');
    await refreshSubscriptionStatuses();
    expect((await api('GET', '/api/subscription', 1982)).body.subscription).toMatchObject({ status: 'canceled_at_period_end', paidUntil: null, autoRenew: false });
    expect((await api('POST', '/api/membership/start', 1982, { date: '2027-01-20' })).body).toMatchObject({ startsOn: '2027-01-20', endsOn: '2027-02-18' });

    clock.set('2027-02-18T09:00:00Z');
    await refreshSubscriptionStatuses();
    expect((await api('GET', '/api/me', 1982)).body.membership).toMatchObject({ startChosen: true });
    expect((await api('GET', '/api/subscription', 1982)).body.subscription).toMatchObject({ status: 'canceled_at_period_end', paidUntil: '2027-02-19' });
    clock.set('2027-02-19T09:00:00Z');
    expect((await api('GET', '/api/me', 1982)).body.membership).toBeNull();
    await refreshSubscriptionStatuses();
    expect((await api('GET', '/api/subscription', 1982)).body.subscription.status).toBe('expired');
  });
});

describe('оплата из бота (12.11)', () => {
  it('в режиме Tribute «ХОЧУ ВСТУПИТЬ» открывает карточку тарифов с одной кнопкой оплаты', async () => {
    clock.set('2026-11-12T09:00:00Z');
    const original = config.BOT_TRIBUTE_ONLY;
    config.BOT_TRIBUTE_ONLY = true;
    try {
      const id = 1997;
      await start(id);
      const app = await getApp();
      const tap = (data: string) => app.inject({
        method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret },
        payload: { callback_query: { id: 'tribute-funnel', from: { id }, message: { chat: { id } }, data } },
      });
      await prisma.botMessageTemplate.update({
        where: { key: 'how_to_join' },
        data: { buttons: [{ text: 'Старая кнопка', callback: 'choose_tariff' }] },
      });
      calls = [];
      await tap('how_to_join');
      const how = calls.find((c) => String(c.body.text ?? c.body.caption).includes('Ого, смело'))!;
      const button = how.body.reply_markup.inline_keyboard[0][0];
      expect(button).toEqual({ text: 'КУПИТЬ ВХОД 🔥', callback_data: expect.stringMatching(/^choose_tariff:/) });

      calls = [];
      await tap(button.callback_data);
      const card = calls.find((c) => String(c.body.caption).includes('Выбери свой тариф'))!;
      expect(card.method).toBe('sendPhoto');
      expect(card.body.photo).toContain('/img/tariffs-compare-h.jpg');
      expect(card.body.caption).toContain('6 месяцев');
      expect(card.body.reply_markup.inline_keyboard).toEqual([[{ text: 'ХОЧУ ОПЛАТИТЬ 🔥', url: TRIBUTE_CHECKOUT_URL }]]);
    } finally {
      config.BOT_TRIBUTE_ONLY = original;
    }
  });

  it('«ХОЧУ ОПЛАТИТЬ ВХОД» → «Выбери свой тариф» с ценами → кнопка тарифа сразу открывает оплату', async () => {
    clock.set('2026-11-12T09:00:00Z');
    await prisma.setting.delete({ where: { key: 'maintenance.tariffsPickCancellationNoticeV1' } });
    await prisma.botMessageTemplate.update({ where: { key: 'tariffs_pick' }, data: { text: 'Нажимая на тариф, ты принимаешь оферту.' } });
    await seedTemplates();
    await start(1990);
    const app = await getApp();
    const cb = (data: string) => app.inject({ method: 'POST', url: '/api/telegram/webhook', headers: { 'x-telegram-bot-api-secret-token': webhookSecret }, payload: { callback_query: { id: 'q1', from: { id: 1990 }, message: { chat: { id: 1990 } }, data } } });
    calls = [];
    await cb('how_to_join');
    const how = calls.find((c) => String(c.body.text ?? c.body.caption).includes('Ого, смело'))!;
    expect(JSON.stringify(how.body.reply_markup)).toContain('choose_tariff');
    calls = [];
    await cb((how.body.reply_markup as { inline_keyboard: { callback_data?: string }[][] }).inline_keyboard.flat().find((b) => b.callback_data?.startsWith('choose_tariff'))!.callback_data!);
    const pick = calls.find((c) => String(c.body.caption ?? c.body.text).includes('Выбери свой тариф'))!;
    // картинка со сравнением тарифов и цели под каждым тарифом
    expect(pick.method).toBe('sendPhoto');
    expect(String(pick.body.photo)).toMatch(/\/img\/tariffs-compare-h\.jpg$/);
    expect(pick.body.parse_mode).toBe('HTML');
    expect(String(pick.body.caption)).toContain('<i>(‼️ Доступ к коммьюнити, приложению и полезным материалам придет сразу после оплаты. Подписку можно отключить в любой момент в личном кабинете).</i>');
    expect(String(pick.body.caption)).not.toContain('оферту');
    expect(String(pick.body.caption)).toContain('(безлимит целей)');
    pick.body.text = pick.body.caption;
    expect(String(pick.body.text).replace(/[\u00a0\u202f]/g, ' ')).toContain('<s>8 970 ₽</s> → <b>2 990 ₽</b>');
    expect(String(pick.body.text)).toContain('🔥 3 месяца');
    const kb = (pick.body.reply_markup as { inline_keyboard: { text: string; url?: string }[][] }).inline_keyboard.flat();
    expect(kb.map((b) => b.text)).toEqual(['😍 1 месяц', '😍🔥 3 месяца — ХИТ', '😍 6 месяцев', '🌍 Оплатить зарубежной картой']);
    const m3 = kb[1].url!;
    // 14.11: в ссылке — метка сообщения и кнопки для аналитики
    expect(m3).toMatch(/\/pay\/new\/1990\.m3\.\d+\.[A-Za-z0-9_-]{22}\?m=[0-9a-f]{32}&k=url%3A%7Bpay_m3%7D$/);
    const u3 = new URL(m3);
    const path = u3.pathname;
    const r = await app.inject({ method: 'GET', url: u3.pathname + u3.search });
    expect(r.statusCode).toBe(302);
    const p = await prisma.payment.findFirstOrThrow({ where: { userId: 1990n } });
    expect(p).toMatchObject({ tariffId: 'm3', amount: 2990, kind: 'initial' });
    expect(r.headers.location).toContain(p.id);
    const bc = (await prisma.analyticsEvent.findMany({ where: { userId: 1990n, eventName: 'bot_button_click' } })).map((e) => e.metadata as Record<string, unknown>);
    expect(bc).toContainEqual(expect.objectContaining({ template: 'tariffs_pick', key: 'url:{pay_m3}', paymentId: p.id }));
    expect(bc).toContainEqual(expect.objectContaining({ template: 'how_to_join', key: 'cb:choose_tariff' }));
    // подделка токена и чужой тариф не проходят
    expect((await app.inject({ method: 'GET', url: path.replace('.m3.', '.m6.') })).body).toContain('Ссылка устарела');
    // воронка бота в админке: зашла → «как вступить» (сама нажала) → «хочу оплатить» → тариф 3 месяца → открыла оплату
    const { payPageSig } = await import('../src/payments/cloudpayments');
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const page = await app.inject({ method: 'GET', url: `/pay/${p.id}?e=${exp}&s=${payPageSig(p.id, exp)}` });
    // назначение платежа в CloudPayments: дни по тарифу и патент (14.11)
    expect(page.body).toContain('Тариф \\"90\\" (Оказание услуг доп.образования согл. патента N4205250008004)');
    const { homeBotFunnel } = await import('../src/modules/adminHome');
    const f = await homeBotFunnel({ from: '2026-11-12', to: '2026-11-12' } as never);
    expect(f.current!.steps.map((x: { count: number }) => x.count)).toEqual([1, 1, 1, 1, 1, 0]);
    expect(f.current!.steps[3].note).toContain('3 месяца — 1');
    // «Оплатить зарубежной картой» — через наш адрес, нажатие считается
    const tr = await app.inject({ method: 'GET', url: new URL(kb[3].url!).pathname });
    expect(tr.headers.location).toBe('https://t.me/tribute/app?startapp=s1bGq');
    expect((await homeBotFunnel({ from: '2026-11-12', to: '2026-11-12' } as never)).current!.side.tribute).toBe(1);
    // оферта открывается страницей
    expect((await app.inject({ method: 'GET', url: '/doc/offer' })).body).toContain('Публичная оферта');
  });
});

describe('общая ссылка перехода на 3 месяца (12.11)', () => {
  it('общая ссылка без лимита выдаёт месяц доступа и закрывается через пять дней', async () => {
    clock.set('2026-12-08T10:00:00Z');
    const { giftLinkOnce } = await import('../src/modules/grant');
    const label = 'unlimited-five-days-test';
    await giftLinkOnce(label, 'm1', 1, null, 5);
    const invite = () => prisma.setting.findUniqueOrThrow({ where: { key: `gift.once.${label}` } });
    const { code, expiresAt } = (await invite()).value as { code: string; expiresAt: string };
    expect(expiresAt).toBe('2026-12-13T10:00:00.000Z');

    const users = [1982, 1983, 1984, 1985, 1986];
    for (const id of users) await start(id);
    clock.set('2026-12-13T09:59:59.999Z');
    for (const id of users.slice(0, -1)) {
      expect((await api('POST', '/api/gift/redeem', id, { code })).body).toMatchObject({ ok: true, until: '2027-01-01' });
    }
    expect((await api('POST', '/api/gift/redeem', users[0], { code })).body).toMatchObject({ ok: true, already: true });

    clock.set(expiresAt);
    await giftLinkOnce(label, 'm1', 1, null, 5);
    expect((await invite()).value).toEqual({ code, expiresAt });
    const expired = await api('POST', '/api/gift/redeem', users[4], { code });
    expect(expired.status).toBe(403);
    expect(expired.body.code).toBe('gift_expired');
    const subscriptions = await prisma.subscription.findMany({ where: { userId: { in: users.map(BigInt) } } });
    expect(subscriptions).toHaveLength(4);
    for (const sub of subscriptions) expect(sub).toMatchObject({ tariffId: 'm1', autoRenew: false, renewalPrice: 0 });
  });

  it('общая ссылка на месяц выдаёт ровно два доступа при одновременной активации', async () => {
    clock.set('2026-12-07T09:00:00Z');
    const { createGiftLink } = await import('../src/modules/grant');
    const code = await createGiftLink('m1', 1, 'на двоих', 2);
    const users = [1992, 1993, 1994];
    for (const id of users) await start(id);
    const attempts = await Promise.all(users.map((id) => api('POST', '/api/gift/redeem', id, { code })));
    expect(attempts.map(({ status }) => status).sort()).toEqual([200, 200, 403]);
    const subscriptions = await prisma.subscription.findMany({ where: { userId: { in: users.map(BigInt) } } });
    expect(subscriptions).toHaveLength(2);
    for (const subscription of subscriptions) {
      expect(subscription).toMatchObject({
        tariffId: 'm1', autoRenew: false, renewalPrice: 0,
        paidFromFlow: new Date('2026-12-01'), paidThroughFlow: new Date('2026-12-01'),
      });
    }
  });

  it('несколько человек по одной ссылке, каждая один раз; лимит мест', async () => {
    clock.set('2026-11-12T09:00:00Z');
    const { createGiftLink } = await import('../src/modules/grant');
    const code = await createGiftLink('m3', 3, 'переход', 2);
    for (const id of [1995, 1996, 1997]) await start(id);
    expect((await api('POST', '/api/gift/redeem', 1995, { code })).body).toMatchObject({ ok: true, until: '2027-02-01' });
    expect((await api('POST', '/api/gift/redeem', 1995, { code })).body).toMatchObject({ ok: true, already: true });
    expect((await api('POST', '/api/gift/redeem', 1996, { code })).body).toMatchObject({ ok: true });
    expect((await api('POST', '/api/gift/redeem', 1997, { code })).status).toBe(403); // места закончились
    expect(await prisma.subscription.count({ where: { userId: { in: [1995n, 1996n] }, tariffId: 'm3' } })).toBe(2);
    // у кого доступ уже есть — не продлеваем
    const code2 = await createGiftLink('m3', 3, 'переход', 10);
    await api('POST', '/api/offer/start', 1997);
    await buy(1997);
    const sub = await prisma.subscription.findFirstOrThrow({ where: { userId: 1997n } });
    expect((await api('POST', '/api/gift/redeem', 1997, { code: code2 })).status).toBe(409);
    expect(await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } })).toMatchObject({ tariffId: 'm1', paidThroughFlow: sub.paidThroughFlow });
  });
});

describe('оплата не завершилась (14.11)', () => {
  it('открыла оплату и не оплатила — через 5 минут «Оплатить ещё раз» на тот же тариф; оплатившим не приходит', async () => {
    clock.set('2026-11-14T09:00:00Z');
    await start(2001);
    await start(2002);
    await api('POST', '/api/offer/start', 2001);
    await api('POST', '/api/consents', 2001, { kinds: ['offer', 'personal_data'] });
    expect((await api('POST', '/api/checkout', 2001, { tariffId: 'm3', idempotencyKey: 'retry-2001' })).status).toBe(200);
    await api('POST', '/api/offer/start', 2002);
    await buy(2002); // оплатила сразу
    const at = (m: number) => new Date(Date.parse('2026-11-14T09:00:00Z') + m * 60_000);
    await prisma.payment.updateMany({ where: { userId: { in: [2001n, 2002n] } }, data: { createdAt: at(0) } });
    // «как вступить» уже получили, чтобы не мешало
    for (const id of [2001n, 2002n]) await prisma.botMessageLog.create({ data: { userId: id, templateKey: 'how_to_join', dedupeKey: `how_to_join:${id}:t`, status: 'sent', sentAt: at(0) } });
    calls = [];
    await runPrePurchaseChains(at(3));
    expect(calls.filter((c) => String(c.body.text).includes('оплата не завершилась'))).toHaveLength(0);
    await runPrePurchaseChains(at(5));
    await runPrePurchaseChains(at(6));
    const msgs = calls.filter((c) => String(c.body.text).includes('оплата не завершилась'));
    expect(msgs.map((c) => Number(c.body.chat_id))).toEqual([2001]);
    const kb = (msgs[0].body.reply_markup as { inline_keyboard: { text: string; url?: string; callback_data?: string }[][] }).inline_keyboard.flat();
    expect(kb.map((b) => b.text)).toEqual(['💳 Оплатить ещё раз', '🌍 Оплатить зарубежной картой', 'Выбрать другой тариф', 'Поддержка']);
    expect(kb[0].url).toMatch(/\/pay\/new\/2001\.m3\./);
    expect(kb[2].callback_data).toMatch(/^choose_tariff:[0-9a-f]{32}$/);
  });
});
