import { beforeEach, describe, expect, it } from 'vitest';
import qs from 'qs';
import { api, clock, getApp, prisma, resetDb } from './helpers';
import { mockCalls, signMock } from '../src/payments/mock';
import { paymentProvider, setPaymentProvider } from '../src/payments';
import { MockProvider } from '../src/payments/mock';
import { signPayload, verifyPayload, normalize } from '../src/payments/sign';
import { handleWebhook, markRefunded, refreshSubscriptionStatuses } from '../src/modules/billing';
import { deliverPaymentAccess, requestPaymentAccessDelivery } from '../src/modules/paymentAccess';
import { setTelegramTransport, TelegramError } from '../src/lib/telegram';
import { DEFAULT_TEMPLATES } from '../src/modules/templates';

const U = 500;
const CONSENTS = ['personal_data', 'offer', 'public_reports', 'adult', 'autorenew'];

beforeEach(async () => {
  await resetDb();
  setPaymentProvider(new MockProvider());
  mockCalls.length = 0;
});

async function webhook(data: Record<string, unknown>) {
  const parsed = paymentProvider().parseWebhook({ sign: signMock(data) }, data);
  return handleWebhook(parsed, JSON.stringify(data));
}

async function buy(userId: number, tariffId: string, at = '2026-10-21T09:00:00Z') {
  clock.set(at);
  await api('POST', '/api/offer/start', userId);
  await api('POST', '/api/consents', userId, { kinds: CONSENTS });
  const co = await api('POST', '/api/checkout', userId, { tariffId, idempotencyKey: `key-${userId}-${tariffId}` });
  expect(co.status).toBe(200);
  return co.body as { paymentId: string; url: string; amount: number };
}

function paidEvent(paymentId: string, amount: number, userId: number) {
  return { order_num: paymentId, order_id: `pd-${paymentId}`, sum: `${amount}.00`, payment_status: 'success', customer_phone: '+79990001122', customer_extra: `tg:${userId}`, subscription_id: 'pd-sub-3m' };
}

describe('таймер предложения', () => {
  it('пока идёт — не сбрасывается; после конца при новом заходе засекается заново; реально меняет цену', async () => {
    clock.set('2026-10-21T09:00:00Z');
    const first = await api('POST', '/api/offer/start', U);
    expect(first.body.offer.active).toBe(true);
    expect(first.body.tariffs.map((t: { price: number }) => t.price)).toEqual([999, 2990, 3990]);
    expect(first.body.tariffs.map((t: { comparison: number }) => t.comparison)).toEqual([2990, 8970, 17940]);
    clock.set('2026-10-21T10:30:00Z');
    const again = await api('POST', '/api/offer/start', U);
    expect(again.body.offer.expiresAt).toBe(first.body.offer.expiresAt);
    clock.set('2026-10-21T12:00:01Z');
    const late = await api('GET', '/api/offer', U);
    expect(late.body.offer.active).toBe(false);
    // 14.11: скидка действует всегда — таймер игровой, цена после него та же
    expect(late.body.tariffs.map((t: { price: number }) => t.price)).toEqual([999, 2990, 3990]);
    await api('POST', '/api/consents', U, { kinds: CONSENTS });
    const co = await api('POST', '/api/checkout', U, { tariffId: 'm1', idempotencyKey: 'after-timer-1' });
    expect(co.body.amount).toBe(999);
    // продление — по цене покупки
    const pv = await api('GET', '/api/checkout/preview?tariff=m1', U);
    expect(pv.body.nextCharge.amount).toBe(999);
    // новый заход на тарифы — снова 3 часа скидки
    const back = await api('POST', '/api/offer/start', U);
    expect(back.body.offer.active).toBe(true);
    expect(back.body.offer.expiresAt).toBe('2026-10-21T15:00:01.000Z');
    expect(back.body.tariffs.map((t: { price: number }) => t.price)).toEqual([999, 2990, 3990]);
  });
});

