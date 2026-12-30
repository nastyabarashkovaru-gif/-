import type { FastifyInstance } from 'fastify';
import qs from 'qs';
import { z } from 'zod';
import { storage } from '../lib/storage';
import { communityCount } from '../modules/community';
import { requireUser } from '../auth/telegram';
import { clock } from '../clock';
import { config, isProd } from '../config';
import { prisma } from '../db';
import { badRequest, forbidden, HttpError, jsonSafe, notFound } from '../http';
import { parse } from '../lib/validate';
import { paymentProvider } from '../payments';
import { signMock } from '../payments/mock';
import { getSetting, youtubeVideo } from '../settings';
import { track } from '../modules/analytics';
import { currentTributeCheckout } from '../modules/tributeOffer';
import {
  appUrl, cancelAutoRenew, checkoutPreview, createCheckout, createDebtPayment, handleWebhook, isGatewayCheckout, isGatewayNotification, offerState, resumeAutoRenew, startOffer, subscriptionSummary,
} from '../modules/billing';

import { offerDoc, privacyDoc } from '../legal/docs';
import { CloudPaymentsProvider, cloudPaymentsDescription, cpAmount, cpVerify, payPageSig, sharesCloudPaymentsTerminal, type CpKind } from '../payments/cloudpayments';
import { isCloudPaymentsHostedUrl, relayVerified } from '../payments/cloudpaymentsGateway';
import { chargeDateFor, coverage, fromDbDate, planRenewal } from '@thirty/domain';
import { applyPromo } from '../modules/promos';
import { escAdmin, notifyAdmins } from '../modules/adminBot';
import { myStoryRequest, storyInput, submitStoryRequest } from '../modules/stories';
import { renderStoryCardPng } from '../modules/cards';

