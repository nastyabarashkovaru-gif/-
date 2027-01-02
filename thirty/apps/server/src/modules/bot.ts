import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { localDate } from '@thirty/domain';
import type { BotMessageTemplate } from '@prisma/client';
import { clock } from '../clock';
import { prisma, isUniqueViolation } from '../db';
import { openAppButton, telegramPostFromLink, tg, TelegramError } from '../lib/telegram';
import { BUY_ENTRY_BUTTON_TEXT, CHAIN_TEMPLATES, DEFAULT_TEMPLATES, HOW_TO_JOIN_BUTTONS, HOW_TO_JOIN_TEXT, NEW_YEAR_JOIN_BUTTONS, NEW_YEAR_WELCOME_BUTTONS, PAYMENT_CONFIRMED_APP_TEXT, REVIEWS_BUTTON, TARIFFS_PICK_BUTTONS, TARIFFS_PICK_IMAGE, TARIFFS_PICK_TEXT, TOGETHER_LINE, WELCOME_BUTTONS, WELCOME_IMAGE, WELCOME_TEXT } from './templates';
import { campaignPeriod, decemberBotMessage } from './decemberCampaign';
import { holidayFollowup, holidayOpening } from './holidayMessages';
import { DECEMBER_ANNOUNCEMENT_KEY, DECEMBER_CHALLENGE_BROADCASTS, DECEMBER_CHALLENGE_START_DAY, challengeBroadcastPrefix } from './decemberChallengeBroadcast';
import { holidayPromoLine, HOLIDAY_BROADCAST_TEMPLATES } from './holidayBroadcasts';
import { config, staticMiniAppDir } from '../config';
import { setNotifier } from './notify';
import { track } from './analytics';
import { currentTributeCheckout, TRIBUTE_CHECKOUT_URL } from './tributeOffer';

const LEGACY_TRIBUTE_CHECKOUT_URL = 'https://web.tribute.tg/s/1bGq';