describe('оплата и права доступа', () => {
  it('сохраняет приглашение вместе с оплатой и повторяет доставку после ошибок Telegram', async () => {
    const co = await buy(U, 'm1');
    const tpl = DEFAULT_TEMPLATES.find((t) => t.key === 'payment_success')!;
    await prisma.botMessageTemplate.create({ data: { ...tpl, buttons: [] } });
    const evt = paidEvent(co.paymentId, co.amount, U);
    await webhook(evt);
    await webhook(evt);
    expect(await prisma.subscription.count()).toBe(1);
    expect(await prisma.paymentAccessDelivery.findMany()).toMatchObject([{ paymentId: co.paymentId, status: 'pending', attempts: 0 }]);
    const membership = await prisma.flowMembership.findFirstOrThrow();
    await prisma.telegramChat.create({ data: { kind: 'flow', flowId: membership.flowId, telegramChatId: -1001n, title: 'Чат клуба' } });
    const inviteUrl = 'https://t.me/+testInvite';
    const messages: Record<string, unknown>[] = [];
    let invites = 0;
    setTelegramTransport(async (method, body) => {
      if (method === 'createChatInviteLink') return { invite_link: ++invites === 1 ? '' : inviteUrl } as never;
      if (method === 'sendMessage') {
        messages.push(body);
        if (messages.length === 1) throw new TelegramError(method, 503, 'Temporary failure');
      }
      return { message_id: 1 } as never;
    });
    const row = () => prisma.paymentAccessDelivery.findUniqueOrThrow({ where: { paymentId: co.paymentId } });

    await deliverPaymentAccess();
    expect(await row()).toMatchObject({ status: 'pending', attempts: 1 });
    expect(messages).toHaveLength(0);
    expect(await prisma.chatMembership.count()).toBe(0);

    clock.set('2026-10-21T09:01:00Z');
    await deliverPaymentAccess();
    expect(await row()).toMatchObject({ status: 'pending', attempts: 2 });

    expect(await requestPaymentAccessDelivery(co.paymentId)).toMatchObject({ status: 'pending', lastError: null });
    await Promise.all([deliverPaymentAccess(), deliverPaymentAccess()]);
    expect(await row()).toMatchObject({ status: 'sent', attempts: 3, lastError: null });
    expect(messages).toHaveLength(2);
    expect(messages[1].reply_markup).toEqual({ inline_keyboard: [[{ text: 'Зайти в чат 💬', url: inviteUrl }]] });
    expect(invites).toBe(2);
    expect(await requestPaymentAccessDelivery(co.paymentId)).toMatchObject({ status: 'sent', attempts: 3 });
  });

  it('позволяет поставить старую оплату в очередь и отменяет отправку после возврата', async () => {
    const co = await buy(U, 'm1');
    await webhook(paidEvent(co.paymentId, co.amount, U));
    await prisma.paymentAccessDelivery.delete({ where: { paymentId: co.paymentId } });
    expect(await requestPaymentAccessDelivery(co.paymentId)).toMatchObject({ status: 'pending', attempts: 0 });

    await markRefunded(co.paymentId, 'admin');
    await deliverPaymentAccess();
    expect(await prisma.paymentAccessDelivery.findUniqueOrThrow({ where: { paymentId: co.paymentId } })).toMatchObject({ status: 'canceled' });
    await expect(requestPaymentAccessDelivery(co.paymentId)).rejects.toMatchObject({ code: 'payment_access_unavailable' });
  });

  it('без согласий оплатить нельзя', async () => {
    clock.set('2026-10-21T09:00:00Z');
    const co = await api('POST', '/api/checkout', U, { tariffId: 'm1', idempotencyKey: 'no-consent-1' });
    expect(co.status).toBe(400);
    expect(co.body.code).toBe('consents_required');
  });

  it('S07 показывает даты до оплаты: 21.10, 3 месяца → ноябрь–январь, списание 28 января', async () => {
    clock.set('2026-10-21T09:00:00Z');
    await api('POST', '/api/offer/start', U);
    const pv = await api('GET', '/api/checkout/preview?tariff=m3', U);
    expect(pv.body.flows.map((f: { startsOn: string }) => f.startsOn)).toEqual(['2026-11-01', '2026-12-01', '2027-01-01']);
    expect(pv.body.nextCharge).toMatchObject({ date: '2027-01-28', amount: 2990 });
    expect(pv.body.text.renewal).toContain('28 января 2027');
    // старт на экране оплаты — ближайший старт из бота (11.11), а не начало оплаченного месяца
    expect(pv.body.startsOn).toBe('2026-11-11');
  });

  it('критерий №2: webhook даёт 3 потока, следующий платёж 28.01, без списаний 28.11 и 28.12', async () => {
    const co = await buy(U, 'm3');
    expect(co.amount).toBe(2990);
    // повтор нажатия с тем же ключом — та же ссылка
    const again = await api('POST', '/api/checkout', U, { tariffId: 'm3', idempotencyKey: `key-${U}-m3` });
    expect(again.body.paymentId).toBe(co.paymentId);

    // redirect клиента ничего не даёт: до webhook доступа нет
    expect((await api('GET', `/api/payments/${co.paymentId}`, U)).body.status).toBe('pending');
    expect((await api('GET', '/api/membership', U)).body.membership).toBeNull();

    await webhook(paidEvent(co.paymentId, 2990, U));
    const sub = await prisma.subscription.findFirstOrThrow({ where: { userId: BigInt(U) } });
    expect(sub.status).toBe('prestart');
    expect(sub.nextChargeDate?.toISOString().slice(0, 10)).toBe('2027-01-28');
    const flows = await prisma.flowMembership.findMany({ where: { userId: BigInt(U) }, include: { flow: true }, orderBy: { flow: { startsOn: 'asc' } } });
    expect(flows.map((m) => m.flow.startsOn.toISOString().slice(0, 10))).toEqual(['2026-11-01', '2026-12-01', '2027-01-01']);
    expect(mockCalls).toContainEqual(expect.objectContaining({ method: 'setNextChargeDate', arg: '2027-01-28' }));
    const sched = await prisma.billingSchedule.findMany({ where: { subscriptionId: sub.id } });
    expect(sched).toHaveLength(1);
    expect(sched[0]).toMatchObject({ months: 3, amount: 2990, status: 'synced' });

    for (const day of ['2026-11-28T12:00:00Z', '2026-12-28T12:00:00Z']) {
      clock.set(day);
      await refreshSubscriptionStatuses();
      const s = await prisma.subscription.findUniqueOrThrow({ where: { id: sub.id } });
      expect(s.status).toBe('active');
      expect(s.nextChargeDate?.toISOString().slice(0, 10)).toBe('2027-01-28');
    }
    expect(await prisma.payment.count({ where: { userId: BigInt(U), status: 'paid' } })).toBe(1);
  });

  it('критерий №10: повторный webhook и вторая оплата не дают двойного доступа', async () => {
    const co = await buy(U, 'm1');
    const ev = paidEvent(co.paymentId, 999, U);
    await webhook(ev);
    expect(await webhook(ev)).toEqual({ duplicate: true });
    // тот же платёж, но другое тело (повтор провайдера с attempt=2)
    await webhook({ ...ev, attempt: '2' });
    expect(await prisma.subscription.count()).toBe(1);
    expect(await prisma.flowMembership.count()).toBe(1);

    // второй платёж создать нельзя, пока подписка жива
    expect((await api('POST', '/api/checkout', U, { tariffId: 'm3', idempotencyKey: 'second-key-1' })).status).toBe(409);

    // гонка: две ссылки созданы до оплаты, обе оплачены
    await prisma.billingSchedule.deleteMany();
    await prisma.flowMembership.deleteMany();
    await prisma.payment.updateMany({ data: { status: 'pending', subscriptionId: null } });
    await prisma.subscription.deleteMany();
    const co2 = await api('POST', '/api/checkout', U, { tariffId: 'm3', idempotencyKey: 'race-key-2' });
    expect(co2.body).toMatchObject({ amount: 2990 });
    await webhook({ ...paidEvent(co.paymentId, 999, U), order_id: 'r1' });
    await webhook({ ...paidEvent(co2.body.paymentId, co2.body.amount, U), order_id: 'r2' });
    expect(await prisma.subscription.count()).toBe(1);
    const dup = await prisma.payment.findUniqueOrThrow({ where: { id: co2.body.paymentId } });
    expect(dup).toMatchObject({ status: 'paid', needsRefund: true, subscriptionId: null });
  });

  it('неверная подпись и неверная сумма не дают доступа', async () => {
    const co = await buy(U, 'm1');
    const ev = paidEvent(co.paymentId, 999, U);
    const bad = paymentProvider().parseWebhook({ sign: 'deadbeef' }, ev);
    expect(await handleWebhook(bad, JSON.stringify(ev) + 'x')).toEqual({ rejected: 'bad_signature' });
    expect(await prisma.subscription.count()).toBe(0);
    await webhook({ ...ev, sum: '1.00' });
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: co.paymentId } })).status).toBe('disputed');
    expect(await prisma.subscription.count()).toBe(0);
  });

  it('продление 28 января даёт февраль–апрель; повтор автоплатежа игнорируется', async () => {
    const co = await buy(U, 'm3');
    await webhook(paidEvent(co.paymentId, 2990, U));
    clock.set('2027-01-28T08:00:00Z');
    const renewal = { order_id: 'auto-1', sum: '2990.00', payment_status: 'success', autopayment: '1', subscription_id: 'mock-sub', customer_extra: `tg:${U}`, customer_phone: '+79990001122' };
    await prisma.subscription.updateMany({ data: { providerSubscriptionId: 'mock-sub' } });
    expect(await webhook(renewal)).toMatchObject({ extended: ['2027-02-01', '2027-03-01', '2027-04-01'] });
    await webhook({ ...renewal, attempt: '2' });
    const sub = await prisma.subscription.findFirstOrThrow();
    expect(sub.paidThroughFlow.toISOString().slice(0, 10)).toBe('2027-04-01');
    expect(sub.nextChargeDate?.toISOString().slice(0, 10)).toBe('2027-04-28');
    expect(await prisma.flowMembership.count()).toBe(6);
    expect(await prisma.payment.count({ where: { kind: 'renewal', status: 'paid' } })).toBe(1);
  });

  it('неуспешное продление → past_due → оплата долга без двойного списания', async () => {
    const co = await buy(U, 'm1');
    await webhook(paidEvent(co.paymentId, 999, U));
    await prisma.subscription.updateMany({ data: { providerSubscriptionId: 'old-sub' } });
    clock.set('2026-11-28T08:00:00Z');
    await webhook({ order_id: 'auto-f', sum: '999.00', payment_status: 'order_denied', autopayment: '1', subscription_id: 'old-sub', customer_extra: `tg:${U}` });
    expect((await prisma.subscription.findFirstOrThrow()).status).toBe('past_due');
    const debt = await api('POST', '/api/subscription/pay-debt', U);
    expect(debt.status).toBe(200);
    await webhook({ order_num: debt.body.paymentId, order_id: 'debt-1', sum: '999.00', payment_status: 'success', subscription_id: 'new-sub', customer_extra: `tg:${U}` });
    const sub = await prisma.subscription.findFirstOrThrow();
    expect(sub).toMatchObject({ status: 'active', providerSubscriptionId: 'new-sub' });
    expect(sub.paidThroughFlow.toISOString().slice(0, 10)).toBe('2026-12-01');
    expect(mockCalls).toContainEqual(expect.objectContaining({ method: 'setActive', arg: false, ref: expect.objectContaining({ providerSubscriptionId: 'old-sub' }) }));
  });

  it.each([
    { description: 'со свободным ответом', reason: 'Не успеваю выделять время на регулярные отчёты и созвоны. Хочу вернуться к челленджу, когда закончится мой текущий проект на работе.' },
    { description: 'без ответа', reason: undefined },
  ])('критерий №11: отмена $description, доступ до конца периода', async ({ reason }) => {
    const co = await buy(U, 'm1');
    await webhook(paidEvent(co.paymentId, 999, U));
    clock.set('2026-11-10T08:00:00Z');
    for (const step of [1, 2, 3]) expect((await api('POST', '/api/subscription/cancel-step', U, { step })).status).toBe(200);
    if (reason) expect((await api('POST', '/api/subscription/cancel-feedback', U, { reason: `  ${reason}  ` })).body).toEqual({ ok: true });
    const res = await api('POST', '/api/subscription/cancel', U, reason ? { reason } : {});
    expect(res.body).toMatchObject({ canceled: true, paidUntil: '2026-12-01' });
    expect(await prisma.subscription.findFirstOrThrow()).toMatchObject({ cancelReason: reason ?? null });
    expect(mockCalls).toContainEqual(expect.objectContaining({ method: 'setActive', arg: false }));
    const s = await api('GET', '/api/subscription', U);
    expect(s.body.subscription).toMatchObject({ status: 'canceled_at_period_end', autoRenew: false, nextCharge: null });
    expect((await api('GET', '/api/membership', U)).body.membership.status).not.toBe('revoked');
    clock.set('2026-12-01T08:00:00Z');
    await refreshSubscriptionStatuses();
    expect((await prisma.subscription.findFirstOrThrow()).status).toBe('expired');
    const events = await prisma.analyticsEvent.findMany({ where: { eventName: { in: ['cancel_started', 'cancel_step_view', 'cancel_completed'] } } });
    expect(events.length).toBe(reason ? 6 : 5);
    if (reason) expect(events).toContainEqual(expect.objectContaining({ eventName: 'cancel_step_view', metadata: { step: 'feedback', reason } }));
  });

  it('возврат отзывает доступ и выключает автопродление', async () => {
    const co = await buy(U, 'm3');
    await webhook(paidEvent(co.paymentId, 2990, U));
    await markRefunded(co.paymentId, 'admin');
    expect((await prisma.subscription.findFirstOrThrow()).status).toBe('expired');
    expect(await prisma.flowMembership.count({ where: { status: 'revoked' } })).toBe(3);
    expect((await api('GET', '/api/membership', U)).body.membership).toBeNull();
  });
});

