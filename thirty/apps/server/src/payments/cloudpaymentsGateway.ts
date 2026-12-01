import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '../config';

export function relayHeaders(path: string, type: string, body: Buffer, time = String(Math.floor(Date.now() / 1000))) {
  const signature = createHmac('sha256', config.CP_GATEWAY_SHARED_SECRET).update(`${path}\n${type}\n${time}\n`).update(body).digest('base64');
  return { 'content-type': type, 'x-cp-relay-time': time, 'x-cp-relay-hmac': signature };
}

export function relayVerified(path: string, type: string, body: Buffer, time: unknown, signature: unknown) {
  if (config.CP_GATEWAY_SHARED_SECRET.length < 32 || typeof time !== 'string' || typeof signature !== 'string' ||
    !/^\d{10}$/.test(time) || Math.abs(Date.now() / 1000 - Number(time)) > 300) return false;
  const expected = Buffer.from(relayHeaders(path, type, body, time)['x-cp-relay-hmac']);
  const actual = Buffer.from(signature);
  return actual.length === expected.length && timingSafeEqual(expected, actual);
}

export const isCloudPaymentsHostedUrl = (value: string) => /^https:\/\/orders\.cloudpayments\.ru\/d\/[A-Za-z0-9_-]+$/.test(value);

export async function cloudPaymentsGatewayOperation<T = object>(path: '/ops/create-order' | '/ops/update-subscription' | '/ops/cancel-subscription', input: object) {
  const url = new URL(path, config.CP_GATEWAY_URL);
  if (url.protocol !== 'https:' || config.CP_GATEWAY_SHARED_SECRET.length < 32) throw new Error('CloudPayments gateway is not configured');
  const body = Buffer.from(JSON.stringify(input));
  const r = await fetch(url, { method: 'POST', headers: relayHeaders(path, 'application/json', body), body, signal: AbortSignal.timeout(25000), redirect: 'error' });
  const result = await r.json().catch(() => ({})) as T & { ok?: boolean; skipped?: string };
  if (!r.ok || !result.ok || result.skipped) throw new Error(`CloudPayments gateway ${path}: ${result.skipped ?? r.status}`);
  return result;
}
