import { addDays, type ISODate } from '@thirty/domain';
import { clock } from '../clock';

export const DECEMBER_SALES_OPEN = '2026-12-01';
export const DECEMBER_START = '2026-12-14';
export const DECEMBER_STARTS = [DECEMBER_SALES_OPEN, '2026-12-05', '2026-12-09', DECEMBER_START];
export const JANUARY_FIRST_START = '2027-01-01';
export const JANUARY_START = '2027-01-11';
export const NEW_YEAR_SALES_OPEN = '2026-12-15';
export const NEW_YEAR_SALES_CLOSE = '2026-12-31';
const NEW_YEAR_EARLY_OPEN = Date.parse('2026-12-14T18:45:00Z');

export const CAMPAIGN_PREVIEW_DATES = {
  standard: '2027-01-12',
  december: '2026-12-07',
  new_year: '2026-12-30',
  january: '2027-01-10',
} as const;

export type CampaignPeriod = keyof typeof CAMPAIGN_PREVIEW_DATES;

export function campaignPeriod(today: string, at = clock.now()): CampaignPeriod {
  if (today === DECEMBER_START && at.getTime() >= NEW_YEAR_EARLY_OPEN) return 'new_year';
  if (today >= DECEMBER_SALES_OPEN && today <= DECEMBER_START) return 'december';
  if (today >= NEW_YEAR_SALES_OPEN && today <= NEW_YEAR_SALES_CLOSE) return 'new_year';
  if (today >= JANUARY_FIRST_START && today <= JANUARY_START) return 'january';
  return 'standard';
}

export function campaignSalesWindow(today: ISODate, at = clock.now()): { start: ISODate; closesOn: ISODate } | null {
  const period = campaignPeriod(today, at);
  if (period === 'december') {
    const start = DECEMBER_STARTS.find((date) => date >= today)! as ISODate;
    return { start, closesOn: start };
  }
  if (period === 'new_year') return { start: JANUARY_FIRST_START, closesOn: NEW_YEAR_SALES_CLOSE };
  if (period === 'january') return { start: JANUARY_START, closesOn: JANUARY_START };
  return null;
}

/** У «СТАРТ» несколько отдельных окон. Даты включают весь местный день. */
export function campaignPromoDates(today: ISODate): { from: ISODate; through: ISODate } | null {
  if (today >= '2026-12-25' && today <= JANUARY_FIRST_START) return { from: '2026-12-25', through: JANUARY_FIRST_START };
  if (today >= '2027-01-10' && today <= JANUARY_START) return { from: '2027-01-10', through: JANUARY_START };
  for (const date of DECEMBER_STARTS as ISODate[]) {
    const eve = addDays(date, -1);
    if (today >= eve && today <= date) return { from: eve, through: date };
  }
  return null;
}

const messages = {
  welcome: {
    imageUrl: '{public_url}/img/bot-welcome-december-2026.jpg',
    text: `<b>Привет, на связи Настя, основатель сообщества «30 дней»</b> — места, где мы меняемся по системе челленджей 😍🔥

В декабре я предлагаю не гнаться за результатами, а <b>спокойно подготовить себя и свою жизнь к 2027 году</b>.

<b>Навести порядок</b> в финансах, питании, привычках, мыслях и окружающем пространстве. <b>Избавиться от лишнего и освободить место для нового.</b>

И сделать это не в одиночку, а <b>в окружении единомышленников!</b>

Поэтому внутри сообщества мы:

1️⃣ <b>Выбираем цели,</b> составляем комфортный план действий и ежедневно делимся отчётами.

2️⃣ <b>Созваниваемся,</b> чтобы разбираться с затыками и видеть точки роста.

3️⃣ <b>Работаем В ПАРАХ,</b> поддерживая друг друга на этом пути.

Без гонки за результатами и лишнего давления. <b>В комфортном для каждого темпе</b> 🫂

Давай вместе подготовимся к 2027 году! Чтобы войти в него правильно!

<b>СТАРТ УЖЕ {start_date} 🔥‼️</b>
<b>Вход закроется {days_left}!</b>

👉 Чтоб узнать подробнее, <b>ОТКРЫВАЙ <a href="https://youtu.be/IqQb4Ld2dlc">ВИДЕО</a></b> (6 мин) или читай <b><a href="{rules_url}">ЭТОТ ФАЙЛ</a></b>.`,
  },
  how_to_join: {
    imageUrl: '{public_url}/img/bot-join-december-2026.jpg',
    text: `Ого, <b>остался всего один шаг</b>, чтобы начать подготовку к своему 2027 году! 🥹💜

В декабре мы не будем требовать от себя невозможного. Наоборот — будем постепенно наводить порядок в своей жизни, избавляться от лишнего и освобождать пространство для нового.

<b>От тебя нужно всего три вещи:</b>

1️⃣ Выбрать, что хочется изменить или привести в порядок в своей жизни.
2️⃣ Выделять хотя бы 15 минут в день на себя и свою цель.
3️⃣ Быть открытым к общению и поддержке внутри сообщества.

{entry_price}

Стоимость пары чашек кофе, а взамен — целый месяц заботы о себе, поддержки и общения с единомышленниками!

Давай войдём в 2027 год с лёгкостью, порядком в голове и пониманием, куда двигаться дальше 🫂

Чтобы присоединиться к нам, <b>ЖМИ КНОПКУ НИЖЕ:</b>
(можно оплатить на месяц)`,
  },
};

export function decemberBotMessage(key: string, today: string, at = clock.now()) {
  if (campaignPeriod(today, at) !== 'december') return undefined;
  if (key === 'welcome' || key === 'how_to_join') return messages[key];
  return undefined;
}
