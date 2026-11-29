import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { companyCountry, companyCountryRaw, normalizeCountryCode } from '../middleware/companyScope.js';
import { currencyForCountry, normalizeCurrency, oneShotCurrencyForCountry } from './currency.js';
import { offerCustomerCurrency } from './phoneLineSubscription.js';

/** Devise de repli des achats ponctuels : EUR, quand le pays de l'entreprise n'est pas lisible. */
export const FALLBACK_PURCHASE_CURRENCY = 'EUR';

const SYMBOLS = { EUR: '€', USD: '$', GBP: '£', CAD: 'CA$' };

/** Symbole d'une devise (€, $, £, CA$) ; à défaut le code lui-même. */
export function currencySymbol(currency) {
  const code = String(currency || FALLBACK_PURCHASE_CURRENCY).toUpperCase();
  return SYMBOLS[code] || code;
}

/** Montant lisible pour un libellé de paiement : « 9.99 € », « £9.99 », « $9.99 ». */
export function formatAmountLabel(amountCents, currency) {
  const value = (Number(amountCents || 0) / 100).toFixed(2);
  const code = String(currency || FALLBACK_PURCHASE_CURRENCY).toUpperCase();
  return code === 'EUR' ? `${value} €` : `${currencySymbol(code)}${value}`;
}

/**
 * Identifie l'appelant sans jamais refuser la requête (routes de paiement historiquement ouvertes) :
 * remplit `req.user` depuis le jeton s'il est valide. Sans jeton valide, la devise retombera sur EUR.
 */
export function identifyCaller(req) {
  if (req.user) return req.user;
  try {
    const token = req.headers?.authorization?.split(' ')[1];
    if (!token || !process.env.JWT_SECRET) return null;
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    return req.user;
  } catch {
    return null;
  }
}

/**
 * Devise (en majuscules) d'un achat ponctuel : celle du PAYS de l'entreprise (GB -> GBP, US -> USD, sinon EUR),
 * pays lu côté serveur (`companyCountry`, qui vérifie que l'appelant appartient à l'entreprise).
 * Ne lève jamais : appelant non identifié, entreprise qui n'est pas la sienne ou service d'inscription indisponible -> EUR.
 * Les montants sont les mêmes dans les trois devises, seule la devise change. Canada : EUR (repli explicite
 * `oneShotCurrencyForCountry`), aucun montant CAD n'étant décidé pour les packs de minutes et de jetons.
 * @param {object} req requête Express
 * @param {string} companyId
 * @param {{lookup?: Function}} [opts] `lookup` remplace `companyCountry` (tests)
 * @returns {Promise<'EUR'|'USD'|'GBP'>}
 */
export async function purchaseCurrency(req, companyId, { lookup = companyCountry } = {}) {
  try {
    if (!companyId || !identifyCaller(req)) return FALLBACK_PURCHASE_CURRENCY;
    return oneShotCurrencyForCountry(await lookup(req, String(companyId))).toUpperCase();
  } catch {
    return FALLBACK_PURCHASE_CURRENCY;
  }
}

/**
 * Devise (en majuscules) d'une LIGNE téléphonique, pour l'affichage (checkout/config) ET le paiement (checkout/init, puis
 * l'abonnement mensuel créé dans la même devise). Mêmes montants dans les trois devises : seule la devise change.
 *  1. Ligne mensuelle (offres CLOUD) : la devise déjà fixée sur le client Stripe de l'abonnement d'offre, car l'abonnement de la
 *     ligne est créé sur ce client et Stripe y refuse toute autre devise (elle a elle-même été choisie selon le pays à la souscription).
 *     Client en CAD : ligne en CAD, au montant de l'option CAD du prix Stripe de la ligne (voir `phoneLineAmountForCurrency`).
 *  2. Pays de l'entreprise lu côté serveur (GB -> GBP, US -> USD, autre pays renseigné -> EUR). Canada : CAD pour une ligne mensuelle
 *     (montant de l'option CAD du prix Stripe de la ligne) ; EUR pour une ligne hors abonnement (prix de la plateforme, montant unique
 *     sans montant CAD décidé : repli explicite `oneShotCurrencyForCountry`).
 *  3. Pays de l'entreprise envoyé par l'application (`hintCountry`), seulement si le serveur n'en a lu aucun (non renseigné ou
 *     lecture impossible) : il ne change que la devise, jamais le montant.
 *  4. Sinon EUR (repli tracé dans les journaux, sans donnée personnelle).
 * Ne lève jamais.
 * @param {object} req requête Express (appelant déjà authentifié sur les routes de numéros)
 * @param {string} companyId
 * @param {{monthly?: boolean, hintCountry?: string, lookup?: Function, customerCurrency?: Function}} [opts]
 *   `lookup` remplace `companyCountryRaw` et `customerCurrency` remplace `offerCustomerCurrency` (tests)
 * @returns {Promise<{currency: 'EUR'|'USD'|'GBP'|'CAD', source: 'stripe_customer'|'company_country'|'client_country'|'fallback'}>}
 */
