/**
 * Client eSIM Access (grossiste eSIM, https://docs.esimaccess.com) pour NOMAD Traveler+ (15/12/2026).
 * Chaque appel est signé : HMAC-SHA256(timestamp + requestId + accessCode + corps, SecretKey), en hexadécimal.
 * Clés : ESIMACCESS_ACCESS_CODE et ESIMACCESS_SECRET_KEY (variables Railway, jamais dans le code ni dans les journaux).
 * Montants de l'API : dollars × 10 000. Volumes : octets.
 */
import crypto from 'crypto';

const BASE = 'https://api.esimaccess.com/api/v1/open';
const TAG = '[esim-access]';

export class EsimAccessError extends Error {
  constructor(code, message, { status = 502, retryable = false } = {}) {
    super(message || code);
    this.code = code; this.status = status; this.retryable = retryable;
  }
}

export const esimAccessConfigured = (env = process.env) => Boolean(String(env.ESIMACCESS_ACCESS_CODE || '').trim() && String(env.ESIMACCESS_SECRET_KEY || '').trim());

export function signHeaders(body, { accessCode, secretKey, now = Date.now(), requestId = crypto.randomUUID() }) {
  const timestamp = String(now);
  const signature = crypto.createHmac('sha256', secretKey).update(timestamp + requestId + accessCode + body, 'utf8').digest('hex');
  return { 'Content-Type': 'application/json', 'RT-AccessCode': accessCode, 'RT-Timestamp': timestamp, 'RT-RequestID': requestId, 'RT-Signature': signature };
}

export function createEsimAccessClient({ env = process.env, fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 15000 } = {}) {
  const accessCode = String(env.ESIMACCESS_ACCESS_CODE || '').trim();
  const secretKey = String(env.ESIMACCESS_SECRET_KEY || '').trim();
  async function call(path, payload = {}) {
    if (!accessCode || !secretKey) throw new EsimAccessError('ESIM_NOT_CONFIGURED', 'eSIM Access non configuré', { status: 503 });
    const body = JSON.stringify(payload);
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(`${BASE}${path}`, { method: 'POST', headers: signHeaders(body, { accessCode, secretKey, now: now() }), body, signal: ctrl.signal });
    } catch (e) {
      throw new EsimAccessError('ESIM_UNREACHABLE', `eSIM Access injoignable : ${e?.message || e}`, { status: 503, retryable: true });
    } finally { clearTimeout(t); }
    const json = await res.json().catch(() => null);
    if (!res.ok || !json) throw new EsimAccessError('ESIM_HTTP_ERROR', `eSIM Access HTTP ${res.status}`, { status: 502, retryable: res.status >= 500 });
    if (json.success !== true) {
      const code = String(json.errorCode || 'UNKNOWN');
      console.warn(`${TAG} ${path} refusé : ${code} ${json.errorMsg || ''}`);
      throw new EsimAccessError(`ESIM_${code}`, json.errorMsg || code, { status: code === '200007' ? 402 : 502 });
    }
    return json.obj ?? {};
  }
  return {
    configured: Boolean(accessCode && secretKey),
    balanceUsd: async () => Number((await call('/balance/query', {})).balance || 0) / 10000,
    packages: async (locationCode) => ((await call('/package/list', { locationCode, type: '', slug: '', packageCode: '', iccid: '' })).packageList || []),
    order: async ({ transactionId, packageCode, priceUnits }) => call('/esim/order', { transactionId, ...(priceUnits ? { amount: priceUnits } : {}), packageInfoList: [{ packageCode, count: 1, ...(priceUnits ? { price: priceUnits } : {}) }] }),
    query: async ({ orderNo = '', iccid = '' }) => ((await call('/esim/query', { orderNo, iccid, pager: { pageNum: 1, pageSize: 20 } })).esimList || []),
    cancel: async ({ esimTranNo }) => call('/esim/cancel', { esimTranNo }),
  };
}
