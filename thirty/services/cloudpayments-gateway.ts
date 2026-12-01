import { SQL } from 'bun';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const MAX_BODY_BYTES = 64 * 1024;
const webhookKinds = new Set(['check', 'pay', 'fail', 'recurrent', 'refund']);
const port = Number(Bun.env.PORT || 8080);
const database = Bun.env.DATABASE_URL;
const shared = Bun.env.CP_GATEWAY_SHARED_SECRET;
const cpSecret = Bun.env.CP_API_SECRET;
const cpPublicId = Bun.env.CP_PUBLIC_ID;
const appOrigin = Bun.env.APP_ORIGIN;
const publicOrigin = Bun.env.GATEWAY_PUBLIC_ORIGIN;

function checksum(secret: string, value: string | Buffer) {
  return createHmac('sha256', secret).update(value).digest('base64');
}

function same(expected: string, actual: string | null) {
  const left = Buffer.from(expected);
  const right = Buffer.from(actual ?? '');
  return left.length === right.length && timingSafeEqual(left, right);
}

function relaySignature(path: string, type: string, timestamp: string, body: Buffer) {
  return createHmac('sha256', shared!).update(`${path}\n${type}\n${timestamp}\n`).update(body).digest('base64');
}

function validRelay(req: Request, path: string, type: string, body: Buffer) {
  const stamp = req.headers.get('x-cp-relay-time') ?? '';
  return /^\d{10}$/.test(stamp) && Math.abs(Date.now() / 1000 - Number(stamp)) <= 300 &&
    same(relaySignature(path, type, stamp, body), req.headers.get('x-cp-relay-hmac'));
}

function validNotification(req: Request, body: Buffer) {
  if (!cpSecret) return false;
  const content = req.headers.get('content-hmac');
  const decoded = req.headers.get('x-content-hmac');
  if (same(checksum(cpSecret, body), content) || same(checksum(cpSecret, body), decoded)) return true;
  try {
    return same(checksum(cpSecret, decodeURIComponent(body.toString('utf8').replace(/\+/g, ' '))), decoded);
  } catch { return false; }
}

const encryptionKey = shared ? createHmac('sha256', shared).update('cloudpayments-webhook-outbox-v1').digest() : null;

