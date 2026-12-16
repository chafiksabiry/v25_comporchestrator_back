/**
 * Paliers Call Centre : valeur de la métadonnée Stripe `callcenter_tier` du produit.
 * Identifiants du front (src/domain/plans.ts) : nomad_solo, nomad_expat, accueil, full_scope, multi_clients.
 * Anciennes valeurs encore lues : essentiel, equipe, multi_pays.
 */
export const CALLCENTER_TIERS = ['nomad_solo', 'nomad_expat', 'nomad_traveler', 'accueil', 'full_scope', 'multi_clients'];

export const CALLCENTER_TIER_ALIASES = {
  essentiel: 'nomad_solo',
  expat: 'nomad_expat',
  equipe: 'full_scope',
  multi_pays: 'multi_clients',
};

/**
 * Lignes locales actives incluses quand le produit Stripe ne fixe pas de limite.
 * Seul nomad_solo (ex-essentiel) était plafonné avant ; les autres paliers ne sont pas plafonnés
 * tant que le dirigeant ne renseigne pas `activeLocalNumbers` sur le produit Stripe.
 */
export const CALLCENTER_TIER_LINES = { nomad_solo: 1, nomad_expat: 1, nomad_traveler: 1 };

/**
 * Offres NOMAD par abonnement mensuel Stripe (décision du fondateur du 16/12/2026) : NOMAD (`nomad_solo`, sans SMS) et EXPAT
 * (`nomad_expat`, identique à NOMAD sauf la minute du crédit à 0,15, les SMS envoyés et reçus, et le prix mensuel × 1,5).
 * Partout où NOMAD est reconnu comme abonnement (parcours de souscription, numéro, cycle de vie, mois offert…), EXPAT l'est aussi.
 */
export const NOMAD_SUBSCRIPTION_TIERS = Object.freeze(['nomad_solo', 'nomad_expat']);
export const isNomadSubscriptionTier = (tier) => NOMAD_SUBSCRIPTION_TIERS.includes(tier);

/** Offres NOMAD (une seule personne) : NOMAD et EXPAT (abonnements) et NOMAD Traveler (paiement unique). */
export const NOMAD_TIERS = Object.freeze([...NOMAD_SUBSCRIPTION_TIERS, 'nomad_traveler']);
export const isNomadTier = (tier) => NOMAD_TIERS.includes(tier);

/**
 * Minutes incluses imposées par palier (décisions du fondateur du 26/11/2026) : NOMAD 120 par mois (au lieu de 30), NOMAD Traveler 30.
 * Règle de gestion : prioritaire sur la métadonnée Stripe « COMMUNICATION MINUTES Included » (voir stripeService.extractStripeProductLimits).
 */
export const INCLUDED_MINUTES_BY_TIER = Object.freeze({ nomad_solo: 15, nomad_expat: 15, nomad_traveler: 10 });

/** Palier canonique ou null (valeur absente ou inconnue). Insensible à la casse, aux espaces, aux tirets et espaces internes. */
export function normalizeCallcenterTier(value) {
  const key = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (!key) return null;
  if (CALLCENTER_TIERS.includes(key)) return key;
  return CALLCENTER_TIER_ALIASES[key] ?? null;
}

/** Palier lu dans un objet de métadonnées (clé `callcenter_tier`, casse/espaces tolérés). */
export function callcenterTierFromMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') return null;
  const entries = metadata instanceof Map ? [...metadata.entries()] : Object.entries(metadata);
  const entry = entries.find(([k]) => String(k).trim().toLowerCase() === 'callcenter_tier');
  return entry ? normalizeCallcenterTier(entry[1]) : null;
}

/**
 * Paliers qui incluent le groupe de fonctions H « Intégrations » (CRM, API, webhooks) : miroir de `groups` dans
 * src/domain/plans.ts du front (Full Scope et Multi-clients).
 */
export const CALLCENTER_TIERS_WITH_INTEGRATIONS = ['full_scope', 'multi_clients'];

/** Métadonnées d'un produit Call Centre : `harx_product=callcenter`, clé et valeur lues sans tenir compte de la casse ni des espaces. */
export function isCallcenterMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') return false;
  const entries = metadata instanceof Map ? [...metadata.entries()] : Object.entries(metadata);
  const entry = entries.find(([k]) => String(k).trim().toLowerCase() === 'harx_product');
  return String(entry?.[1] ?? '').trim().toLowerCase() === 'callcenter';
}
