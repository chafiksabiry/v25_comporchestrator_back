import mongoose from 'mongoose';
import { createLaunchOfferService } from './service.js';
import { createMongoStore } from './store.js';
import { launchEmail } from './emails.js';
import { callcenterTierFromMetadata, isNomadSubscriptionTier, isNomadTier } from '../callcenterTier.js';
import { currencyForCountry, pickCurrency } from '../currency.js';
import { clientIp } from '../../integrations/clientIp.js';
import { config } from '../../config/env.js';

/**
 * Service « 1 mois offert » branché sur la base, Stripe et les gardes NOMAD existantes (checkout/init). Instance unique, créée au
 * premier usage. Les tests construisent le service avec createLaunchOfferService et des doubles.
 */
const metadataOf = (m) => (m instanceof Map ? Object.fromEntries(m.entries()) : m && typeof m === 'object' ? m : {});
const tierOf = (sub) => callcenterTierFromMetadata(metadataOf(sub?.planId?.metadata));
const LIVE = ['active', 'trialing', 'past_due', 'unpaid'];
const UNPAID_STATUSES = ['past_due', 'unpaid'];

async function users() { return mongoose.connection.db.collection('users'); }

export async function defaultLaunchDeps() {
  const { stripeClient, stripeService } = await import('../stripeService.js');
  const { existingNomadSubscriptionGate, nomadSoloPaymentGate, normalizeChosenNumber, purchaseChosenNumberAfterPayment } = await import('../nomadSoloPayment.js');
  const { soloCheckoutEligibility } = await import('../numberAvailability.js');
  const { resolvePlanByPriceId, activateFromStripeCheckoutSession } = await import('../subscriptionFulfillment.js');
  const { findCompanyStripeCustomerId } = await import('../billingCustomer.js');
  const { Subscription } = await import('../../models/Subscription.js');
  const { SubscriptionPlan } = await import('../../models/SubscriptionPlan.js');
  const { IdentityVerification } = await import('../../models/IdentityVerification.js');
  const { PhoneNumber } = await import('../../models/PhoneNumber.js');
  const { default: CompanyPayment } = await import('../../models/CompanyPayment.js');
  const { isEmailConfigured, senderEmail, sendMail } = await import('../emailService.js');
  const { stampJourneyLater } = await import('../signupJourney.js');

  const account = async (userId) => {
    if (!mongoose.Types.ObjectId.isValid(String(userId))) return null;
    return (await users()).findOne({ _id: new mongoose.Types.ObjectId(String(userId)) }, { projection: { email: 1, fullName: 1 } });
  };
  const nomadSubs = async (companyIds) => (await Subscription.find({ companyId: { $in: companyIds.map(String) } }).populate('planId').lean())
    .filter((s) => isNomadTier(tierOf(s)));
  const soloSubOf = async (companyId) => {
    // Abonnement NOMAD ou EXPAT (16/12/2026) : mêmes exclusions et même parrainage ; le mois offert reste un mois NOMAD (resolvePlan).
    const subs = (await nomadSubs([companyId])).filter((s) => isNomadSubscriptionTier(tierOf(s)));
    return subs.find((s) => LIVE.includes(s.status)) || subs[0] || null;
  };

  return {
    store: await createMongoStore(),
    // Client résolu à chaque appel (Stripe non configuré : l'appel lève, la route répond 502/503 ; le service démarre quand même).
    stripe: new Proxy({}, { get: (_t, k) => stripeClient()[k] }),
    existingGate: (companyId) => existingNomadSubscriptionGate(companyId),
    eligibility: (req, companyId) => soloCheckoutEligibility(req, companyId),
    /** Pays de résidence / nationalité VÉRIFIÉS (collection serveur), comme à l'achat du numéro : même règle pour les 4 pays. */
    verifiedCountries: async (companyId) => (await (await import('../identity/service.js')).identityService()).verifiedCountriesFor(companyId),
    paymentGate: (req, args) => nomadSoloPaymentGate(req, args),
    normalizeChosen: normalizeChosenNumber,
    /** Clé de la personne vérifiée : empreinte HMAC du document (jamais le numéro en clair), sinon le dossier validé. */
    identityOf: async (companyId) => {
      const v = await IdentityVerification.findOne({ companyId: String(companyId), status: 'approved' }).sort({ updatedAt: -1 }).lean();
      if (!v) return null;
      return { key: v.fingerprints?.document ? `doc:${v.fingerprints.document}` : `verification:${v._id}` };
    },
    /**
     * Impayé NOMAD (Solo ou Traveler, statut Stripe `past_due` / `unpaid`) de cette société ou de toute société vérifiée avec le même
     * document. Décision du fondateur (02/12/2026) : être ancien abonné n'exclut plus du mois offert, seul un impayé l'empêche.
     */
    hasUnpaidNomad: async ({ companyId, identityKey }) => {
      const ids = new Set([String(companyId)]);
      if (identityKey?.startsWith('doc:')) {
        for (const c of await IdentityVerification.distinct('companyId', { 'fingerprints.document': identityKey.slice(4) })) ids.add(String(c));
      }
      return (await nomadSubs([...ids])).some((s) => UNPAID_STATUSES.includes(String(s.status)));
    },
    resolvePlan: async (priceId) => {
      let id = priceId ? String(priceId) : null;
      if (!id) {
        const plans = await SubscriptionPlan.find({ stripePriceId: { $exists: true, $ne: '' } }).lean();
        id = plans.find((p) => !String(p.stripePriceId).startsWith('harx_') && callcenterTierFromMetadata(metadataOf(p.metadata)) === 'nomad_solo')?.stripePriceId || null;
      }
      const resolved = id ? await resolvePlanByPriceId(id) : null;
      if (!resolved || callcenterTierFromMetadata(resolved.productMetadata ?? metadataOf(resolved.plan?.metadata)) !== 'nomad_solo') {
        throw new Error('NOMAD Solo price not found');
      }
      return { priceId: resolved.stripePriceId, amounts: resolved.amounts, baseCurrency: String(resolved.currency || 'eur').toLowerCase() };
    },
    currencyFor: (country, plan) => pickCurrency(currencyForCountry(country), plan.amounts, plan.baseCurrency),
    account,
    ensureCustomer: async ({ companyId, userId, email, name }) => {
      const existing = await findCompanyStripeCustomerId(companyId);
      if (existing) return existing;
      const c = await stripeClient().customers.create({ ...(email ? { email } : {}), ...(name ? { name } : {}), metadata: { companyId: String(companyId), userId: String(userId) } }, { idempotencyKey: `harx-launch-customer-${companyId}` });
      return c.id;
    },
    activateLocal: ({ userId, companyId, subscriptionId, customerId }) => activateFromStripeCheckoutSession({
      id: `launch_${subscriptionId}`, mode: 'subscription', client_reference_id: String(userId), metadata: { companyId: String(companyId) }, subscription: subscriptionId, customer: customerId,
    }),
    /** Numéro acheté tout de suite, par le même chemin qu'après un paiement (première ligne incluse), une seule fois. */
    purchaseNumber: async ({ companyId, userId, chosen, currency, redemptionId }) => {
      const payment = await CompanyPayment.create({
        companyId: new mongoose.Types.ObjectId(String(companyId)), purpose: 'subscription_upgrade', provider: 'stripe', amount: 0, currency,
        status: 'succeeded', providerRef: `launch_${redemptionId}`, fulfilledAt: new Date(),
        meta: { userId: String(userId), companyId: String(companyId), chosenNumber: chosen, launchOffer: '2026-12', redemptionId: String(redemptionId) },
      });
      stampJourneyLater({ userId, companyId }, 'number_chosen');
      return purchaseChosenNumberAfterPayment(payment);
    },
    nomadSubscriptionOf: soloSubOf,
    referrerSubscription: async (companyId) => {
      const s = await soloSubOf(companyId);
      if (!s) return null;
      let live = null;
      try { live = s.stripeSubscriptionId?.startsWith('sub_') ? await stripeClient().subscriptions.retrieve(s.stripeSubscriptionId) : null; } catch { live = null; }
      return {
        status: live?.status || s.status, cancelAtPeriodEnd: Boolean(live?.cancel_at_period_end ?? s.cancelAtPeriodEnd),
        customerId: (typeof live?.customer === 'object' ? live.customer?.id : live?.customer) || s.stripeCustomerId || null,
        priceId: live?.items?.data?.[0]?.price?.id || s.planId?.stripePriceId || null,
        currency: live?.currency || null,
      };
    },
    monthAmount: async ({ priceId, currency }) => {
      const r = await resolvePlanByPriceId(priceId);
      return r?.amounts?.[currency] ?? (String(r?.currency || '').toLowerCase() === currency ? r?.amountCents : null);
    },
    linesOf: (companyId) => PhoneNumber.find({ companyId: String(companyId) }).select('phoneNumber').lean(),
    hasCard: (customerId) => stripeService.hasUsablePaymentMethod(customerId),
    activeNomadOwners: async () => {
      const subs = (await Subscription.find({ status: { $in: ['active', 'trialing'] } }).populate('planId').lean()).filter((s) => isNomadSubscriptionTier(tierOf(s)));
      const out = [];
      for (const s of subs) out.push({ companyId: String(s.companyId), userId: String(s.userId), fullName: (await account(s.userId).catch(() => null))?.fullName || '' });
      return out;
    },
    sendEmail: async (kind, r) => {
      if (/^(0|false|off|no)$/i.test(String(process.env.LAUNCH_OFFER_EMAILS ?? '1'))) return false;
      if (!isEmailConfigured()) { console.warn('[mois-offert] e-mail non envoyé : envoi d’e-mails non configuré'); return false; }
      const u = await account(r.userId);
      if (!u?.email) return false;
      const m = launchEmail(kind, r);
      await sendMail({ sender: { email: senderEmail(), name: 'HARX' }, to: [{ email: u.email }], subject: m.subject, htmlContent: m.html, textContent: m.text });
      return true;
    },
    ipOf: (req) => (req ? clientIp(req) : ''),
    // Recette (annulation de test) : jamais avec une clé live ; abonnement local et cycle NOMAD mis à jour comme au webhook.
    stripeIsLive: () => /^(sk|rk)_live_/.test(String(config.stripeSecretKey || process.env.STRIPE_SECRET_KEY || '')),
    subscriptionEnded: async (sub) => (await import('../../controllers/subscriptionController.js')).handleStripeSubscriptionDeleted(sub),
    companyNames: async (ids) => {
      const valid = ids.filter((id) => mongoose.Types.ObjectId.isValid(String(id))).map((id) => new mongoose.Types.ObjectId(String(id)));
      if (!valid.length) return {};
      const rows = await mongoose.connection.db.collection('companies').find({ _id: { $in: valid } }, { projection: { name: 1 } }).toArray();
      return Object.fromEntries(rows.map((c) => [String(c._id), c.name || null]));
    },
  };
}

