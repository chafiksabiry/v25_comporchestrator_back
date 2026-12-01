import { maskSid } from './twilioCapabilitiesReport.js';

/**
 * Diagnostic en LECTURE SEULE (29/11/2026) : peut-on monter le dossier Twilio « United Kingdom: Mobile - Business » à partir des
 * éléments du dossier GB « local » approuvé (Ironbridge) ? Activé au démarrage avec LOG_TWILIO_GB_MOBILE_BUNDLE=1 seulement.
 *  - dossier source : TWILIO_GB_BUNDLE_SID (sinon le dossier dont le nom contient « IRONBRIDGE ») ;
 *  - ses éléments (ItemAssignments) : client final (type et NOMS des champs renseignés ; valeurs masquées sauf business_name,
 *    business_website et les champs de pays) et pièces (type, statut, noms des champs, adresse liée : pays et ville seulement) ;
 *  - la règle GB mobile business (regulations list, includeConstraints) et la comparaison : champs disponibles / manquants, pièce
 *    d'adresse réutilisable ou non (type de pièce accepté ?) ;
 *  - dossier GB mobile déjà présent sur le compte (aucun doublon possible plus tard).
 * Seulement des GET : rien n'est créé, soumis, modifié ni acheté ; aucun frais. SID masqués (4 derniers caractères).
 */
export const GB_MOBILE_LOG_PREFIX = '[twilio-gb-mobile]';

/** Champs dont la valeur peut être journalisée en clair (décision du 29/11 : nom, site web, pays). */
export const REVEALED_FIELDS = Object.freeze(['business_name', 'business_website']);
const isRevealed = (name) => REVEALED_FIELDS.includes(name) || /country/i.test(String(name));

export const isLogGbMobileBundleEnabled = (env = process.env) => String(env?.LOG_TWILIO_GB_MOBILE_BUNDLE || '').trim() === '1';

/** Champs d'attributs renseignés (valeur non vide), triés. */
export function filledFields(attributes) {
  const a = attributes && typeof attributes === 'object' ? attributes : {};
  return Object.keys(a).filter((k) => {
    const v = a[k];
    if (v === null || v === undefined) return false;
    if (Array.isArray(v)) return v.length > 0;
    return String(v).trim() !== '';
  }).sort();
}

/** Valeurs journalisables : champs révélés en clair, les autres « renseigné ». */
export function describeAttributes(attributes) {
  const a = attributes && typeof attributes === 'object' ? attributes : {};
  return filledFields(a).map((k) => (isRevealed(k) ? `${k}=${JSON.stringify(String(Array.isArray(a[k]) ? a[k].join(',') : a[k]).slice(0, 80))}` : `${k}=(renseigné)`)).join(' ; ');
}

const fieldsOf = (x) => {
  if (Array.isArray(x?.detailed_fields) && x.detailed_fields.length) return x.detailed_fields.map((f) => f?.machine_name || f?.name).filter(Boolean);
  return Array.isArray(x?.fields) ? x.fields.filter(Boolean) : [];
};

/**
 * Compare les éléments disponibles aux exigences d'une règle Twilio.
 * @param {object} regulation règle (requirements.end_user[], requirements.supporting_document[][]) ;
 * @param {{ endUsers: Array<{type: string, attributes: object}>, documents: Array<{type: string, status?: string, attributes: object}> }} have
 * @returns {{ endUser: Array<{ type: string, available: string[], missing: string[] }>, documents: Array<{ requirement: string, accepted: string[], reusable: null | { type: string, missingFields: string[] } }> }}
 */
export function compareToRegulation(regulation, { endUsers = [], documents = [] } = {}) {
  const req = regulation?.requirements || {};
  const endUser = (req.end_user || []).map((r) => {
    const wanted = fieldsOf(r);
    const source = endUsers.find((e) => String(e.type) === String(r.type)) || endUsers[0] || null;
    const filled = new Set(filledFields(source?.attributes));
    return { type: String(r.type || r.name || '?'), sourceType: source?.type || null, available: wanted.filter((f) => filled.has(f)), missing: wanted.filter((f) => !filled.has(f)) };
  });
  const groups = (req.supporting_document || []).map((g) => (Array.isArray(g) ? g : [g]));
  const docsOut = [];
  for (const group of groups) {
    for (const r of group) {
      const accepted = (r.accepted_documents || []).map((d) => ({ type: String(d.type || ''), name: String(d.name || d.type || ''), fields: fieldsOf(d) }));
      let reusable = null;
      for (const d of documents) {
        const match = accepted.find((x) => x.type && x.type === String(d.type));
        if (!match) continue;
        const filled = new Set(filledFields(d.attributes));
        const missingFields = match.fields.filter((f) => !filled.has(f));
        if (!reusable || missingFields.length < reusable.missingFields.length) reusable = { type: String(d.type), status: d.status || null, missingFields };
      }
      docsOut.push({ requirement: String(r.name || r.type || '?'), accepted: accepted.map((x) => `${x.type}${x.fields.length ? `[${x.fields.join('/')}]` : ''}`), reusable });
    }
  }
  return { endUser, documents: docsOut };
}

