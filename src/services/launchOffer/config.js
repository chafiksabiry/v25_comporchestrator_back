/**
 * Opération « 1 mois offert » HARX NOMAD + parrainage (décisions du fondateur du 01/12/2026, maquette validée,
 * note technique aso/maquette-mois-offert/NOTE.md). SEULE exception à la règle « pas de promos » : ce ne sont PAS des codes promo
 * Stripe. Les codes sont gérés côté HARX et le mois offert est une période d'essai Stripe sans carte, créée côté serveur (aucune
 * session Checkout de paiement : `withoutPromotion` et le refus de `promotionCode` dans checkout/init restent inchangés).
 *
 * Double verrou dans le temps : interrupteur NOMAD_LAUNCH_OFFER=2026-12 ET date de fin écrite en dur (31/12/2026 23:59, Paris).
 */

export const LAUNCH_OFFER_ID = '2026-12';
/** 31/12/2026 à 23:59, heure de Paris (UTC+1 en hiver). Écrite en dur : l'interrupteur seul ne peut pas prolonger l'opération. */
export const LAUNCH_OFFER_END = new Date('2026-12-31T22:59:00Z');
export const LAUNCH_METADATA_KEY = 'harx_launch_offer';

/**
 * Plafonds (décisions du 01/12) : réserves de places, prises atomiquement à l'ACTIVATION. SEUL endroit où ils sont écrits : la graine
 * (store.ensureSeed) recopie `cap` en base à chaque démarrage. `cap: null` = réserve sans plafond (préparé le 03/12/2026 pour la
 * décision du fondateur en attente sur les plafonds ; AUCUNE réserve n'est à null aujourd'hui, comportement inchangé).
 */
export const LAUNCH_POOLS = Object.freeze({
  fr_facebook: { cap: 25, label: 'Groupes Facebook FR', country: 'FR' },
  fr_referral: { cap: 35, label: 'Parrainage FR', country: 'FR' },
  US: { cap: 20, label: 'États-Unis', country: 'US' },
  GB: { cap: 15, label: 'Royaume-Uni', country: 'GB' },
  CA: { cap: 5, label: 'Canada', country: 'CA' },
});

/** Codes de canal : pays du numéro imposé, réserve et canal de suivi. */
export const CHANNEL_CODES = Object.freeze({
  NOMADFB: { country: 'FR', pool: 'fr_facebook', channel: 'fr_facebook' },
  NOMADUS: { country: 'US', pool: 'US', channel: 'us' },
  NOMADUK: { country: 'GB', pool: 'GB', channel: 'uk' },
  NOMADCA: { country: 'CA', pool: 'CA', channel: 'ca' },
});
export const RESERVED_CODES = Object.freeze(Object.keys(CHANNEL_CODES));

/** Parrainage ouvert à tous les pays : la place du filleul est prise dans la réserve du PAYS DE SON NUMÉRO. */
export const REFERRAL_POOL_BY_COUNTRY = Object.freeze({ FR: 'fr_referral', US: 'US', GB: 'GB', CA: 'CA' });
export const REFERRAL_CHANNEL_BY_COUNTRY = Object.freeze({ FR: 'fr_referral', US: 'us_referral', GB: 'uk_referral', CA: 'ca_referral' });
export const CHANNEL_LABELS = Object.freeze({
  fr_facebook: 'Groupes Facebook FR', fr_referral: 'Parrainage FR', us: 'États-Unis', uk: 'Royaume-Uni', ca: 'Canada',
  us_referral: 'Parrainage US', uk_referral: 'Parrainage UK', ca_referral: 'Parrainage CA',
});

/** Place libre dans une réserve `{cap, used}` : toujours vrai sans plafond (`cap` null). */
export const poolHasRoom = (p) => Boolean(p) && (p.cap == null || (p.used || 0) < p.cap);
/** Somme des plafonds, ou null si une réserve est sans plafond. */
export const totalCap = (pools) => (pools.some((p) => p.cap == null) ? null : pools.reduce((a, p) => a + p.cap, 0));

/**
 * Décision du fondateur du 03/12/2026 : plus de limite de filleuls par code parrain (l'ancien plafond de 5 est supprimé, le code ne
 * se « remplit » plus ; il ne ferme qu'à la fin de l'opération). La récompense du parrain reste plafonnée à 3 mois.
 */
export const MAX_REFERRAL_MONTHS = 3;
/** Remboursement ou contestation du premier paiement du filleul dans ce délai : le mois du parrain est annulé. */
export const REFERRAL_CLAWBACK_MS = 30 * 24 * 60 * 60 * 1000;
/** Numéro d'un mois offert arrêté sans carte : gardé en réserve 30 jours (jamais proposé), jamais redonné à la même personne. */
export const NUMBER_RESERVE_MS = 30 * 24 * 60 * 60 * 1000;
export const REMINDER_BEFORE_MS = 3 * 24 * 60 * 60 * 1000;
/** Vérification publique d'un code : 10 essais par heure et par IP (codes NOMAD+prénom devinables). */
export const CHECK_RATE = Object.freeze({ limit: 10, windowMs: 60 * 60 * 1000 });

