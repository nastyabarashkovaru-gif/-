import { beforeEach, describe, expect, it } from 'vitest';
import { api, clock, grantMembership, prisma, resetDb } from './helpers';
import { removeMember, restoreMember } from '../src/modules/removeMember';
import { handleWebhook } from '../src/modules/billing';
import { startOver } from '../src/modules/startOver';
import { setAdminBotTransport } from '../src/modules/adminBot';
import { config } from '../src/config';
import { paymentProvider, setPaymentProvider } from '../src/payments';
import { MockProvider, signMock } from '../src/payments/mock';
import { dashboard } from '../src/modules/adminAnalytics';
import { homeFunnel, homeMembers, homeMoney, homeRetention, resolveRange } from '../src/modules/adminHome';
import { setSetting } from '../src/settings';

beforeEach(resetDb);

const ts = (s: string) => new Date(s);
let n = 0;
const ev = (userId: number, eventName: string, at: string, screenId?: string) =>
  prisma.analyticsEvent.create({ data: { eventId: `t-${++n}`, userId: BigInt(userId), sessionId: `s-${userId}`, eventName, screenId, ts: ts(at) } });
const pay = (userId: number, data: { kind: 'initial' | 'renewal'; status: 'paid' | 'failed' | 'refunded'; amount: number; at: string; from?: string; months?: number; tariffId?: string; test?: boolean }) =>
  prisma.payment.create({
    data: {
      userId: BigInt(userId), kind: data.kind, status: data.status, amount: data.amount, tariffId: data.tariffId ?? 'm1', test: data.test ?? false,
      paidAt: data.status === 'failed' ? null : ts(data.at), refundedAt: data.status === 'refunded' ? ts(data.at) : null, createdAt: ts(data.at),
      coversFromFlow: data.from ? new Date(`${data.from}T00:00:00Z`) : null, months: data.months ?? null, idempotencyKey: `k-${++n}`,
    },
  });

