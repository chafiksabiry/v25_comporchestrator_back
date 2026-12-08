/**
 * Taux de référence de la Banque centrale européenne (publiés chaque jour ouvré vers 16 h, heure de Francfort) :
 * https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml — « 1 € = x USD ». Sert au prix postpayé des applications
 * connectées (coût Twilio en dollars × 1,3, converti en euros au taux du jour). Gardé une heure en mémoire.
 */
export const ECB_DAILY_URL = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml';
const CACHE_MS = 60 * 60 * 1000;

/** Lecture du XML BCE : { date: 'AAAA-MM-JJ', rates: { USD: 1.0865, … } } ; null s'il est illisible. */
export function parseEcbDaily(xml) {
  const date = String(xml || '').match(/time=['"](\d{4}-\d{2}-\d{2})['"]/)?.[1];
  const rates = {};
  for (const m of String(xml || '').matchAll(/currency=['"]([A-Z]{3})['"]\s+rate=['"]([0-9.]+)['"]/g)) rates[m[1]] = Number(m[2]);
  return date && rates.USD > 0 ? { date, rates } : null;
}

/** Taux du jour (1 € = x $), avec cache ; lève une erreur si la BCE ne répond pas. `fetchImpl` injectable (tests). */
export function ecbFx({ fetchImpl = (...a) => fetch(...a), now = () => Date.now() } = {}) {
  let cache = null;
  return {
    async usdPerEur() {
      if (cache && now() - cache.at < CACHE_MS) return cache.value;
      const res = await fetchImpl(ECB_DAILY_URL, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`BCE : HTTP ${res.status}`);
      const parsed = parseEcbDaily(await res.text());
      if (!parsed) throw new Error('BCE : taux illisible');
      const value = { usdPerEur: parsed.rates.USD, date: parsed.date };
      cache = { at: now(), value };
      return value;
    },
  };
}