export const ERR = Object.freeze({
  UNKNOWN: 'LAUNCH_CODE_UNKNOWN',
  FULL: 'LAUNCH_CODE_FULL',
  EXPIRED: 'LAUNCH_CODE_EXPIRED',
  COUNTRY: 'LAUNCH_CODE_COUNTRY',
  ALREADY_USED: 'LAUNCH_CODE_ALREADY_USED',
  UNPAID: 'LAUNCH_UNPAID_BALANCE',
  CLOSED: 'LAUNCH_OFFER_CLOSED',
});

/** Messages T19 (validés le 01/12). */
export const MESSAGES = Object.freeze({
  [ERR.UNKNOWN]: { fr: 'Code inconnu.', en: 'Unknown code.' },
  [ERR.FULL]: { fr: 'Toutes les places de ce code sont prises.', en: 'All spots for this code are taken.' },
  [ERR.EXPIRED]: { fr: 'Ce code a expiré.', en: 'This code has expired.' },
  [ERR.COUNTRY]: { fr: 'Ce code n’est pas valable pour ce pays.', en: 'This code isn’t valid for this country.' },
  // Décision du fondateur (02/12) : seulement si un mois offert a réellement déjà été obtenu par cette identité ou cette société.
  [ERR.ALREADY_USED]: { fr: 'Vous avez déjà bénéficié du mois offert.', en: 'You’ve already had your free month.' },
  [ERR.UNPAID]: { fr: 'Un paiement HARX Nomad est en attente : régularisez-le pour profiter de l’offre.', en: 'A HARX Nomad payment is outstanding: settle it to use this offer.' },
  [ERR.CLOSED]: { fr: 'L’opération « 1 mois offert » est terminée.', en: 'The free month offer has ended.' },
});
export const STATUS_OF = Object.freeze({ [ERR.UNKNOWN]: 404, [ERR.FULL]: 409, [ERR.EXPIRED]: 410, [ERR.COUNTRY]: 409, [ERR.ALREADY_USED]: 409, [ERR.UNPAID]: 409, [ERR.CLOSED]: 410 });
export const REASON_OF = Object.freeze({ [ERR.UNKNOWN]: 'unknown', [ERR.FULL]: 'full', [ERR.EXPIRED]: 'expired', [ERR.CLOSED]: 'closed' });

export function errorBody(code, extra = {}) {
  const m = MESSAGES[code] || { fr: code, en: code };
  return { error: code, code, message: m.fr, messages: { ...m }, ...extra };
}

/** Opération ouverte : interrupteur posé ET avant la date de fin en dur. */
export function launchOfferOpen({ env = process.env, now = Date.now() } = {}) {
  return String(env.NOMAD_LAUNCH_OFFER || '').trim() === LAUNCH_OFFER_ID && now < LAUNCH_OFFER_END.getTime();
}

export function offerStatus({ env = process.env, now = Date.now() } = {}) {
  return { offer: LAUNCH_OFFER_ID, open: launchOfferOpen({ env, now }), endsAt: LAUNCH_OFFER_END.toISOString() };
}

const stripAccents = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '');

/** Saisie insensible à la casse ; espaces, tirets, accents retirés ; A–Z 0–9 ; 20 caractères au plus (« nomad-Inès » → NOMADINES). */
export function normalizeCode(raw) {
  const s = stripAccents(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s ? s.slice(0, 20) : '';
}

/** Pays ISO normalisé (UK -> GB). */
export const normCountry = (c) => {
  const s = String(c ?? '').trim().toUpperCase();
  return s === 'UK' ? 'GB' : s;
};

/** Base du code parrain : NOMAD + prénom (15 caractères), ou null (prénom vide / non latin / mot réservé). */
export function referralCodeBase(firstName) {
  const name = stripAccents(firstName).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 15);
  if (!name) return null;
  const base = `NOMAD${name}`;
  return RESERVED_CODES.includes(base) ? null : base;
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function randomReferralCode(rand = Math.random) {
  let s = 'NOMAD';
  for (let i = 0; i < 4; i += 1) s += ALPHABET[Math.floor(rand() * ALPHABET.length)];
  return s;
}

/** Candidats successifs : NOMADSARA, NOMADSARA2, NOMADSARA3… (base coupée pour rester sous 20 caractères). */
export function referralCodeCandidate(base, attempt) {
  if (attempt <= 1) return base;
  const suffix = String(attempt);
  return `${base.slice(0, 20 - suffix.length)}${suffix}`;
}

/** Premier mot du nom du compte (« Sara Martin » -> « Sara »). */
export function firstNameOf(fullName) {
  const w = String(fullName ?? '').trim().split(/\s+/)[0] || '';
  return w.slice(0, 40);
}

/** Activation + 1 mois calendaire (07/12/2026 -> 07/01/2027 ; 31/01 -> 28/02), heure conservée, en UTC. */
export function addOneCalendarMonth(date) {
  const d = new Date(date);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + 1;
  const ty = y + Math.floor(m / 12);
  const tm = m % 12;
  const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return new Date(Date.UTC(ty, tm, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
}
