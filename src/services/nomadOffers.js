import { EU_COUNTRY_CODES } from './euCountries.js';
import { gbMobileBundleCached } from './gbMobileBundle.js';
import { INCLUDED_MINUTES_BY_TIER } from './callcenterTier.js';
import { callingInfoOf, isPremiumRate, toStrictE164 } from './outboundDestinations.js';

/**
 * Offres NOMAD (décisions du fondateur du 26/11/2026, maquette validée PR portail #654). Règles de gestion en un seul endroit :
 *  - NOMAD (abonnement mensuel) : 15 minutes incluses par mois pour les appels REÇUS seulement (10/12/2026, au lieu de 120 pour tous
 *    les appels), 20 000 jetons IA inchangés ; crédit d'appels à 0,11 la minute : voir nomadCredit.js.
 *  - NOMAD Traveler : 9,99 (même chiffre en €, $, £), paiement UNIQUE, 30 minutes incluses, 21 jours depuis l'activation puis
 *    résiliation automatique (ligne arrêtée, numéro rendu au fournisseur, minutes restantes perdues). Numéro des États-Unis, du Canada
 *    (numéros locaux), du Royaume-Uni (numéros fixes de Londres +44 20 ; mobiles +447 seulement si le dossier « mobile » est
 *    configuré, jamais +4470) ou de France (numéros géographiques).
 *  - Recharges de minutes : 30 minutes pour 5 (même chiffre en €, $, £, devise de l'abonnement du client) ; choix 60 / 150 / 300 min,
 *    ou toute quantité par tranche de 30 min. Aucun prix à la minute affiché.
 *  - Décompte : 1 minute d'appel entamée = 1 minute, appels passés et reçus (plus de coefficient international).
 */

export const NOMAD_TIER = 'nomad_solo';
/**
 * EXPAT (décision du fondateur du 16/12/2026) : identique à NOMAD (abonnement mensuel Stripe, produit `harx_product=callcenter` et
 * `callcenter_tier=nomad_expat`, 1 ligne, 15 minutes REÇUES incluses par mois, 20 000 jetons IA, mêmes pays de numéro, même cycle de vie
 * du numéro, mêmes exclusions du mois offert) SAUF : minute du crédit d'appels à 0,15 (nomadCredit.js), SMS envoyés et reçus (1 partie
 * = 1 minute EXPAT), et prix mensuel = 1,5 × NOMAD arrondi à x,99 (13,99 € / 11,99 $ / 14,99 £ / 14,99 $ CA). Le prix est lu dans
 * Stripe comme pour NOMAD (métadonnées du produit) : aucun identifiant de prix n'est écrit dans le code. NOMAD devient « sans SMS ».
 */
export const EXPAT_TIER = 'nomad_expat';
export const TRAVELER_TIER = 'nomad_traveler';

/** Minutes incluses par palier (prioritaires sur les métadonnées Stripe : règle de gestion, pas un réglage). */
export { INCLUDED_MINUTES_BY_TIER };
export const NOMAD_INCLUDED_MINUTES = INCLUDED_MINUTES_BY_TIER[NOMAD_TIER];
export const EXPAT_INCLUDED_MINUTES = INCLUDED_MINUTES_BY_TIER[EXPAT_TIER];
export const TRAVELER_INCLUDED_MINUTES = INCLUDED_MINUTES_BY_TIER[TRAVELER_TIER];
/**
 * Jetons IA inclus dans NOMAD Traveler (décision du fondateur du 27/11/2026) : 20 000, comme le mois NOMAD, accordés UNE fois par achat
 * (répondeur : proposition IA, écoute de la voix, activation ; retranscription des messages). Perdus à la fin des 21 jours, comme les
 * minutes. Jamais affichés sur la carte d'offre (cartes courtes) ; aucun achat de jetons pour Traveler.
 */
export const TRAVELER_INCLUDED_TOKENS = 20000;

/** Minutes incluses imposées pour ce palier, ou null (autres offres : métadonnées Stripe). */
export const includedMinutesForTier = (tier) => INCLUDED_MINUTES_BY_TIER[tier] ?? null;

