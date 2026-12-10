import { callcenterTierFromMetadata } from './callcenterTier.js';

/**
 * Crédit d'appels NOMAD (décisions du fondateur du 10/12/2026, maquettes de la carte et de la fenêtre « Recharger » validées) :
 *  - le solde reste tenu en minutes : 1 minute = 0,11 dans la devise de l'abonnement (€, £, $ ou $ CA), affiché en argent par le portail ;
 *  - appels passés, et appels reçus au-delà des 15 minutes incluses chaque mois : 1 minute entamée = 1 minute du crédit ;
 *  - SMS (« coût SMS = coût minute ») : chaque partie envoyée ou reçue = 1 minute du crédit ; un SMS reçu n'est jamais refusé ;
 *  - recharges par montant : 10, 25 ou 50, ou tout montant par tranche de 5 (même chiffre dans les quatre devises).
 */
export const NOMAD_CREDIT_TIER = 'nomad_solo';
export const MINUTE_RATE_CENTS = 11;
export const CREDIT_PACKS_CENTS = Object.freeze([1000, 2500, 5000]);
export const CREDIT_STEP_CENTS = 500;
export const MAX_CREDIT_PURCHASE_CENTS = 100000;

/** Minutes créditées pour un achat de `cents` (multiple positif de 5, au plus 1 000) ; sinon null (refusé). */
export function creditPurchaseMinutes(cents) {
  const c = Number(cents);
  if (!Number.isInteger(c) || c <= 0 || c > MAX_CREDIT_PURCHASE_CENTS || c % CREDIT_STEP_CENTS !== 0) return null;
  return Math.round((c / MINUTE_RATE_CENTS) * 10000) / 10000;
}

/** Montant (centimes) d'un solde en minutes. */
export const creditCentsOf = (minutes) => Math.max(0, Math.round((Number(minutes) || 0) * MINUTE_RATE_CENTS));

const metadataOf = (m) => (m instanceof Map ? Object.fromEntries(m.entries()) : m && typeof m === 'object' ? m : {});

/** Palier dont les minutes incluses ne couvrent QUE les appels reçus (versées à part, remises à 15 à chaque période). */
export const isInboundOnlyIncludedTier = (tier) => tier === NOMAD_CREDIT_TIER;
export const tierOfPlan = (plan) => callcenterTierFromMetadata(metadataOf(plan?.metadata));

/** Société au crédit d'appels (abonnement NOMAD actif ou en essai) ? Lecture impossible : false (comportement précédent). */
export async function isNomadCreditCompany(companyId, deps = {}) {
  if (!companyId) return false;
  try {
    const find = deps.findSubscriptions || (async (id) => {
      const { default: mongoose } = await import('mongoose');
      // Base non connectée (tests, démarrage) : jamais d'attente, comportement précédent.
      if (mongoose.connection.readyState !== 1) return [];
      const { Subscription } = await import('../models/Subscription.js');
      return Subscription.find({ companyId: String(id), status: { $in: ['active', 'trialing'] } }).populate('planId');
    });
    const subs = await find(companyId);
    return (subs || []).some((s) => tierOfPlan(s?.planId) === NOMAD_CREDIT_TIER);
  } catch {
    return false;
  }
}

/** Appel reçu ? (direction Twilio « inbound », ou chemin de l'échéance « inbound »). */
export const isInboundCall = (c) => /^inbound/i.test(String(c?.direction || c?.path || ''));