export async function seedTemplates() {
  for (const t of DEFAULT_TEMPLATES) {
    await prisma.botMessageTemplate.upsert({ where: { key: t.key }, create: { ...t, approved: false }, update: {} });
  }
  const welcomeFollowupRevision = 'maintenance.welcomeFollowupDec30';
  if (!(await prisma.setting.findUnique({ where: { key: welcomeFollowupRevision } }))) {
    const { getSetting, setSetting } = await import('../settings');
    const features = await getSetting('features');
    if (features.chain_prepurchase === false) await setSetting('features', { ...features, chain_prepurchase: true });
    const join = await prisma.botMessageTemplate.findUniqueOrThrow({ where: { key: 'how_to_join' } });
    const buttons = (join.buttons as { text: string; callback?: string; screen?: string }[]).map((button) =>
      button.callback === 'choose_tariff' || button.screen === 'tariffs' ? { ...button, text: BUY_ENTRY_BUTTON_TEXT } : button);
    await prisma.botMessageTemplate.update({ where: { key: join.key }, data: { buttons, enabled: true } });
    await prisma.setting.create({ data: { key: welcomeFollowupRevision, value: { chainWasDisabled: features.chain_prepurchase === false, templateWasDisabled: !join.enabled } } });
  }
  const holidayCardsRevision = 'maintenance.holidayBroadcastCardsV1';
  const refreshHolidayCards = !(await prisma.setting.findUnique({ where: { key: holidayCardsRevision } }));
  const december25Revision = 'maintenance.december25BroadcastCopyV1';
  const refreshDecember25 = !(await prisma.setting.findUnique({ where: { key: december25Revision } }));
  for (const { day: _day, key, ...content } of HOLIDAY_BROADCAST_TEMPLATES) {
    const update = refreshHolidayCards ? content : refreshDecember25 && key === 'holiday_2026-12-25' ? { text: content.text } : {};
    await prisma.botMessageTemplate.upsert({
      where: { key },
      update,
      create: { key, ...content, enabled: true, approved: true, capHours: 0 },
    });
  }
  if (refreshHolidayCards) {
    await prisma.setting.upsert({ where: { key: holidayCardsRevision }, create: { key: holidayCardsRevision, value: true }, update: {} });
  }
  if (refreshDecember25) {
    await prisma.setting.upsert({ where: { key: december25Revision }, create: { key: december25Revision, value: true }, update: {} });
  }
  for (const { key, title, text, imageUrl, approved } of DECEMBER_CHALLENGE_BROADCASTS) {
    await prisma.botMessageTemplate.upsert({ where: { key }, update: {}, create: {
      key, title, text, imageUrl, approved, enabled: true, isMarketing: true, capHours: 0,
      buttons: [{ text: 'ХОЧУ ВСТУПИТЬ!', callback: 'choose_tariff' }],
    } });
  }
  // Цепочка владельца: тексты утверждены
  for (const t of CHAIN_TEMPLATES) {
    await prisma.botMessageTemplate.upsert({ where: { key: t.key }, create: { ...t, approved: true }, update: {} });
  }
  // Разово: тексты с жирным шрифтом и картинка приветствия (25.10)
  const v2 = 'maintenance.chainV2';
  if (!(await prisma.setting.findUnique({ where: { key: v2 } }))) {
    for (const t of CHAIN_TEMPLATES) await prisma.botMessageTemplate.update({ where: { key: t.key }, data: { text: t.text } }).catch(() => undefined);
    await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: WELCOME_TEXT, imageUrl: WELCOME_IMAGE } }).catch(() => undefined);
    for (const k of ['promo_issued']) {
      const d = DEFAULT_TEMPLATES.find((x) => x.key === k);
      if (d) await prisma.botMessageTemplate.update({ where: { key: k }, data: { text: d.text } }).catch(() => undefined);
    }
    await prisma.setting.create({ data: { key: v2, value: { at: new Date().toISOString() } } });
  }
  // Разово (25.10): из сообщения 11 убрана фраза про «первые три часа»
  const v3 = 'maintenance.chainV3';
  if (!(await prisma.setting.findUnique({ where: { key: v3 } }))) {
    const t11 = await prisma.botMessageTemplate.findUnique({ where: { key: 'chain_11' } });
    if (t11) await prisma.botMessageTemplate.update({ where: { key: 'chain_11' }, data: { text: t11.text.replace(/\n*Это те же цены, которые были доступны тебе в первые три часа после знакомства с клубом\./, '') } });
    await prisma.setting.create({ data: { key: v3, value: { at: new Date().toISOString() } } });
  }
  // Разово (25.10): «30 дней» не разрывается переносом строки (неразрывный пробел)
  const v4 = 'maintenance.chainV4';
  if (!(await prisma.setting.findUnique({ where: { key: v4 } }))) {
    for (const t of await prisma.botMessageTemplate.findMany({ where: { text: { contains: '30 ' } } })) {
      const text = t.text.replace(/30 (дней|ДНЕЙ|днями|днях)/g, '30\u00a0$1');
      if (text !== t.text) await prisma.botMessageTemplate.update({ where: { key: t.key }, data: { text } });
    }
    await prisma.setting.create({ data: { key: v4, value: { at: new Date().toISOString() } } });
  }
  // Разово (26.10): в сообщении об оплате больше нет строки про следующее списание
  const v5 = 'maintenance.paymentSuccessV1';
  if (!(await prisma.setting.findUnique({ where: { key: v5 } }))) {
    const t = await prisma.botMessageTemplate.findUnique({ where: { key: 'payment_success' } });
    if (t) await prisma.botMessageTemplate.update({ where: { key: t.key }, data: { text: t.text.replace(/\nСледующее списание: \{next_date\}, \{next_amount\} ₽ \(отключить можно в профиле\)\./, '') } });
    await prisma.setting.create({ data: { key: v5, value: { at: new Date().toISOString() } } });
  }
  // Разово (27.10): трекеры одной таблицей — сообщение о выдаче с блоком ссылок
  const v6 = 'maintenance.trackersV1';
  if (!(await prisma.setting.findUnique({ where: { key: v6 } }))) {
    const d = DEFAULT_TEMPLATES.find((x) => x.key === 'trackers_granted');
    if (d) await prisma.botMessageTemplate.update({ where: { key: 'trackers_granted' }, data: { text: d.text } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v6, value: { at: new Date().toISOString() } } });
  }
  // Разово (29.10): «Сейчас с нами уже 274 участника» — дальше +1 за каждую новую оплату
  const v8 = 'maintenance.communityV1';
  if (!(await prisma.setting.findUnique({ where: { key: v8 } }))) {
    const { setSetting } = await import('../settings');
    await setSetting('community.count', '274');
    await setSetting('community.countSince', new Date().toISOString());
    await prisma.setting.create({ data: { key: v8, value: { at: new Date().toISOString() } } });
  }
  // Разово (30.10): сообщение после оплаты — анкета до старта и ссылка в чат (текст владельца)
  const v9 = 'maintenance.paymentSuccessV2';
  if (!(await prisma.setting.findUnique({ where: { key: v9 } }))) {
    const d = DEFAULT_TEMPLATES.find((x) => x.key === 'payment_success');
    if (d) await prisma.botMessageTemplate.update({ where: { key: 'payment_success' }, data: { text: d.text, buttons: d.buttons as object } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v9, value: { at: new Date().toISOString() } } });
  }
  // Код ссылки для перехода оплативших до запуска приложения — случайный, хранится только в базе
  const legacy = await prisma.setting.findUnique({ where: { key: 'legacy.invite' } });
  if (!legacy || !(legacy.value as { code?: string }).code) {
    const { newLegacyCode } = await import('./legacy');
    const { getSetting, setSetting } = await import('../settings');
    await setSetting('legacy.invite', { ...(await getSetting('legacy.invite')), code: newLegacyCode() });
  }
  // Разово (30.10): напоминание о конце периода ведёт к продлению (автопродление у CloudPayments не включается обратно)
  const v10 = 'maintenance.periodEndingV2';
  if (!(await prisma.setting.findUnique({ where: { key: v10 } }))) {
    const d = DEFAULT_TEMPLATES.find((x) => x.key === 'period_ending');
    if (d) await prisma.botMessageTemplate.update({ where: { key: 'period_ending' }, data: { text: d.text, buttons: d.buttons as object } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v10, value: { at: new Date().toISOString() } } });
  }
  // Разово (31.10): новый текст приветствия владельца (картинка и кнопка — прежние)
  const v11 = 'maintenance.welcomeV2';
  if (!(await prisma.setting.findUnique({ where: { key: v11 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: WELCOME_TEXT } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v11, value: { at: new Date().toISOString() } } });
  }
  // Разово (31.10): конец приветствия и кнопка — «Хочу вступить»
  const v12 = 'maintenance.welcomeV3';
  if (!(await prisma.setting.findUnique({ where: { key: v12 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: WELCOME_TEXT, buttons: WELCOME_BUTTONS } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v12, value: { at: new Date().toISOString() } } });
  }
  // Разово (31.10): приветствие как в прежнем боте — видео, правила PDF, три кнопки; второе сообщение «как вступить»
  const v13 = 'maintenance.welcomeV4';
  if (!(await prisma.setting.findUnique({ where: { key: v13 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: WELCOME_TEXT, buttons: WELCOME_BUTTONS, approved: true } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v13, value: { at: new Date().toISOString() } } });
  }
  // Разово (31.10): кнопка «Изучить ЧАСТЫЕ ВОПРОСЫ» убрана из обоих сообщений
  const v14 = 'maintenance.noFaqV1';
  if (!(await prisma.setting.findUnique({ where: { key: v14 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { buttons: WELCOME_BUTTONS } }).catch(() => undefined);
    await prisma.botMessageTemplate.update({ where: { key: 'how_to_join' }, data: { buttons: HOW_TO_JOIN_BUTTONS } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v14, value: { at: new Date().toISOString() } } });
  }
  // Разово (31.10): картинка приветствия в светлой теме (если владелец не ставила свою)
  const v15 = 'maintenance.welcomeLightV1';
  if (!(await prisma.setting.findUnique({ where: { key: v15 } }))) {
    await prisma.botMessageTemplate.updateMany({ where: { key: 'welcome', imageUrl: '{public_url}/img/bot-welcome.jpg' }, data: { imageUrl: WELCOME_IMAGE } });
    await prisma.setting.create({ data: { key: v15, value: { at: new Date().toISOString() } } });
  }
  // Разово (31.10): из «как вступить» убраны абзацы про минимальный срок и бездельников
  const v16 = 'maintenance.howToJoinV2';
  if (!(await prisma.setting.findUnique({ where: { key: v16 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'how_to_join' }, data: { text: HOW_TO_JOIN_TEXT } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v16, value: { at: new Date().toISOString() } } });
  }
  // Разово (31.10): картинка приветствия от владельца (светлая, «Сообщество 30 дней»)
  const v17 = 'maintenance.welcomeImageV3';
  if (!(await prisma.setting.findUnique({ where: { key: v17 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { imageUrl: WELCOME_IMAGE } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v17, value: { at: new Date().toISOString() } } });
  }
  // Разово (02.11): новый текст приветствия от владельца — «ВХОД ЗАКРОЕТСЯ ЧЕРЕЗ 3 ДНЯ ‼️»
  const v21 = 'maintenance.welcomeV5';
  if (!(await prisma.setting.findUnique({ where: { key: v21 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: WELCOME_TEXT } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v21, value: { at: new Date().toISOString() } } });
  }
  // Разово (03.11): новые тексты владельца — приветствие, «как вступить», дожим 02–08 (новые 12–14 создаются выше)
  // ключ уникальный: «chainV3» уже был занят 26.10, из-за этого обновление 03.11 пропустилось
  const v22 = 'maintenance.ownerTexts0311';
  if (!(await prisma.setting.findUnique({ where: { key: v22 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: WELCOME_TEXT } }).catch(() => undefined);
    await prisma.botMessageTemplate.update({ where: { key: 'how_to_join' }, data: { text: HOW_TO_JOIN_TEXT } }).catch(() => undefined);
    for (const t of CHAIN_TEMPLATES.filter((x) => ['chain_02', 'chain_03', 'chain_04', 'chain_05', 'chain_06', 'chain_07', 'chain_08'].includes(x.key))) {
      await prisma.botMessageTemplate.update({ where: { key: t.key }, data: { text: t.text, enabled: true } }).catch(() => undefined);
    }
    await prisma.setting.create({ data: { key: v22, value: { at: new Date().toISOString() } } });
  }
  // Разово (03.11): новая ссылка на видео в приветствии (меняем только ссылку — правки текста в админке сохраняются)
  const v23 = 'maintenance.welcomeVideoV2';
  if (!(await prisma.setting.findUnique({ where: { key: v23 } }))) {
    const w = await prisma.botMessageTemplate.findUnique({ where: { key: 'welcome' } });
    if (w) await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: w.text.replaceAll('https://youtu.be/eOpKSb9-jA4', 'https://youtu.be/IqQb4Ld2dlc') } });
    await prisma.setting.create({ data: { key: v23, value: { at: new Date().toISOString() } } });
  }
  // Разово (03.11): после окончания акции — каждые сутки: 08 через 1 день, 12 через 2, 13 через 3, 14 через 4
  const v24 = 'maintenance.afterDailyV1';
  if (!(await prisma.setting.findUnique({ where: { key: v24 } }))) {
    for (const t of CHAIN_TEMPLATES.filter((x) => ['chain_08', 'chain_12', 'chain_13', 'chain_14'].includes(x.key))) {
      await prisma.botMessageTemplate.update({ where: { key: t.key }, data: { delayMinutes: t.delayMinutes, title: t.title } }).catch(() => undefined);
    }
    await prisma.setting.create({ data: { key: v24, value: { at: new Date().toISOString() } } });
  }
  // Разово (07.11): маркетинговые старты в боте — 11.11 и дальше каждые 4 дня: «послезавтра», «завтра + СТАРТ», «сегодня»
  const v25 = 'maintenance.marketingStartsV1';
  if (!(await prisma.setting.findUnique({ where: { key: v25 } }))) {
    for (const t of CHAIN_TEMPLATES.filter((x) => ['chain_10', 'chain_11', 'chain_15'].includes(x.key))) {
      await prisma.botMessageTemplate.update({ where: { key: t.key }, data: { text: t.text, title: t.title, buttons: t.buttons, delayMinutes: t.delayMinutes, enabled: true, approved: true } }).catch(() => undefined);
    }
    await prisma.setting.create({ data: { key: v25, value: { at: new Date().toISOString() } } });
  }
  // Разово (07.11): в приветствии вместо «через 3 дня» — свой ближайший старт и дни до закрытия входа (правки текста в админке сохраняются)
  const v26 = 'maintenance.welcomeStartV1';
  if (!(await prisma.setting.findUnique({ where: { key: v26 } }))) {
    const w = await prisma.botMessageTemplate.findUnique({ where: { key: 'welcome' } });
    if (w) await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: w.text.replace('ВХОД ЗАКРОЕТСЯ ЧЕРЕЗ 3 ДНЯ ‼️', 'СТАРТ УЖЕ {start_date} — УСПЕВАЙ! ВХОД ЗАКРОЕТСЯ ЧЕРЕЗ {days_left} ‼️') } });
    await prisma.setting.create({ data: { key: v26, value: { at: new Date().toISOString() } } });
  }
  // Разово (12.11): «ХОЧУ ОПЛАТИТЬ ВХОД» — выбор тарифа в боте, а не в приложении (текст «как вступить» не трогаем)
  const v27 = 'maintenance.botPayV1';
  if (!(await prisma.setting.findUnique({ where: { key: v27 } }))) {
    const h = await prisma.botMessageTemplate.findUnique({ where: { key: 'how_to_join' } });
    if (h) {
      const btns = (h.buttons as { text: string; screen?: string; url?: string; callback?: string }[]).map((b) => (b.screen === 'tariffs' ? { text: b.text, callback: 'choose_tariff' } : b));
      await prisma.botMessageTemplate.update({ where: { key: 'how_to_join' }, data: { buttons: btns } });
    }
    await prisma.setting.create({ data: { key: v27, value: { at: new Date().toISOString() } } });
  }
  // Разово (12.11): в «Выбери свой тариф» — картинка со сравнением тарифов и количество целей под каждым тарифом
  const v28 = 'maintenance.tariffsPickV2';
  if (!(await prisma.setting.findUnique({ where: { key: v28 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'tariffs_pick' }, data: { text: TARIFFS_PICK_TEXT, imageUrl: '{public_url}/img/tariffs-compare.jpg' } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v28, value: { at: new Date().toISOString() } } });
  }
  // Разово (12.11): текст «Выбери свой тариф» от владелицы (без строк про цели, с доступом сразу после оплаты)
  const v29 = 'maintenance.tariffsPickV3';
  if (!(await prisma.setting.findUnique({ where: { key: v29 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'tariffs_pick' }, data: { text: TARIFFS_PICK_TEXT } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v29, value: { at: new Date().toISOString() } } });
  }
  // Разово (12.11): новое приветствие владелицы (старт и дни — сами) и цели под тарифами в «Выбери свой тариф»
  const v30 = 'maintenance.welcomeV7';
  if (!(await prisma.setting.findUnique({ where: { key: v30 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: WELCOME_TEXT } }).catch(() => undefined);
    await prisma.botMessageTemplate.update({ where: { key: 'tariffs_pick' }, data: { text: TARIFFS_PICK_TEXT } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v30, value: { at: new Date().toISOString() } } });
  }
  // Разово (12.11): горизонтальная картинка сравнения тарифов (утверждена владелицей)
  const v31 = 'maintenance.tariffsPickImgH';
  if (!(await prisma.setting.findUnique({ where: { key: v31 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'tariffs_pick' }, data: { imageUrl: '{public_url}/img/tariffs-compare-h.jpg' } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v31, value: { at: new Date().toISOString() } } });
  }
  // Разово (12.11): правки текста «Выбери свой тариф» от владелицы
  const v32 = 'maintenance.tariffsPickV4';
  if (!(await prisma.setting.findUnique({ where: { key: v32 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'tariffs_pick' }, data: { text: TARIFFS_PICK_TEXT } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v32, value: { at: new Date().toISOString() } } });
  }
  // Разово (12.11): ещё правки текста «Выбери свой тариф»
  const v33 = 'maintenance.tariffsPickV5';
  if (!(await prisma.setting.findUnique({ where: { key: v33 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'tariffs_pick' }, data: { text: TARIFFS_PICK_TEXT } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v33, value: { at: new Date().toISOString() } } });
  }
  const tariffsCancellationNotice = 'maintenance.tariffsPickCancellationNoticeV1';
  if (!(await prisma.setting.findUnique({ where: { key: tariffsCancellationNotice } }))) {
    await prisma.$transaction([
      prisma.botMessageTemplate.update({ where: { key: 'tariffs_pick' }, data: { text: TARIFFS_PICK_TEXT } }),
      prisma.setting.upsert({
        where: { key: tariffsCancellationNotice },
        create: { key: tariffsCancellationNotice, value: { at: new Date().toISOString() } },
        update: {},
      }),
    ]);
  }
  // Разово (12.11): новый текст «как вступить» — 33р/день (999р/мес)
  const v34 = 'maintenance.howToJoinV3';
  if (!(await prisma.setting.findUnique({ where: { key: v34 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'how_to_join' }, data: { text: HOW_TO_JOIN_TEXT } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v34, value: { at: new Date().toISOString() } } });
  }
  // Разово (12.11): приветствие — «места, где мы меняемся», «СТАРТ УЖЕ … 🔥‼️»
  const v35 = 'maintenance.welcomeV8';
  if (!(await prisma.setting.findUnique({ where: { key: v35 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: WELCOME_TEXT } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v35, value: { at: new Date().toISOString() } } });
  }
  // Разово (13.11): кнопка «Оплатить зарубежной картой» в «Выбери свой тариф» — через наш адрес (считаем нажатия)
  const v36 = 'maintenance.tariffsPickTribute';
  if (!(await prisma.setting.findUnique({ where: { key: v36 } }))) {
    const t = await prisma.botMessageTemplate.findUnique({ where: { key: 'tariffs_pick' } });
    if (t) {
      const btns = (t.buttons as { text: string; url?: string }[]).map((b) => (b.url === LEGACY_TRIBUTE_CHECKOUT_URL ? { ...b, url: '{pay_tribute}' } : b));
      await prisma.botMessageTemplate.update({ where: { key: 'tariffs_pick' }, data: { buttons: btns } });
    }
    await prisma.setting.create({ data: { key: v36, value: { at: new Date().toISOString() } } });
  }
  // Разово (14.11): новый текст «как вступить»; кнопка «Почитать ОТЗЫВЫ 🔥» второй в приветствии и «как вступить»
  const v37 = 'maintenance.reviewsButtonV1';
  if (!(await prisma.setting.findUnique({ where: { key: v37 } }))) {
    const { REVIEWS_BUTTON } = await import('./templates');
    for (const key of ['welcome', 'how_to_join']) {
      const t = await prisma.botMessageTemplate.findUnique({ where: { key } });
      if (!t) continue;
      const btns = (t.buttons as { text: string; url?: string }[]).filter((b) => b.url !== REVIEWS_BUTTON.url);
      btns.splice(1, 0, REVIEWS_BUTTON);
      await prisma.botMessageTemplate.update({ where: { key }, data: { buttons: btns, ...(key === 'how_to_join' ? { text: HOW_TO_JOIN_TEXT } : {}) } });
    }
    await prisma.setting.create({ data: { key: v37, value: { at: new Date().toISOString() } } });
  }
  // Разово (14.11): «Оплата не завершилась» — сообщение создаётся сидом; включаем
  const v38 = 'maintenance.payRetryV1';
  if (!(await prisma.setting.findUnique({ where: { key: v38 } }))) {
    await prisma.botMessageTemplate.updateMany({ where: { key: 'pay_retry' }, data: { enabled: true, approved: true } });
    await prisma.setting.create({ data: { key: v38, value: { at: new Date().toISOString() } } });
  }
  // Разово (14.11): владелица попросила прислать ей все дожимные подряд на проверку (не в демо)
  const v39 = 'maintenance.chainPreviewV1';
  if (!config.DEMO_MODE && !process.env.VITEST && !(await prisma.setting.findUnique({ where: { key: v39 } }))) {
    await prisma.setting.create({ data: { key: v39, value: { at: new Date().toISOString() } } });
    const { sendWholeChain } = await import('./chainTest');
    setTimeout(() => void sendWholeChain('barashkova_a').catch((e) => console.error('[chain-preview]', e)), 15_000);
  }
  // Разово (14.11): приветствие — ссылки прямо в словах «ВИДЕО» и «ЭТОТ ФАЙЛ», без строки «СМОТРЕТЬ ВИДЕО»; кнопки «Отзывы», «Задать вопрос» без эмодзи
  const v40 = 'maintenance.welcomeLinksV1';
  if (!(await prisma.setting.findUnique({ where: { key: v40 } }))) {
    await prisma.botMessageTemplate.updateMany({ where: { key: 'welcome' }, data: { text: WELCOME_TEXT, buttons: WELCOME_BUTTONS } });
    await prisma.setting.create({ data: { key: v40, value: { at: new Date().toISOString() } } });
  }
  // Разово (14.11): в сообщении 08 «спишь?» — без глаз
  const v41 = 'maintenance.chain08NoEyesV1';
  if (!(await prisma.setting.findUnique({ where: { key: v41 } }))) {
    const t08 = await prisma.botMessageTemplate.findUnique({ where: { key: 'chain_08' } });
    if (t08) await prisma.botMessageTemplate.update({ where: { key: 'chain_08' }, data: { text: t08.text.replace('👀 спишь?', 'спишь?') } });
    await prisma.setting.create({ data: { key: v41, value: { at: new Date().toISOString() } } });
  }
  // Разово (14.11): в день старта — «ВХОД ЗАКРОЕТСЯ СЕГОДНЯ!» («ЧЕРЕЗ» теперь внутри {days_left}); во втором сообщении кнопка «ОТЗЫВЫ»
  const v42 = 'maintenance.startTodayV1';
  if (!(await prisma.setting.findUnique({ where: { key: v42 } }))) {
    const w = await prisma.botMessageTemplate.findUnique({ where: { key: 'welcome' } });
    if (w) await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: w.text.replace('ЗАКРОЕТСЯ ЧЕРЕЗ {days_left}', 'ЗАКРОЕТСЯ {days_left}') } });
    const h = await prisma.botMessageTemplate.findUnique({ where: { key: 'how_to_join' } });
    if (h) await prisma.botMessageTemplate.update({ where: { key: 'how_to_join' }, data: { buttons: (h.buttons as { text: string; url?: string }[]).map((b) => (b.url === REVIEWS_BUTTON.url ? { ...b, text: REVIEWS_BUTTON.text } : b)) } });
    await prisma.setting.create({ data: { key: v42, value: { at: new Date().toISOString() } } });
  }
  // Разово (14.11): @kruuska ошиблась с категорией — открыть чат «Блог» и прислать ссылку (владелица)
  const v43 = 'maintenance.kruuskaBlogV1';
  if (!config.DEMO_MODE && !process.env.VITEST && !(await prisma.setting.findUnique({ where: { key: v43 } }))) {
    await prisma.setting.create({ data: { key: v43, value: { at: new Date().toISOString() } } });
    setTimeout(() => void (async () => {
      const u = await prisma.user.findFirst({ where: { username: { equals: 'kruuska', mode: 'insensitive' } } });
      if (!u) return console.warn('[topics] @kruuska не найдена');
      const { setExtraTopic } = await import('./chats');
      console.log('[topics] @kruuska blog:', JSON.stringify(await setExtraTopic(u.id, 'blog', true)));
    })().catch((e) => console.error('[topics] @kruuska', (e as Error).message)), 20_000);
  }
  // Разово (14.11): откат правок по ТЗ — тексты продления как были
  const v45 = 'maintenance.revertNoFlowTextsV1';
  if (!(await prisma.setting.findUnique({ where: { key: v45 } }))) {
    const back: [string, string, string][] = [
      ['renewal_failed', 'Доступ к клубу продлится после оплаты.', 'Доступ к следующему потоку откроется после оплаты.'],
      ['period_ending', 'Чтобы остаться в клубе и начать новый челлендж — продли участие 💜', 'Чтобы остаться с нами в следующем потоке — продли участие 💜'],
      ['nudge_tariffs_no_select', 'общий чат клуба', 'чат потока'],
    ];
    for (const [key, from, to] of back) {
      const t = await prisma.botMessageTemplate.findUnique({ where: { key } });
      if (t) await prisma.botMessageTemplate.update({ where: { key }, data: { text: t.text.replace(from, to) } });
    }
    await prisma.setting.create({ data: { key: v45, value: { at: new Date().toISOString() } } });
  }
  // Разово (14.11): «Оплата прошла» — без скобок про пару (дату старта выбирают сами, пару подберём всё равно)
  const v46 = 'maintenance.paySuccessNoBracketsV1';
  if (!(await prisma.setting.findUnique({ where: { key: v46 } }))) {
    const t = await prisma.botMessageTemplate.findUnique({ where: { key: 'payment_success' } });
    if (t) await prisma.botMessageTemplate.update({ where: { key: 'payment_success' }, data: { text: t.text.replace(' (если не успеешь заполнить до старта — ты не будешь определена в пару)', '') } });
    await prisma.setting.create({ data: { key: v46, value: { at: new Date().toISOString() } } });
  }
  // Разово (14.11): одобрить висящие заявки в чаты у всех, у кого есть доступ (раньше бот брал только заявки по своим ссылкам)
  const v47 = 'maintenance.approvePendingV1';
  if (!config.DEMO_MODE && !process.env.VITEST && !(await prisma.setting.findUnique({ where: { key: v47 } }))) {
    await prisma.setting.create({ data: { key: v47, value: { at: new Date().toISOString() } } });
    setTimeout(() => void import('./chats').then((c) => c.approvePendingRequests()).catch((e) => console.error('[chats] pending', (e as Error).message)), 25_000);
  }
  // Разово (14.11): висящие заявки в канал полезных материалов — одобрить тех, у кого есть доступ
  const v48 = 'maintenance.approvePendingChannelV1';
  if (!config.DEMO_MODE && !process.env.VITEST && !(await prisma.setting.findUnique({ where: { key: v48 } }))) {
    await prisma.setting.create({ data: { key: v48, value: { at: new Date().toISOString() } } });
    setTimeout(() => void import('./chats').then((c) => c.approvePendingRequests(['channel'])).catch((e) => console.error('[chats] pending', (e as Error).message)), 25_000);
  }
  // Разово (15.11): тестовая бадди только для владелицы (@barashkova_a, наблюдатель) — посмотреть экран бадди и отчёты пары.
  // Несуществующий человек, тоже наблюдатель: не попадает в списки участниц, рейтинг, подбор и статистику
  const v49 = 'maintenance.ownerTestBuddyV1';
  if (!config.DEMO_MODE && !process.env.VITEST && !(await prisma.setting.findUnique({ where: { key: v49 } }))) {
    await prisma.setting.create({ data: { key: v49, value: { at: new Date().toISOString() } } });
    try {
      const owner = await prisma.user.findFirst({ where: { username: { equals: 'barashkova_a', mode: 'insensitive' } } });
      const { currentMembership } = await import('./flows');
      const m = owner ? await currentMembership(owner.id) : null;
      if (!owner || !m) console.warn('[test-buddy] @barashkova_a или её участие не найдены');
      else {
        const FAKE = 999000000001n;
        await prisma.user.upsert({ where: { id: FAKE }, create: { id: FAKE, firstName: 'Тестовая бадди', displayName: 'Тестовая бадди 🧪', allowsWrite: false }, update: {} });
        const { getSetting: gs, setSetting } = await import('../settings');
        const obs = await gs('flow.observers');
        if (!obs.includes(String(FAKE))) await setSetting('flow.observers', [...obs, String(FAKE)]);
        const has = await prisma.buddyAssignment.findFirst({ where: { userId: owner.id, pair: { status: 'active' } } });
        if (!has) {
          const pair = await prisma.buddyPair.create({ data: { flowId: m.flowId, userA: owner.id, userB: FAKE, source: 'admin', matchReason: 'тестовая бадди для владелицы' } });
          await prisma.buddyAssignment.createMany({ data: [{ flowId: m.flowId, userId: owner.id, pairId: pair.id }, { flowId: m.flowId, userId: FAKE, pairId: pair.id }] });
        }
        console.log('[test-buddy] тестовая бадди назначена владелице');
      }
    } catch (e) {
      console.error('[test-buddy]', (e as Error).message);
    }
  }
  // Разово (15.11): тестовая бадди — на аккаунт @bar_barash (с него владелица смотрит приложение); у @barashkova_a убрать
  const v50 = 'maintenance.ownerTestBuddyV2';
  if (!config.DEMO_MODE && !process.env.VITEST && !(await prisma.setting.findUnique({ where: { key: v50 } }))) {
    await prisma.setting.create({ data: { key: v50, value: { at: new Date().toISOString() } } });
    try {
      const FAKE = 999000000001n;
      // прежняя пара с тестовой бадди — убрать без постановки в очередь
      const old = await prisma.buddyPair.findMany({ where: { status: 'active', OR: [{ userA: FAKE }, { userB: FAKE }] } });
      for (const pr of old) {
        await prisma.buddyAssignment.deleteMany({ where: { pairId: pr.id } });
        await prisma.buddyPair.update({ where: { id: pr.id }, data: { status: 'dissolved', dissolvedAt: new Date() } });
      }
      const me = await prisma.user.findFirst({ where: { username: { equals: 'bar_barash', mode: 'insensitive' } } });
      const { currentMembership } = await import('./flows');
      const m = me ? await currentMembership(me.id) : null;
      if (!me || !m) console.warn('[test-buddy] @bar_barash или её участие не найдены');
      else if (await prisma.buddyAssignment.findFirst({ where: { userId: me.id, pair: { status: 'active' } } })) console.warn('[test-buddy] у @bar_barash уже есть бадди');
      else {
        const pair = await prisma.buddyPair.create({ data: { flowId: m.flowId, userA: me.id, userB: FAKE, source: 'admin', matchReason: 'тестовая бадди для владелицы' } });
        await prisma.buddyAssignment.createMany({ data: [{ flowId: m.flowId, userId: me.id, pairId: pair.id }, { flowId: m.flowId, userId: FAKE, pairId: pair.id }] });
        await prisma.flowMembership.updateMany({ where: { userId: me.id }, data: { buddyQueuedAt: null } });
        console.log('[test-buddy] тестовая бадди назначена @bar_barash');
      }
    } catch (e) {
      console.error('[test-buddy]', (e as Error).message);
    }
  }
  // Разово (16.11, только чтение): почему у Varvara Kalugina нет «Повысить тариф» — тариф, вид оплаты и статус подписки
  const v51 = 'maintenance.diagUpgradeKaluginaV1';
  if (!config.DEMO_MODE && !process.env.VITEST && !(await prisma.setting.findUnique({ where: { key: v51 } }))) {
    await prisma.setting.create({ data: { key: v51, value: { at: new Date().toISOString() } } });
    setTimeout(() => void (async () => {
      const users = await prisma.user.findMany({ where: { OR: [{ lastName: { contains: 'Kalugina', mode: 'insensitive' } }, { firstName: { contains: 'Kalugina', mode: 'insensitive' } }, { displayName: { contains: 'Kalugina', mode: 'insensitive' } }, { lastName: { contains: 'Калугина', mode: 'insensitive' } }] } });
      if (!users.length) console.log('[diag-upgrade] Kalugina не найдена');
      for (const u of users) {
        const subs = await prisma.subscription.findMany({ where: { userId: u.id }, orderBy: { createdAt: 'desc' } });
        const offer = await (await import('./upgrade')).upgradeOffer(u.id).catch((e) => ({ error: (e as Error).message }));
        console.log(`[diag-upgrade] ${u.id} ${u.firstName} ${u.lastName ?? ''} @${u.username ?? '-'} subs=${JSON.stringify(subs.map((s) => ({ t: s.tariffId, st: s.status, v: s.priceVariant, price: s.renewalPrice, reason: s.cancelReason, test: s.test })))} offer=${JSON.stringify(offer).slice(0, 200)}`);
      }
    })().catch((e) => console.error('[diag-upgrade]', (e as Error).message)), 15_000);
  }
  // Разово (16.11): после исправления номеров супергрупп — ещё раз одобрить висящие заявки тех, у кого есть доступ
  const v52 = 'maintenance.approvePendingAfterMigrateV1';
  if (!config.DEMO_MODE && !process.env.VITEST && !(await prisma.setting.findUnique({ where: { key: v52 } }))) {
    await prisma.setting.create({ data: { key: v52, value: { at: new Date().toISOString() } } });
    setTimeout(() => void import('./chats').then((c) => c.approvePendingRequests(['flow', 'topic', 'channel'])).catch((e) => console.error('[chats] pending', (e as Error).message)), 180_000);
  }
  // Разово (18.11): заморозка для @your_math_expert_ege (Айнур, операция) — с сегодняшнего дня до 11 января
  const v53 = 'maintenance.freezeAynurV1';
  if (!config.DEMO_MODE && !process.env.VITEST && !(await prisma.setting.findUnique({ where: { key: v53 } }))) {
    await prisma.setting.create({ data: { key: v53, value: { at: new Date().toISOString() } } });
    try {
      const u = await prisma.user.findFirst({ where: { username: { equals: 'your_math_expert_ege', mode: 'insensitive' } } });
      if (!u) console.warn('[freeze] @your_math_expert_ege не найдена');
      else {
        const r = await (await import('./freeze')).freezeChallenge(u.id, '2027-01-11' as never);
        console.log('[freeze] @your_math_expert_ege:', JSON.stringify(r));
      }
    } catch (e) {
      console.error('[freeze] @your_math_expert_ege', (e as Error).message);
    }
  }
  // Разово (02.11): механика «вернуть скидку» убрана — таймер засекается заново при каждом заходе; сообщение 09 выключено
  const v18 = 'maintenance.noRestoreV1';
  if (!(await prisma.setting.findUnique({ where: { key: v18 } }))) {
    await prisma.botMessageTemplate.updateMany({ where: { key: 'chain_09' }, data: { enabled: false } });
    await prisma.setting.create({ data: { key: v18, value: { at: new Date().toISOString() } } });
  }
  // Разово (02.11): «Ура! Мы нашли тебе бадди!» с ником и кнопкой «Написать бадди»
  const v19 = 'maintenance.buddyMatchedV2';
  if (!(await prisma.setting.findUnique({ where: { key: v19 } }))) {
    const d = DEFAULT_TEMPLATES.find((x) => x.key === 'buddy_matched');
    if (d) await prisma.botMessageTemplate.update({ where: { key: 'buddy_matched' }, data: { text: d.text, buttons: d.buttons as object, approved: true } }).catch(() => undefined);
    await prisma.setting.create({ data: { key: v19, value: { at: new Date().toISOString() } } });
  }
  // Разово (02.11): личные даты старта — без обещаний общего старта; сообщения 10–11 («до старта потока») выключены
  const v20 = 'maintenance.personalStartV1';
  if (!(await prisma.setting.findUnique({ where: { key: v20 } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: WELCOME_TEXT } }).catch(() => undefined);
    for (const k of ['reg_goals', 'flow_start_soon', 'flow_finished']) {
      const d = DEFAULT_TEMPLATES.find((x) => x.key === k);
      if (d) await prisma.botMessageTemplate.update({ where: { key: k }, data: { text: d.text } }).catch(() => undefined);
    }
    // (07.11) 10–11 больше не выключаем: они снова идут к маркетинговым стартам каждые 4 дня
    await prisma.setting.create({ data: { key: v20, value: { at: new Date().toISOString() } } });
  }
  // Разово при переходе на новую цепочку: приветствие владельца, старые предложенные дожимы выключаем
  const marker = 'maintenance.chainV1';
  if (!(await prisma.setting.findUnique({ where: { key: marker } }))) {
    await prisma.botMessageTemplate.update({ where: { key: 'welcome' }, data: { text: WELCOME_TEXT, buttons: WELCOME_BUTTONS, title: 'Цепочка 01. /start — приветствие (один раз)', approved: true } });
    await prisma.botMessageTemplate.updateMany({ where: { key: { in: ['abandoned_purchase', 'nudge_not_reached_tariffs', 'nudge_tariffs_no_select', 'nudge_selected_no_payment', 'offer_ending_60', 'offer_ending_15', 'offer_expired'] } }, data: { enabled: false } });
    await prisma.setting.create({ data: { key: marker, value: { at: new Date().toISOString() } } });
  }

  // Обновляем и те тексты, которые уже сохранены в админке.
  const holidayJoinRevision = 'maintenance.holidayJoinRevisionV1';
  if (!(await prisma.setting.findUnique({ where: { key: holidayJoinRevision } }))) {
    await prisma.$transaction(async (tx) => {
      await tx.botMessageTemplate.updateMany({ where: { key: 'holiday_inside' }, data: { enabled: false, approved: false } });
      const templates = await tx.botMessageTemplate.findMany({
        where: { text: { contains: 'проходить этот путь одной', mode: 'insensitive' } },
        select: { key: true, text: true },
      });
      const oldLine = /(?:А самое главное\s*[—–-]\s*)?тебе не прид[её]тся проходить этот путь одной[.!]?/gi;
      for (const { key, text } of templates) {
        const updatedText = text.replace(oldLine, TOGETHER_LINE);
        if (updatedText !== text) await tx.botMessageTemplate.update({ where: { key }, data: { text: updatedText } });
      }
      await tx.setting.upsert({ where: { key: holidayJoinRevision }, create: { key: holidayJoinRevision, value: true }, update: {} });
    });
  }
}