describe('чужие уведомления магазина', () => {
  it('подписки других продуктов не ломают webhook и ничего не меняют', async () => {
    const r = await webhook({ order_id: 'other-1', sum: '5000.00', payment_status: 'success', autopayment: '1', subscription_id: '999999', customer_extra: 'x' });
    expect(r).toEqual({ ignored: 'foreign' });
    const r2 = await webhook({ order_num: 'not-ours-123', order_id: 'other-2', sum: '100.00', payment_status: 'success' });
    expect(r2).toEqual({ ignored: 'foreign' });
    expect(await prisma.subscription.count()).toBe(0);
  });
});

describe('подпись тестовых уведомлений; Prodamus отключён', () => {
  it('подпись: сортировка ключей, строки, вложенность', () => {
    expect(normalize({ b: 1, a: { d: null, c: 2 } })).toEqual({ a: { c: '2' }, b: '1' });
    const data = { order_id: '1', urlSuccess: 'https://x.ru/a', products: [{ price: 10, name: 'Тест' }] };
    const sig = signPayload(data, 'k');
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyPayload({ products: [{ name: 'Тест', price: '10' }], urlSuccess: 'https://x.ru/a', order_id: 1 }, 'k', sig)).toBe(true);
    expect(verifyPayload({ ...data, order_id: '2' }, 'k', sig)).toBe(false);
  });

  it('старый адрес уведомлений Prodamus отвечает 200 и ничего не делает', async () => {
    const co = await buy(U, 'm1');
    const data = { order_num: co.paymentId, sum: '999.00', customer_extra: `tg:${U}`, payment_status: 'success' };
    const app = await getApp();
    const res = await app.inject({ method: 'POST', url: '/api/payments/prodamus/webhook', headers: { 'content-type': 'application/x-www-form-urlencoded', sign: 'x'.repeat(64) }, payload: qs.stringify(data) });
    expect(res.statusCode).toBe(200);
    expect(await prisma.subscription.count()).toBe(0);
    expect(await prisma.paymentEvent.count()).toBe(0);
  });
});