describe('главный экран админки', () => {
  it('разделяет действующие и отключённые подписки по тарифам, включая завершённые отмены', async () => {
    clock.set('2026-12-10T09:00:00Z');
    const canceledAt = ts('2026-11-30');
    const subscriptions = [
      { tariffId: 'm1', status: 'active' },
      { tariffId: 'm3', status: 'prestart' },
      { tariffId: 'm6', status: 'past_due' },
      { tariffId: 'm1', status: 'canceled_at_period_end', autoRenew: false, canceledAt },
      { tariffId: 'm6', status: 'expired', autoRenew: false, canceledAt, cancelReason: 'provider' },
      { tariffId: 'm1', status: 'canceled_at_period_end', autoRenew: false, canceledAt, cancelReason: 'gift' },
      { tariffId: 'm1', status: 'canceled_at_period_end', autoRenew: false, canceledAt, cancelReason: 'legacy' },
      { tariffId: 'm3', status: 'expired', autoRenew: false, canceledAt, cancelReason: 'upgraded' },
      { tariffId: 'm1', status: 'expired' },
      { tariffId: 'm1', status: 'canceled_at_period_end', autoRenew: false, canceledAt, test: true },
    ] as const;
    await prisma.user.createMany({ data: subscriptions.map((_, i) => ({ id: BigInt(i + 1), firstName: 'Участница' })) });
    await prisma.subscription.createMany({
      data: subscriptions.map((subscription, i) => ({
        userId: BigInt(i + 1),
        renewalPrice: 999,
        paidFromFlow: ts('2026-11-01'),
        paidThroughFlow: ts('2026-12-01'),
        ...subscription,
      })),
    });

    expect(await dashboard({ from: ts('2026-12-01'), to: ts('2026-12-11') })).toMatchObject({
      activeSubscriptions: { total: 2, byTariff: { m1: 1, m3: 1, m6: 0 } },
      disabledSubscriptions: { total: 2, byTariff: { m1: 1, m6: 1 } },
      pastDue: 1,
    });
  });

  it('воронка бот → оплата по уникальным людям, деньги без тестовых и возвратов, удержание только по наступившим срокам', async () => {
    clock.set('2026-10-21T09:00:00Z');
    for (let i = 1; i <= 10; i++) await prisma.user.create({ data: { id: BigInt(i), firstName: `U${i}` } });
    // 1–4 нажали /start; 5 открыла приложение по прямой ссылке
    for (const u of [1, 2, 3, 4]) await prisma.botMessageLog.create({ data: { userId: BigInt(u), templateKey: 'welcome', dedupeKey: `welcome:${u}`, status: 'sent', sentAt: ts('2026-10-20T10:00:00Z') } });
    for (const u of [1, 2, 3, 5]) { await ev(u, 'app_open', '2026-10-20T10:05:00Z'); await ev(u, 'app_open', '2026-10-20T11:00:00Z'); }
    for (const u of [1, 2, 3]) await ev(u, 'bot_how_to_join_click', '2026-10-20T10:03:00Z');
    for (const u of [1, 2, 5]) await ev(u, 'tariff_view', '2026-10-20T10:09:00Z');
    await ev(1, 'payment_start', '2026-10-20T10:10:00Z');
    // оплатила на следующий день — переход всё равно засчитан
    await pay(1, { kind: 'initial', status: 'paid', amount: 2490, at: '2026-10-21T08:00:00Z', from: '2026-11-01', months: 3, tariffId: 'm3' });

    const r = await resolveRange({ period: '7d' });
    expect(r).toMatchObject({ from: '2026-10-15', to: '2026-10-21' });
    const f = await homeFunnel(r);
    const step = (k: string) => f.steps.find((s) => s.key === k)!;
    expect(f.cards).toMatchObject({ bot: { count: 5 }, app: { count: 4, ofPrev: 80 }, tariffs: { count: 3, ofPrev: 75 }, paid: { count: 1, ofPrev: 33.3 } });
    expect(f.hero.botToPaid).toBe(20);
    expect(f.previous).toBeNull(); // до периода данных нет — сравнение не выдумываем
    expect(step('how').count).toBe(4); // 5 открыла приложение по прямой ссылке, но дошла до тарифов
    expect(step('select')).toMatchObject({ count: 1, lost: 2, lostPct: 66.7 });
    expect(f.worst).toMatchObject({ from: 'Тарифы', to: 'Присоединиться', lostPct: 66.7 });
    expect(f.daily.current.app[5]).toBe(4); // повторные открытия в тот же день — один человек
    expect(f.note).toBeTruthy();

    // деньги: возврат, неуспешная и тестовая оплаты не увеличивают выручку
    await pay(6, { kind: 'initial', status: 'paid', amount: 999, at: '2026-09-10T08:00:00Z', from: '2026-09-01', months: 1 });
    await pay(6, { kind: 'renewal', status: 'paid', amount: 999, at: '2026-10-20T08:00:00Z', from: '2026-10-01', months: 1 });
    await pay(7, { kind: 'initial', status: 'failed', amount: 999, at: '2026-10-20T08:00:00Z' });
    await pay(8, { kind: 'initial', status: 'refunded', amount: 999, at: '2026-10-20T08:00:00Z', from: '2026-11-01', months: 1 });
    await pay(9, { kind: 'initial', status: 'paid', amount: 5000, at: '2026-10-20T08:00:00Z', from: '2026-11-01', months: 6, test: true });
    await pay(10, { kind: 'initial', status: 'paid', amount: 999, at: '2026-09-12T08:00:00Z', from: '2026-09-01', months: 1 });
    const m = await homeMoney(r);
    expect(m).toMatchObject({ revenue: 3489, payments: 2, buyers: 2, avgCheck: 1745, newPurchases: 1, renewals: 1, refunds: { amount: 999, count: 1 } });
    expect(m.revenueChange).toBe(null); // в прошлом периоде (8–14.10) оплат не было
    expect(m.tariffs.find((t) => t.id === 'm3')).toMatchObject({ count: 1, revenue: 2490, pct: 100 });
    expect(m.recent.map((p) => p.amount)).not.toContain(5000);

    // У 10 повторный платёж на возврат не даёт продления, у 1 срок ещё не наступил.
    const duplicate = await pay(10, { kind: 'initial', status: 'paid', amount: 999, at: '2026-10-20T08:00:00Z', from: '2026-10-01', months: 1 });
    await prisma.payment.update({ where: { id: duplicate.id }, data: { needsRefund: true } });
    const ret = await homeRetention(await resolveRange({ period: '30d' }));
    expect(ret).toMatchObject({ due: 2, renewed: 1, notRenewed: 1, renewedPct: 50, churnPct: 50 });
    expect(ret.cohorts.find((c) => c.month === '2026-09-01')).toMatchObject({ size: 2, cells: [100, 50, null, null, null, null] });
  });

  it('считает уникальных участников и начатые месяцы, включая активный челлендж прошлого потока', async () => {
    clock.set('2026-12-10T09:00:00Z');
    const rows = [
      [1, '2026-09-01', 'finished'],
      [1, '2026-10-01', 'finished'],
      [1, '2026-11-01', 'active'],
      [1, '2026-12-01', 'reserved'],
      [2, '2026-12-01', 'active'],
      [3, '2026-12-01', 'active'],
      [4, '2026-10-01', 'finished'],
      [5, '2026-12-01', 'revoked'],
    ] as const;
    for (const [userId, month, status] of rows) {
      const { id } = await grantMembership(userId, month);
      await prisma.flowMembership.update({ where: { id }, data: { status } });
    }
    await setSetting('flow.observers', ['3']);
    const testMember = await grantMembership(6, '2026-12-01');
    await prisma.flowMembership.update({
      where: { id: testMember.id },
      data: {
        status: 'active',
        subscription: { create: { userId: 6n, tariffId: 'm1', renewalPrice: 999, test: true, paidFromFlow: ts('2026-12-01'), paidThroughFlow: ts('2026-12-01') } },
      },
    });

    expect(await homeMembers()).toMatchObject({ total: 3, activeNow: 2, activeByMonth: [1, 0, 1] });
  });
});