const MARKETING_DAILY_CAP = 2;

const escHtml = (t: string) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!);

/** Шаблоны — в HTML-разметке Telegram (<b>, <i>); подставляемые значения экранируются */
function render(text: string, vars: Record<string, string | number>, keepUnknown = false) {
  return text.replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined ? (keepUnknown ? m : '') : escHtml(String(vars[k]))));
}

function fitsPhotoCaption(html: string) {
  // Telegram applies the caption limit after parsing HTML formatting.
  return html.replace(/<[^>]+>/g, '').length <= 1024;
}

async function copyWelcomeVideo(chatId: number, text: string, markup: unknown, preview = false) {
  const { getSetting } = await import('../settings');
  const source = telegramPostFromLink(await getSetting('bot.newYearWelcomeVideo'));
  if (!source) return false;
  const videoCaption = text.replace(/<a href="https:\/\/(?:youtu\.be|(?:www\.|m\.)?youtube\.com)\/[^"]*">([^<]*)<\/a>/gi, '$1');
  const hasCaption = fitsPhotoCaption(videoCaption);
  try {
    await tg('copyMessage', {
      ...source, chat_id: chatId, caption: hasCaption ? videoCaption : '', parse_mode: 'HTML',
      reply_markup: hasCaption ? markup : undefined,
    });
  } catch (error) {
    if (!(error instanceof TelegramError) || ![400, 403, 404].includes(error.code)) throw error;
    if (preview) throw new Error('Telegram не смог скопировать видео. Проверь ссылку и доступ бота к каналу.');
    console.warn('[bot] welcome video unavailable', error.code);
    return false;
  }
  if (!hasCaption) {
    await tg('sendMessage', { chat_id: chatId, text: videoCaption, parse_mode: 'HTML', reply_markup: markup, link_preview_options: { is_disabled: true } });
  }
  return true;
}