/** NOMAD Traveler : prix unique (centimes, même chiffre dans les trois devises), durée, devises acceptées. */
export const TRAVELER_PRICE_CENTS = 599;
/**
 * Prix et devise d'un achat Traveler selon le pays du NUMÉRO (décisions du fondateur du 27/11/2026) : États-Unis 9,99 $, Royaume-Uni
 * 9,99 £, France 9,99 €, Canada 14,99 $ CA (dollars canadiens, décision du fondateur du 04/12/2026, qui remplace « 14,99 $ US »).
 * Le serveur n'encaisse jamais un autre montant.
 */
export const TRAVELER_PRICES = Object.freeze({ US: { cents: 599, currency: 'USD' }, CA: { cents: 799, currency: 'CAD' }, GB: { cents: 599, currency: 'GBP' }, FR: { cents: 599, currency: 'EUR' } });
export const travelerPriceFor = (country) => TRAVELER_PRICES[String(country || '').trim().toUpperCase().replace(/^UK$/, 'GB')] || null;
export const TRAVELER_DAYS = 28;
export const TRAVELER_DURATION_MS = TRAVELER_DAYS * 24 * 60 * 60 * 1000;
export const OFFER_CURRENCIES = Object.freeze(['EUR', 'USD', 'GBP', 'CAD']);

/** Recharges : tranche de 30 min pour 5 ; trois choix proposés ; plafond d'une recharge (garde-fou). */
export const MINUTE_BLOCK = Object.freeze({ minutes: 30, priceCents: 500 });
export const MINUTE_PACKS = Object.freeze([
  Object.freeze({ minutes: 60, priceCents: 1000, label: '60' }),
  Object.freeze({ minutes: 150, priceCents: 2500, label: '150' }),
  Object.freeze({ minutes: 300, priceCents: 5000, label: '300' }),
]);
export const MAX_MINUTES_PER_PURCHASE = 3000;

/**
 * Prix d'une tranche de 30 min selon la devise (décision du 26/11/2026) : 5 en €, $ et £ ; 8 en dollars canadiens (abonnement CAD).
 */
export const BLOCK_PRICE_CENTS_BY_CURRENCY = Object.freeze({ EUR: 500, USD: 500, GBP: 500, CAD: 800 });
export const blockCentsFor = (currency) => BLOCK_PRICE_CENTS_BY_CURRENCY[String(currency ?? '').trim().toUpperCase()] ?? MINUTE_BLOCK.priceCents;

/** Prix (centimes) d'une recharge de `minutes` dans `currency` : multiple positif de 30, au plus MAX_MINUTES_PER_PURCHASE ; sinon null (refusé). */
export function minutesBlockPriceCents(minutes, currency = 'EUR') {
  const qty = Number(minutes);
  if (!Number.isInteger(qty) || qty <= 0 || qty > MAX_MINUTES_PER_PURCHASE || qty % MINUTE_BLOCK.minutes !== 0) return null;
  return (qty / MINUTE_BLOCK.minutes) * blockCentsFor(currency);
}

/** Les trois choix proposés, au prix de la devise. */
export const minutePacksFor = (currency) => MINUTE_PACKS.map((p) => ({ ...p, priceCents: minutesBlockPriceCents(p.minutes, currency) }));

/**
 * Pays NOMAD (décisions du fondateur du 26 et du 27/11/2026) : ACTIFS (souscription possible) = États-Unis, Canada, Royaume-Uni, France ;
 * « bientôt disponible » (dans le sélecteur, sans prix ni achat, « Me prévenir ») = Allemagne, Pays-Bas, Belgique. Italie, Espagne,
 * Maroc, Émirats, Arabie saoudite retirés.
 */
export const NOMAD_ACTIVE_COUNTRIES = Object.freeze(['US', 'CA', 'GB', 'FR']);
export const NOMAD_SOON_COUNTRIES = Object.freeze(['DE', 'NL', 'BE']);
/** Pays affichés dans le sélecteur NOMAD (actifs puis « bientôt »). */
export const NOMAD_NUMBER_COUNTRIES = Object.freeze([...NOMAD_ACTIVE_COUNTRIES, ...NOMAD_SOON_COUNTRIES]);
/**
 * Pays de numéro de NOMAD Traveler (décision du 26/11 : États-Unis, Canada, Royaume-Uni, France). France : numéros géographiques
 * +33 1 à 5, achetés par le même chemin que les lignes NOMAD françaises (dossier réglementaire et adresse France de HARX joints à
 * l'achat par phoneNumberService.purchaseTwilioNumber).
 */