const safe = async (label, fn, log) => {
  try { return await fn(); } catch (e) { log(`${GB_MOBILE_LOG_PREFIX} ${label} illisible : ${e?.status || ''} ${String(e?.message || e).slice(0, 160)}`); return null; }
};

/** Dossier GB mobile déjà présent (même compte Twilio que la production) : par règle GB mobile, ou par nom contenant « GB MOBILE ». */
export function findExistingGbMobileBundle(bundles, gbMobileRegulationSids = []) {
  const regs = new Set(gbMobileRegulationSids.filter(Boolean));
  return (bundles || []).filter((b) => regs.has(b.regulationSid) || /GB[\s_-]*MOBILE|UK[\s_-]*MOBILE/i.test(String(b.friendlyName || '')));
}

export async function logGbMobileBundleReport({ twilioClient: c, sourceBundleSid = '', searchTraveler = null, log = console.log } = {}) {
  const P = GB_MOBILE_LOG_PREFIX;
  try {
    const rc = c.numbers.v2.regulatoryCompliance;
    log(`${P} lecture seule (aucune création, aucune soumission, aucun frais)`);
    const bundles = (await safe('dossiers', () => rc.bundles.list({ limit: 200 }), log)) || [];
    const source = bundles.find((b) => sourceBundleSid && b.sid === sourceBundleSid)
      || bundles.find((b) => /IRONBRIDGE/i.test(String(b.friendlyName || '')))
      || null;
    if (!source) { log(`${P} dossier source (TWILIO_GB_BUNDLE_SID / « IRONBRIDGE ») introuvable`); }
    const regs = (await safe('règle GB mobile business', () => rc.regulations.list({ isoCountry: 'GB', numberType: 'mobile', endUserType: 'business', includeConstraints: true, limit: 5 }), log)) || [];
    const existing = findExistingGbMobileBundle(bundles, regs.map((r) => r.sid));
    log(`${P} dossiers GB mobile déjà sur le compte : ${existing.length ? existing.map((b) => `${maskSid(b.sid)} « ${String(b.friendlyName || '').slice(0, 50)} » statut=${b.status}`).join(' ; ') : 'aucun'}`);
    const endUsers = [];
    const documents = [];
    if (source) {
      const srcReg = source.regulationSid ? await safe('règle du dossier source', () => rc.regulations(source.regulationSid).fetch(), log) : null;
      log(`${P} dossier source ${maskSid(source.sid)} « ${String(source.friendlyName || '').slice(0, 50)} » statut=${source.status} règle=${maskSid(source.regulationSid)} « ${String(srcReg?.friendlyName || '').slice(0, 60)} » (${srcReg?.isoCountry || '?'} ${srcReg?.numberType || '?'} ${srcReg?.endUserType || '?'})`);
      const items = (await safe('éléments du dossier source', () => rc.bundles(source.sid).itemAssignments.list({ limit: 50 }), log)) || [];
      log(`${P} éléments : ${items.length} (${items.map((i) => maskSid(i.objectSid) + ':' + String(i.objectSid || '').slice(0, 2)).join(', ') || '-'})`);
      for (const it of items) {
        const sid = String(it.objectSid || '');
        if (sid.startsWith('IT')) {
          const eu = await safe(`client final ${maskSid(sid)}`, () => rc.endUsers(sid).fetch(), log);
          if (eu) {
            endUsers.push({ type: eu.type, attributes: eu.attributes || {} });
            log(`${P} client final ${maskSid(sid)} type=${eu.type} champs renseignés : ${describeAttributes(eu.attributes) || '-'}`);
          }
        } else if (sid.startsWith('RD')) {
          const d = await safe(`pièce ${maskSid(sid)}`, () => rc.supportingDocuments(sid).fetch(), log);
          if (d) {
            documents.push({ type: d.type, status: d.status, attributes: d.attributes || {} });
            const addrSids = [].concat(d.attributes?.address_sids || []).filter(Boolean);
            const addrs = [];
            for (const a of addrSids) {
              const ad = await safe(`adresse ${maskSid(a)}`, () => c.addresses(a).fetch(), log);
              if (ad) addrs.push(`${maskSid(a)} ${ad.isoCountry || '?'} ${String(ad.city || '?').slice(0, 40)}${a === String(process.env.TWILIO_GB_ADDRESS_SID || '') ? ' (= TWILIO_GB_ADDRESS_SID)' : ''}`);
            }
            log(`${P} pièce ${maskSid(sid)} type=${d.type} statut=${d.status} champs : ${filledFields(d.attributes).join('/') || '-'} adresse(s) : ${addrs.join(' ; ') || '-'}`);
          }
        } else {
          log(`${P} élément ${maskSid(sid)} (préfixe ${sid.slice(0, 2)}) non lu`);
        }
      }
    }
    for (const r of regs) {
      const req = r.requirements || {};
      for (const e of req.end_user || []) {
        const df = (e.detailed_fields || []).map((f) => `${f.machine_name}${f.constraint ? `{${JSON.stringify(f.constraint).slice(0, 80)}}` : ''}`).join(' ');
        log(`${P} règle ${maskSid(r.sid)} « ${String(r.friendlyName || '').slice(0, 60)} » client ${e.type}: ${fieldsOf(e).join('/')}${df ? ` | contraintes: ${df.slice(0, 700)}` : ''}`);
      }
      for (const g of req.supporting_document || []) {
        for (const d of (Array.isArray(g) ? g : [g])) {
          log(`${P} règle ${maskSid(r.sid)} pièce « ${d.name || d.type} » acceptées : ${(d.accepted_documents || []).map((x) => `${x.type}[${fieldsOf(x).join('/')}]`).join(' | ').slice(0, 700)}`);
        }
      }
      const cmp = compareToRegulation(r, { endUsers, documents });
      for (const e of cmp.endUser) log(`${P} COMPARAISON client ${e.type} (source ${e.sourceType || 'aucune'}) : disponibles=${e.available.join('/') || '-'} | MANQUANTS=${e.missing.join('/') || 'aucun'}`);
      for (const d of cmp.documents) log(`${P} COMPARAISON pièce « ${d.requirement} » : ${d.reusable ? `réutilisable (type ${d.reusable.type}, statut ${d.reusable.status || '?'}${d.reusable.missingFields.length ? `, champs manquants ${d.reusable.missingFields.join('/')}` : ''})` : 'AUCUNE pièce du dossier source n\'est d\'un type accepté'}`);
    }
    if (!regs.length) log(`${P} aucune règle GB mobile business lue`);
    // Dossier GB mobile RETENU pour l'achat d'un +447 et l'interrupteur Traveler (variable prioritaire, sinon dossier approuvé lu ici).
    const { resolveGbMobileBundle } = await import('./gbMobileBundle.js');
    const chosen = await resolveGbMobileBundle({ twilioClient: c, force: true });
    log(`${P} dossier GB mobile RETENU : ${chosen ? `${maskSid(chosen.bundleSid)}${chosen.friendlyName ? ` « ${String(chosen.friendlyName).slice(0, 60)} »` : ''} statut=${chosen.status || '?'} source=${chosen.source} adresse=${chosen.addressSid ? maskSid(chosen.addressSid) : 'aucune'}` : 'aucun (les +447 restent fermés à Traveler)'}`);
    if (searchTraveler) {
      const rows = await safe('recherche Traveler UK', () => searchTraveler('GB'), log);
      if (rows) log(`${P} recherche Traveler UK (catalogue, rien de réservé) : ${rows.filter((r) => r.phoneNumber.startsWith('+4420')).length} fixe(s) +44 20, ${rows.filter((r) => r.phoneNumber.startsWith('+447')).length} mobile(s) +447${rows.find((r) => r.phoneNumber.startsWith('+447')) ? ` (ex. ${rows.find((r) => r.phoneNumber.startsWith('+447')).phoneNumber}, sms=${rows.find((r) => r.phoneNumber.startsWith('+447')).sms})` : ''}`);
    }
    log(`${P} fin`);
  } catch (e) {
    log(`${P} échec : ${String(e?.message || e).slice(0, 200)}`);
  }
}
