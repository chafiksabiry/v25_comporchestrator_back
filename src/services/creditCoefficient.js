import { classifyZone } from './callZone.js';
import { countryPrefixOf, toStrictE164 } from './outboundDestinations.js';
import { internationalInsufficientText } from './browserOutbound.js';
import { NOMAD_MINUTE_CENTS, nomadFactorFor, nomadRate } from './nomadInternational.js';
import { intlBaseCentsForTier } from './nomadCredit.js';

/**
 * NOMAD (crédit d'appels, 10/12/2026) : un appel SORTANT vers un autre pays débite, par minute entamée, prix de la grille / 0,11 minutes du
 * crédit (nomadInternational.js) ; EXPAT (16/12/2026) : max(prix de la grille, 0,15) / 0,15 minutes EXPAT. Entrant ou même pays : 1. Prioritaire sur le coefficient du forfait (toujours 1 depuis le 26/11/2026).
 */
// Rend le palier au crédit (texte, vrai) ou null : EXPAT (16/12/2026) convertit la grille avec une base de 0,15 au lieu de 0,11.
const defaultIsCredit = async (companyId) => (await import('./nomadCredit.js')).creditTierOfCompany(companyId);
/** Base de conversion de la grille selon la réponse de `isCredit` (palier texte ; `true` seul, ou palier inconnu : 0,11). */
const intlBaseOf = (credit) => intlBaseCentsForTier(typeof credit === 'string' ? credit : null);
export function nomadCallDetail(call, home, base = NOMAD_MINUTE_CENTS) {
  if (!isExplicitOutbound(call)) return { factor: 1, zone: 'domestic' };
  const to = toStrictE164(call?.to);
  if (!to) return { factor: 1, zone: null };
  const r = nomadRate(toStrictE164(call?.from) || home, to);
  return { factor: r.international && r.cents !== null ? nomadFactorFor(r.cents, base) : 1, zone: r.international ? 'international' : 'domestic' };
}

/**
 * DÉCOMPTE 1:1 (décision du fondateur du 26/11/2026) : 1 minute d'appel entamée = 1 minute du solde, appels passés ET reçus. Les appels
 * internationaux n'existent plus (appels sortants limités au même indicatif pays que la ligne, outboundPolicy.js) : le coefficient
 * international est SUPPRIMÉ. Il vaut toujours 1 : ni la métadonnée Stripe `international_minute_credits`, ni la variable
 * `INTERNATIONAL_MINUTE_CREDITS` ne sont plus lues (une valeur restée en configuration est ignorée).
 *
 * Les fonctions ci-dessous gardent leur forme (un seul point de résolution, utilisé par le débit, le webhook, le rappel, le transfert et la
 * Facturation) pour ne pas toucher aux chemins d'appel : avec un coefficient de 1, chaque appel débite ses minutes entamées, rien de plus,
 * et aucune trace de décision n'est écrite (`recordCallDecision` n'est appelé que pour un coefficient > 1).
 */
/** Anciennes clés (ignorées depuis le 26/11/2026) : gardées pour les journaux et les tests qui vérifient qu'elles sont sans effet. */
export const COEFFICIENT_METADATA_KEY = 'international_minute_credits';
export const COEFFICIENT_ENV = 'INTERNATIONAL_MINUTE_CREDITS';
export const COEFFICIENT_MIN = 1;
export const COEFFICIENT_MAX = 100;

/** Entier entre 1 et 100 (nombre ou texte), sinon null. */
export function parseCoefficient(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return n >= COEFFICIENT_MIN && n <= COEFFICIENT_MAX ? n : null;
}

/**
 * Coefficient d'un forfait : toujours 1 (décompte 1:1, décision du 26/11/2026). Métadonnée et variable d'environnement ignorées.
 * @returns {{coefficient: 1, source: 'fixed', invalid: false}}
 */
export function resolveInternationalCoefficient() {
  return { coefficient: 1, source: 'fixed', invalid: false };
}

/** Sortant EXPLICITE seulement (outbound, outbound-api, outbound-dial…). Tout le reste (absent, incoming, inbound, transfert) : entrant. */
export const isExplicitOutbound = (call) => /^outbound/i.test(String(call?.direction || '').trim());

/**
 * Un SEUL point de résolution du coefficient (débit, webhook, pré-contrôle, rappel, transfert, lecture Facturation) : celui du forfait
 * (`limits.internationalCoefficient`, déjà résolu métadonnée → environnement → 1) ; sans forfait lisible (`limits` null) : environnement,
 * sinon 1.
 * @returns {{coefficient: number, source: string}}
 */
export function coefficientOf(limits) {
  if (typeof limits?.internationalCoefficient === 'number') return { coefficient: limits.internationalCoefficient, source: limits.internationalCoefficientSource || 'plan' };
  const { coefficient, source } = resolveInternationalCoefficient({});
  return { coefficient, source };
}

