/**
 * Dossier réglementaire Twilio des mobiles britanniques +447 (29/11/2026) : résolution AUTOMATIQUE, sans SID copié à la main.
 *  - TWILIO_GB_MOBILE_BUNDLE_SID renseigné : prioritaire (adresse : TWILIO_GB_MOBILE_ADDRESS_SID) ;
 *  - sinon : dossier `twilio-approved` du compte dont la règle est GB / mobile / business (le plus récent si plusieurs), lu par l'API
 *    (lecture seule), mis en cache 1 h ; adresse : celle de la pièce du dossier (attributes.address_sids), sinon aucune.
 * Un dossier en brouillon ou en revue n'est jamais retenu. Lecture impossible : aucun dossier (jamais deviné), nouvel essai 5 min après.
 * Sert à l'achat d'un +447 (phoneNumberService) et à l'interrupteur « +447 proposables » de NOMAD Traveler (nomadOffers).
 * Aucun import lourd au chargement (le client Twilio est passé par l'appelant ou importé à la demande).
 */
export const GB_MOBILE_CACHE_MS = 60 * 60 * 1000;
export const GB_MOBILE_RETRY_MS = 5 * 60 * 1000;

let cache = null; // { value: {bundleSid, addressSid, friendlyName, status, source} | null, until: number }
let inflight = null;

const envBundle = (env = process.env) => String(env?.TWILIO_GB_MOBILE_BUNDLE_SID || '').trim();
const envAddress = (env = process.env) => String(env?.TWILIO_GB_MOBILE_ADDRESS_SID || '').trim();

/** Remise à zéro du cache (tests). */
export function resetGbMobileBundleCache() { cache = null; inflight = null; }

/** Dernier dossier connu, SANS appel réseau (variable prioritaire, sinon cache, même expiré : il est rafraîchi par resolve). */
export function gbMobileBundleCached(env = process.env) {
  if (envBundle(env)) return { bundleSid: envBundle(env), addressSid: envAddress(env) || null, source: 'env' };
  return cache?.value || null;
}

async function lookup(c) {
  const rc = c.numbers.v2.regulatoryCompliance;
  const regs = (await rc.regulations.list({ isoCountry: 'GB', numberType: 'mobile', endUserType: 'business', limit: 20 })) || [];
  const regSids = new Set(regs.map((r) => r.sid).filter(Boolean));
  if (!regSids.size) return null;
  const approved = ((await rc.bundles.list({ status: 'twilio-approved', limit: 200 })) || [])
    .filter((b) => b.status === 'twilio-approved' && regSids.has(b.regulationSid));
  if (!approved.length) return null;
  const at = (b) => new Date(b.dateUpdated || b.dateCreated || 0).getTime() || 0;
  const best = approved.sort((a, b) => at(b) - at(a))[0];
  let addressSid = null;
  try {
    const items = (await rc.bundles(best.sid).itemAssignments.list({ limit: 50 })) || [];
    for (const it of items) {
      if (!String(it.objectSid || '').startsWith('RD')) continue;
      const doc = await rc.supportingDocuments(it.objectSid).fetch();
      const sids = [].concat(doc?.attributes?.address_sids || []).filter(Boolean);
      if (sids.length) { addressSid = String(sids[0]); break; }
    }
  } catch { addressSid = null; }
  return { bundleSid: best.sid, addressSid, friendlyName: best.friendlyName || '', status: best.status, source: 'api' };
}

/**
 * Dossier GB mobile à utiliser (variable, sinon API avec cache 1 h). Rend null si aucun dossier approuvé (ou lecture impossible).
 * @param {{ twilioClient?: object, env?: object, now?: () => number, force?: boolean }} [opts]
 */
export async function resolveGbMobileBundle({ twilioClient, env = process.env, now = Date.now, force = false } = {}) {
  if (envBundle(env)) return gbMobileBundleCached(env);
  if (!force && cache && cache.until > now()) return cache.value;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const c = twilioClient || (await import('./phoneNumberService.js')).phoneNumberService.twilioClient;
      const value = await lookup(c);
      cache = { value, until: now() + GB_MOBILE_CACHE_MS };
      return value;
    } catch (e) {
      console.warn('[gb-mobile-bundle] dossier GB mobile illisible :', e?.message || e);
      cache = { value: cache?.value || null, until: now() + GB_MOBILE_RETRY_MS };
      return cache.value;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}