async function buy(userId: number, key: string) {
  await api('POST', '/api/consents', userId, { kinds: ['offer', 'personal_data'] });
  const co = await api('POST', '/api/checkout', userId, { tariffId: 'm1', idempotencyKey: key });
  expect(co.status).toBe(200);
  const data = { order_num: co.body.paymentId, order_id: `pd-${co.body.paymentId}`, sum: `${co.body.amount}.00`, payment_status: 'success', customer_extra: `tg:${userId}`, subscription_id: 'pd-sub' };
  await handleWebhook(paymentProvider().parseWebhook({ sign: signMock(data) }, data), JSON.stringify(data));
}

describe('начать путь заново', () => {
  it('подписка закрыта, оплаты тестовые, анкета удалена — и можно снова купить', async () => {
    setPaymentProvider(new MockProvider());
    const adminMsgs: string[] = [];
    config.ADMIN_BOT_TOKEN = '1:ADMIN_TEST';
    setAdminBotTransport((async (method: string, body: Record<string, unknown>) => { if (method === 'sendMessage') adminMsgs.push(String(body.text)); return { message_id: 1 }; }) as never);
    await prisma.setting.upsert({ where: { key: 'adminBot.chats' }, create: { key: 'adminBot.chats', value: [42] }, update: { value: [42] } });
    clock.set('2026-10-21T09:00:00Z');
    await api('POST', '/api/offer/start', 501);
    await buy(501, 'start-over-1');
    const m = await prisma.flowMembership.findFirstOrThrow({ where: { userId: 501n } });
    await prisma.flowMembership.update({ where: { id: m.id }, data: { expectation: 'Хочу дисциплину' } });
    await prisma.goal.create({ data: { membershipId: m.id, category: 'blog', title: 'Блог', successCriterion: '1000' } });
    await prisma.user.update({ where: { id: 501n }, data: { interests: ['blog'], city: 'Москва' } });

    // владельцу в админ-бот пришло уведомление об оплате
    await new Promise((r) => setTimeout(r, 200));
    expect(adminMsgs.some((t) => t.includes('Новая оплата') && t.includes('Сегодня: 1 оплата'))).toBe(true);

    const res = await startOver(501n);
    expect(res.subscriptions[0].autopayOff).toBe(true);
    expect(await prisma.subscription.findFirstOrThrow({ where: { userId: 501n } })).toMatchObject({ status: 'expired', autoRenew: false, test: true });
    expect(await prisma.payment.count({ where: { userId: 501n, status: 'paid', test: false } })).toBe(0);
    expect(await prisma.goal.count({ where: { membershipId: m.id } })).toBe(0);
    expect(await prisma.priceOffer.count({ where: { userId: 501n } })).toBe(0);
    expect(await prisma.user.findUniqueOrThrow({ where: { id: 501n } })).toMatchObject({ interests: [], city: null, onboardingStage: 'new' });

    // снова как новичок: новый таймер, оплата, анкета с чистого листа
    expect((await api('POST', '/api/offer/start', 501)).status).toBe(200);
    await buy(501, 'start-over-2');
    expect(await prisma.subscription.count({ where: { userId: 501n, status: { in: ['prestart', 'active'] }, test: false } })).toBe(1);
    expect(await prisma.flowMembership.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({ status: 'reserved', expectation: null });
  });
});

describe('удалить участника', () => {
  it('выходит из подбора и пары, партнёр получает нового бадди; можно вернуть', async () => {
    clock.set('2026-10-31T09:00:00Z');
    for (const id of [701, 702, 703]) await grantMembership(id, '2026-11-01');
    const flow = await prisma.flow.findFirstOrThrow({ where: { startsOn: new Date('2026-11-01T00:00:00Z') } });
    const { autoMatch } = await import('../src/modules/buddy');
    await autoMatch(flow.id);
    const pair = await prisma.buddyPair.findFirstOrThrow({ where: { flowId: flow.id, status: 'active' } });
    const waiting = [701n, 702n, 703n].find((u) => u !== pair.userA && u !== pair.userB)!;
    // ожидающая — в очереди автоподбора
    await prisma.flowMembership.updateMany({ where: { userId: { in: [waiting] } }, data: { buddyMode: 'auto', buddyQueuedAt: new Date() } });

    const res = await removeMember(pair.userA, { closeSubscription: true });
    expect(res).toMatchObject({ pairsDissolved: 1 });
    expect(await prisma.flowMembership.findFirstOrThrow({ where: { userId: pair.userA, flowId: flow.id } })).toMatchObject({ status: 'revoked' });
    // бывший партнёр сразу в паре с тем, кто ждал
    const fresh = await prisma.buddyPair.findFirstOrThrow({ where: { flowId: flow.id, status: 'active' } });
    expect([fresh.userA, fresh.userB].sort()).toEqual([pair.userB, waiting].sort());
    await autoMatch(flow.id);
    expect(await prisma.buddyAssignment.count({ where: { flowId: flow.id, userId: pair.userA } })).toBe(0);

    await restoreMember(pair.userA);
    expect((await prisma.flowMembership.findFirstOrThrow({ where: { userId: pair.userA, flowId: flow.id } })).status).not.toBe('revoked');
  });
});

describe('онбординг: отзывы и «Нас уже 300+»', () => {
  it('порядок и состав карусели — из настроек; выключенные не показываются', async () => {
    const { setSetting, getSetting } = await import('../src/settings');
    const r = await api('GET', '/api/public/onboarding', 801);
    expect(r.status).toBe(200);
    expect(r.body.count).toBe('274');
    expect(r.body.reviews.slice(0, 3).map((x: { id: string }) => x.id)).toEqual(['weight', 'reels', 'veneers']);
    expect(r.body.reviews[0].image).toBe('/img/reviews/weight.jpg');
    expect(new Set(r.body.reviews.map((x: { image: string }) => x.image)).size).toBe(r.body.reviews.length);
    const list = await getSetting('onboarding.reviews');
    await setSetting('onboarding.reviews', [{ ...list[1] }, { ...list[0], enabled: false }, { id: 'up', emoji: '💜', title: 'Загружено', image: 'reviews/0b0b0b0b-1111-2222-3333-444444444444.jpg', enabled: true }]);
    await setSetting('community.count', '350+');
    const r2 = await api('GET', '/api/public/onboarding', 801);
    expect(r2.body.reviews.map((x: { id: string }) => x.id)).toEqual(['reels', 'up']);
    expect(r2.body.reviews[1].image).toBe('/api/public/review-image/0b0b0b0b-1111-2222-3333-444444444444.jpg');
    expect(r2.body.count).toBe('350');
    // каждая новая первая оплата после старта отсчёта (+1 на человека; тестовые не считаются)
    await setSetting('community.countSince', '2026-10-01T00:00:00Z');
    for (const [id, test] of [[811, false], [812, true]] as const) {
      await prisma.user.create({ data: { id: BigInt(id), firstName: 'П' } });
      await prisma.payment.create({ data: { userId: BigInt(id), kind: 'initial', status: 'paid', amount: 999, test, provider: 'cloudpayments', paidAt: new Date('2026-10-20T10:00:00Z'), idempotencyKey: `cnt-${id}` } });
    }
    expect((await api('GET', '/api/public/onboarding', 801)).body.count).toBe('351');
    // демо-оплаты (mock) счётчик не увеличивают
    await prisma.user.create({ data: { id: 813n, firstName: 'Д' } });
    await prisma.payment.create({ data: { userId: 813n, kind: 'initial', status: 'paid', amount: 999, provider: 'mock', paidAt: new Date('2026-10-20T10:00:00Z'), idempotencyKey: 'cnt-813' } });
    expect((await api('GET', '/api/public/onboarding', 801)).body.count).toBe('351');
    const v = await api('GET', '/api/public/value', 801);
    expect(v.body.items.map((x: { title: string }) => x.title)).toContain('Еженедельные разборы');
  });
});

describe('переход оплативших до запуска приложения', () => {
  it('месяц участия по секретной ссылке: в ближайший поток, сразу в анкету; повтор, чужой код, лимит и срок', async () => {
    const { setSetting } = await import('../src/settings');
    clock.set('2026-10-30T09:00:00Z');
    await setSetting('legacy.invite', { code: 'secretCODE123', maxUses: 2, expiresAt: '2026-11-07', enabled: true });
    expect((await api('POST', '/api/legacy/claim', 901, { code: 'wrongCODE999' })).status).toBe(403);
    const ok = await api('POST', '/api/legacy/claim', 901, { code: 'secretCODE123' });
    expect(ok.status).toBe(200);
    expect(ok.body.flow).toBe('Ноябрь 2026');
    const me = await api('GET', '/api/me', 901);
    expect(me.body.membership).toMatchObject({ status: 'reserved' });
    const sub = await prisma.subscription.findFirstOrThrow({ where: { userId: 901n } });
    expect(sub).toMatchObject({ autoRenew: false, cancelReason: 'legacy' });
    expect(await prisma.payment.count({ where: { userId: 901n } })).toBe(0); // в выручку и счётчик оплат не попадает
    expect((await api('POST', '/api/legacy/claim', 901, { code: 'secretCODE123' })).body).toMatchObject({ already: true });
    expect((await api('POST', '/api/legacy/claim', 902, { code: 'secretCODE123' })).status).toBe(200);
    expect((await api('POST', '/api/legacy/claim', 903, { code: 'secretCODE123' })).body.code).toBe('legacy_limit');
    await setSetting('legacy.invite', { code: 'secretCODE123', maxUses: 10, expiresAt: '2026-11-07', enabled: true });
    clock.set('2026-11-08T09:00:00Z');
    expect((await api('POST', '/api/legacy/claim', 903, { code: 'secretCODE123' })).body.code).toBe('legacy_expired');

    // в конце месяца — обычная оплата следующего потока (старый доступ закрывается, начинается декабрь)
    setPaymentProvider(new MockProvider());
    clock.set('2026-11-20T09:00:00Z');
    await buy(901, 'legacy-renew-1');
    const subs = await prisma.subscription.findMany({ where: { userId: 901n }, orderBy: { createdAt: 'asc' } });
    expect(subs.map((x) => x.status)).toEqual(['expired', 'prestart']);
    expect(await prisma.flowMembership.count({ where: { userId: 901n, flow: { startsOn: new Date('2026-12-01T00:00:00Z') } } })).toBe(1);
  });
});

describe('заменить бадди', () => {
  it('из админки: пара распадается, обеим сразу новые бадди, бывших вместе снова не ставим', async () => {
    clock.set('2026-10-31T09:00:00Z');
    for (const id of [721, 722, 723, 724]) await grantMembership(id, '2026-11-01');
    const flow = await prisma.flow.findFirstOrThrow({ where: { startsOn: new Date('2026-11-01T00:00:00Z') } });
    const { autoMatch, adminReplaceBuddy, buddyOf } = await import('../src/modules/buddy');
    await autoMatch(flow.id);
    const before = (await buddyOf(721n, flow.id))!.otherId;
    // все в парах: свободных нет — оба ждут, бывших заново не соединяем
    expect(await adminReplaceBuddy(721n)).toMatchObject({ newBuddy: null, formerBuddyNew: null });
    // пришли две новые участницы — каждой из бывшей пары достаётся своя
    for (const id of [725, 726]) await grantMembership(id, '2026-11-01');
    await autoMatch(flow.id);
    const after = (await buddyOf(721n, flow.id))!.otherId;
    expect([725n, 726n]).toContain(after);
    expect([725n, 726n]).toContain((await buddyOf(before, flow.id))!.otherId);
    // замена при свободной участнице: сразу новый бадди
    await grantMembership(727, '2026-11-01');
    await prisma.flowMembership.updateMany({ where: { userId: { in: [727n] } }, data: { buddyMode: 'auto', buddyQueuedAt: new Date() } });
    const r = await adminReplaceBuddy(721n);
    expect(r.newBuddy).not.toBeNull();
    expect((await buddyOf(721n, flow.id))!.otherId).toBe(727n);
    // вдвоём в потоке: после замены заново вместе не ставим — ждут свободного участника
    await prisma.buddyAssignment.deleteMany({});
    await prisma.buddyPair.deleteMany({});
    await prisma.flowMembership.updateMany({ where: { userId: { notIn: [721n, 722n] } }, data: { status: 'revoked' } });
    await autoMatch(flow.id);
    const r2 = await adminReplaceBuddy(721n);
    expect(r2).toMatchObject({ newBuddy: null, formerBuddyNew: null });
    await expect(adminReplaceBuddy(721n)).rejects.toThrow();
  });
});

describe('заменить бадди самой участницей', () => {
  it('сразу, без согласия второго и без 5 дней; причина сохраняется; бывший бадди не возвращается', async () => {
    clock.set('2026-11-01T09:00:00Z');
    for (const id of [741, 742, 743]) await grantMembership(id, '2026-11-01');
    const flow = await prisma.flow.findFirstOrThrow({ where: { startsOn: new Date('2026-11-01T00:00:00Z') } });
    const { autoMatch, buddyOf } = await import('../src/modules/buddy');
    await autoMatch(flow.id);
    const paired = [741n, 742n, 743n].filter(Boolean);
    const me = (await Promise.all(paired.map(async (u) => ((await buddyOf(u, flow.id)) ? u : null)))).find(Boolean)!;
    const before = (await buddyOf(me, flow.id))!.otherId;
    const free = paired.find((u) => u !== me && u !== before)!;
    await prisma.flowMembership.updateMany({ where: { userId: { in: [free] } }, data: { buddyMode: 'auto', buddyQueuedAt: new Date() } });
    const r = await api('POST', '/api/buddy/replace', Number(me), { reason: 'no_contact', comment: 'молчит' });
    expect(r.status).toBe(200);
    expect(r.body.state).toBe('rematched');
    expect((await buddyOf(me, flow.id))!.otherId).toBe(free);
    expect(await prisma.buddyReplacement.findFirst({ where: { requesterId: me } })).toMatchObject({ reason: 'no_contact', comment: 'молчит' });
  });
});

describe('организатор в потоке наблюдателем', () => {
  it('может открыть главную с черновиком анкеты и без постановки в подбор бадди', async () => {
    clock.set('2026-11-02T09:00:00Z');
    const regular = await grantMembership(759, '2026-11-01');
    const draft = await grantMembership(760, '2026-11-01');
    const { addObserver } = await import('../src/modules/observers');
    await addObserver(760n);
    await prisma.flowMembership.update({ where: { id: draft.id }, data: { status: 'reserved' } });
    const goal = await prisma.goal.create({ data: { membershipId: draft.id, category: 'habits', title: 'Черновик цели', successCriterion: '' } });

    expect((await api('GET', '/api/me', 760)).body).toMatchObject({ observer: true, membership: { id: draft.id, status: 'reserved' } });
    expect((await api('GET', '/api/home', 760)).body).toMatchObject({ state: 'waiting', goals: [{ id: goal.id }] });
    expect((await api('GET', '/api/home', 759)).body).toMatchObject({ state: 'registration', membership: { id: regular.id } });
    expect((await api('POST', '/api/buddy/mode', 760, { mode: 'auto' })).body.code).toBe('observer');
    expect(await prisma.flowMembership.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: 'reserved', goalsLockedAt: null, buddyMode: null, buddyQueuedAt: null });
  });

  it('видит поток изнутри, но без бадди, рейтинга и списка участниц; в выручку не идёт', async () => {
    clock.set('2026-11-02T09:00:00Z');
    for (const id of [751, 752]) await grantMembership(id, '2026-11-01');
    await prisma.user.create({ data: { id: 760n, firstName: 'Настя' } });
    const { addObserver, removeObserver } = await import('../src/modules/observers');
    const r = await addObserver(760n);
    expect(r.flow).toBeTruthy();
    const flow = await prisma.flow.findFirstOrThrow({ where: { startsOn: new Date('2026-11-01T00:00:00Z') } });
    expect(await prisma.flowMembership.findFirstOrThrow({ where: { userId: 760n, flowId: flow.id } })).toMatchObject({ status: 'active' });
    const { autoMatch, buddyOf } = await import('../src/modules/buddy');
    await autoMatch(flow.id);
    expect(await buddyOf(760n, flow.id)).toBeNull();
    expect((await buddyOf(751n, flow.id))!.otherId).toBe(752n);
    const me = (await api('GET', '/api/me', 760)).body;
    expect(me.membership.status).toBe('active');
    expect((await api('GET', '/api/home', 760)).status).toBe(200);
    expect((await api('GET', '/api/club', 760)).status).toBe(200);
    const { computeLeaderboard } = await import('../src/modules/rating');
    expect((await computeLeaderboard(flow.id)).some((x) => String(x.userId) === '760')).toBe(false);
    expect(await prisma.subscription.findFirstOrThrow({ where: { userId: 760n } })).toMatchObject({ test: true, autoRenew: false });
    await removeObserver(760n);
    expect(await prisma.flowMembership.findFirstOrThrow({ where: { userId: 760n, flowId: flow.id } })).toMatchObject({ status: 'revoked' });
  });
});

