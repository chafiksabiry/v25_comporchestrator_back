import mongoose from 'mongoose';
import twilio from 'twilio';
import { config } from '../config/env.js';

/**
 * Applications connectées (décision du fondateur du 04/12/2026, maquette maquette-dojoo/applications.html).
 *
 * Une application externe qui utilisait Twilio en direct (ex. Dojoo, pour l'entreprise cliente NIPUX EXPERTS) passe par HARX en
 * remplaçant seulement ses identifiants Twilio. HARX lui donne :
 *  - son propre SOUS-COMPTE Twilio, créé sous le compte principal HARX, nommé « <Entreprise> – <Application> » ;
 *  - UN numéro existant de l'entreprise (Twilio uniquement), déplacé dans ce sous-compte (adresse recréée dans le sous-compte, dossier
 *    réglementaire cloné avec l'API Bundle Clone, puis IncomingPhoneNumber mis à jour avec AccountSid / AddressSid / BundleSid) ;
 *  - une clé API RESTREINTE du sous-compte (voix + lecture / mise à jour de ses numéros ; ni achat de numéro, ni gestion du compte).
 * Le secret de la clé n'est rendu qu'UNE fois (création, nouveau secret) et n'est jamais enregistré.
 *
 * Facturation (décision du fondateur) : à part, chaque mois, consommation réelle = coût Twilio + 30 %, lue dans les Usage Records du
 * sous-compte ; une ligne de facture Stripe par application et par mois (idempotente : AppBillingPeriod). Le numéro reste facturé comme
 * numéro supplémentaire (abonnement de ligne existant, non modifié ici).
 * Plafond mensuel (`monthlyCapCents`, null = sans plafond) : au-delà, le sous-compte est suspendu (status 'suspended').
 *
 * Tous les appels à Twilio et à Stripe passent par l'objet `deps` (injectable) : les tests les simulent entièrement.
 */

// ---------------------------------------------------------------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------------------------------------------------------------

/** Marge HARX sur le coût opérateur (décision du fondateur : coût Twilio + 30 %). */
export const MARKUP_PERCENT = 30;

/** Devise de facturation des applications connectées : toujours l'euro (décision du fondateur du 04/12/2026). */
export const BILLING_CURRENCY = 'eur';

/**
 * Taux fixe USD → EUR de HARX : celui des minutes (décision du fondateur du 04/12/2026), c'est-à-dire le même chiffre en dollars et
 * en euros (recharge de 30 min = 5 en € comme en $, BLOCK_PRICE_CENTS_BY_CURRENCY dans nomadOffers.js) : 1 $ = 1 €.
 */
export const DEFAULT_USD_EUR_RATE = 1;

/** Coût Twilio (millionièmes, devise Twilio) → millionièmes d'euro. USD : taux fixe ; EUR : tel quel ; autre devise : null (non facturé). */
export function costMicrosInEur(costMicros, currency, rate = DEFAULT_USD_EUR_RATE) {
  const c = String(currency || '').toLowerCase();
  if (c === 'eur') return Math.round(Number(costMicros) || 0);
  if (c === 'usd') return Math.round((Number(costMicros) || 0) * rate);
  return null;
}

/**
 * Catégories des Usage Records facturées. Seul le total `calls` (appels entrants + sortants) est facturé : le numéro lui-même
 * (catégorie `phonenumbers`, débitée par Twilio au sous-compte après le déplacement) est déjà facturé au client comme numéro
 * supplémentaire (14,99 €) ; il est lu et conservé pour information, jamais refacturé (pas de double facturation).
 */
export const BILLED_USAGE_CATEGORIES = Object.freeze(['calls']);
export const READ_USAGE_CATEGORIES = Object.freeze(['calls', 'calls-inbound', 'calls-outbound', 'phonenumbers']);

/**
 * Droits de la clé API restreinte (Policy de POST https://iam.twilio.com/v1/Keys, KeyType=restricted).
 * Noms relevés le 04/12/2026 dans les PDF de permissions liés depuis https://www.twilio.com/docs/iam/api-keys/restricted-api-keys :
 *  - « Voice Permissions » : /twilio/voice/calls/{create,read,list,update}, /twilio/voice/calls-recordings/{list,read},
 *    /twilio/voice/recordings/{list,read} ;
 *  - « Phone Numbers Permissions » : twilio/phone-numbers/active-numbers/{list,update} (IncomingPhoneNumbers).
 *    « active-numbers/read » figure dans le PDF mais l'API Twilio la refuse (« assertion 'twilio/phone-numbers/active-numbers/read' is
 *    invalid », recette 04/12/2026) : retirée ; « list » suffit pour retrouver le numéro, « update » pour régler son webhook.
 * Format { allow: [...] } relevé dans l'exemple « createRestrictedKey » de https://www.twilio.com/docs/iam/api-keys/key-resource-v1.
 * Volontairement ABSENTS : active-numbers/create et /delete (achat, résiliation de numéro), available-numbers (recherche),
 * regulatory-compliance, iam (gestion des clés), comptes.
 * Écriture EXACTE de chaque PDF (vérifiée le 04/12/2026) : les droits Voix commencent par « /twilio/voice/… », les droits Numéros
 * par « twilio/phone-numbers/… » SANS barre oblique initiale. Une barre ajoutée aux droits Numéros a fait refuser la clé par Twilio en
 * recette (« bad request when creating policy/assignment for key SK… », 04/12/2026).
 */
