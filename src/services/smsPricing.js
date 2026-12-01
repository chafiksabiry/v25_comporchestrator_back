/**
 * Prix Twilio des SMS sortants (lecture seule, `pricing.v1.messaging.countries(ISO).fetch()`), pour le diagnostic de démarrage
 * (twilioSmsReport.js) et le décompte des SMS vers un autre pays (décision du fondateur du 29/11/2026 : « autoriser autre pays dans la
 * limite du crédit », règle « option B »).
 *
 * Règle (option B, 29/11/2026) : un SMS vers un AUTRE indicatif pays que la ligne décompte, par partie,
 *   max(1, ceil(prix Twilio sortant du pays de destination en USD / (SMS_REFERENCE_PRICE_USD × MAX_TWILIO_SHARE)))
 * SMS du solde, c'est-à-dire que le coût Twilio ne dépasse jamais 50 % du prix de vente des SMS débités. Même indicatif : toujours 1.
 * Prix prudent : le plus CHER des opérateurs de la destination. Prix illisible ou hors USD : pas de débit au hasard, l'envoi est refusé.
 *
 * REMPLACÉ le 29/11/2026 (soir) par « SMS même pays uniquement » (smsService.js, SMS_COUNTRY_MISMATCH) : l'envoi vers un autre pays
 * n'est plus possible ; ce module ne sert plus qu'au diagnostic de démarrage (twilioSmsReport.js).
 */

/**
 * Prix de vente unitaire de référence d'un SMS : le plus bas de la grille (pack de 300 SMS à 50 ⇔ 60 SMS à 10 : 0,1667 par SMS), pris en
 * USD pour toutes les devises (prudent : 1 £, 1 € et 1 $ CA valent au moins autant en coût de pack).
 */
export const SMS_REFERENCE_PRICE_USD = 0.1667;
/** Part maximale du prix de vente qu'un SMS peut coûter chez Twilio (50 %). */
export const MAX_TWILIO_SHARE = 0.5;

export const PRICE_TTL_MS = 12 * 60 * 60 * 1000;
/** Pays relevés au démarrage (diagnostic) : la ligne US et les destinations fréquentes. */
export const PRICE_SAMPLE_COUNTRIES = Object.freeze(['US', 'CA', 'GB', 'FR', 'MA', 'DZ', 'TN', 'ES', 'DE', 'BE', 'IT', 'PT', 'CH', 'SN', 'CI']);

const isShortCode = (t) => /short/i.test(String(t || '').replace(/[\s_-]/g, ''));
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };

/**
 * Prix sortants d'un pays Twilio, hors numéros courts (short code) : par type de numéro émetteur, min / max sur les opérateurs.
 * @returns {{ iso: string|null, unit: string|null, min: number|null, max: number|null, byType: Record<string, {min:number,max:number}>, carriers: number }}
 */
export function outboundSmsPrices(country) {
  const byType = {};
  let min = null; let max = null;
  const rows = Array.isArray(country?.outboundSmsPrices) ? country.outboundSmsPrices : [];
  for (const carrier of rows) {
    for (const p of carrier?.prices || []) {
      const type = String(p?.numberType ?? p?.number_type ?? '?');
      if (isShortCode(type)) continue;
      const price = num(p?.currentPrice ?? p?.current_price) ?? num(p?.basePrice ?? p?.base_price);
      if (price == null) continue;
      const t = byType[type] || (byType[type] = { min: price, max: price });
      t.min = Math.min(t.min, price); t.max = Math.max(t.max, price);
      min = min == null ? price : Math.min(min, price);
      max = max == null ? price : Math.max(max, price);
    }
  }
  return { iso: country?.isoCountry || null, unit: country?.priceUnit || null, min, max, byType, carriers: rows.length };
}

/** SMS du solde décomptés par partie vers un autre pays (option B) ; prix manquant ou hors USD : null. */
export function smsRatePerPart(destPriceUsd, unit = 'USD') {
  const d = num(destPriceUsd);
  if (d == null || String(unit || 'USD').toUpperCase() !== 'USD') return null;
  // Arrondi à 1e-6 avant le plafond : pile 50 % ne doit pas donner 2 à cause de la virgule flottante.
  return Math.max(1, Math.ceil(Math.round((d / (SMS_REFERENCE_PRICE_USD * MAX_TWILIO_SHARE)) * 1e6) / 1e6));
}

/**
 * Cache des prix par pays (mémoire du processus, `ttlMs`). Un échec n'est pas mis en cache (relu au prochain envoi).
 * @param {{ fetchCountry: (iso: string) => Promise<object>, now?: () => number, ttlMs?: number }} opts
 */
export function createPriceCache({ fetchCountry, now = () => Date.now(), ttlMs = PRICE_TTL_MS }) {
  const cache = new Map();
  return {
    /** Prix { min, max, unit } du pays, ou null si illisible. */
    async pricesOf(iso) {
      const key = String(iso || '').toUpperCase();
      if (!/^[A-Z]{2}$/.test(key)) return null;
      const hit = cache.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.value;
      try {
        const s = outboundSmsPrices(await fetchCountry(key));
        if (s.min == null || s.max == null) return null;
        const value = { min: s.min, max: s.max, unit: s.unit };
        cache.set(key, { at: now(), value });
        return value;
      } catch (e) {
        console.warn(`[sms] prix Twilio illisible pour ${key} :`, e?.status || '', String(e?.message || e).slice(0, 120));
        return null;
      }
    },
    clear() { cache.clear(); },
  };
}

let defaultCache = null;
/** Cache partagé, branché sur le client Twilio du serveur. */
export function defaultPriceCache(twilioClient) {
  if (!defaultCache) defaultCache = createPriceCache({ fetchCountry: (iso) => twilioClient.pricing.v1.messaging.countries(iso).fetch() });
  return defaultCache;
}
