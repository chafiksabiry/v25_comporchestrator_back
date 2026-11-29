/**
 * Prix Twilio des SMS sortants (lecture seule, `pricing.v1.messaging.countries(ISO).fetch()`), pour le diagnostic de démarrage
 * (twilioSmsReport.js) et le décompte des SMS vers un autre pays (décision du fondateur du 29/11/2026 : « autoriser autre pays dans la
 * limite du crédit »).
 *
 * Règle de décompte (proposée, implémentée en recette) : un SMS vers un AUTRE indicatif pays que la ligne décompte, par partie,
 * ceil(prix sortant du pays de destination / prix sortant du pays de la ligne) SMS du solde (minimum 1). Même indicatif : 1 par partie.
 * Prix prudents : le plus CHER des opérateurs pour la destination, le moins cher pour le pays de la ligne (jamais de sous-facturation).
 * Prix illisible (Twilio indisponible, pays inconnu, indicatif partagé sans pays certain) : pas de débit au hasard, l'envoi est refusé.
 */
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

/** SMS du solde décomptés par partie : ceil(destination / ligne), minimum 1 ; prix manquant : null. */
export function smsRatePerPart(linePrice, destPrice) {
  const l = num(linePrice); const d = num(destPrice);
  if (l == null || d == null) return null;
  // Arrondi à 1e-6 avant le plafond : 0.0249 / 0.0083 vaut 3.0000000000000004 en virgule flottante.
  return Math.max(1, Math.ceil(Math.round((d / l) * 1e6) / 1e6));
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