/**
 * Crédits débités par minute pour cet appel : 1, ou le coefficient pour un appel SORTANT de zone internationale. Entrant : 1.
 * Zone : depuis la ligne réellement utilisée (`call.from`) si c'est un numéro lisible, sinon depuis `companyCountry` (première ligne de
 * l'entreprise). Ne lit rien d'autre.
 */
export function callCreditDetail(call, { coefficient = 1, companyCountry = '', companyLines = null } = {}) {
  if (!(coefficient > 1)) return { factor: 1, zone: null };
  if (!isExplicitOutbound(call)) return { factor: 1, zone: 'domestic' };
  const dest = toStrictE164(call?.to);
  if (!dest) return { factor: 1, zone: null };
  // Destination = une ligne de l'entreprise : appel interne, 1.
  if (companyLines && companyLines.has(dest)) return { factor: 1, zone: 'domestic' };
  const line = toStrictE164(call?.from);
  const home = line || companyCountry;
  const { zone } = classifyZone({ to: call.to, companyCountry: home });
  if (zone === 'unknown') return { factor: 1, zone: null, unknownHome: true };
  return { factor: zone === 'international' ? coefficient : 1, zone };
}

export function callCreditFactor(call, options = {}) {
  const d = callCreditDetail(call, options);
  if (d.unknownHome) console.warn("[credits] pays de l'entreprise inconnu (aucune ligne lisible) : 1 crédit par minute (comportement historique)");
  return d.factor;
}

/** Crédits d'un appel : minute entamée arrondie à la minute supérieure, puis multipliée. */
export const callCredits = (call, options) => Math.ceil(Number(call?.duration || 0) / 60) * callCreditFactor(call, options);

/** Numéro de la première ligne lisible de l'entreprise (permet de distinguer les territoires d'un même indicatif) ; '' si inconnu. */
export async function companyHomeOf(companyId, options) {
  const { resolveCompanyHome } = await import('./outboundPolicy.js');
  return resolveCompanyHome(companyId, options);
}

/** Numéros E.164 des lignes de l'entreprise (pour reconnaître un appel interne). Illisible : ensemble vide (comportement d'avant). */
export async function companyLinesOf(companyId) {
  try {
    const { PhoneNumber } = await import('../models/PhoneNumber.js');
    const rows = await PhoneNumber.find({ companyId }).select('phoneNumber').lean();
    return new Set((rows || []).map((r) => toStrictE164(r.phoneNumber)).filter(Boolean));
  } catch {
    return new Set();
  }
}

/** Durée pendant laquelle le forfait lu d'une société est réutilisé (une lecture au plus par société) : limite l'accès supplémentaire. */
export const COEFFICIENT_CACHE_MS = 30 * 1000;
/** Nombre maximal de sociétés gardées en mémoire (la plus ancienne est évincée). */
export const COEFFICIENT_CACHE_MAX = 500;
const limitsCache = new Map();
const inflight = new Map();
export const clearCoefficientCache = () => { limitsCache.clear(); inflight.clear(); };

/**
 * Forfait de la société (loadCompanyPlanLimits), réutilisé brièvement. Jamais mis en cache : une erreur ni une absence de forfait (null) :
 * la lecture suivante réessaie. Lectures simultanées d'une même société : une seule requête partagée. Mémoire bornée.
 */