export function imageUrlOf(url: string | null | undefined) {
  return url ? url.replace('{public_url}', config.PUBLIC_URL.replace(/\/$/, '')) : null;
}

/** Telegram can reuse the old file for a URL; upload bundled bot cards from the deployed build. */
async function botPhoto(image: string | null) {
  const prefix = config.PUBLIC_URL.replace(/\/$/, '') + '/img/';
  if (!image?.startsWith(prefix)) return image;
  const filename = image.slice(prefix.length).split('?', 1)[0];
  if (!/^[\w.-]+\.(?:png|jpe?g)$/i.test(filename)) return image;
  const file = await readFile(join(staticMiniAppDir(), 'img', filename)).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!file) return image;
  return { file, filename, contentType: filename.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg' };
}

/**
 * Отправка шаблона с защитами: включён ли шаблон, разрешено ли писать, согласие на рекламу,
 * лимит частоты на шаблон и общий лимит рекламы в сутки, дедупликация по ключу.
 * Каждая отправка пишется в журнал; клики по кнопкам отслеживаются через startapp=m_<logId>_<screen>.
 */
/** Перезапуск дожимной цепочки с нуля — только тем, кто не купил (тестовые оплаты покупкой не считаются) */
export async function restartChain(userId: bigint) {
  const { LIVE_STATUSES, startOffer } = await import('./billing');
  const [paid, live] = await Promise.all([
    prisma.payment.findFirst({ where: { userId, status: 'paid', kind: 'initial', test: false }, select: { id: true } }),
    prisma.subscription.findFirst({ where: { userId, status: { in: [...LIVE_STATUSES] }, test: false }, select: { id: true } }),
  ]);
  if (paid || live) return false;
  const now = clock.now();
  await prisma.$transaction([
    prisma.priceOffer.deleteMany({ where: { userId, kind: 'intro' } }),
    prisma.user.update({ where: { id: userId }, data: { chainStartedAt: now } }),
  ]);
  if (campaignPeriod(localDate(now, await (await import('../settings')).getSetting('flow.timezone')), now) !== 'standard') await startOffer(userId, now);
  return true;
}