export async function billingRoutes(app: FastifyInstance) {
  app.register(async (r) => {
    r.addHook('preHandler', requireUser);

    /** Тарифы и состояние персонального таймера (S06) */
    r.get('/api/offer', async (req) => jsonSafe(await offerState(req.user!.id)));

    /** Первый показ тарифов запускает таймер на сервере (один раз) */
    r.post('/api/offer/start', async (req) => {
      await startOffer(req.user!.id);
      return jsonSafe(await offerState(req.user!.id));
    });

    /** Ценность до тарифов (S05) — только включённые админом позиции */
    r.get('/api/public/value', async () => {
      const items = (await getSetting('value.items')).filter((i) => i.enabled);
      return { items, total: items.reduce((a, i) => a + i.price, 0) };
    });

    /** Первый экран онбординга: карусель результатов участниц и «Нас уже 300+» */
    r.get('/api/public/onboarding', async () => ({
      reviews: (await getSetting('onboarding.reviews')).filter((x) => x.enabled).map((x) => ({ ...x, image: x.image ? reviewImageUrl(x.image) : null })),
      count: String(await communityCount()),
      video: await (async () => {
        const v = await getSetting('onboarding.video');
        const yt = youtubeVideo(v.url);
        return yt ? { ...yt, title: v.title, duration: v.duration } : null;
      })(),
    }));

    // Промокоды: проверка и применение только на сервере
    /** Переход оплативших до запуска приложения: месяц участия по секретной ссылке */
    r.post('/api/legacy/claim', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
      const { legacyClaim, legacyClaimInput } = await import('../modules/legacy');
      return legacyClaim(req.user!.id, parse(legacyClaimInput, req.body).code);
    });

    r.post('/api/promo/apply', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
      if (config.CP_HOSTED_CHECKOUT_ON) throw badRequest('promo_already_applied', 'Скидочная цена уже применяется при оплате.');
      const { code } = parse(z.object({ code: z.string().max(40) }), req.body);
      return applyPromo(req.user!.id, code);
    });

    // «Вернуть скидку»: заявка на проверку сторис
    r.get('/api/story-requests/mine', async (req) => myStoryRequest(req.user!.id));
    r.post('/api/story-requests', async (req) => submitStoryRequest(req.user!.id, parse(storyInput, req.body)));
    r.get('/api/story-card', async () => ({ account: await getSetting('instagram.account'), imageUrl: `${config.PUBLIC_URL.replace(/\/$/, '')}/api/public/story-card.png` }));

    r.get('/api/public/materials', async () => ({ items: await getSetting('materials') }));
    r.get('/api/public/rules', async () => ({ prizeRules: await getSetting('prize.rulesText'), cases: await getSetting('cases') }));

    r.get<{ Querystring: { tariff: string; comeback?: string } }>('/api/checkout/preview', async (req) => jsonSafe(await checkoutPreview(req.user!.id, String(req.query.tariff ?? ''), req.query.comeback === '1')));

    r.post('/api/checkout', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => {
      if (config.TRIBUTE_VERIFIED_ACCESS && !config.CP_GATEWAY_CHECKOUT_ON) throw forbidden('tribute_checkout', 'Новая подписка оформляется в Tribute');
      const body = parse(z.object({ tariffId: z.enum(['m1', 'm3', 'm6']), idempotencyKey: z.string().min(8).max(64), comeback: z.boolean().optional() }), req.body);
      return createCheckout(req.user!.id, body.tariffId, body.idempotencyKey, body.comeback ?? false);
    });

    /** Статус платежа для экрана ожидания S09/S10 (источник истины — webhook) */
    r.get<{ Params: { id: string } }>('/api/payments/:id', async (req) => {
      const p = await prisma.payment.findUnique({ where: { id: req.params.id } });
      if (!p || p.userId !== req.user!.id) throw notFound();
      const pendingWindow = await getSetting('payment.pendingWindowMinutes');
      const waitedMin = (Date.now() - p.createdAt.getTime()) / 60_000;
      const t = p.tariffId ? await prisma.tariff.findUnique({ where: { id: p.tariffId } }) : null;
      return { id: p.id, kind: p.kind, status: p.status, amount: p.amount, needsRefund: p.needsRefund, waitingTooLong: p.status === 'pending' && waitedMin > pendingWindow, tariff: t ? { title: t.title, goalLimit: t.goalLimit } : null };
    });

    // Подарочная ссылка (11.11): доступ без оплаты, одна ссылка — один человек
    r.post('/api/gift/redeem', async (req) => {
      const { code } = parse(z.object({ code: z.string().max(60) }), req.body);
      return jsonSafe(await (await import('../modules/grant')).redeemGift(req.user!.id, code));
    });
    // Вход по ссылке Tribute (07.11): проверка членства в чате клуба и выбор оплаченного тарифа
    r.get('/api/tribute/status', async (req) => (await import('../modules/tribute')).tributeStatus(req.user!.id));
    r.post('/api/tribute/activate', async (req) => {
      const { tariffId } = parse(z.object({ tariffId: z.enum(['m1', 'm3', 'm6']) }), req.body);
      return (await import('../modules/tribute')).activateTribute(req.user!.id, tariffId);
    });
    // Повышение тарифа из анкеты: 1 месяц → 3 месяца (05.11)
    r.get('/api/upgrade', async (req) => jsonSafe(await (await import('../modules/upgrade')).upgradeOffer(req.user!.id)));
    r.post('/api/upgrade/checkout', async (req) => {
      const { idempotencyKey, tariffId } = parse(z.object({ idempotencyKey: z.string().min(8).max(80), tariffId: z.enum(['m3', 'm6']).optional() }), req.body);
      return (await import('../modules/upgrade')).createUpgradeCheckout(req.user!.id, idempotencyKey, tariffId);
    });
    r.get('/api/subscription', async (req) => jsonSafe(await subscriptionSummary(req.user!.id)));

    r.post('/api/subscription/cancel', async (req) => {
      const body = parse(z.object({ reason: z.string().max(500).optional() }), req.body ?? {});
      return cancelAutoRenew(req.user!.id, body.reason);
    });
    r.post('/api/subscription/resume', async (req) => resumeAutoRenew(req.user!.id));
    r.post('/api/subscription/pay-debt', async (req) => createDebtPayment(req.user!.id));

    /** Обратная связь перед отменой: причина и комментарий — в аналитику и владельцу в служебный бот */
    r.post('/api/subscription/cancel-feedback', async (req) => {
      const { reason, comment } = parse(z.object({ reason: z.string().trim().min(1).max(500), comment: z.string().trim().max(1000).optional() }), req.body);
      const user = req.user!;
      const sub = await prisma.subscription.findFirst({ where: { userId: user.id }, include: { tariff: true }, orderBy: { createdAt: 'desc' } });
      await track({ userId: user.id, eventName: 'cancel_step_view', screenId: 'S39', tariffId: sub?.tariffId, metadata: { step: 'feedback', reason, comment } });
      const name = user.displayName || [user.firstName, user.lastName].filter(Boolean).join(' ');
      await notifyAdmins(
        [`💬 <b>Хочет отменить подписку</b>`, '', `Участник: ${escAdmin(name)}${user.username ? ` (@${escAdmin(user.username)})` : ''}`, `Тариф: ${escAdmin(sub?.tariff.title ?? '—')}`, `Причина: ${escAdmin(reason)}`, comment ? `Комментарий: ${escAdmin(comment)}` : ''].filter(Boolean).join('\n'),
      );
      return { ok: true };
    });

    /** Шаги удержания S36–S38 — только аналитика, отмену они не блокируют */
    r.post('/api/subscription/cancel-step', async (req) => {
      const { step, reason } = parse(z.object({ step: z.number().int().min(1).max(4), reason: z.string().max(100).optional() }), req.body);
      const sub = await prisma.subscription.findFirst({ where: { userId: req.user!.id }, orderBy: { createdAt: 'desc' } });
      if (step === 1) await track({ userId: req.user!.id, eventName: 'cancel_started', screenId: 'S36', tariffId: sub?.tariffId });
      await track({ userId: req.user!.id, eventName: 'cancel_step_view', screenId: `S3${5 + step}`, tariffId: sub?.tariffId, metadata: { step, ...(reason ? { reason } : {}) } });
      return { ok: true };
    });
  });

  /** Карточка для сторис (PNG 1080×1920) */
  /** Скриншот отзыва, загруженный в админке (только из папки reviews/) */
  app.get<{ Params: { file: string } }>('/api/public/review-image/:file', async (req, reply) => {
    const m = /^([0-9a-f-]{36})\.(jpg|png|webp)$/.exec(req.params.file);
    if (!m) throw notFound();
    const buf = await storage.get(`reviews/${req.params.file}`).catch(() => null);
    if (!buf) throw notFound();
    return reply.header('Cache-Control', 'public, max-age=604800, immutable').type(m[2] === 'jpg' ? 'image/jpeg' : `image/${m[2]}`).send(buf);
  });

  app.get('/api/public/story-card.png', async (_req, reply) => {
    const png = renderStoryCardPng(await getSetting('stories.botLink'));
    return reply.header('content-type', 'image/png').header('cache-control', 'public, max-age=600').header('content-disposition', 'inline; filename="30-dney-story.png"').send(png);
  });

  /** Документы: оферта и политика ПДн (открыты без авторизации) */
  app.get<{ Params: { kind: string } }>('/api/public/docs/:kind', async (req) => {
    if (req.params.kind !== 'offer' && req.params.kind !== 'privacy') throw notFound();
    const support = `@${await getSetting('support.username')}`;
    const text = (req.params.kind === 'offer' ? offerDoc : privacyDoc).replaceAll('{{sellerGenitive}}', await getSetting('legal.sellerGenitive')).replaceAll('{{seller}}', await getSetting('legal.seller')).replaceAll('{{requisites}}', await getSetting('legal.requisites')).replaceAll('{{support}}', support);
    return { text };
  });

  /** Prodamus больше не используется: старый адрес уведомлений отвечает 200 без обработки, чтобы Prodamus не повторял отправку */
  app.post('/api/payments/prodamus/webhook', async (_req, reply) => reply.send('success'));

  // Tribute signs the original bytes, including JSON whitespace.
  app.register(async (r) => {
    r.removeContentTypeParser('application/json');
    r.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: 64 * 1024 }, (_req, body, done) => done(null, body));
    r.post<{ Body: Buffer }>('/api/payments/tribute/webhook', async (req, reply) => {
      if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ code: 'unsupported_tribute_content' });
      return (await import('../modules/tributeBilling')).receiveTributeWebhook(req.body, req.headers['trbt-signature']);
    });
  });

  app.register(async (r) => {
    const rawTypes = ['application/json', 'application/x-www-form-urlencoded'];
    for (const type of rawTypes) r.removeContentTypeParser(type);
    r.addContentTypeParser(rawTypes, { parseAs: 'buffer', bodyLimit: 64 * 1024 }, (_req, body, done) => done(null, body));
    r.post<{ Params: { kind: string }; Body: Buffer }>('/api/payments/cloudpayments-gateway/:kind', async (req, reply) => {
      const kind = req.params.kind as CpKind;
      if (!['check', 'pay', 'fail', 'recurrent', 'refund'].includes(kind)) throw notFound();
      const type = (req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
      const path = `/api/payments/cloudpayments-gateway/${kind}`;
      if (!Buffer.isBuffer(req.body) || !relayVerified(path, type, req.body, req.headers['x-cp-relay-time'], req.headers['x-cp-relay-hmac'])) return reply.status(401).send({ code: 13 });
      const raw = req.body.toString('utf8');
      const body: unknown = type === 'application/json' ? JSON.parse(raw) : qs.parse(raw, { depth: 5, arrayLimit: 100 });
      if (!body || typeof body !== 'object' || Array.isArray(body)) return reply.status(400).send({ code: 13 });
      const data = body as Record<string, unknown>;
      if (kind === 'check') return reply.send({ code: await cpCheck(data, true) });
      const event = new CloudPaymentsProvider().parseNotification(kind, data, true, true);
      const gateway = await isGatewayNotification(event);
      if (!gateway) delete event.customer.cloudPaymentsGateway;
      await handleWebhook(event, `${gateway ? 'gateway:' : ''}${kind}:${raw}`);
      return reply.send({ code: 0 });
    });
  });

  /**
   * CloudPayments: уведомления Check / Pay / Fail / Recurrent / Refund. Ответ {"code":0}; на Check отказываем,
   * если сумма или заказ не совпадают. Тело — application/x-www-form-urlencoded (настройка по умолчанию), подпись Content-HMAC.
   */
  app.post<{ Params: { kind: string } }>('/api/payments/cloudpayments/:kind', async (req, reply) => {
    const kind = req.params.kind as CpKind;
    if (!['check', 'pay', 'fail', 'recurrent', 'refund'].includes(kind)) throw notFound();
    const body = (req.body ?? {}) as Record<string, unknown>;
    const raw = typeof body.__raw === 'string' ? body.__raw : JSON.stringify(body);
    if (!cpVerify(raw, req.headers)) {
      console.warn(`[cloudpayments] ${kind}: неверная подпись`);
      return reply.status(401).send({ code: 13 });
    }
    if (kind === 'check') return reply.send({ code: await cpCheck(body) });
    const parsed = paymentProvider().name === 'cloudpayments' ? paymentProvider().parseWebhook(req.headers, { ...body, __kind: kind }) : new CloudPaymentsProvider().parseWebhook(req.headers, { ...body, __kind: kind });
    console.log(`[cloudpayments] ${kind} kind=${parsed.kind} status=${parsed.status} invoice=${parsed.paymentId ? 'yes' : 'no'} sub=${parsed.providerSubscriptionId ?? '-'} test=${String(body.TestMode ?? '-')}`);
    await handleWebhook(parsed, `${kind}:${raw}`);
    return reply.send({ code: 0 });
  });

  /**
   * Оплата из бота (12.11): кнопка тарифа → создаём платёж этого человека и сразу открываем страницу оплаты.
   * Согласие с офертой и ПДн — нажатием (текст об этом в сообщении с тарифами).
   */
  app.get<{ Params: { token: string } }>('/pay/new/:token', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    if (config.BOT_TRIBUTE_ONLY) return reply.header('cache-control', 'no-store').redirect(currentTributeCheckout(), 302);
    const page = (body: string) => reply.header('content-type', 'text/html; charset=utf-8').send(payPageHtml(body));
    const { readPayToken, markPickClick } = await import('../modules/botPay');
    const t = readPayToken(req.params.token);
    if (!t) return page('<h2>Ссылка устарела</h2><p>Вернись в бот и нажми «ХОЧУ ОПЛАТИТЬ ВХОД» ещё раз.</p>');
    try {
      const { recordConsents } = await import('../modules/users');
      await recordConsents(t.userId, { kinds: ['offer', 'personal_data'], granted: true });
      const r = await createCheckout(t.userId, t.tariffId, `bot-${t.tariffId}-${Math.floor(Date.now() / 3_600_000)}`);
      // Аналитика (14.11): из какого сообщения и по какой кнопке — метка в ссылке (m — запись журнала, k — кнопка)
      const q = req.query as { m?: string; k?: string };
      if (q.m && q.k) await (await import('../modules/bot')).trackButtonClick(t.userId, q.m, q.k, { paymentId: r.paymentId }).catch(() => undefined);
      void (async () => {
        await markPickClick(t.userId);
        await track({ userId: t.userId, eventName: 'bot_pay_click', tariffId: t.tariffId, metadata: { paymentId: r.paymentId, tracked: Boolean(q.m && q.k) } });
        if (isCloudPaymentsHostedUrl(r.url)) await track({ userId: t.userId, eventName: 'pay_page_view', tariffId: t.tariffId, metadata: { paymentId: r.paymentId }, dedupeKey: `pay_page_view:${r.paymentId}` });
      })().catch(() => console.warn('[bot-checkout] click analytics unavailable'));
      return reply.redirect(r.url, 302);
    } catch (e) {
      if (e instanceof HttpError && e.code === 'already_subscribed') {
        return page(`<h2>Подписка уже действует</h2><p>Твой доступ открыт. Можно вернуться в приложение.</p><a class="btn" href="${appUrl('')}">Открыть приложение</a>`);
      }
      const msg = (e as Error).message || 'Не получилось открыть оплату';
      return page(`<h2>Не получилось открыть оплату</h2><p>${esc(msg)}</p><a class="btn" href="${appUrl('')}">Открыть приложение</a>`);
    }
  });

  /** «Оплатить зарубежной картой» из бота: считаем нажатие и ведём в Tribute */
  app.get<{ Params: { token: string } }>('/pay/tribute/:token', async (req, reply) => {
    const { readPayToken } = await import('../modules/botPay');
    const t = readPayToken(req.params.token);
    const q = req.query as { m?: string; k?: string };
    if (t && q.m && q.k) await (await import('../modules/bot')).trackButtonClick(t.userId, q.m, q.k).catch(() => undefined);
    if (t) await track({ userId: t.userId, eventName: 'tribute_click', screenId: 'bot', metadata: { tracked: Boolean(q.m && q.k) }, dedupeKey: `tribute_click:bot:${t.userId}:${Math.floor(Date.now() / 3_600_000)}` });
    return reply.header('cache-control', 'no-store').redirect(currentTributeCheckout(), 302);
  });

  /** Оферта и политика ПДн страницей — для ссылок из сообщений бота */
  app.get<{ Params: { kind: string } }>('/doc/:kind', async (req, reply) => {
    if (req.params.kind !== 'offer' && req.params.kind !== 'privacy') throw notFound();
    const support = `@${await getSetting('support.username')}`;
    const text = (req.params.kind === 'offer' ? offerDoc : privacyDoc).replaceAll('{{sellerGenitive}}', await getSetting('legal.sellerGenitive')).replaceAll('{{seller}}', await getSetting('legal.seller')).replaceAll('{{requisites}}', await getSetting('legal.requisites')).replaceAll('{{support}}', support);
    const html = text.split('\n').map((l) => (l.startsWith('# ') ? `<h2>${esc(l.slice(2))}</h2>` : l.startsWith('## ') ? `<h3>${esc(l.slice(3))}</h3>` : l.trim() ? `<p style="text-align:left">${esc(l)}</p>` : '')).join('');
    return reply.header('content-type', 'text/html; charset=utf-8').send(payPageHtml(html));
  });

  /** Страница оплаты CloudPayments: виджет с суммой и подпиской из нашей базы (не из ссылки) */
  app.get<{ Params: { id: string }; Querystring: { e?: string; s?: string; terminal?: string } }>('/pay/:id', async (req, reply) => {
    const exp = Number(req.query.e ?? 0);
    const throughGateway = req.query.terminal === 'gateway';
    const page = (body: string) => reply.header('content-type', 'text/html; charset=utf-8').send(payPageHtml(body));
    if (throughGateway && (!config.CP_GATEWAY_PUBLIC_ID || config.CP_GATEWAY_SHARED_SECRET.length < 32)) return reply.status(503).send('Оплата временно недоступна');
    if (!req.query.s || req.query.s !== payPageSig(req.params.id, exp, throughGateway)) return page('<h2>Ссылка недействительна</h2><p>Вернись в приложение и нажми «Оплатить» ещё раз.</p>');
    const p = await prisma.payment.findUnique({ where: { id: req.params.id }, include: { subscription: { include: { tariff: true } } } });
    const tariff = p?.tariffId ? await prisma.tariff.findUnique({ where: { id: p.tariffId } }) : null;
    if (!p) return page('<h2>Платёж не найден</h2>');
    const back = appUrl(`pay_${p.id}`);
    // Воронка бота (13.11): страница оплаты открыта — окно CloudPayments открывается само при загрузке
    await track({ userId: p.userId, eventName: 'pay_page_view', tariffId: p.tariffId ?? undefined, metadata: { paymentId: p.id }, dedupeKey: `pay_page_view:${p.id}` });
    if (p.status === 'paid') return page(`<h2>Оплата уже прошла ✅</h2><a class="btn" href="${back}">Вернуться в приложение</a>`);
    if (clock.now().getTime() / 1000 > exp) return page('<h2>Ссылка устарела</h2><p>Специальная цена или срок ссылки закончились. Вернись в приложение и открой оплату заново.</p><a class="btn" href="' + back + '">Вернуться в приложение</a>');
    // Подписка: первое автосписание 28-го числа последнего оплаченного месяца, по цене покупки
    let recurrent: { interval: string; period: number; amount: number; startDate: string } | null = null;
    if (p.kind === 'initial' && p.coversFromFlow && p.months) {
      const flows = coverage(fromDbDate(p.coversFromFlow), p.months);
      recurrent = { interval: 'Month', period: p.months, amount: p.amount, startDate: `${chargeDateFor(flows[flows.length - 1])}T09:00:00` };
    } else if (p.kind === 'upgrade') {
      recurrent = await (await import('../modules/upgrade')).upgradeRecurrent(p);
    } else if (p.kind === 'debt' && p.subscription) {
      const plan = planRenewal(fromDbDate(p.subscription.paidThroughFlow), p.subscription.tariff.months);
      recurrent = { interval: 'Month', period: p.subscription.tariff.months, amount: p.subscription.renewalPrice, startDate: `${plan.nextChargeDate}T09:00:00` };
    }
    const title = tariff ? `«30 дней» — тариф «${tariff.title}»` : '«30 дней»';
    // Назначение платежа в CloudPayments (14.11): дни по тарифу — 1 мес. = 30, 3 мес. = 90, 6 мес. = 180
    const months = tariff?.months ?? p.months ?? 1;
    const description = cloudPaymentsDescription(months);
    const params = {
      publicId: throughGateway ? config.CP_GATEWAY_PUBLIC_ID : config.CP_PUBLIC_ID,
      description,
      amount: p.amount,
      currency: 'RUB',
      invoiceId: p.id,
      accountId: p.userId.toString(),
      skin: 'mini',
      data: recurrent ? { CloudPayments: { recurrent } } : {},
    };
    return page(`
<h2>${esc(title)}</h2>
<p class="sum">${p.amount.toLocaleString('ru-RU')} ₽</p>
${recurrent ? `<p class="muted">Автопродление: ${recurrent.startDate.slice(8, 10)}.${recurrent.startDate.slice(5, 7)}.${recurrent.startDate.slice(0, 4)} спишем ${Number(recurrent.amount).toLocaleString('ru-RU')} ₽ за следующие ${recurrent.period} мес. Отключить — через поддержку.</p>` : ''}
<button class="btn" id="pay">Оплатить картой</button>
<p class="muted" id="msg"></p>
<a class="link" href="${back}">Вернуться в приложение</a>
<script src="https://widget.cloudpayments.ru/bundles/cloudpayments.js"></script>
<script>
var params = ${JSON.stringify(params).replace(/</g, '\\u003c')};
function pay() {
  var w = new cp.CloudPayments({ language: 'ru-RU' });
  w.pay('charge', params, {
    onSuccess: function () { document.getElementById('msg').textContent = 'Оплата прошла! Возвращаем в приложение…'; location.href = ${JSON.stringify(back)}; },
    onFail: function (reason) { document.getElementById('msg').textContent = 'Оплата не прошла' + (reason ? ': ' + reason : '') + '. Можно попробовать ещё раз.'; },
  });
}
document.getElementById('pay').onclick = pay;
window.addEventListener('load', pay);
</script>`);
  });

  if (config.PAYMENT_PROVIDER === 'mock' && (!isProd || config.ALLOW_SANDBOX_PAYMENTS)) {
    /** Sandbox-форма оплаты: никаких реальных денег, только имитация уведомлений провайдера */
    app.get<{ Params: { id: string } }>('/api/payments/mock/:id', async (req, reply) => {
      const p = await prisma.payment.findUnique({ where: { id: req.params.id } });
      if (!p) throw notFound();
      const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Тестовая оплата</title><body style="font-family:-apple-system,Roboto,sans-serif;background:#F8F8FD;color:#211C35;padding:24px">
<h2>Тестовая оплата</h2><p>Сумма: <b>${p.amount} ₽</b>. Деньги не списываются.</p>
<form method="post" action="/api/payments/mock/${p.id}/success"><button style="background:#6F4FE0;color:#fff;border:0;border-radius:14px;padding:14px 20px;font-size:17px;width:100%">Оплатить</button></form><br>
<form method="post" action="/api/payments/mock/${p.id}/fail"><button style="background:#eee;border:0;border-radius:14px;padding:14px 20px;font-size:17px;width:100%">Отказ банка</button></form></body>`;
      return reply.type('text/html').send(html);
    });

    app.post<{ Params: { id: string; result: string } }>('/api/payments/mock/:id/:result', async (req, reply) => {
      if (paymentProvider().name !== 'mock') throw forbidden('provider_disabled');
      const p = await prisma.payment.findUnique({ where: { id: req.params.id } });
      if (!p) throw notFound();
      const data: Record<string, unknown> = {
        order_num: p.id,
        order_id: `mock-${p.id}`,
        sum: `${p.amount}.00`,
        payment_status: req.params.result === 'success' ? 'success' : 'order_denied',
        customer_phone: '+70000000000',
        customer_extra: `tg:${p.userId}`,
        subscription_id: `mock-sub-${p.userId}`,
      };
      const parsed = paymentProvider().parseWebhook({ sign: signMock(data) }, data);
      await handleWebhook(parsed, JSON.stringify(data));
      // Демо: сразу назад в приложение, на экран ожидания оплаты
      if (config.DEMO_MODE) return reply.redirect(`/checkout/wait/${p.id}`, 303);
      return reply.type('text/html').send(`<meta charset="utf-8"><body style="font-family:sans-serif;padding:24px;background:#FFF9F2">${req.params.result === 'success' ? '✅ Оплачено (sandbox). Вернитесь в Telegram.' : '❌ Платёж отклонён (sandbox).'}</body>`);
    });
  }
}

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function payPageHtml(body: string) {
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Оплата — 30 дней</title>
<style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background:#F8F8FD;color:#211C35}
main{max-width:440px;margin:0 auto;padding:28px 20px;display:flex;flex-direction:column;gap:14px;text-align:center}
.logo{display:inline-flex;gap:8px;align-items:center;justify-content:center;font-weight:600}.logo b{background:#7150E7;color:#fff;border-radius:9px;padding:4px 8px}
h2{margin:8px 0 0;font-size:22px}.sum{font-size:34px;font-weight:700;margin:0;color:#6C51DF}.muted{color:#77718C;font-size:14px;margin:0}
.btn{display:block;background:#6C51DF;color:#fff;border:0;border-radius:16px;padding:16px;font-size:17px;font-weight:600;text-decoration:none;cursor:pointer}
.link{color:#77718C;font-size:14px}</style></head><body><main><div class="logo"><b>30</b>дней</div>${body}</main></body></html>`;
}

/** Check: разрешаем оплату только своего заказа, на ту же сумму, пока он не оплачен и цена ещё действует */
async function cpCheck(body: Record<string, unknown>, throughGateway = false): Promise<number> {
  const id = String(body.InvoiceId ?? '');
  if (!id) return Number(body.SubscriptionId ? 0 : 10);
  const p = await prisma.payment.findUnique({ where: { id } });
  if (!p) return 10;
  const gatewayPayment = isGatewayCheckout(p);
  if (gatewayPayment !== throughGateway && !(throughGateway && sharesCloudPaymentsTerminal())) return 10;
  if (String(body.AccountId ?? '') !== p.userId.toString()) return 11;
  if (body.Currency !== 'RUB' || cpAmount(body.Amount) !== p.amount) return 12;
  if (p.status === 'paid') return 13;
  if (!gatewayPayment && p.priceVariant === 'promo' && p.kind === 'initial') {
    const offer = await prisma.priceOffer.findFirst({ where: { userId: p.userId, consumedAt: null, expiresAt: { gt: new Date(clock.now().getTime() - 15 * 60_000) } } });
    if (!offer) return 13;
  }
  return 0;
}

/** Скриншоты отзывов: встроенные лежат в приложении (/img/reviews), загруженные в админке — в хранилище */
export const reviewImageUrl = (image: string) => (image.startsWith('/') ? image : `/api/public/review-image/${image.replace(/^reviews\//, '')}`);