export const APP_KEY_POLICY = Object.freeze({
  allow: Object.freeze([
    '/twilio/voice/calls/create',
    '/twilio/voice/calls/read',
    '/twilio/voice/calls/list',
    '/twilio/voice/calls/update',
    '/twilio/voice/calls-recordings/list',
    '/twilio/voice/calls-recordings/read',
    '/twilio/voice/recordings/list',
    '/twilio/voice/recordings/read',
    'twilio/phone-numbers/active-numbers/list',
    'twilio/phone-numbers/active-numbers/update',
  ]),
});

/** Droit que Twilio déclare invalide (« assertion 'X' is invalid ») ; null sinon. */
export function invalidAssertion(error) {
  const m = String(error?.message || '').match(/assertion '([^']+)' is invalid/i);
  return m ? m[1] : null;
}

/**
 * Création de la clé restreinte. Si Twilio déclare un droit invalide, la clé est recréée SANS ce droit (jamais avec un droit de plus) et
 * le retrait est journalisé en erreur, pour corriger APP_KEY_POLICY. Au plus 3 retraits ; toute autre erreur remonte telle quelle.
 */
export async function createRestrictedKey(t, accountSid, friendlyName, log = console) {
  let allow = [...APP_KEY_POLICY.allow];
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await t.createKey(accountSid, friendlyName, { allow });
    } catch (e) {
      const bad = invalidAssertion(e);
      if (!bad || !allow.includes(bad) || attempt >= 3) throw e;
      allow = allow.filter((p) => p !== bad);
      log.error?.(`[applications] droit refusé par Twilio, retiré de la clé : ${bad}`);
    }
  }
}

/** SID de la clé créée sans ses droits, lu dans le message d'erreur Twilio ; null sinon. */
export function orphanKeySid(error) {
  const m = String(error?.message || '').match(/policy\/assignment for key (SK[0-9a-f]{32})/i);
  return m ? m[1] : null;
}

/** Réglages voix / SMS HARX relevés sur le numéro avant son départ, rétablis à son retour dans le compte principal. */
const VOICE_FIELDS = ['voiceUrl', 'voiceMethod', 'voiceFallbackUrl', 'voiceApplicationSid', 'statusCallback', 'smsUrl', 'smsMethod', 'smsApplicationSid'];

const MONTHS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

// ---------------------------------------------------------------------------------------------------------------------------------
// Erreurs
// ---------------------------------------------------------------------------------------------------------------------------------

export class ConnectedAppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
const fail = (status, code, message, extra) => { throw new ConnectedAppError(status, code, message, extra); };

// ---------------------------------------------------------------------------------------------------------------------------------
// Logique pure (aucun accès base ni réseau)
// ---------------------------------------------------------------------------------------------------------------------------------