export async function phoneLineCurrency(req, companyId, { monthly = false, hintCountry, lookup = companyCountryRaw, customerCurrency = offerCustomerCurrency } = {}) {
  if (monthly && companyId) {
    try {
      const fixed = normalizeCurrency(await customerCurrency(String(companyId)), '');
      if (fixed) return { currency: fixed.toUpperCase(), source: 'stripe_customer' };
    } catch { /* devise du client illisible : on continue avec le pays */ }
  }
  // Ligne mensuelle : son montant CAD vient du prix Stripe de la ligne. Hors abonnement : montant unique de la plateforme, pas de CAD.
  const forCountry = monthly ? currencyForCountry : oneShotCurrencyForCountry;
  let reason = 'no_caller';
  if (companyId && identifyCaller(req)) {
    try {
      const country = await lookup(req, String(companyId));
      if (country) return { currency: forCountry(country).toUpperCase(), source: 'company_country' };
      reason = 'country_not_set';
    } catch (error) {
      reason = `lookup_failed:${error?.code || 'error'}`;
    }
  } else if (!companyId) {
    reason = 'no_company';
  }
  const hint = normalizeCountryCode(hintCountry);
  if (/^[A-Z]{2}$/.test(hint)) return { currency: forCountry(hint).toUpperCase(), source: 'client_country' };
  console.warn(JSON.stringify({ event: 'phone_line_currency_fallback', companyId: companyId ? String(companyId) : null, reason }));
  return { currency: FALLBACK_PURCHASE_CURRENCY, source: 'fallback' };
}

/**
 * Devise des achats liés à la ligne selon le PAYS DU NUMÉRO (même règle que NOMAD Traveler : US 9,99 $, UK 9,99 £, FR 9,99 €) :
 * US -> USD, +44 (GB, et GG/JE/IM) -> GBP, tout autre pays lisible (France, Union européenne…) -> EUR. Renvoie null (on garde la chaîne existante) si :
 *  - aucun numéro lisible ;
 *  - un numéro canadien : la règle d'une recharge sur un numéro CA (USD comme Traveler, ou CAD 8 $ CA comme l'abonnement) n'est pas tranchée ;
 *  - plusieurs lignes dont les devises diffèrent (centre multi-pays).
 * @param {string[]} numbers numéros E.164 des lignes actives
 * @returns {'USD'|'GBP'|'EUR'|null}
 */
export function currencyOfLineNumbers(numbers) {
  const found = new Set();
  for (const n of numbers || []) {
    let parsed;
    try { parsed = parsePhoneNumberFromString(String(n || '')); } catch { parsed = undefined; }
    const country = parsed?.country || '';
    // +44 : livre sterling, y compris les plages que la bibliothèque rattache à Guernesey, Jersey ou l'île de Man (ex. +447911…).
    if (parsed?.countryCallingCode === '44') { found.add('GBP'); continue; }
    // +1 : dollar US pour un numéro des États-Unis ; Canada (non tranché) et autres pays du +1 : chaîne existante.
    if (parsed?.countryCallingCode === '1') { if (country !== 'US') return null; found.add('USD'); continue; }
    if (!country) return null;
    found.add('EUR');
  }
  return found.size === 1 ? [...found][0] : null;
}

