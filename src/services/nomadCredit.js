import { callcenterTierFromMetadata } from './callcenterTier.js';

/**
 * Crédit d'appels NOMAD (décisions du fondateur du 10/12/2026, maquettes de la carte et de la fenêtre « Recharger » validées) :
 *  - le solde reste tenu en minutes : 1 minute = 0,11 dans la devise de l'abonnement (€, £, $ ou $ CA), affiché en argent par le portail ;
 *  - appels passés, et appels reçus au-delà des 15 minutes incluses chaque mois : 1 minute entamée = 1 minute du crédit ;
 *  - SMS (« coût SMS = coût minute ») : chaque partie envoyée ou reçue = 1 minute du crédit ; un SMS reçu n'est jamais refusé (NOMAD est
 *    « sans SMS » depuis le 16/12/2026 : SMS réservés à EXPAT et NOMAD Traveler, voir smsAllowedForTier) ;
 *  - recharges par montant : 10, 25 ou 50, ou tout montant par tranche de 5 (même chiffre dans les quatre devises).
 */
export const NOMAD_CREDIT_TIER = 'nomad_solo';
export const MINUTE_RATE_CENTS = 11;
export const CREDIT_PACKS_CENTS = Object.freeze([1000, 2500, 5000]);
export const CREDIT_STEP_CENTS = 500;
export const MAX_CREDIT_PURCHASE_CENTS = 100000;
/**
 * NOMAD Traveler (10/12/2026) : 10 minutes incluses, puis crédit rechargeable à 0,19 la minute (grille NOMAD × 1,7 : le coefficient
 * international s'applique de la même façon sur ces minutes).
 */
export const TRAVELER_CREDIT_TIER = 'nomad_traveler';
export const TRAVELER_MINUTE_RATE_CENTS = 19;
/**
 * EXPAT (décision du fondateur du 16/12/2026) : identique à NOMAD (15 minutes REÇUES incluses par mois, crédit d'appels), sauf la minute
 * du crédit à 0,15 (au lieu de 0,11) et les SMS : envoyés ET reçus, chaque partie = 1 minute EXPAT (0,15) du crédit.
 * International : la grille NOMAD (nomadInternational.js) est un barème fixe (coût Twilio × 1,3 arrondi au palier), indépendant de la
 * base 0,11 ; EXPAT garde ce barème avec un plancher de 0,15 (les destinations à 0,11 passent à 0,15, les autres gardent leur prix).
 * Un appel à P centimes la minute débite max(P, 15) / 15 minutes EXPAT par minute entamée (voir intlBaseCentsForTier).
 */
export const EXPAT_CREDIT_TIER = 'nomad_expat';
export const EXPAT_MINUTE_RATE_CENTS = 15;
export const minuteRateForTier = (tier) => (tier === TRAVELER_CREDIT_TIER ? TRAVELER_MINUTE_RATE_CENTS : tier === EXPAT_CREDIT_TIER ? EXPAT_MINUTE_RATE_CENTS : MINUTE_RATE_CENTS);
/**
 * Base (centimes) qui convertit un prix de la grille internationale en minutes du crédit : 0,15 pour EXPAT (plancher 0,15) ; 0,11 pour
 * NOMAD et NOMAD Traveler (Traveler : grille × 1,7 obtenue par sa minute à 0,19, inchangé).
 */
export const intlBaseCentsForTier = (tier) => (tier === EXPAT_CREDIT_TIER ? EXPAT_MINUTE_RATE_CENTS : MINUTE_RATE_CENTS);
/** NOMAD (`nomad_solo`) est « sans SMS » depuis le 16/12/2026 : ni envoi, ni réception. EXPAT et Traveler gardent les SMS. */
export const smsAllowedForTier = (tier) => tier !== NOMAD_CREDIT_TIER;

/** Minutes créditées pour un achat de `cents` (multiple positif de 5, au plus 1 000) au prix `rate` la minute ; sinon null (refusé). */
export function creditPurchaseMinutes(cents, rate = MINUTE_RATE_CENTS) {
  const c = Number(cents);
  if (!Number.isInteger(c) || c <= 0 || c > MAX_CREDIT_PURCHASE_CENTS || c % CREDIT_STEP_CENTS !== 0) return null;
  return Math.round((c / rate) * 10000) / 10000;
}

/** Montant (centimes) d'un solde en minutes. */
export const creditCentsOf = (minutes, rate = MINUTE_RATE_CENTS) => Math.max(0, Math.round((Number(minutes) || 0) * rate));

const metadataOf = (m) => (m instanceof Map ? Object.fromEntries(m.entries()) : m && typeof m === 'object' ? m : {});

/** Palier dont les minutes incluses ne couvrent QUE les appels reçus (versées à part, remises à 15 à chaque période). */
export const isInboundOnlyIncludedTier = (tier) => tier === NOMAD_CREDIT_TIER || tier === EXPAT_CREDIT_TIER;
export const tierOfPlan = (plan) => callcenterTierFromMetadata(metadataOf(plan?.metadata));

/** Palier au crédit d'appels de la société (EXPAT, NOMAD ou NOMAD Traveler actif ou en essai), sinon null. Lecture impossible : null. */
export async function creditTierOfCompany(companyId, deps = {}) {
  if (!companyId) return null;
  try {
    const find = deps.findSubscriptions || (async (id) => {
      const { default: mongoose } = await import('mongoose');
      // Base non connectée (tests, démarrage) : jamais d'attente, comportement précédent.
      if (mongoose.connection.readyState !== 1) return [];
      const { Subscription } = await import('../models/Subscription.js');
      return Subscription.find({ companyId: String(id), status: { $in: ['active', 'trialing'] } }).populate('planId');
    });
    const tiers = ((await find(companyId)) || []).map((s) => tierOfPlan(s?.planId));
    return [EXPAT_CREDIT_TIER, NOMAD_CREDIT_TIER, TRAVELER_CREDIT_TIER].find((t) => tiers.includes(t)) || null;
  } catch {
    return null;
  }
}

/** Société au crédit d'appels (NOMAD, ou NOMAD Traveler depuis le 10/12/2026) ? Lecture impossible : false (comportement précédent). */
export async function isNomadCreditCompany(companyId, deps = {}) {
  return (await creditTierOfCompany(companyId, deps)) !== null;
}

/** Prix de la minute du crédit de la société (0,11 NOMAD, 0,15 EXPAT, 0,19 Traveler). */
export const creditRateOfCompany = async (companyId, deps = {}) => minuteRateForTier(await creditTierOfCompany(companyId, deps));

/** Appel reçu ? (direction Twilio « inbound », ou chemin de l'échéance « inbound »). */
export const isInboundCall = (c) => /^inbound/i.test(String(c?.direction || c?.path || ''));

/**
 * Minutes incluses du mois : NOMAD et Traveler, appels REÇUS seulement ; EXPAT (fondateur, 16/12/2026), 60 minutes d'appels ÉMIS et reçus.
 * Un appel émis vers une destination à plusieurs crédits la minute (international hors grille de base) reste payé sur le crédit.
 */
export const includedCoversCall = (tier, call, factor = 1) => isInboundCall(call) || (tier === EXPAT_CREDIT_TIER && Number(factor) === 1);