export const JOIN_FOLLOWUP_WINDOW_MS = 60 * 60_000;
export const joinFollowupKey = (userId: bigint, startedAt: Date) => `how_to_join:auto:${userId}:${startedAt.getTime()}`;

export async function sendTemplate(userId: bigint, key: string, vars: Record<string, string | number>, dedupeKey: string, previewAt?: Date): Promise<'sent' | 'skipped' | 'failed'> {
  const tpl = await prisma.botMessageTemplate.findUnique({ where: { key } });
  if (!tpl || !tpl.enabled) return 'skipped';
  if (!tpl.approved && !previewAt && dedupeKey.startsWith(challengeBroadcastPrefix(key))) return 'skipped';
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.deletedAt || user.botBlocked || !user.allowsWrite) return 'skipped';
  if (tpl.isMarketing && !user.marketingOptIn && !previewAt) return 'skipped';
  const now = clock.now();
  if (tpl.capHours > 0 && !previewAt) {
    const recent = await prisma.botMessageLog.findFirst({ where: { userId, templateKey: key, status: 'sent', sentAt: { gt: new Date(now.getTime() - tpl.capHours * 3600_000) } } });
    if (recent) return 'skipped';
  }
  // Цепочка до оплаты сама ограничивает частоту (расписание владельца) — общий суточный лимит к ней не применяется
  if (tpl.isMarketing && !key.startsWith('chain_') && !key.startsWith('holiday_') && !previewAt) {
    const marketingKeys = (await prisma.botMessageTemplate.findMany({ where: { isMarketing: true, key: { not: { startsWith: 'chain_' } } }, select: { key: true } })).map((t) => t.key);
    const sentToday = await prisma.botMessageLog.count({ where: { userId, templateKey: { in: marketingKeys }, status: 'sent', sentAt: { gt: new Date(now.getTime() - 24 * 3600_000) } } });
    if (sentToday >= MARKETING_DAILY_CAP) return 'skipped';
  }
  const id = randomUUID();
  try {
    await prisma.botMessageLog.create({ data: { id, userId, templateKey: key, dedupeKey, status: 'pending', sentAt: now } });
  } catch (e) {
    if (isUniqueViolation(e)) return 'skipped';
    throw e;
  }
  let photoPosted = false;
  try {
    const short = id.replace(/-/g, '');
    const { getSetting } = await import('../settings');
    const { salesMessageVars } = await import('./promos');
    const messageAt = previewAt ?? now;
    const today = localDate(messageAt, await getSetting('flow.timezone'));
    const period = campaignPeriod(today, messageAt);
    vars = { ...(await linkVars()), ...salesMessageVars(today, messageAt, key), ...vars };
    const tributeTariffs = config.BOT_TRIBUTE_ONLY && key === 'tariffs_pick';
    const tributeCheckout = currentTributeCheckout();
    const appAccessOnly = config.TRIBUTE_VERIFIED_ACCESS && key === 'payment_success';
    // Кнопка-ссылка ({ text, url }) — например, личное приглашение в чат; без адреса не показывается
    const newYearJoin = key === 'how_to_join' && period === 'new_year';
    const newYearWelcome = key === 'welcome' && period === 'new_year';
    const templateButtons: { text: string; screen?: string; url?: string; callback?: string }[] =
      newYearWelcome ? NEW_YEAR_WELCOME_BUTTONS : newYearJoin ? NEW_YEAR_JOIN_BUTTONS
        : config.CP_GATEWAY_CHECKOUT_ON && key === 'tariffs_pick' ? TARIFFS_PICK_BUTTONS : tpl.buttons as typeof templateButtons;
    const holidayBroadcast = HOLIDAY_BROADCAST_TEMPLATES.find((message) => message.key === key);
    const keepTariffCallback = Boolean(holidayBroadcast) || DECEMBER_CHALLENGE_BROADCASTS.some((message) => message.key === key);
    let tributeButtonAdded = false;
    const inlineButtons = appAccessOnly ? [openAppButton('Открыть приложение')]
      : tributeTariffs ? [{ text: 'ХОЧУ ОПЛАТИТЬ 🔥', url: tributeCheckout }] : templateButtons
      .map((b) => {
        const joinsClub = b.callback === 'choose_tariff' || (b.screen === 'tariffs' && tpl.isMarketing);
        if (key === 'how_to_join' && (joinsClub || b.screen === 'tariffs')) {
          return { text: BUY_ENTRY_BUTTON_TEXT, callback_data: `choose_tariff:${short}` };
        }
        const paymentLink = b.url && (
          /^\{pay_(?:m1|m3|m6|again|tribute)\}$/.test(b.url) ||
          b.url === TRIBUTE_CHECKOUT_URL ||
          b.url === tributeCheckout ||
          b.url === LEGACY_TRIBUTE_CHECKOUT_URL ||
          b.url.startsWith(`${config.PUBLIC_URL.replace(/\/$/, '')}/pay/new/`)
        );
        if (config.BOT_TRIBUTE_ONLY && !(keepTariffCallback && b.callback === 'choose_tariff') && (joinsClub || paymentLink)) {
          if (tributeButtonAdded) return null;
          tributeButtonAdded = true;
          return { text: 'ОПЛАТИТЬ😍', url: tributeCheckout };
        }
        // «Выбрать тариф» из любого сообщения — с меткой сообщения, чтобы в аналитике было видно, откуда нажали (14.11)
        if (b.callback === 'choose_tariff') return { text: b.text, callback_data: `choose_tariff:${short}` };
        if (b.callback) return { text: b.text, callback_data: b.callback };
        // Дожимные (14.11): «Хочу в сообщество», «Вступить…» и т. п. — не в приложение, а сообщение «Выбери свой тариф» в боте
        if (b.url === undefined && b.screen === 'tariffs' && tpl.isMarketing) return { text: b.text, callback_data: `choose_tariff:${short}` };
        if (b.url === undefined) return openAppButton(b.text, `m_${short}_${b.screen}`);
        let url = (b.url === LEGACY_TRIBUTE_CHECKOUT_URL || b.url === TRIBUTE_CHECKOUT_URL) ? tributeCheckout :
          b.url.replace(/\{(\w+)\}/g, (_m, k: string) => (vars[k] === undefined ? '' : String(vars[k])));
        // Кнопки оплаты ведут на наш сервер — добавляем метку сообщения и кнопки для аналитики (человек ничего не замечает)
        if (url.startsWith(`${config.PUBLIC_URL.replace(/\/$/, '')}/pay/`)) url += `${url.includes('?') ? '&' : '?'}m=${short}&k=${encodeURIComponent(`url:${b.url}`)}`;
        return /^https?:\/\//.test(url) ? { text: b.text, url } : null;
      })
      .filter((button) => button !== null);
    if (!appAccessOnly && key === 'payment_success' && typeof vars.chat_url === 'string' && vars.chat_url && !inlineButtons.some((button) => 'url' in button && button.url === vars.chat_url)) {
      inlineButtons.push({ text: 'Зайти в чат 💬', url: vars.chat_url });
    }
    const buttons = inlineButtons.map((button) => [button]);
    // Пустая переменная не оставляет лишних пустых строк
    const tributeText = config.BOT_TRIBUTE_ONLY && key === 'pay_retry' ? 'Оплата не завершилась. Попробуй оплатить участие через Tribute 👇🏼' : '';
    const campaign = decemberBotMessage(key, today, messageAt) ?? holidayOpening[period]?.[key];
    if (campaign && key === 'how_to_join') {
      const { priceVars } = await import('../jobs/chains');
      vars = { ...await priceVars(), ...vars };
    }
    const entryPrice = period === 'january'
      ? '🔥 <b>ВХОД СЕЙЧАС - ВСЕГО 33р/день ({p1}р/мес)</b> 🤯😍'
      : '🔥 <b>ВХОД СЕЙЧАС — ВСЕГО 33/день ({p1}₽ /мес)</b> 🤯 😍';
    const holidayText = holidayFollowup(period, key);
    const promoDay = holidayBroadcast?.isMarketing ? holidayBroadcast.day : undefined;
    const announcementToday = key === DECEMBER_ANNOUNCEMENT_KEY && localDate(previewAt ?? now, 'Europe/Moscow') === DECEMBER_CHALLENGE_START_DAY;
    const templateText = announcementToday
      ? tpl.text.replace('УЖЕ 7 ДЕКАБРЯ', 'СЕГОДНЯ, 7 ДЕКАБРЯ,').replace('СТАРТ УЖЕ В ПОНЕДЕЛЬНИК!', 'СТАРТ СЕГОДНЯ!')
      : tpl.text;
    const rawText = (appAccessOnly ? PAYMENT_CONFIRMED_APP_TEXT : tributeText || campaign?.text || holidayText || templateText)
      .replace('{entry_price}', entryPrice)
      .replace('{promo_line}', promoDay ? holidayPromoLine(promoDay) : '');
    const text = render(rawText, vars).replace(/\n{3,}/g, '\n\n').trim();
    const markup = buttons.length ? { inline_keyboard: buttons } : undefined;
    const videoSent = key === 'welcome' && await copyWelcomeVideo(Number(userId), text, markup, Boolean(previewAt));
    if (!videoSent) {
      const image = await botPhoto(imageUrlOf(campaign?.imageUrl ?? tpl.imageUrl ?? (tributeTariffs ? TARIFFS_PICK_IMAGE : null)));
      if (image && fitsPhotoCaption(text)) await tg('sendPhoto', { chat_id: Number(userId), photo: image, caption: text, parse_mode: 'HTML', reply_markup: markup });
      else {
        if (image) {
          await tg('sendPhoto', { chat_id: Number(userId), photo: image });
          photoPosted = true;
        }
        await tg('sendMessage', { chat_id: Number(userId), text, parse_mode: 'HTML', reply_markup: markup });
      }
    }
    await prisma.botMessageLog.update({ where: { id }, data: { status: 'sent' } });
  } catch (e) {
    const err = e as TelegramError;
    if ((dedupeKey.startsWith('holiday:') || dedupeKey.startsWith('how_to_join:auto:')) && err.code === 429 && !photoPosted) {
      await prisma.botMessageLog.delete({ where: { id } });
      return 'failed';
    }
    await prisma.botMessageLog.update({ where: { id }, data: { status: 'failed', error: err.message?.slice(0, 300) } });
    if (err.code === 403) await prisma.user.update({ where: { id: userId }, data: { botBlocked: true } });
    await track({ userId, eventName: 'bot_message_failed', metadata: { template: key, code: err.code } });
    return 'failed';
  }
  await track({ userId, eventName: 'bot_message_sent', metadata: { template: key, logId: id } }).catch(() => console.warn('[bot] не записали событие отправки'));
  return 'sent';
}