function encrypt(body: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey!, iv);
  const data = Buffer.concat([cipher.update(body), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

function decrypt(encrypted: string) {
  const data = Buffer.from(encrypted, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', encryptionKey!, data.subarray(0, 12));
  cipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]);
}

async function relay(kind: string, type: string, body: Buffer) {
  const path = `/api/payments/cloudpayments-gateway/${kind}`;
  const stamp = String(Math.floor(Date.now() / 1000));
  const response = await fetch(new URL(path, appOrigin), {
    method: 'POST', headers: { 'content-type': type, 'x-cp-relay-time': stamp, 'x-cp-relay-hmac': relaySignature(path, type, stamp, body) },
    body: new Uint8Array(body), redirect: 'error', signal: AbortSignal.timeout(kind === 'check' ? 3500 : 15000),
  });
  if (!response.ok) throw new Error(`upstream_http_${response.status}`);
  const result = await response.json() as { code?: unknown };
  if (typeof result.code !== 'number') throw new Error('upstream_invalid_response');
  return result.code;
}

async function provider(path: string, body: object, requestId?: string) {
  const auth = Buffer.from(`${cpPublicId}:${cpSecret}`).toString('base64');
  const r = await fetch(`https://api.cloudpayments.ru${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Basic ${auth}`, ...(requestId ? { 'X-Request-ID': requestId } : {}) },
    body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  const result = await r.json() as { Success?: boolean; Model?: Record<string, unknown> };
  if (!r.ok || result.Success !== true) throw new Error(`provider_http_${r.status}`);
  return result.Model;
}

const hostedUrl = /^https:\/\/orders\.cloudpayments\.ru\/d\/[A-Za-z0-9_-]+$/;
const invoiceIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

async function createHostedOrder(data: Record<string, any>) {
  const { invoiceId, accountId, amount, description, successUrl, returnUrl, recurrent } = data;
  const expiresAt = new Date(data.expiresAt);
  const validReturn = (value: unknown) => typeof value === 'string' && /^https:\/\/t\.me\/[A-Za-z0-9_/]+(?:\?startapp=[A-Za-z0-9_-]+)?$/.test(value);
  if (typeof invoiceId !== 'string' || !invoiceIdPattern.test(invoiceId) || typeof accountId !== 'string' || !/^\d{1,20}$/.test(accountId) ||
      !Number.isSafeInteger(amount) || amount < 1 || typeof description !== 'string' || !description || description.length > 300 ||
      !validReturn(successUrl) || !validReturn(returnUrl) || !(expiresAt.getTime() > Date.now()) ||
      recurrent?.interval !== 'Month' || ![1, 3, 6].includes(recurrent.period) || !Number.isSafeInteger(recurrent.amount) || recurrent.amount < 1 ||
      typeof recurrent.startDate !== 'string' || !/^\d{4}-\d{2}-\d{2}T09:00:00$/.test(recurrent.startDate) || !(Date.parse(`${recurrent.startDate}Z`) > Date.now())) {
    throw new Error('invalid_hosted_order');
  }
  const [existing] = await db!`SELECT payment_url FROM cp_hosted_orders WHERE invoice_id = ${invoiceId} AND closed_at IS NULL AND expires_at > now()`;
  if (existing) return { url: existing.payment_url };
  const [closed] = await db!`SELECT 1 FROM cp_hosted_orders WHERE invoice_id = ${invoiceId}`;
  if (closed) throw new Error('hosted_order_closed');
  const model = await provider('/orders/create', {
    Amount: amount, Currency: 'RUB', Description: description, InvoiceId: invoiceId, AccountId: accountId,
    RequireConfirmation: false, SendEmail: false, SendSms: false, SendViber: false, CultureName: 'ru-RU',
    OfferUri: new URL('/doc/offer', appOrigin).href, SuccessRedirectUrl: successUrl, FailRedirectUrl: returnUrl,
    JsonData: { cloudpayments: { recurrent: { interval: recurrent.interval, period: recurrent.period, amount: recurrent.amount, startDate: recurrent.startDate } } },
  }, `hosted-${invoiceId}`);
  if (typeof model?.Url !== 'string' || !hostedUrl.test(model.Url) || typeof model.Id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(model.Id)) throw new Error('invalid_hosted_order_response');
  await db!`INSERT INTO cp_hosted_orders (invoice_id, provider_order_id, payment_url, expires_at, cancel_after)
    VALUES (${invoiceId}, ${model.Id}, ${model.Url}, ${expiresAt}, ${expiresAt}) ON CONFLICT (invoice_id) DO NOTHING`;
  const [row] = await db!`SELECT payment_url FROM cp_hosted_orders WHERE invoice_id = ${invoiceId} AND closed_at IS NULL AND expires_at > now()`;
  if (!row) throw new Error('hosted_order_closed');
  return { url: row.payment_url };
}

async function setNotifications(reuseTerminal: boolean) {
  if (!publicOrigin || new URL(publicOrigin).protocol !== 'https:') throw new Error('gateway_origin_unconfigured');
  const check = await provider('/site/notifications/check/get', {});
  if (check?.IsEnabled === true && (check.Address !== new URL('/cloudpayments/check', publicOrigin).href || check.HttpMethod !== 'POST' || check.Encoding !== 'UTF8' || check.Format !== 'CloudPayments')) {
    throw new Error('terminal_check_needs_manual_update');
  }
  const kinds = ['pay', 'fail', 'recurrent', 'refund'];
  const addresses = kinds.map((kind) => new URL(`/cloudpayments/${kind}`, publicOrigin).href);
  const current = await Promise.all(kinds.map((kind) => provider(`/site/notifications/${kind}/get`, {})));
  if (current.some((m, i) => {
    const oldAddress = new URL(`/api/payments/cloudpayments/${kinds[i]}`, appOrigin).href;
    return m?.IsEnabled === true && m.Address !== addresses[i] && !(reuseTerminal && m.Address === oldAddress);
  })) throw new Error('terminal_already_has_other_notifications');
  for (const [i, kind] of kinds.entries()) {
    const config = { Address: addresses[i], IsEnabled: true, HttpMethod: 'POST', Encoding: 'UTF8', Format: 'CloudPayments' };
    if (Object.entries(config).some(([k, v]) => current[i]?.[k] !== v)) await provider(`/site/notifications/${kind}/update`, config);
  }
  const verified = await Promise.all(kinds.map((kind) => provider(`/site/notifications/${kind}/get`, {})));
  if (verified.some((m, i) => m?.IsEnabled !== true || m.Address !== addresses[i] || m.HttpMethod !== 'POST' || m.Encoding !== 'UTF8' || m.Format !== 'CloudPayments')) throw new Error('notification_readback_failed');
  return Object.fromEntries(kinds.map((kind, i) => [kind, addresses[i]]));
}

async function operation(path: string, body: Buffer) {
  if (path === '/ops/test') {
    await provider('/test', {});
    return { publicId: cpPublicId };
  }
  const data = JSON.parse(body.toString('utf8'));
  if (path === '/ops/create-order') return createHostedOrder(data);
  if (path === '/ops/configure-notifications') return { addresses: await setNotifications(data.reusePublicId === cpPublicId) };
  if (path === '/ops/check-delivery') {
    const code = await relay('check', 'application/json', Buffer.from('{}'));
    if (code !== 10) throw new Error('unexpected_delivery_check_result');
    return { deliveryVerified: true };
  }
  if (!/^sc_[a-z0-9]{8,64}$/i.test(data.Id)) throw new Error('invalid_subscription');
  if (path === '/ops/cancel-subscription') {
    await provider('/subscriptions/cancel', { Id: data.Id });
    return {};
  }
  if (!/^\d{4}-\d{2}-\d{2}T09:00:00$/.test(data.StartDate) || (data.Amount !== undefined && (!Number.isSafeInteger(data.Amount) || data.Amount < 1))) throw new Error('invalid_schedule');
  // Updating a cancelled subscription would reactivate it at CloudPayments.
  const sub = await provider('/subscriptions/get', { Id: data.Id });
  if (!['Active', 'PastDue'].includes(String(sub?.Status))) return { skipped: 'subscription_inactive' };
  await provider('/subscriptions/update', { Id: data.Id, StartDate: data.StartDate, ...(data.Amount ? { Amount: data.Amount, Currency: 'RUB' } : {}) });
  return {};
}

const ops = new Set(['/ops/test', '/ops/configure-notifications', '/ops/check-delivery', '/ops/create-order', '/ops/update-subscription', '/ops/cancel-subscription']);
const db = database ? new SQL({ url: database, max: 5, connectionTimeout: 8 }) : null;
let ready = false;
let expiryRunning = false;

const json = (body: object, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

Bun.serve({ hostname: '0.0.0.0', port, maxRequestBodySize: MAX_BODY_BYTES, async fetch(req) {
  const { pathname } = new URL(req.url);
  if (req.method === 'GET' && pathname === '/health') return json({ ok: ready, terminalConfigured: Boolean(cpPublicId && cpSecret) }, ready ? 200 : 503);
  if (req.method !== 'POST') return json({ code: 13 }, 404);
  if (!ready || !db || !cpSecret || !cpPublicId) return json({ code: 13 }, 503);
  const kind = /^\/cloudpayments\/([a-z]+)$/.exec(pathname)?.[1];
  const type = (req.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
  if (!['application/x-www-form-urlencoded', 'application/json'].includes(type)) return json({ code: 13 }, 415);
  const body = Buffer.from(await req.arrayBuffer());
  if (body.length > MAX_BODY_BYTES) return json({ code: 13 }, 413);
  if (ops.has(pathname)) {
    if (!validRelay(req, pathname, type, body)) return json({ ok: false }, 401);
    try { return json({ ok: true, ...await operation(pathname, body) }); }
    catch (e) { return json({ ok: false, error: (e as Error).message.match(/^[a-z0-9_]+$/)?.[0] ?? 'operation_failed' }, 502); }
  }
  if (!kind || !webhookKinds.has(kind)) return json({ code: 13 }, 404);
  if (!validNotification(req, body)) return json({ code: 13 }, 401);
  try {
    if (kind === 'check') return json({ code: await relay(kind, type, body) });
    const id = createHash('sha256').update(`${kind}\n`).update(body).digest('hex');
    await db.begin(async (tx) => {
      await tx`INSERT INTO cp_webhook_outbox (id, kind, content_type, encrypted_body) VALUES (${id}, ${kind}, ${type}, ${encrypt(body)}) ON CONFLICT (id) DO NOTHING`;
      if (kind === 'pay') {
        const raw = body.toString('utf8');
        const invoice = type === 'application/json' ? JSON.parse(raw)?.InvoiceId : new URLSearchParams(raw).get('InvoiceId');
        if (typeof invoice === 'string' && invoiceIdPattern.test(invoice)) await tx`UPDATE cp_hosted_orders SET closed_at = now() WHERE invoice_id = ${invoice} AND closed_at IS NULL`;
      }
    });
    return json({ code: 0 });
  } catch { return json({ code: 13 }, 503); }
} });

async function deliver() {
  if (!db) return;
  const [event] = await db`
    UPDATE cp_webhook_outbox SET lease_until = now() + interval '1 minute', attempts = attempts + 1
    WHERE id = (SELECT id FROM cp_webhook_outbox WHERE delivered_at IS NULL AND next_attempt <= now()
      AND (lease_until IS NULL OR lease_until <= now()) ORDER BY next_attempt, created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING id, kind, content_type, encrypted_body, attempts
  `;
  if (!event) return;
  try {
    if (await relay(event.kind, event.content_type, decrypt(event.encrypted_body)) !== 0) throw new Error('upstream_rejected_event');
    await db`UPDATE cp_webhook_outbox SET delivered_at = now(), encrypted_body = NULL, lease_until = NULL WHERE id = ${event.id} AND attempts = ${event.attempts}`;
  } catch {
    const delay = Math.min(3600, 5 * 2 ** Math.min(event.attempts, 10));
    if (event.attempts === 1 || event.attempts % 10 === 0) console.warn('[cloudpayments-gateway] delivery pending', event.kind, event.attempts);
    await db`UPDATE cp_webhook_outbox SET lease_until = NULL, next_attempt = now() + ${delay} * interval '1 second' WHERE id = ${event.id} AND attempts = ${event.attempts}`;
  }
}

async function expireHostedOrder() {
  if (!db) return;
  const [order] = await db`UPDATE cp_hosted_orders SET cancel_after = now() + interval '5 minutes'
    WHERE invoice_id = (SELECT invoice_id FROM cp_hosted_orders WHERE closed_at IS NULL AND cancel_after <= now()
      ORDER BY cancel_after LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING invoice_id, provider_order_id`;
  if (!order) return;
  try {
    await provider('/orders/cancel', { Id: order.provider_order_id }, `cancel-${order.invoice_id}`);
    await db`UPDATE cp_hosted_orders SET closed_at = now() WHERE invoice_id = ${order.invoice_id} AND closed_at IS NULL`;
  } catch { console.warn('[cloudpayments-gateway] hosted order expiration pending'); }
}

async function run() {
  if (!db || !shared || shared.length < 32 || !appOrigin || new URL(appOrigin).protocol !== 'https:') return;
  while (true) {
    try {
      if (!ready) {
        await db`CREATE TABLE IF NOT EXISTS cp_webhook_outbox (
          id text PRIMARY KEY, kind text NOT NULL, content_type text NOT NULL, encrypted_body text,
          attempts integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(),
          next_attempt timestamptz NOT NULL DEFAULT now(), lease_until timestamptz, delivered_at timestamptz
        )`;
        await db`CREATE INDEX IF NOT EXISTS cp_outbox_due ON cp_webhook_outbox(next_attempt) WHERE delivered_at IS NULL`;
        await db`CREATE TABLE IF NOT EXISTS cp_hosted_orders (
          invoice_id text PRIMARY KEY, provider_order_id text NOT NULL, payment_url text NOT NULL,
          expires_at timestamptz NOT NULL, cancel_after timestamptz NOT NULL, closed_at timestamptz
        )`;
        await db`CREATE INDEX IF NOT EXISTS cp_hosted_orders_due ON cp_hosted_orders(cancel_after) WHERE closed_at IS NULL`;
        ready = true;
      }
      if (cpSecret && cpPublicId) {
        if (!expiryRunning) {
          expiryRunning = true;
          void expireHostedOrder().catch(() => console.warn('[cloudpayments-gateway] hosted expiration check failed')).finally(() => { expiryRunning = false; });
        }
        await deliver();
      }
    } catch { ready = false; }
    await Bun.sleep(1000);
  }
}
void run();