/** Mois 'AAAA-MM' (UTC) d'une date. */
export const monthKey = (date) => `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;

/** Mois précédent ('AAAA-MM', UTC). */
export function previousMonthKey(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1));
  return monthKey(d);
}

/** Libellé français d'un mois 'AAAA-MM' : « novembre 2026 ». */
export function monthLabelFr(key) {
  const [y, m] = String(key).split('-').map(Number);
  return `${MONTHS_FR[(m || 1) - 1]} ${y}`;
}

/** Montant Twilio (chaîne ou nombre, en unités principales) → millionièmes entiers (évite les erreurs de virgule flottante). */
export function toMicros(price) {
  const n = Math.abs(Number(price));
  return Number.isFinite(n) ? Math.round(n * 1e6) : 0;
}

/**
 * Montant facturé en centimes : coût opérateur + MARKUP_PERCENT %, arrondi au centime le plus proche (demi-centime vers le haut).
 * @param {number} costMicros coût Twilio en millionièmes d'unité
 */
export function billedCentsFromCostMicros(costMicros, markupPercent = MARKUP_PERCENT) {
  const micros = Math.max(0, Math.round(Number(costMicros) || 0));
  // centimes = micros / 10 000 × (100 + marge) / 100 = micros × (100 + marge) / 1 000 000
  return Math.round((micros * (100 + markupPercent)) / 1e6);
}

/**
 * Résumé d'une liste de Usage Records (format du SDK Twilio : category, usage, usageUnit, price, priceUnit).
 * `costMicros` et `currency` : coût et devise de Twilio, tels quels. `billedCents` : montant facturé EN EUROS (centimes), coût converti
 * au taux fixe (`usdEurRate`) puis + 30 % ; devise Twilio autre que USD ou EUR : `billedCents` = null (rien n'est facturé).
 * @returns {{ outboundMinutes, inboundMinutes, costMicros, numbersCostMicros, currency, usdEurRate, costEurMicros, billedCents, billedCurrency }}
 */
export function summarizeUsage(records = [], { rate = DEFAULT_USD_EUR_RATE } = {}) {
  const by = new Map();
  for (const r of records || []) if (r && READ_USAGE_CATEGORIES.includes(r.category)) by.set(r.category, r);
  const minutes = (cat) => Math.round(Number(by.get(cat)?.usage) || 0);
  const costMicros = BILLED_USAGE_CATEGORIES.reduce((sum, cat) => sum + toMicros(by.get(cat)?.price), 0);
  const currencyRow = BILLED_USAGE_CATEGORIES.map((c) => by.get(c)).find((r) => r?.priceUnit) || [...by.values()].find((r) => r?.priceUnit);
  const currency = currencyRow?.priceUnit ? String(currencyRow.priceUnit).toLowerCase() : null;
  // Aucune consommation : devise sans importance, 0 €.
  const costEurMicros = costMicros === 0 ? 0 : costMicrosInEur(costMicros, currency, rate);
  return {
    outboundMinutes: minutes('calls-outbound'),
    inboundMinutes: minutes('calls-inbound'),
    costMicros,
    numbersCostMicros: toMicros(by.get('phonenumbers')?.price),
    currency,
    usdEurRate: currency === 'usd' ? rate : null,
    costEurMicros,
    billedCents: costEurMicros === null ? null : billedCentsFromCostMicros(costEurMicros),
    billedCurrency: BILLING_CURRENCY,
  };
}

/** Plafond atteint ? null = sans plafond (jamais atteint). */
export const capReached = (billedCents, capCents) => capCents !== null && capCents !== undefined && billedCents !== null && billedCents !== undefined
  && Number(billedCents) >= Number(capCents);

/** Plafond saisi : entier ≥ 0, ou null (sans plafond). */
export function validateCap(value) {
  if (value === null || value === undefined || value === '') return { ok: true, value: null };
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 100_000_000) return { ok: false, message: 'Le plafond doit être un montant positif (en centimes), ou vide pour « sans plafond ».' };
  return { ok: true, value: n };
}

/** Nom saisi : 1 à 60 caractères visibles. */
export function validateName(value) {
  const name = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!name) return { ok: false, message: "Indiquez le nom de l'application." };
  if (name.length > 60) return { ok: false, message: "Le nom de l'application ne doit pas dépasser 60 caractères." };
  return { ok: true, value: name };
}

/** Libellé de la ligne de facture (décision du fondateur). */
export const invoiceDescription = (appName, month) => `Application ${appName} — consommation ${monthLabelFr(month)} (coût opérateur + 30 %)`;

/** Nom du sous-compte Twilio : « <Entreprise> – <Application> » (64 caractères au plus). */
export const subaccountName = (companyName, appName) => `${String(companyName || 'Entreprise').trim()} – ${appName}`.slice(0, 64);

/** Vue renvoyée au portail : jamais de secret (il n'est pas enregistré), jamais les SID internes de restauration. */
export function appView(app, usage = null) {
  return {
    id: String(app._id),
    companyId: String(app.companyId),
    name: app.name,
    accountSid: app.subaccountSid || null,
    apiKeySid: app.apiKeySid || null,
    phoneNumberId: app.phoneNumberId ? String(app.phoneNumberId) : null,
    phoneNumber: app.phoneNumber,
    status: app.status,
    suspendedReason: app.suspendedReason || null,
    monthlyCapCents: app.monthlyCapCents ?? null,
    createdAt: app.createdAt || null,
    usage: usage || null,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Opérations Twilio (compte principal HARX ; les ressources du sous-compte sont atteintes avec les identifiants du compte principal)
// ---------------------------------------------------------------------------------------------------------------------------------

/**
 * @param {object} client client Twilio du compte principal (phoneNumberService.twilioClient)
 * @param {string} mainAccountSid
 */
export function twilioOpsFrom(client, mainAccountSid, makeClient = (sid, token) => twilio(sid, token)) {
  const acct = (sid) => client.api.v2010.accounts(sid);
  // Client authentifié AU NOM du compte visé : la clé d'un sous-compte est créée avec les identifiants de ce sous-compte (SID + jeton,
  // lus par le compte principal : GET /2010-04-01/Accounts/{sub} renvoie auth_token au compte parent). Avec les identifiants du compte
  // principal, Twilio crée la clé puis refuse ses droits (« bad request when creating policy/assignment », recette 04/12/2026, même avec
  // les seuls droits Voix conformes au PDF). NON VÉRIFIÉ avant la recette : que cette authentification lève l'erreur.
  const clientFor = async (accountSid) => {
    if (!accountSid || accountSid === mainAccountSid) return client;
    const a = await acct(accountSid).fetch();
    if (!a?.authToken) throw new Error(`jeton du sous-compte ${accountSid} illisible`);
    return makeClient(accountSid, a.authToken);
  };
  return {
    mainAccountSid,
    // POST /2010-04-01/Accounts (FriendlyName) : sous-compte du compte principal.
    createSubaccount: async (friendlyName) => { const a = await client.api.v2010.accounts.create({ friendlyName }); return { sid: a.sid }; },
    // status : 'active' | 'suspended' | 'closed' (fermeture définitive).
    setAccountStatus: async (accountSid, status) => { await acct(accountSid).update({ status }); },
    fetchNumber: async (accountSid, pnSid) => acct(accountSid).incomingPhoneNumbers(pnSid).fetch(),
    fetchAddress: async (accountSid, addressSid) => acct(accountSid).addresses(addressSid).fetch(),
    createAddress: async (accountSid, fields) => { const a = await acct(accountSid).addresses.create(fields); return { sid: a.sid }; },
    // POST https://numbers.twilio.com/v2/RegulatoryCompliance/Bundles/{BundleSid}/Clones (TargetAccountSid). Le clone est créé
    // « twilio-approved » d'après la documentation (clones-resource).
    // NON VÉRIFIÉ : que `bundle_sid` de la réponse soit bien le SID du NOUVEAU dossier dans le sous-compte (l'exemple de la
    // documentation renvoie le même SID que la source).
    cloneBundle: async (bundleSid, targetAccountSid, friendlyName) => {
      const c = await client.numbers.v2.bundleClone(bundleSid).create({ targetAccountSid, moveToDraft: false, ...(friendlyName ? { friendlyName: friendlyName.slice(0, 64) } : {}) });
      return { sid: c.bundleSid, status: c.status };
    },
    // Transfert entre compte et sous-compte : POST sur l'IncomingPhoneNumber du compte QUI CÈDE le numéro, AccountSid = compte qui le
    // reçoit, avec AddressSid / BundleSid DU COMPTE QUI LE REÇOIT (aide Twilio 360038163473), identifiants du compte principal.
    moveNumber: async ({ fromAccountSid, pnSid, toAccountSid, addressSid, bundleSid }) => {
      await acct(fromAccountSid).incomingPhoneNumbers(pnSid).update({ accountSid: toAccountSid, ...(addressSid ? { addressSid } : {}), ...(bundleSid ? { bundleSid } : {}) });
    },
    updateNumber: async (accountSid, pnSid, fields) => { await acct(accountSid).incomingPhoneNumbers(pnSid).update(fields); },
    // POST https://iam.twilio.com/v1/Keys (AccountSid, FriendlyName, KeyType=restricted, Policy). Le secret n'est rendu qu'ici.
    createKey: async (accountSid, friendlyName, policy) => {
      const c = await clientFor(accountSid);
      try {
        const k = await c.iam.v1.newApiKey.create({ accountSid, friendlyName: friendlyName.slice(0, 64), keyType: 'restricted', policy });
        return { sid: k.sid, secret: k.secret };
      } catch (e) {
        // Twilio peut créer la clé puis refuser ses droits (« … policy/assignment for key SK… ») : la clé orpheline est supprimée.
        const orphan = orphanKeySid(e);
        if (orphan) await c.iam.v1.apiKey(orphan).remove().catch(() => {});
        throw e;
      }
    },
    // DELETE https://iam.twilio.com/v1/Keys/{sid} avec les identifiants du compte de la clé ; repli sur
    // DELETE /2010-04-01/Accounts/{sub}/Keys/{sid} (identifiants du compte principal).
    deleteKey: async (accountSid, keySid) => {
      try { await (await clientFor(accountSid)).iam.v1.apiKey(keySid).remove(); } catch (e) {
        if (e?.status === 404 || e?.status === 403 || e?.status === 401) await acct(accountSid).keys(keySid).remove();
        else throw e;
      }
    },
    // GET /2010-04-01/Accounts/{sub}/Usage/Records/ThisMonth|LastMonth (identifiants du compte principal).
    usage: async (accountSid, period = 'this') => {
      const list = acct(accountSid).usage.records[period === 'last' ? 'lastMonth' : 'thisMonth'];
      return list.list({ limit: 1000 });
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Dépendances par défaut (base MongoDB, Twilio, Stripe)
// ---------------------------------------------------------------------------------------------------------------------------------

export function defaultDeps() {
  return {
    twilio: async () => {
      const { phoneNumberService } = await import('./phoneNumberService.js');
      return twilioOpsFrom(phoneNumberService.twilioClient, config.twilioAccountSid);
    },
    models: async () => {
      const [{ ConnectedApp }, { AppBillingPeriod }, { PhoneNumber }] = await Promise.all([
        import('../models/ConnectedApp.js'), import('../models/AppBillingPeriod.js'), import('../models/PhoneNumber.js'),
      ]);
      return { ConnectedApp, AppBillingPeriod, PhoneNumber };
    },
    companyName: async (companyId) => {
      try {
        const c = await mongoose.connection.db.collection('companies').findOne({ _id: new mongoose.Types.ObjectId(String(companyId)) }, { projection: { name: 1 } });
        return c?.name || '';
      } catch { return ''; }
    },
    // Abonnement d'offre ACTIF (Stripe) de l'entreprise : client et abonnement sur lequel la consommation est ajoutée.
    billingTarget: async (companyId) => {
      const { Subscription } = await import('../models/Subscription.js');
      const sub = await Subscription.findOne({
        companyId: String(companyId), provider: 'stripe', status: { $in: ['active', 'trialing'] },
        stripeCustomerId: { $exists: true, $nin: [null, '', 'paypal'] },
      }).sort({ updatedAt: -1 }).lean();
      return sub ? { customerId: sub.stripeCustomerId, subscriptionId: sub.stripeSubscriptionId || null } : null;
    },
    stripe: async () => {
      const { stripeService } = await import('./stripeService.js');
      return { customerCurrency: stripeService.getCustomerCurrency, createInvoiceItem: stripeService.createAppUsageInvoiceItem };
    },
    now: () => new Date(),
    usdEurRate: () => DEFAULT_USD_EUR_RATE,
    log: console,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------------------------------------------

export function createConnectedAppsService(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const models = () => deps.models();
  const tw = () => deps.twilio();
  const log = deps.log || console;
  const oid = (v) => (mongoose.Types.ObjectId.isValid(String(v)) ? new mongoose.Types.ObjectId(String(v)) : null);

  async function loadApp(companyId, appId) {
    const { ConnectedApp } = await models();
    const id = oid(appId);
    const app = id ? await ConnectedApp.findOne({ _id: id, companyId: oid(companyId), status: { $in: ['active', 'suspended'] } }) : null;
    if (!app) fail(404, 'APP_NOT_FOUND', 'Application introuvable.');
    return app;
  }

  async function readUsage(app, period = 'this') {
    if (!app.subaccountSid) return null;
    try {
      const t = await tw();
      const s = summarizeUsage(await t.usage(app.subaccountSid, period), { rate: deps.usdEurRate() });
      return { month: period === 'last' ? previousMonthKey(deps.now()) : monthKey(deps.now()), ...s };
    } catch (e) {
      log.warn?.(`[applications] consommation illisible (${app._id}) : ${e?.message || e}`);
      return null;
    }
  }

  /** Liste des applications de l'entreprise avec la consommation du mois en cours et l'estimation facturée. */
  async function list(companyId) {
    const { ConnectedApp } = await models();
    const apps = await ConnectedApp.find({ companyId: oid(companyId), status: { $in: ['active', 'suspended'] } }).sort({ createdAt: 1 });
    const out = [];
    for (const app of apps) out.push(appView(app, await readUsage(app, 'this')));
    return out;
  }

  /**
   * Création : sous-compte → adresse → clone du dossier → déplacement du numéro → clé restreinte. Le secret est rendu ici, une fois.
   * Échec en cours de route : retour en arrière au mieux (numéro rendu au compte principal, sous-compte fermé, numéro libéré pour HARX).
   */
  async function create({ companyId, name, phoneNumberId, createdBy }) {
    const checkedName = validateName(name);
    if (!checkedName.ok) fail(400, 'APP_NAME_INVALID', checkedName.message);
    const { ConnectedApp, PhoneNumber } = await models();
    const lineId = oid(phoneNumberId);
    const line = lineId ? await PhoneNumber.findOne({ _id: lineId, companyId: oid(companyId) }).lean() : null;
    if (!line) fail(404, 'NUMBER_NOT_FOUND', 'Numéro introuvable dans votre entreprise.');
    if (line.provider !== 'twilio' || !line.twilioId) {
      fail(409, 'NUMBER_PROVIDER_NOT_SUPPORTED', "Ce numéro n'est pas fourni par Twilio : il ne peut pas être attribué à une application connectée. Choisissez un autre numéro.");
    }
    if (line.connectedAppId) fail(409, 'NUMBER_ALREADY_CONNECTED', 'Ce numéro est déjà attribué à une application.');
    if (line.status !== 'active') fail(409, 'NUMBER_NOT_ACTIVE', "Ce numéro n'est pas actif : il ne peut pas être attribué à une application.");

    const app = await ConnectedApp.create({
      companyId: oid(companyId), name: checkedName.value, phoneNumberId: line._id, phoneNumber: line.phoneNumber,
      status: 'pending', monthlyCapCents: null, createdBy: createdBy ? String(createdBy) : null, twilioNumberSid: line.twilioId,
    });
    // Prise atomique du numéro : deux créations simultanées ne peuvent pas prendre le même numéro.
    const claimed = await PhoneNumber.findOneAndUpdate(
      { _id: line._id, companyId: oid(companyId), connectedAppId: null, status: 'active' },
      { $set: { connectedAppId: app._id, connectedAppPreviousStatus: line.status, status: 'connected_app' } },
      { new: true },
    );
    if (!claimed) {
      await ConnectedApp.deleteOne({ _id: app._id });
      fail(409, 'NUMBER_ALREADY_CONNECTED', 'Ce numéro est déjà attribué à une application.');
    }

    const t = await tw();
    const main = t.mainAccountSid;
    const done = { subaccount: null, moved: false, keySid: null };
    try {
      const companyName = await deps.companyName(companyId);
      // 1. Sous-compte
      const sub = await t.createSubaccount(subaccountName(companyName, checkedName.value));
      done.subaccount = sub.sid;
      app.subaccountSid = sub.sid;
      await app.save();
      // 2. Adresse : celle déjà utilisée par le numéro (lue chez Twilio), recréée dans le sous-compte.
      const number = await t.fetchNumber(main, line.twilioId);
      app.mainAddressSid = number?.addressSid || null;
      app.mainBundleSid = number?.bundleSid || null;
      app.harxVoiceSnapshot = Object.fromEntries(VOICE_FIELDS.map((f) => [f, number?.[f] ?? '']));
      if (app.mainAddressSid) {
        const a = await t.fetchAddress(main, app.mainAddressSid);
        // NON VÉRIFIÉ : que Twilio accepte, pour un numéro FR, une adresse RECRÉÉE (et non l'adresse rattachée au dossier cloné).
        const created = await t.createAddress(sub.sid, {
          customerName: a.customerName, street: a.street, ...(a.streetSecondary ? { streetSecondary: a.streetSecondary } : {}),
          city: a.city, region: a.region, postalCode: a.postalCode, isoCountry: a.isoCountry,
          friendlyName: (a.friendlyName || `Adresse ${checkedName.value}`).slice(0, 64),
        });
        app.subAddressSid = created.sid;
      }
      // 3. Dossier réglementaire cloné dans le sous-compte.
      if (app.mainBundleSid) {
        const clone = await t.cloneBundle(app.mainBundleSid, sub.sid, `${checkedName.value} – ${line.phoneNumber}`);
        app.subBundleSid = clone.sid;
      }
      await app.save();
      // 4. Déplacement du numéro, puis retrait des réglages voix / SMS de HARX : l'application branche elle-même son webhook.
      await t.moveNumber({ fromAccountSid: main, pnSid: line.twilioId, toAccountSid: sub.sid, addressSid: app.subAddressSid, bundleSid: app.subBundleSid });
      done.moved = true;
      try {
        await t.updateNumber(sub.sid, line.twilioId, { voiceUrl: '', voiceFallbackUrl: '', voiceApplicationSid: '', statusCallback: '', smsUrl: '', smsApplicationSid: '' });
      } catch (e) {
        log.warn?.(`[applications] réglages HARX non retirés du numéro déplacé (${app._id}) : ${e?.message || e}`);
      }
      // 5. Clé restreinte (secret rendu une seule fois, jamais enregistré).
      const key = await createRestrictedKey(t, sub.sid, `${checkedName.value} (HARX)`, log);
      done.keySid = key.sid;
      app.apiKeySid = key.sid;
      app.status = 'active';
      await app.save();
      log.log?.(`[applications] application créée (${app._id}) pour l'entreprise ${companyId}.`);
      return { app: appView(app), apiKeySecret: key.secret };
    } catch (error) {
      log.error?.(`[applications] création échouée (${app._id}) : ${error?.message || error}`);
      await rollbackCreate({ t, app, line, done });
      if (error instanceof ConnectedAppError) throw error;
      fail(502, 'APP_CREATE_FAILED', "La création de l'application a échoué chez l'opérateur. Rien n'a été modifié : réessayez dans quelques minutes.", { twilioCode: error?.code || null });
    }
    return null;
  }

  async function rollbackCreate({ t, app, line, done }) {
    const { ConnectedApp, PhoneNumber } = await models();
    try {
      if (done.keySid) await t.deleteKey(done.subaccount, done.keySid);
      if (done.moved) {
        await t.moveNumber({ fromAccountSid: done.subaccount, pnSid: line.twilioId, toAccountSid: t.mainAccountSid, addressSid: app.mainAddressSid, bundleSid: app.mainBundleSid });
        if (app.harxVoiceSnapshot) await t.updateNumber(t.mainAccountSid, line.twilioId, app.harxVoiceSnapshot);
      }
      if (done.subaccount) await t.setAccountStatus(done.subaccount, 'closed');
    } catch (e) {
      log.error?.(`[applications] retour en arrière incomplet (${app._id}) : ${e?.message || e}`);
    }
    await PhoneNumber.updateOne({ _id: line._id, connectedAppId: app._id }, { $set: { connectedAppId: null, status: line.status }, $unset: { connectedAppPreviousStatus: 1 } });
    await ConnectedApp.updateOne({ _id: app._id }, { $set: { status: 'closed', closedAt: deps.now(), apiKeySid: null } });
  }

  /** Nouveau secret : nouvelle clé créée PUIS ancienne supprimée (l'ancien secret cesse aussitôt de fonctionner). */
  async function rotateSecret(companyId, appId) {
    const app = await loadApp(companyId, appId);
    const t = await tw();
    const key = await createRestrictedKey(t, app.subaccountSid, `${app.name} (HARX)`, log).catch((e) => {
      fail(502, 'APP_KEY_CREATE_FAILED', "Le nouveau secret n'a pas pu être créé. L'ancien reste valable : réessayez.", { twilioCode: e?.code || null });
    });
    const old = app.apiKeySid;
    app.apiKeySid = key.sid;
    await app.save();
    if (old) {
      try { await t.deleteKey(app.subaccountSid, old); } catch (e) {
        app.staleKeySids = [...(app.staleKeySids || []), old];
        await app.save();
        log.error?.(`[applications] ancienne clé non supprimée (${app._id}, ${old}) : ${e?.message || e}`);
      }
    }
    return { app: appView(app), apiKeySecret: key.secret };
  }

  async function setStatus(app, status, reason) {
    const t = await tw();
    await t.setAccountStatus(app.subaccountSid, status);
    app.status = status;
    app.suspendedReason = status === 'suspended' ? reason : null;
    app.suspendedAt = status === 'suspended' ? deps.now() : null;
    await app.save();
  }

  async function suspend(companyId, appId) {
    const app = await loadApp(companyId, appId);
    if (app.status !== 'suspended') await setStatus(app, 'suspended', 'manual');
    else if (app.suspendedReason !== 'manual') { app.suspendedReason = 'manual'; await app.save(); }
    return { app: appView(app) };
  }

  /** Reprise : refusée tant que le plafond du mois est atteint (le titulaire relève d'abord le plafond). */
  async function resume(companyId, appId) {
    const app = await loadApp(companyId, appId);
    if (app.status === 'active') return { app: appView(app) };
    const usage = await readUsage(app, 'this');
    if (usage && capReached(usage.billedCents, app.monthlyCapCents)) {
      fail(409, 'APP_CAP_REACHED', "Le plafond du mois est atteint : relevez-le (ou videz-le) pour reprendre l'application.", { usage });
    }
    await setStatus(app, 'active', null);
    return { app: appView(app, usage) };
  }

  /** Plafond (centimes, null = sans plafond). Relevé au-dessus de la consommation : l'application suspendue pour plafond reprend. */
  async function setCap(companyId, appId, value) {
    const checked = validateCap(value);
    if (!checked.ok) fail(400, 'APP_CAP_INVALID', checked.message);
    const app = await loadApp(companyId, appId);
    app.monthlyCapCents = checked.value;
    await app.save();
    const usage = await readUsage(app, 'this');
    if (usage) await applyCap(app, usage);
    return { app: appView(app, usage) };
  }

  /** Suspension / reprise selon le plafond (vérification périodique et changement de plafond). Une suspension manuelle n'est jamais levée ici. */
  async function applyCap(app, usage) {
    const reached = capReached(usage.billedCents, app.monthlyCapCents);
    if (app.status === 'active' && reached) {
      await setStatus(app, 'suspended', 'cap');
      log.warn?.(`[applications] plafond atteint, application suspendue (${app._id}) : ${usage.billedCents} ≥ ${app.monthlyCapCents} centimes d'euro.`);
      return 'suspended';
    }
    if (app.status === 'suspended' && app.suspendedReason === 'cap' && !reached) {
      await setStatus(app, 'active', null);
      log.log?.(`[applications] sous le plafond, application reprise (${app._id}).`);
      return 'resumed';
    }
    return 'unchanged';
  }

  /** Suppression : numéro rendu au compte principal (et à HARX), clé supprimée, sous-compte fermé. */
  async function remove(companyId, appId) {
    const app = await loadApp(companyId, appId);
    const { PhoneNumber } = await models();
    const t = await tw();
    const main = t.mainAccountSid;
    if (app.status === 'suspended') await t.setAccountStatus(app.subaccountSid, 'active').catch(() => {});
    try {
      await t.moveNumber({ fromAccountSid: app.subaccountSid, pnSid: app.twilioNumberSid, toAccountSid: main, addressSid: app.mainAddressSid, bundleSid: app.mainBundleSid });
    } catch (e) {
      if (app.status === 'suspended') await t.setAccountStatus(app.subaccountSid, 'suspended').catch(() => {});
      fail(502, 'APP_NUMBER_RETURN_FAILED', "Le numéro n'a pas pu être rendu à votre compte HARX : l'application n'est pas supprimée. Réessayez dans quelques minutes.", { twilioCode: e?.code || null });
    }
    if (app.harxVoiceSnapshot) {
      try { await t.updateNumber(main, app.twilioNumberSid, app.harxVoiceSnapshot); } catch (e) {
        log.error?.(`[applications] réglages HARX non rétablis sur le numéro (${app._id}) : ${e?.message || e}`);
      }
    }
    const line = await PhoneNumber.findOne({ _id: app.phoneNumberId, connectedAppId: app._id }).lean();
    await PhoneNumber.updateOne(
      { _id: app.phoneNumberId, connectedAppId: app._id },
      { $set: { connectedAppId: null, status: line?.connectedAppPreviousStatus || 'active' }, $unset: { connectedAppPreviousStatus: 1 } },
    );
    for (const sid of [app.apiKeySid, ...(app.staleKeySids || [])].filter(Boolean)) {
      try { await t.deleteKey(app.subaccountSid, sid); } catch (e) { log.warn?.(`[applications] clé ${sid} non supprimée : ${e?.message || e}`); }
    }
    try { await t.setAccountStatus(app.subaccountSid, 'closed'); } catch (e) { log.error?.(`[applications] sous-compte non fermé (${app._id}) : ${e?.message || e}`); }
    app.status = 'closed';
    app.apiKeySid = null;
    app.staleKeySids = [];
    app.closedAt = deps.now();
    await app.save();
    return { app: appView(app) };
  }

  /** Vérification périodique (≈ 15 min) : consommation du mois et plafond de chaque application active ou suspendue pour plafond. */
  async function checkCaps() {
    const { ConnectedApp } = await models();
    const apps = await ConnectedApp.find({ $or: [{ status: 'active' }, { status: 'suspended', suspendedReason: 'cap' }] });
    const result = { checked: 0, suspended: 0, resumed: 0, failed: 0 };
    for (const app of apps) {
      const usage = await readUsage(app, 'this');
      if (!usage) { result.failed += 1; continue; }
      result.checked += 1;
      try {
        app.lastUsage = { ...usage, at: deps.now() };
        const out = await applyCap(app, usage);
        if (out === 'suspended') result.suspended += 1;
        if (out === 'resumed') result.resumed += 1;
        if (out === 'unchanged') await app.save();
      } catch (e) {
        result.failed += 1;
        log.error?.(`[applications] plafond non appliqué (${app._id}) : ${e?.message || e}`);
      }
    }
    return result;
  }

  /**
   * Facturation du mois écoulé (au changement de mois) : une ligne de facture Stripe par application, sur le client Stripe de l'abonnement
   * d'offre actif, rattachée à cet abonnement (prochaine facture). Idempotent par application + mois (AppBillingPeriod).
   */
  async function billPreviousMonth() {
    const { ConnectedApp, AppBillingPeriod } = await models();
    const now = deps.now();
    const month = previousMonthKey(now);
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const apps = await ConnectedApp.find({
      subaccountSid: { $nin: [null, ''] }, createdAt: { $lt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) },
      $or: [{ status: { $in: ['active', 'suspended'] } }, { status: 'closed', closedAt: { $gte: monthStart } }],
    });
    const result = { month, invoiced: 0, skipped: 0, nothing: 0, mismatch: 0, failed: 0 };
    for (const app of apps) {
      const existing = await AppBillingPeriod.findOne({ appId: app._id, month }).lean();
      if (existing && existing.status !== 'pending' && existing.status !== 'failed') { result.skipped += 1; continue; }
      const usage = await readUsage(app, 'last');
      if (!usage) { result.failed += 1; continue; }
      const description = invoiceDescription(app.name, month);
      const base = {
        appId: app._id, companyId: app.companyId, month, costMicros: usage.costMicros, currency: usage.currency, usdEurRate: usage.usdEurRate, costEurMicros: usage.costEurMicros,
        billedCents: usage.billedCents ?? 0, billedCurrency: BILLING_CURRENCY,
        outboundMinutes: usage.outboundMinutes, inboundMinutes: usage.inboundMinutes, description,
      };
      let period;
      try {
        period = existing
          ? await AppBillingPeriod.findOneAndUpdate({ _id: existing._id }, { $set: { ...base, status: 'pending', error: null } }, { new: true })
          : await AppBillingPeriod.create({ ...base, status: 'pending' });
      } catch (e) {
        if (e?.code === 11000) { result.skipped += 1; continue; } // un autre passage a pris ce mois
        throw e;
      }
      const markPeriod = (status, extra = {}) => AppBillingPeriod.updateOne({ _id: period._id }, { $set: { status, ...extra } });
      if (usage.billedCents === null) {
        // Devise Twilio ni USD ni EUR : aucun taux décidé, rien n'est facturé.
        await markPeriod('currency_mismatch', { error: `Devise Twilio ${usage.currency || '?'} : aucun taux de conversion vers l'euro` });
        result.mismatch += 1;
        log.warn?.(`[applications] devise Twilio non convertible (${app._id}, ${month}) : ${usage.currency || '?'} ; non facturé.`);
        continue;
      }
      if (usage.billedCents <= 0) { await markPeriod('nothing_to_bill'); result.nothing += 1; continue; }
      try {
        const target = await deps.billingTarget(app.companyId);
        if (!target?.customerId) { await markPeriod('no_customer'); result.failed += 1; log.warn?.(`[applications] aucun client Stripe actif pour ${app.companyId} (${month}).`); continue; }
        const stripe = await deps.stripe();
        const customerCurrency = await stripe.customerCurrency(target.customerId);
        if (customerCurrency && customerCurrency !== BILLING_CURRENCY) {
          // Facturation en euros uniquement : un client Stripe déjà dans une autre devise ne peut pas recevoir une ligne en euros.
          await markPeriod('currency_mismatch', { error: `Client Stripe en ${customerCurrency} : la consommation est facturée en eur` });
          result.mismatch += 1;
          log.warn?.(`[applications] client Stripe en ${customerCurrency} (${app._id}, ${month}) : facturation en euros impossible ; non facturé.`);
          continue;
        }
        const item = await stripe.createInvoiceItem({
          customerId: target.customerId, subscriptionId: target.subscriptionId, amountCents: usage.billedCents, currency: BILLING_CURRENCY,
          description, metadata: { kind: 'connected_app_usage', appId: String(app._id), companyId: String(app.companyId), month },
          idempotencyKey: `connected-app-${app._id}-${month}`,
        });
        await markPeriod('invoiced', { stripeInvoiceItemId: item?.id || null });
        result.invoiced += 1;
      } catch (e) {
        await markPeriod('failed', { error: String(e?.message || e).slice(0, 300) });
        result.failed += 1;
        log.error?.(`[applications] facturation échouée (${app._id}, ${month}) : ${e?.message || e}`);
      }
    }
    return result;
  }

  return { list, create, rotateSecret, suspend, resume, setCap, remove, checkCaps, billPreviousMonth, applyCap };
}

let shared = null;
/** Service partagé (dépendances réelles). */
export const connectedAppsService = () => { shared = shared || createConnectedAppsService(); return shared; };
