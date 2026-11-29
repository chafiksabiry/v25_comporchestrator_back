import { maskSid } from './twilioCapabilitiesReport.js';

/**
 * Dossier Twilio « United Kingdom: Mobile - Business » (décision du fondateur du 29/11/2026 : dépôt au nom de NEW IRONBRIDGE LTD en
 * réutilisant le client final et la pièce d'adresse du dossier GB « local » approuvé, mêmes valeurs déclarées, `comments` vide).
 * Traitement PONCTUEL au démarrage, seulement avec GB_MOBILE_BUNDLE_SETUP=1 (recette), idempotent :
 *  1. un dossier GB mobile existe déjà (même nom, ou règle GB mobile) -> on le reprend s'il est en brouillon, sinon on journalise son
 *     statut et on s'arrête (jamais de doublon : le compte Twilio est partagé avec la production) ;
 *  2. sinon : création du dossier (email de contact = celui du dossier source) ;
 *  3. rattachement du client final et de la pièce du dossier source (non déjà rattachés) ;
 *  4. évaluation Twilio journalisée ; soumission (`pending-review`) SEULEMENT si elle est conforme (`compliant`).
 * Aucune valeur personnelle n'est journalisée ; SID masqués. N'écrit aucune variable d'environnement.
 */
export const GB_MOBILE_SETUP_PREFIX = '[twilio-gb-mobile-setup]';
export const GB_MOBILE_BUNDLE_NAME = 'HARX UK MOBILE NEW IRONBRIDGE';
const SUBMITTED = ['pending-review', 'in-review', 'twilio-approved', 'provisionally-approved'];

export const isGbMobileSetupEnabled = (env = process.env) => String(env?.GB_MOBILE_BUNDLE_SETUP || '').trim() === '1';

/** Points non conformes d'une évaluation Twilio (pour le journal, sans valeur). */
export function evaluationFailures(evaluation) {
  const out = [];
  for (const r of evaluation?.results || []) {
    if (r?.passed === true) continue;
    const fields = (r?.fields || []).filter((f) => f?.passed !== true).map((f) => `${f.object_field || f.field_type || '?'}${f.failure_reason ? ` (${String(f.failure_reason).slice(0, 120)})` : ''}`);
    out.push(`${r?.object_type || '?'} « ${String(r?.friendly_name || r?.requirement_friendly_name || '').slice(0, 60)} »${r?.failure_reason ? ` : ${String(r.failure_reason).slice(0, 160)}` : ''}${fields.length ? ` champs : ${fields.join(', ')}` : ''}`);
  }
  return out;
}

export async function setupGbMobileBundle({ twilioClient: c, sourceBundleSid = '', log = console.log } = {}) {
  const P = GB_MOBILE_SETUP_PREFIX;
  const rc = c.numbers.v2.regulatoryCompliance;
  try {
    const [regulation] = (await rc.regulations.list({ isoCountry: 'GB', numberType: 'mobile', endUserType: 'business', limit: 5 })) || [];
    if (!regulation?.sid) { log(`${P} règle GB mobile business introuvable : rien n'est créé`); return { status: 'no_regulation' }; }
    const bundles = (await rc.bundles.list({ limit: 200 })) || [];
    const existing = bundles.filter((b) => b.friendlyName === GB_MOBILE_BUNDLE_NAME || b.regulationSid === regulation.sid);
    if (existing.length > 1) {
      log(`${P} ${existing.length} dossiers GB mobile déjà présents (${existing.map((b) => `${maskSid(b.sid)}=${b.status}`).join(', ')}) : rien n'est fait`);
      return { status: 'several_existing' };
    }
    const source = bundles.find((b) => sourceBundleSid && b.sid === sourceBundleSid) || bundles.find((b) => /IRONBRIDGE/i.test(String(b.friendlyName || '')) && b.regulationSid !== regulation.sid);
    if (!source || source.status !== 'twilio-approved') { log(`${P} dossier source approuvé introuvable : rien n'est créé`); return { status: 'no_source' }; }

    let bundle = existing[0] || null;
    if (bundle && bundle.status !== 'draft') {
      log(`${P} dossier GB mobile déjà présent ${maskSid(bundle.sid)} « ${bundle.friendlyName} » statut=${bundle.status} : rien n'est fait`);
      return { status: 'exists', bundleSid: bundle.sid, bundleStatus: bundle.status };
    }
    if (!bundle) {
      const email = String((await rc.bundles(source.sid).fetch())?.email || source.email || '').trim();
      if (!email) { log(`${P} email du dossier source illisible : rien n'est créé`); return { status: 'no_email' }; }
      bundle = await rc.bundles.create({ friendlyName: GB_MOBILE_BUNDLE_NAME, email, regulationSid: regulation.sid });
      log(`${P} dossier créé ${maskSid(bundle.sid)} « ${GB_MOBILE_BUNDLE_NAME} » statut=${bundle.status} (règle ${maskSid(regulation.sid)}, email du dossier source)`);
    } else {
      log(`${P} reprise du brouillon ${maskSid(bundle.sid)} « ${bundle.friendlyName} »`);
    }

    const sourceItems = ((await rc.bundles(source.sid).itemAssignments.list({ limit: 50 })) || []).map((i) => i.objectSid).filter((s) => /^(IT|RD)/.test(String(s)));
    const already = new Set(((await rc.bundles(bundle.sid).itemAssignments.list({ limit: 50 })) || []).map((i) => i.objectSid));
    for (const sid of sourceItems) {
      if (already.has(sid)) continue;
      await rc.bundles(bundle.sid).itemAssignments.create({ objectSid: sid });
      log(`${P} élément rattaché ${maskSid(sid)} (${String(sid).slice(0, 2) === 'IT' ? 'client final' : 'pièce'} du dossier source)`);
    }

    const evaluation = await rc.bundles(bundle.sid).evaluations.create();
    const failures = evaluationFailures(evaluation);
    log(`${P} évaluation ${maskSid(evaluation?.sid)} : ${evaluation?.status}${failures.length ? ` ; points : ${failures.join(' | ')}` : ''}`);
    if (evaluation?.status !== 'compliant') {
      log(`${P} évaluation non conforme : dossier ${maskSid(bundle.sid)} laissé en brouillon, NON soumis`);
      return { status: 'noncompliant', bundleSid: bundle.sid, failures };
    }
    const updated = await rc.bundles(bundle.sid).update({ status: 'pending-review' });
    log(`${P} dossier ${maskSid(bundle.sid)} soumis à Twilio : statut=${updated?.status}`);
    return { status: SUBMITTED.includes(updated?.status) ? 'submitted' : 'submit_unexpected', bundleSid: bundle.sid, bundleStatus: updated?.status };
  } catch (e) {
    log(`${P} échec : ${e?.status || ''} ${e?.code || ''} ${String(e?.message || e).slice(0, 200)}`);
    return { status: 'error', message: String(e?.message || e) };
  }
}