export async function cachedPlanLimits(companyId, { load, now = () => Date.now() } = {}) {
  const key = String(companyId);
  const hit = limitsCache.get(key);
  if (hit && now() - hit.at < COEFFICIENT_CACHE_MS && now() >= hit.at) return hit.limits;
  if (inflight.has(key)) return inflight.get(key);
  const loader = load || (async (id) => (await import('./planLimits.js')).loadCompanyPlanLimits(id));
  const pending = (async () => {
    try {
      const limits = await loader(companyId);
      if (limits !== null && limits !== undefined) {
        limitsCache.delete(key);
        limitsCache.set(key, { at: now(), limits });
        while (limitsCache.size > COEFFICIENT_CACHE_MAX) limitsCache.delete(limitsCache.keys().next().value);
      }
      return limits;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, pending);
  return pending;
}

const defaultLoadLimits = (companyId) => cachedPlanLimits(companyId);

/** Décisions du webhook pour ces sids : Map sid -> { factor, zone }. Illisible : Map vide (reclassement, comme avant). */
export async function loadCallDecisions(sids) {
  const list = [...new Set((sids || []).map(String).filter(Boolean))];
  if (!list.length) return new Map();
  try {
    const { default: CallCreditDecision } = await import('../models/CallCreditDecision.js');
    const rows = await CallCreditDecision.find({ sid: { $in: list } }).select('sid factor zone').lean();
    return new Map((rows || []).map((r) => [String(r.sid), { factor: Number(r.factor) >= 1 ? Number(r.factor) : 1, zone: r.zone === 'international' || r.zone === 'domestic' ? r.zone : null }]));
  } catch (error) {
    console.warn('[credits] traces de décision illisibles, reclassement des appels :', error?.message || error);
    return new Map();
  }
}

/** Enregistre la décision du webhook (le premier enregistrement fait foi). Ne bloque ni ne fait échouer jamais l'appel. */
export async function recordCallDecision({ sid, companyId, factor, zone = '', line = '' }) {
  const key = String(sid || '').trim();
  if (!key || !companyId || !(factor >= 1)) return false;
  try {
    const { default: CallCreditDecision } = await import('../models/CallCreditDecision.js');
    await CallCreditDecision.updateOne({ sid: key }, { $setOnInsert: { sid: key, companyId: String(companyId), factor, zone, line } }, { upsert: true });
    return true;
  } catch (error) {
    console.warn("[credits] décision non enregistrée (le débit reclassera l'appel) :", error?.message || error);
    return false;
  }
}

/**
 * Prépare le débit d'un lot d'appels : { factorOf(appel) }. Trace du webhook d'abord (même zone et même facteur que le plafond), sinon
 * reclassement. Coefficient 1 (cas par défaut) : facteur 1 sans lire ni lignes ni traces. Forfait ou lignes illisibles : facteur 1, comme
 * avant (jamais de report ni d'interruption : le débit normal n'est jamais sauté).
 */
export async function planCreditCharging({ companyId, calls = [], loadLimits = defaultLoadLimits, country = companyHomeOf, lines = companyLinesOf, decisions = loadCallDecisions, isCredit = defaultIsCredit }) {
  try {
    const credit = await isCredit(companyId);
    if (credit) {
      const [home, recorded] = await Promise.all([country(companyId), decisions(calls.map((c) => c?.sid || c?._id))]);
      return {
        factorOf: (call) => {
          const traced = recorded.get(String(call?.sid || call?._id || ''));
          return traced !== undefined ? traced.factor : nomadCallDetail(call, home, intlBaseOf(credit)).factor;
        },
        coefficient: 1,
      };
    }
  } catch (error) {
    console.warn('[credits] crédit NOMAD illisible, 1 minute par minute :', error?.message || error);
    return { factorOf: () => 1, coefficient: 1 };
  }
  let limits = null;
  try {
    limits = await loadLimits(companyId);
  } catch (error) {
    console.warn('[credits] forfait illisible, 1 crédit par minute (comportement d\'avant) :', error?.message || error);
    return { factorOf: () => 1, coefficient: 1 };
  }
  const { coefficient } = coefficientOf(limits);
  if (!(coefficient > 1)) return { factorOf: () => 1, coefficient: 1 };
  let home = '';
  let companyLines = new Set();
  try {
    home = await country(companyId);
    companyLines = await lines(companyId);
  } catch (error) {
    console.warn('[credits] lignes illisibles, 1 crédit par minute (comportement d\'avant) :', error?.message || error);
    return { factorOf: () => 1, coefficient };
  }
  const recorded = await decisions(calls.map((c) => c?.sid || c?._id));
  return {
    factorOf: (call) => {
      const traced = recorded.get(String(call?.sid || call?._id || ''));
      return traced !== undefined ? traced.factor : callCreditFactor(call, { coefficient, companyCountry: home, companyLines });
    },
    coefficient,
  };
}

/** Crédits par minute d'un appel déjà enregistré (charge-call) : 1 si le forfait ou les lignes sont illisibles (comme avant). */
export async function creditFactorForCall({ companyId, call, loadLimits = defaultLoadLimits, country = companyHomeOf }) {
  const plan = await planCreditCharging({ companyId, calls: [call], loadLimits, country });
  return plan.factorOf(call);
}

/**
 * Décision pour un appel sortant à venir vers `to` (webhook, rappel, transfert, pré-contrôle) : { factor, zone, line }. `limits` : forfait
 * déjà chargé (peut être null). `lineNumber` : ligne RÉELLEMENT utilisée (sinon première ligne de l'entreprise). Ne bloque jamais sur une
 * lecture impossible : facteur 1 (le débit relira la trace ou reclassera).
 */
export async function outboundCreditDecision({ companyId, limits, to, lineNumber = '', country = companyHomeOf, lines = companyLinesOf, isCredit = defaultIsCredit }) {
  try {
    const credit = await isCredit(companyId);
    if (credit) {
      const line = toStrictE164(lineNumber);
      const d = nomadCallDetail({ direction: 'outbound', to, from: line }, line || (await country(companyId)), intlBaseOf(credit));
      // coefficient > 1 : la décision est tracée (le débit la relit) ; 1 : rien à tracer.
      return { factor: d.factor, zone: d.zone || '', line: line || '', coefficient: d.factor, callCredit: true };
    }
  } catch (error) {
    console.warn('[credits] crédit NOMAD illisible, 1 minute par minute :', error?.message || error);
  }
  const { coefficient } = coefficientOf(limits);
  if (!(coefficient > 1)) return { factor: 1, zone: '', line: toStrictE164(lineNumber) || '', coefficient };
  try {
    const line = toStrictE164(lineNumber);
    const home = line || (await country(companyId));
    const companyLines = await lines(companyId);
    const call = { direction: 'outbound', to };
    const factor = callCreditFactor(call, { coefficient, companyCountry: home, companyLines });
    const zone = classifyZone({ to, companyCountry: home }).zone;
    return { factor, zone, line: line || '', coefficient };
  } catch (error) {
    console.warn('[credits] lignes illisibles, 1 crédit par minute :', error?.message || error);
    return { factor: 1, zone: '', line: '', coefficient };
  }
}

/** Crédits par minute d'un appel sortant à venir (nombre seul) : voir outboundCreditDecision. */
export async function outboundCreditFactor(options) {
  return (await outboundCreditDecision(options)).factor;
}

/** Messages du refus « solde insuffisant pour un appel international : 1 minute = N crédits » : un seul texte par langue, tous canaux. */
export function insufficientInternationalMessages(credits, callCredit = null) {
  return {
    message: internationalInsufficientText('en', credits, callCredit),
    messageFr: internationalInsufficientText('fr', credits, callCredit),
    messageEs: internationalInsufficientText('es', credits, callCredit),
  };
}

/** Vue en lecture seule pour l'écran Facturation : crédits restants, coefficient appliqué, minutes internationales équivalentes. */
export function buildCreditsOverview({ minutes, planMinutesIncluded = 0, coefficient, companyCountry = '' }) {
  const credits = typeof minutes === 'number' ? minutes : 0;
  const n = coefficient?.coefficient > 0 ? coefficient.coefficient : 1;
  const zone = classifyZone({ to: '', companyCountry });
  return {
    credits,
    includedMinutes: planMinutesIncluded,
    internationalCreditsPerMinute: n,
    coefficientSource: coefficient?.source || 'default',
    internationalMinutesEquivalent: Math.max(0, Math.floor(Math.floor(credits) / n)),
    zone: { companyCountry: countryPrefixOf(companyCountry) || '', euZone: zone.euZone },
  };
}

/**
 * Débits RÉELS appliqués aux appels d'une société, pour le journal de consommation : { [sid]: { coefficient, zone } }, avec la MÊME règle que le débit
 * (trace du webhook d'abord, sinon reclassement). Coefficient 1 (cas par défaut) : objet vide (quantité historique, aucune lecture en plus). Forfait ou
 * lignes illisibles : objet vide (le journal montre la quantité historique, comme le débit l'a appliquée à défaut de mieux).
 */
export async function debitsForCalls({ companyId, calls = [], loadLimits = defaultLoadLimits, country = companyHomeOf, lines = companyLinesOf, decisions = loadCallDecisions, isCredit = defaultIsCredit }) {
  const out = {};
  try {
    const credit = await isCredit(companyId);
    if (credit) {
      const [home, recorded] = await Promise.all([country(companyId), decisions(calls.map((c) => c?.sid || c?._id))]);
      for (const call of calls) {
        const key = String(call?.sid || call?._id || '');
        if (!key) continue;
        const traced = recorded.get(key);
        const d = traced !== undefined ? { factor: traced.factor, zone: traced.zone } : nomadCallDetail(call, home, intlBaseOf(credit));
        if (d.zone === 'international') out[key] = { coefficient: d.factor, zone: d.zone };
      }
      return out;
    }
    const { coefficient } = coefficientOf(await loadLimits(companyId));
    if (!(coefficient > 1)) return out;
    const [home, companyLines, recorded] = await Promise.all([country(companyId), lines(companyId), decisions(calls.map((c) => c?.sid || c?._id))]);
    for (const call of calls) {
      const key = String(call?.sid || call?._id || '');
      if (!key) continue;
      const traced = recorded.get(key);
      const d = traced !== undefined ? { factor: traced.factor, zone: traced.zone } : callCreditDetail(call, { coefficient, companyCountry: home, companyLines });
      if (d.zone === 'domestic' || d.zone === 'international') out[key] = { coefficient: d.factor, zone: d.zone };
    }
  } catch (error) {
    console.warn('[credits] débits du journal illisibles, quantité historique :', error?.message || error);
    return {};
  }
  return out;
}