setNotifier(sendTemplate);

/**
 * Аналитика (14.11): какая именно кнопка какого сообщения нажата — по уникальным людям.
 * short — id записи журнала без дефисов; кнопка — по ключу (куда ведёт) или по условию.
 */
export async function trackButtonClick(userId: bigint, short: string, button: string | ((b: { text: string; screen?: string; url?: string; callback?: string }) => boolean), extra: Record<string, unknown> = {}) {
  if (!/^[0-9a-f]{32}$/.test(short)) return;
  const id = `${short.slice(0, 8)}-${short.slice(8, 12)}-${short.slice(12, 16)}-${short.slice(16, 20)}-${short.slice(20)}`;
  const log = await prisma.botMessageLog.findUnique({ where: { id } });
  if (!log || log.userId !== userId) return;
  const { buttonKey } = await import('./funnelMap');
  const tpl = await prisma.botMessageTemplate.findUnique({ where: { key: log.templateKey } });
  const btns = (tpl?.buttons as { text: string; screen?: string; url?: string; callback?: string }[] | undefined) ?? [];
  const b = typeof button === 'string' ? btns.find((x) => buttonKey(x) === button) : btns.find(button);
  const key = typeof button === 'string' ? button : b ? buttonKey(b) : null;
  if (!key) return;
  if (!log.clickedAt) await prisma.botMessageLog.update({ where: { id }, data: { clickedAt: clock.now() } });
  await track({ userId, eventName: 'bot_button_click', metadata: { template: log.templateKey, logId: id, key, label: b?.text ?? null, ...extra } });
}

/** Mini App открыт по кнопке из бота: фиксируем клик */
export async function registerBotClick(userId: bigint, startParam: string) {
  const m = /^m_([0-9a-f]{32})_/.exec(startParam);
  if (!m) return;
  const hex = m[1];
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const log = await prisma.botMessageLog.findUnique({ where: { id } });
  if (!log || log.userId !== userId || log.clickedAt) return;
  await prisma.botMessageLog.update({ where: { id }, data: { clickedAt: clock.now() } });
  await track({ userId, eventName: 'bot_message_click', metadata: { template: log.templateKey, logId: id }, dedupeKey: `bot_click:${id}` });
}