let instance = null;
export async function launchOfferService() {
  if (!instance) instance = createLaunchOfferService(await defaultLaunchDeps());
  return instance;
}
/** Réservé aux tests. */
export function setLaunchOfferServiceForTests(svc) { instance = svc; }

/** Réserve des numéros (lecture pour le stock) : numéros d'un mois offert arrêté, gardés 30 jours. Jamais bloquant. */
const dbReady = () => mongoose.connection?.readyState === 1;

export async function reservedLaunchNumbers(numbers, now = Date.now()) {
  if (!dbReady()) return new Set();
  try {
    const store = await createMongoStore();
    return await store.reservedAmong(numbers, now);
  } catch {
    return new Set();
  }
}

/** Le numéro a-t-il déjà été retiré à cette personne vérifiée après un mois offert ? (checkout/init : jamais redonné). */
export async function numberWithheldFrom(companyId, phoneNumber) {
  if (!dbReady()) return false;
  try {
    const store = await createMongoStore();
    const reserve = await store.findReserve(phoneNumber);
    if (!reserve) return false;
    const { IdentityVerification } = await import('../../models/IdentityVerification.js');
    const v = await IdentityVerification.findOne({ companyId: String(companyId), status: 'approved' }).sort({ updatedAt: -1 }).lean();
    if (!v) return false;
    const key = v.fingerprints?.document ? `doc:${v.fingerprints.document}` : `verification:${v._id}`;
    return (reserve.identityKeys || []).includes(key);
  } catch {
    return false;
  }
}

/** Fin de la réserve d'un numéro (cycle de vie NOMAD : la résiliation chez Twilio ne compte qu'après la réserve), ou null. */
export async function launchReserveUntil(phoneNumber) {
  if (!dbReady()) return null;
  try {
    const store = await createMongoStore();
    const r = await store.findReserve(phoneNumber);
    return r?.until ? new Date(r.until).getTime() : null;
  } catch {
    return null;
  }
}