describe('аналитика: карта сообщений и прибыль (ТЗ 14.11)', () => {
  it('отправки, нажатия по кнопкам и оплаты — по уникальным людям; проверочные отправки не считаются; комиссия из уведомлений CloudPayments', async () => {
    const { seedTemplates } = await import('../src/modules/bot');
    await seedTemplates();
    clock.set('2026-10-21T09:00:00Z');
    for (const u of [1, 2, 3]) await prisma.user.create({ data: { id: BigInt(u), firstName: `U${u}` } });
    const log = (u: number, key: string, at: string, extra: { clickedAt?: Date; dedupeKey?: string } = {}) =>
      prisma.botMessageLog.create({ data: { userId: BigInt(u), templateKey: key, dedupeKey: extra.dedupeKey ?? `${key}:${u}:${at}`, status: 'sent', sentAt: ts(at), clickedAt: extra.clickedAt } });
    for (const u of [1, 2, 3]) await log(u, 'welcome', '2026-10-20T10:00:00Z');
    await log(1, 'chain_02', '2026-10-20T10:20:00Z', { clickedAt: ts('2026-10-20T10:25:00Z') });
    await log(2, 'chain_02', '2026-10-20T10:20:00Z');
    await log(3, 'chain_02', '2026-10-20T10:20:00Z', { dedupeKey: 'preview:chain_02:3:1' }); // проверка владелицы — не считается
    for (const u of [1, 2]) await log(u, 'tariffs_pick', '2026-10-20T10:30:00Z');
    const p1 = await pay(1, { kind: 'initial', status: 'paid', amount: 2990, at: '2026-10-20T10:40:00Z', tariffId: 'm3' });
    const p2 = await prisma.payment.create({ data: { userId: 2n, kind: 'initial', tariffId: 'm3', amount: 2990, status: 'pending', idempotencyKey: 'k-x' } });
    const click = (u: number, key: string, paymentId: string, at: string) =>
      prisma.analyticsEvent.create({ data: { eventId: `t-${++n}`, userId: BigInt(u), sessionId: 'server', eventName: 'bot_button_click', ts: ts(at), metadata: { template: 'tariffs_pick', key, paymentId } } });
    await click(1, 'url:{pay_m3}', p1.id, '2026-10-20T10:35:00Z');
    await click(1, 'url:{pay_m3}', p1.id, '2026-10-20T10:36:00Z'); // повторное нажатие не увеличивает
    await click(2, 'url:{pay_m3}', p2.id, '2026-10-20T10:37:00Z');
    await prisma.payment.update({ where: { id: p1.id }, data: { providerOrderId: 'cp:777' } });
    await prisma.paymentEvent.create({ data: { provider: 'cloudpayments', bodyHash: 'h1', signatureValid: true, status: 'paid', payload: { TransactionId: 777, TotalFee: 104.65 }, createdAt: ts('2026-10-20T10:40:00Z') } });

    const { funnelMap, funnelMoney } = await import('../src/modules/funnelMap');
    const r = { from: '2026-10-20', to: '2026-10-21' } as never;
    const m = await funnelMap(r);
    const node = (k: string) => m.nodes.find((x) => x.key === k)!;
    expect(m.nodes[0].key).toBe('welcome'); // карта начинается с первого сообщения, без «Нажали START»
    expect(node('welcome').sent).toBe(3);
    expect(node('chain_02')).toMatchObject({ sent: 2 });
    expect(node('chain_02').buttons[0]).toMatchObject({ clicks: 1, pct: 50 });
    expect(node('chain_02').preview).toMatch(/^Привет, подскажи/);
    const m3 = node('tariffs_pick').buttons.find((b) => b.key === 'url:{pay_m3}')!;
    expect(m3).toMatchObject({ clicks: 2, pct: 100, paid: 1, paidPct: 50 });
    // кнопки-ссылки (отзывы, поддержка) — «нет данных», а не ноль
    expect(node('welcome').buttons.find((b) => b.key.startsWith('url:https'))).toMatchObject({ clicks: null });
    expect(m.edges.find((e) => e.to === 'pay_retry')!.label).toContain('через 5 мин');

    // конверсия из зашедших в бота в покупку: зашли трое, оплатил один (проверочные отправки не считаются)
    const { botConversion } = await import('../src/modules/funnelMap');
    expect(await botConversion(r)).toEqual({ entered: 3, buyers: 1, percent: 33.3 });
    const money = await funnelMoney(r);
    expect(money).toMatchObject({ revenue: 2990, refunds: 0, commission: 104.65, noFeeData: 0, profit: 2885.35 });
  });
});