/** Devise du pays du numéro des lignes ACTIVES de la société (voir `currencyOfLineNumbers`), sinon null. */
export async function lineNumberCurrency(companyId, deps = {}) {
  if (!mongoose.Types.ObjectId.isValid(String(companyId || ''))) return null;
  const PhoneNumber = deps.PhoneNumber || (await import('../models/PhoneNumber.js')).PhoneNumber;
  const lines = await PhoneNumber.find({ companyId: new mongoose.Types.ObjectId(String(companyId)), status: 'active' }).select('phoneNumber').lean();
  return currencyOfLineNumbers((lines || []).map((l) => l.phoneNumber));
}

/** Devise du NOMAD Traveler EN COURS de la société (devise de son paiement unique), sinon null. */
async function defaultTravelerCurrency(companyId) {
  const { Subscription } = await import('../models/Subscription.js');
  const live = await Subscription.findOne({ companyId: String(companyId), status: { $in: ['active', 'trialing', 'past_due', 'unpaid'] }, stripeSubscriptionId: { $regex: '^traveler_' } }).select('_id').lean();
  if (!live) return null;
  const { default: CompanyPayment } = await import('../models/CompanyPayment.js');
  const p = await CompanyPayment.findOne({ companyId: String(companyId), purpose: 'traveler_purchase', status: 'succeeded' }).sort({ createdAt: -1 }).select('currency').lean();
  return p?.currency || null;
}

/**
 * Devise (EUR, USD ou GBP) d'une recharge de minutes ou de jetons NOMAD (décision du 26/11/2026) : celle de l'ABONNEMENT du client,
 * plus de packs toujours en EUR. Même chiffre dans les trois devises (30 min pour 5 €, 5 $ ou 5 £).
 *  1. appelant identifié ET membre de la société (lecture du pays par `lookup`, qui le vérifie), sinon EUR ;
 *  1 bis. PAYS DU NUMÉRO de la ligne active (constat du 29/11/2026 : société UK, Traveler payé en £, ligne +1 -> packs en £) :
 *     US -> USD, GB -> GBP, FR/UE -> EUR (`lineNumberCurrency`) ; Canada, plusieurs devises ou aucune ligne : étapes suivantes ;
 *  2. NOMAD Traveler en cours : devise de son paiement unique (celle du pays du numéro choisi : $, £ ou €) ;
 *  3. devise du client Stripe de l'abonnement d'offre (NOMAD), si c'est EUR, USD, GBP ou CAD ;
 *  4. sinon devise du pays de la société (GB -> GBP, US -> USD, sinon EUR ; Canada : EUR, aucun montant CAD décidé).
 * Ne lève jamais.
 * Abonnement en dollars canadiens : CAD (30 min = 8 $ CA).
 * @returns {Promise<'EUR'|'USD'|'GBP'|'CAD'>}
 */
export async function offerPurchaseCurrency(req, companyId, { lookup = companyCountry, customerCurrency = offerCustomerCurrency, travelerCurrency = defaultTravelerCurrency, lineCurrency = lineNumberCurrency, dbReady = () => mongoose.connection.readyState === 1 } = {}) {
  try {
    if (!companyId || !identifyCaller(req)) return FALLBACK_PURCHASE_CURRENCY;
    const country = await lookup(req, String(companyId));
    // Dollar canadien accepté pour un abonnement en CAD (30 min = 8 $ CA, décision du 26/11/2026).
    const ok = (c) => { const v = String(c || '').trim().toUpperCase(); return ['EUR', 'USD', 'GBP', 'CAD'].includes(v) ? v : null; };
    let fixed = null;
    // Base non connectée (démarrage, tests) : pas de lecture de l'abonnement, devise du pays (comme avant).
    if (dbReady()) {
      // Pays du numéro de la ligne active d'abord : un achat lié à la ligne se paie dans la devise de son pays (règle NOMAD Traveler).
      try { fixed = ok(await lineCurrency(String(companyId))); } catch { fixed = null; }
      if (fixed) return fixed;
      // Puis Traveler : son client Stripe peut garder la devise d'un ancien abonnement NOMAD (ex. EUR) alors que Traveler a été payé en £.
      try { fixed = ok(await travelerCurrency(String(companyId))); } catch { fixed = null; }
      if (fixed) return fixed;
      try { fixed = ok(await customerCurrency(String(companyId))); } catch { fixed = null; }
      if (fixed) return fixed;
    }
    return oneShotCurrencyForCountry(country).toUpperCase();
  } catch {
    return FALLBACK_PURCHASE_CURRENCY;
  }
}