/** Конверсия после клика: оплата в течение 72 часов после клика по сообщению */
export async function registerBotConversion(userId: bigint) {
  const since = new Date(clock.now().getTime() - 72 * 3600_000);
  const logs = await prisma.botMessageLog.findMany({ where: { userId, clickedAt: { gt: since }, convertedAt: null } });
  for (const log of logs) {
    await prisma.botMessageLog.update({ where: { id: log.id }, data: { convertedAt: clock.now() } });
    await track({ userId, eventName: 'bot_conversion_after_click', metadata: { template: log.templateKey, logId: log.id }, dedupeKey: `bot_conv:${log.id}` });
  }
}

// ───────────── Входящие обновления ─────────────

interface TgUpdate {
  message?: { message_id: number; chat: { id: number; type: string; title?: string }; from?: { id: number; first_name?: string; username?: string }; text?: string; migrate_to_chat_id?: number };
  chat_join_request?: { chat: { id: number; title?: string }; from: { id: number; first_name?: string }; invite_link?: { invite_link: string; name?: string; creator?: { id: number; is_bot?: boolean } } };
  my_chat_member?: { chat: { id: number; type: string; title?: string }; new_chat_member: { status: string } };
  chat_member?: { chat: { id: number }; new_chat_member: { user: { id: number }; status: string; is_member?: boolean } };
  callback_query?: { id: string; from: { id: number }; data?: string; message?: { chat: { id: number } } };
}

/** Ссылки для кнопок: поддержка и лендинг (частые вопросы) */
async function linkVars() {
  const { getSetting } = await import('../settings');
  return {
    support_url: `https://t.me/${await getSetting('support.username')}`,
    faq_url: await getSetting('landing.url'),
    rules_url: `${config.PUBLIC_URL.replace(/\/$/, '')}/docs/${RULES_PDF}`,
  };
}

/** Правила клуба PDF — отправляется через секунду после приветствия; file_id кэшируем, чтобы не загружать файл каждый раз */
const RULES_PDF = 'pravila-kluba.pdf';
let rulesFileId: string | null = null;
export async function sendRulesPdf(chatId: number) {
  try {
    if (rulesFileId) {
      await tg('sendDocument', { chat_id: chatId, document: rulesFileId });
      return;
    }
    const { readFile } = await import('node:fs/promises');
    const path = await import('node:path');
    const { config } = await import('../config');
    const dir = config.STATIC_MINIAPP_DIR || path.resolve(process.cwd(), '../miniapp/dist');
    const file = await readFile(path.join(dir, 'docs', RULES_PDF));
    const r = await tg<{ document?: { file_id: string } }>('sendDocument', { chat_id: chatId, document: { file: file, filename: 'Правила клуба 30 дней.pdf', contentType: 'application/pdf' } });
    rulesFileId = r?.document?.file_id ?? null;
  } catch (e) {
    console.error('[bot] rules pdf', (e as Error).message);
  }
}

/** Кнопки шаблона для /start: экран приложения (с реферальным параметром), ссылка или следующее сообщение */
function welcomeMarkup(raw: unknown, vars: Record<string, string>, startParam?: string) {
  const list = (raw ?? WELCOME_BUTTONS) as { text: string; url?: string; callback?: string }[];
  const rows = list
    .map((b) => {
      if (b.callback) return { text: b.text, callback_data: b.callback };
      if (b.url === undefined) return openAppButton(b.text, startParam);
      const url = b.url.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? '');
      return /^https?:\/\//.test(url) ? { text: b.text, url } : null;
    })
    .filter(Boolean)
    .map((b) => [b]);
  return { inline_keyboard: rows };
}

export async function handleUpdate(update: TgUpdate) {
  if (update.callback_query) {
    const q = update.callback_query;
    await tg('answerCallbackQuery', { callback_query_id: q.id }).catch(() => undefined);
    if (q.data === 'cancel_sub' || q.data === 'cancel_keep') {
      await handleCancelChoice(BigInt(q.from.id), q.data === 'cancel_sub', q.message?.chat.id ?? q.from.id);
      return;
    }
    // «Принять / Отклонить» предложение стать бадди
    const bp = /^bp:(a|d):([0-9a-f-]{36})$/.exec(q.data ?? '');
    if (bp) {
      const chatId = q.message?.chat.id ?? q.from.id;
      try {
        const { respondProposal } = await import('./buddy');
        const r = await respondProposal(BigInt(q.from.id), bp[2], bp[1] === 'a');
        if (!r.accepted) await tg('sendMessage', { chat_id: chatId, text: 'Хорошо, предложение отклонено 💜' });
      } catch (e) {
        await tg('sendMessage', { chat_id: chatId, text: (e as Error).message || 'Предложение уже неактуально' }).catch(() => undefined);
      }
      return;
    }
    // «ХОЧУ ОПЛАТИТЬ ВХОД»: выбор тарифа прямо в боте (12.11)
    // Кнопка «Что внутри?» в уже отправленных сообщениях тоже открывает тарифы.
    if (q.data === 'holiday_inside' || q.data === 'choose_tariff' || q.data?.startsWith('choose_tariff:')) {
      const { sendTariffPicker } = await import('./botPay');
      // кнопка из дожимного сообщения — клик в статистику этого сообщения
      const short = q.data.split(':')[1];
      if (short) {
        await registerBotClick(BigInt(q.from.id), `m_${short}_tariffs`);
        await trackButtonClick(BigInt(q.from.id), short, (b) => b.callback === 'choose_tariff' || b.screen === 'tariffs');
      }
      await sendTariffPicker(BigInt(q.from.id), Boolean(short));
      return;
    }
    if (q.data === 'how_to_join') {
      const userId = BigInt(q.from.id);
      await track({ userId, eventName: 'bot_how_to_join_click', dedupeKey: `how_to_join:${userId}` });
      // клик по кнопке приветствия — в статистику сообщений
      const w = await prisma.botMessageLog.findFirst({ where: { userId, templateKey: 'welcome', status: 'sent' }, orderBy: { sentAt: 'desc' } });
      if (w && !w.clickedAt) await prisma.botMessageLog.update({ where: { id: w.id }, data: { clickedAt: clock.now() } });
      if (w) await track({ userId, eventName: 'bot_button_click', metadata: { template: 'welcome', logId: w.id, key: 'cb:how_to_join' } });
      const now = clock.now();
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { chainStartedAt: true } });
      const visit = user?.chainStartedAt;
      const key = visit && now.getTime() - visit.getTime() < JOIN_FOLLOWUP_WINDOW_MS ? joinFollowupKey(userId, visit) : `how_to_join:${userId}:${now.getTime()}`;
      await sendTemplate(userId, 'how_to_join', {}, key);
    }
    return;
  }
  // Группу перевели в супергруппу — Telegram присылает новый номер, запоминаем его (09.11)
  if (update.message?.migrate_to_chat_id) {
    const { chatMigrated } = await import('../lib/telegram');
    return chatMigrated(update.message.chat.id, update.message.migrate_to_chat_id);
  }
  if (update.chat_join_request) {
    const { onJoinRequest } = await import('./chats');
    return onJoinRequest(update.chat_join_request.chat.id, update.chat_join_request.from.id, update.chat_join_request.invite_link);
  }
  if (update.chat_member) {
    const { onChatMemberUpdate } = await import('./chats');
    const { chat, new_chat_member: member } = update.chat_member;
    return onChatMemberUpdate(chat.id, member.user.id, member.status === 'restricted' && member.is_member ? 'member' : member.status);
  }
  if (update.my_chat_member) {
    // Бота добавили в группу или канал — запоминаем, чтобы админ привязал в «Чатах» (бот не создаёт их сам)
    const c = update.my_chat_member.chat;
    if (c.type === 'group' || c.type === 'supergroup' || c.type === 'channel') {
      const active = ['administrator', 'member'].includes(update.my_chat_member.new_chat_member.status);
      await prisma.telegramChat.upsert({
        where: { telegramChatId: BigInt(c.id) },
        create: { kind: 'pending', title: c.title ?? `${c.type === 'channel' ? 'Канал' : 'Группа'} ${c.id}`, telegramChatId: BigInt(c.id), active: false },
        update: { title: c.title ?? undefined, ...(active ? {} : { active: false }) },
      });
    }
    return;
  }
  const msg = update.message;
  if (!msg?.text || !msg.from) return;
  // В группе: /bind (или любое сообщение, которое видит бот-админ) регистрирует группу для привязки в админке
  if (msg.chat.type === 'group' || msg.chat.type === 'supergroup') {
    const chatId = BigInt(msg.chat.id);
    const existing = await prisma.telegramChat.findUnique({ where: { telegramChatId: chatId } });
    if (!existing) await prisma.telegramChat.create({ data: { kind: 'pending', title: msg.chat.title ?? `Группа ${msg.chat.id}`, telegramChatId: chatId, active: false } });
    else if (msg.chat.title && existing.title !== msg.chat.title) await prisma.telegramChat.update({ where: { id: existing.id }, data: { title: msg.chat.title } });
    if (msg.text.startsWith('/bind')) {
      await tg('sendMessage', { chat_id: msg.chat.id, text: existing?.active ? 'Группа уже подключена к «30 дням» ✅' : 'Группа найдена ✅ Теперь привяжите её в админке: раздел «Чаты» → «Привязать».' }).catch(() => undefined);
    }
    return;
  }
  if (msg.chat.type !== 'private') return;
  const userId = BigInt(msg.from.id);
  const [cmd, payload] = msg.text.trim().split(/\s+/, 2);
  if (cmd === '/start') {
    // Проверка дожимной цепочки владельцем (CHAIN_TEST): сброс покупки, приветствие, затем 02–11 каждые 3 с
    const { isChainTestUser, resetAsNonBuyer, runChainTest } = await import('./chainTest');
    const testing = await isChainTestUser(userId);
    if (testing && (await prisma.user.findUnique({ where: { id: userId } }))) await resetAsNonBuyer(userId);
    const existed = await prisma.user.findUnique({ where: { id: userId } });
    await prisma.user.upsert({
      where: { id: userId },
      create: { id: userId, firstName: msg.from.first_name ?? 'Участник', username: msg.from.username, allowsWrite: true, marketingOptIn: true, createdAt: clock.now() },
      update: { allowsWrite: true, botBlocked: false },
    });
    // Напоминания включены по умолчанию, пока человек сам не отписался командой /stop
    const unsubscribed = await prisma.consent.findFirst({ where: { userId, kind: 'marketing_messages', revokedAt: { not: null } } });
    if (existed && !existed.marketingOptIn && !unsubscribed) await prisma.user.update({ where: { id: userId }, data: { marketingOptIn: true } });
    const safe = payload && payload !== 'hello' && /^[A-Za-z0-9_-]{1,64}$/.test(payload) ? payload : undefined;
    // Первый вход в воронку через бота (повторные /start не считаются); источник — параметр ссылки t.me/…?start=
    if (!existed) await track({ userId, eventName: 'bot_start', metadata: { source: safe ?? (payload === 'hello' ? 'hello' : null) }, dedupeKey: `bot_start:${userId}` });
    // Ссылка для отмены подписки от поддержки: t.me/<бот>?start=cancel — человек сам отключает автопродление
    if (payload === 'cancel') {
      await cancelStart(userId, msg.chat.id);
      return;
    }
    if (payload === 'club_access') {
      const result = await (await import('./clubChatGrant')).openGrantedClubChats(userId, msg.from.username);
      if (!result?.delivered) await tg('sendMessage', { chat_id: msg.chat.id, text: result && result.joined === result.granted
        ? 'Ты уже во всех доступных чатах «30 дней» 💜' : 'Приглашения пока недоступны. Напиши в поддержку.' });
      return;
    }
    if (payload === 'tribute' && config.TRIBUTE_VERIFIED_ACCESS) {
      await tg('sendMessage', {
        chat_id: msg.chat.id,
        text: 'После подтверждения оплаты твой тариф будет доступен в приложении 💜',
        reply_markup: { inline_keyboard: [[openAppButton('Открыть приложение', 'tribute')]] },
      });
      return;
    }
    // Реферальная ссылка на бота (?start=ref_…): визит засчитываем сразу — в приложение человек попадёт позже, из второго сообщения
    if (safe?.startsWith('ref_')) {
      const { handleStartParam } = await import('./entry');
      const u = await prisma.user.findUnique({ where: { id: userId } });
      if (u) await handleStartParam(u, safe);
    }
    const tpl = await prisma.botMessageTemplate.findUnique({ where: { key: 'welcome' } });
    // Сообщение 1 — на каждый /start, как в прежнем боте; запись в журнале — только первая (для аналитики)
    await prisma.botMessageLog.create({ data: { userId, templateKey: 'welcome', dedupeKey: `welcome:${userId}`, status: 'sent', sentAt: clock.now() } }).catch((e) => {
      if (!isUniqueViolation(e)) throw e;
    });
    const links = await linkVars();
    // Старт в приветствии (07.11): свой ближайший старт и сколько дней до закрытия входа — на день нажатия /start
    const { salesMessageVars } = await import('./promos');
    const { getSetting } = await import('../settings');
    const tz = await getSetting('flow.timezone');
    const now = clock.now();
    const today = localDate(now, tz);
    const period = campaignPeriod(today, now);
    const markup = welcomeMarkup(period === 'new_year' ? NEW_YEAR_WELCOME_BUTTONS : tpl?.buttons, links, safe);
    const campaign = decemberBotMessage('welcome', today, now) ?? holidayOpening[period]?.welcome;
    const text = render(campaign?.text ?? tpl?.text ?? WELCOME_TEXT, { ...salesMessageVars(today, now, 'welcome'), rules_url: links.rules_url }, true);
    const videoSent = await copyWelcomeVideo(msg.chat.id, text, markup);
    if (!videoSent) {
      const image = await botPhoto(imageUrlOf(campaign?.imageUrl ?? tpl?.imageUrl));
      if (image && fitsPhotoCaption(text)) await tg('sendPhoto', { chat_id: msg.chat.id, photo: image, caption: text, parse_mode: 'HTML', reply_markup: markup });
      else {
        if (image) await tg('sendPhoto', { chat_id: msg.chat.id, photo: image });
        await tg('sendMessage', { chat_id: msg.chat.id, text, parse_mode: 'HTML', reply_markup: markup, link_preview_options: { is_disabled: true } });
      }
    }
    if (testing) runChainTest(userId);
    else await restartChain(userId);
    return;
  }
  if (cmd === '/stop') {
    await prisma.user.updateMany({ where: { id: userId }, data: { marketingOptIn: false } });
    await prisma.consent.updateMany({ where: { userId, kind: 'marketing_messages', revokedAt: null }, data: { revokedAt: clock.now() } });
    await tg('sendMessage', { chat_id: msg.chat.id, text: 'Готово: напоминания с предложениями больше не придут. Служебные сообщения (оплата, отчёты, созвоны) останутся.' });
    return;
  }
  if (cmd === '/help' || cmd === '/support') {
    const { getSetting } = await import('../settings');
    await tg('sendMessage', { chat_id: msg.chat.id, text: `Поддержка: @${await getSetting('support.username')}` });
  }
}