export const TRAVELER_NUMBER_COUNTRIES = Object.freeze(['US', 'CA', 'GB', 'FR']);

const iso = (c) => { const v = String(c ?? '').trim().toUpperCase(); return v === 'UK' ? 'GB' : v; };
/** Souscription NOMAD possible avec un numéro de ce pays (pays ACTIFS seulement). */
export const isNomadNumberCountry = (country) => NOMAD_ACTIVE_COUNTRIES.includes(iso(country));
/** Pays « bientôt disponible » (affiché, jamais souscriptible). */
export const isNomadSoonCountry = (country) => NOMAD_SOON_COUNTRIES.includes(iso(country));

/** Numéro fixe (géographique) de Londres : +44 20 suivi de 8 chiffres, couvert par le dossier Twilio GB « local » approuvé. */
export const isLondonGeographicNumber = (e164) => /^\+4420\d{8}$/.test(String(e164 || ''));
const isUkMobile = (e164) => /^\+447[1-9]\d{8}$/.test(String(e164 || ''));

/**
 * Interrupteur UNIQUE des mobiles britanniques +447 dans NOMAD Traveler (décisions des 29/11/2026) : Twilio refuse leur achat sans
 * dossier « United Kingdom: Mobile - Business » (21649). Les +447 sont proposables dès qu'un dossier GB mobile est connu :
 * TWILIO_GB_MOBILE_BUNDLE_SID (prioritaire) ou dossier `twilio-approved` GB / mobile / business trouvé par l'API (gbMobileBundle.js,
 * cache 1 h ; les chemins asynchrones de Traveler le rafraîchissent avant de lire cet interrupteur). Les fixes de Londres (+44 20)
 * restent proposés dans tous les cas.
 */
export const gbMobileTravelerEnabled = (env = process.env) => Boolean(gbMobileBundleCached(env));

/**
 * Numéro autorisé pour NOMAD Traveler : +1 des États-Unis ou du Canada (jamais les Caraïbes ni un numéro surtaxé), fixe de Londres
 * +44 20 (mobile britannique +447 seulement avec le dossier « mobile », jamais +4470) ou numéro géographique français +33 1 à 5.
 * Rend le pays ou null.
 */
export function travelerNumberCountry(raw) {
  const e164 = toStrictE164(raw);
  if (!e164 || isPremiumRate(e164)) return null;
  if (e164.startsWith('+44')) return isLondonGeographicNumber(e164) || (gbMobileTravelerEnabled() && isUkMobile(e164)) ? 'GB' : null;
  // France : géographiques +33 1 à 5 (sans SMS) et +33 9 (avec SMS, dossier « France: National - Business », 28/11/2026).
  if (e164.startsWith('+33')) return /^\+33[1-59]\d{8}$/.test(e164) ? 'FR' : null;
  if (e164.startsWith('+1')) {
    const { countryIso } = callingInfoOf(e164);
    return countryIso === 'US' || countryIso === 'CA' ? countryIso : null;
  }
  return null;
}

/** Pays dont les ressortissants n'ont PAS besoin de visa pour NOMAD Traveler : GCC, États-Unis, Canada, Royaume-Uni, UE/EEE, Suisse. */
export const VISA_EXEMPT_COUNTRIES = Object.freeze([
  'AE', 'SA', 'QA', 'KW', 'BH', 'OM', // Conseil de coopération du Golfe
  'US', 'CA', 'GB',
  ...EU_COUNTRY_CODES,
  'IS', 'LI', 'NO', // EEE hors UE
  'CH',
]);

/** Visa exigé pour cette nationalité (ISO alpha-2) ? Nationalité inconnue : visa exigé (jamais d'exemption devinée). */
export const travelerVisaRequired = (nationality) => !VISA_EXEMPT_COUNTRIES.includes(iso(nationality));

/** Devise d'une offre (€, $, £, $ CA) ; autre devise : null. */
export const offerCurrency = (currency) => { const c = String(currency ?? '').trim().toUpperCase(); return OFFER_CURRENCIES.includes(c) ? c : null; };