export type { BotMessageTemplate };

/** Отмена автопродления по ссылке t.me/<бот>?start=cancel: подписка и кнопка подтверждения */
async function cancelStart(userId: bigint, chatId: number) {
  const { subscriptionSummary } = await import('./billing');
  const { humanDate } = await import('@thirty/domain');
  const s = (await subscriptionSummary(userId)).subscription;
  if (!s || s.status === 'expired') {
    await tg('sendMessage', { chat_id: chatId, text: 'У тебя сейчас нет активной подписки — списаний не будет 💜' });
    return;
  }
  if (!s.autoRenew) {
    const access = s.paidUntil ? `Доступ сохранится до ${humanDate(s.paidUntil, true)}.` : 'Доступ действует 30 дней с выбранной даты старта.';
    await tg('sendMessage', { chat_id: chatId, text: `Автопродление отключено ✅\n\nНовых списаний не будет. ${access}` });
    return;
  }
  const next = s.nextCharge ? `\nСледующее списание: <b>${humanDate(s.nextCharge.date, true)} · ${s.nextCharge.amount} ₽</b>` : '';
  await tg('sendMessage', {
    chat_id: chatId,
    parse_mode: 'HTML',
    text: `<b>Отмена автопродления</b>\n\nТвой тариф: ${escHtml(s.tariffTitle)}${next}\n\nПосле отмены новых списаний не будет, а доступ к сообществу сохранится до <b>${humanDate(s.paidUntil ?? s.paidFrom, true)}</b>.`,
    reply_markup: { inline_keyboard: [[{ text: 'Отменить автопродление', callback_data: 'cancel_sub' }], [{ text: 'Я остаюсь 💜', callback_data: 'cancel_keep' }]] },
  });
}

async function handleCancelChoice(userId: bigint, confirm: boolean, chatId: number) {
  if (!confirm) {
    await tg('sendMessage', { chat_id: chatId, text: 'Ура, остаёмся вместе! 💜' });
    return;
  }
  const { cancelAutoRenew } = await import('./billing');
  const { humanDate } = await import('@thirty/domain');
  try {
    const r = await cancelAutoRenew(userId, 'self: ссылка отмены от поддержки');
    // при отмене бот сам присылает «Автопродление отключено…» (шаблон cancel_confirmed); уже отменённым — отвечаем здесь
    if ('alreadyCanceled' in r) await tg('sendMessage', { chat_id: chatId, text: `Автопродление уже отключено ✅ Доступ сохранится до ${humanDate(r.paidUntil, true)}.` });
    else {
      const u = await prisma.user.findUnique({ where: { id: userId } });
      const { notifyAdmins, escAdmin } = await import('./adminBot');
      await notifyAdmins(`❌ <b>Отмена автопродления по ссылке</b>\n${escAdmin(u ? (await import('./users')).displayName(u) : String(userId))}${u?.username ? ` (@${escAdmin(u.username)})` : ''}\nДоступ до ${humanDate(r.paidUntil, true)}`).catch(() => undefined);
    }
  } catch {
    await tg('sendMessage', { chat_id: chatId, text: 'У тебя сейчас нет активной подписки — списаний не будет 💜' });
  }
}

/** Предложение стать бадди: сообщение с кнопками «Принять» / «Отклонить» прямо в боте */
export async function sendBuddyProposal(targetId: bigint, proposalId: string, from: { name: string; username: string | null }) {
  const u = await prisma.user.findUnique({ where: { id: targetId } });
  if (!u || u.botBlocked || !u.allowsWrite || u.deletedAt) return;
  const who = from.username ? `@${from.username}` : escHtml(from.name);
  await tg('sendMessage', {
    chat_id: Number(targetId),
    parse_mode: 'HTML',
    text: `<b>${who} предлагает тебе стать бадди 💜</b>\n\nБадди — напарник, с которым вы поддерживаете друг друга и вместе идёте к своим целям.`,
    reply_markup: { inline_keyboard: [[{ text: 'Принять', callback_data: `bp:a:${proposalId}` }, { text: 'Отклонить', callback_data: `bp:d:${proposalId}` }]] },
  }).catch((e) => console.warn('[bot] buddy proposal', (e as Error).message));
}

/** Отказ: отправитель узнаёт и может выбрать другого или доверить подбор */
export async function sendBuddyDeclined(toUserId: bigint, byName: string) {
  const u = await prisma.user.findUnique({ where: { id: toUserId } });
  if (!u || u.botBlocked || !u.allowsWrite || u.deletedAt) return;
  await tg('sendMessage', {
    chat_id: Number(toUserId),
    text: `${byName} пока не готова стать парой. Выбери другого участника или доверь подбор нам 💜`,
    reply_markup: { inline_keyboard: [[openAppButton('Найти бадди 💜', 'm_00000000000000000000000000000000_buddy')]] },
  }).catch((e) => console.warn('[bot] buddy declined', (e as Error).message));
}
