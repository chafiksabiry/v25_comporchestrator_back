import Stripe from 'stripe';
import { config } from '../config/env.js';
import { withoutPromotion } from './checkoutNoPromotion.js';
import { resolveStripeLocale } from './stripeLocale.js';
import { priceAmounts } from './currency.js';
import { INCLUDED_MINUTES_BY_TIER, callcenterTierFromMetadata } from './callcenterTier.js';

let stripeOverride = null;
/** Réservé aux tests : injecte un faux client Stripe (null pour revenir au vrai). */
export function __setStripeClientForTests(client) { stripeOverride = client; }

function getStripe() {
  if (stripeOverride) return stripeOverride;
  if (!config.stripeSecretKey) {
    const err = new Error('Stripe not configured (STRIPE_SECRET_KEY)');
    err.code = 'STRIPE_NOT_CONFIGURED';
    throw err;
  }
  return new Stripe(config.stripeSecretKey);
}

/** Client Stripe brut (opération « 1 mois offert » : abonnement d'essai côté serveur, solde client du parrain). Lève si non configuré. */
export function stripeClient() { return getStripe(); }

let sharedClient = null;
/** Client Stripe partagé (réutilisé pour le cache des prix de sièges) ; null si Stripe n'est pas configuré. */
function getSharedClient() {
  if (!config.stripeSecretKey) return null;
  if (!sharedClient || sharedClient.key !== config.stripeSecretKey) {
    sharedClient = { key: config.stripeSecretKey, client: new Stripe(config.stripeSecretKey) };
  }
  return sharedClient.client;
}

/**
 * Create a one-shot Stripe Checkout Session for company purchases
 * (wallet deposit, minutes pack, phone line).
 *
 * @param {object} opts
 * @param {number} opts.amountCents   Charge amount in the smallest currency unit.
 * @param {string} opts.currency      ISO currency (eur, usd…).
 * @param {string} opts.productName   Human-readable description shown in checkout.
 * @param {string} opts.successUrl    Where Stripe redirects after payment.
 * @param {string} opts.cancelUrl     Where Stripe redirects on cancel.
 * @param {string} opts.clientReferenceId  Our internal CompanyPayment id (used to reconcile).
 * @param {object} [opts.metadata]
 * @param {string} [opts.locale]  Langue de l'interface (voir stripeLocale.js) ; anglais par défaut.
 */
async function createOneShotCheckoutSession({
  amountCents,
  currency,
  productName,
  successUrl,
  cancelUrl,
  clientReferenceId,
  metadata = {},
  captureMethod = 'automatic',
  customerId = null,
  invoiceDescription = null,
  locale = null,
  uiMode = null
}) {
  const manual = captureMethod === 'manual';
  // Paiement intégré dans HARX (même fenêtre que l'abonnement NOMAD, 27/11/2026) : pas de redirection, confirmation par le portail.
  const embedded = uiMode === 'embedded';
  // Facture téléchargeable pour les achats ponctuels. Non activée en capture manuelle (autorisation puis capture
  // différée après commande du numéro) : le comportement de la facture Checkout y est incertain et ne doit pas casser l'achat.
  const invoiceCreation = manual ? {} : {
    invoice_creation: {
      enabled: true,
      invoice_data: {
        description: String(invoiceDescription || productName).slice(0, 500),
        metadata: { ...(metadata.purpose ? { purpose: String(metadata.purpose) } : {}), ...(metadata.companyId ? { companyId: String(metadata.companyId) } : {}) }
      }
    }
  };
  return getStripe().checkout.sessions.create({
    mode: 'payment',
    locale: resolveStripeLocale(locale),
    ...(customerId ? { customer: customerId } : {}),
    ...invoiceCreation,
    payment_method_types: ['card'],
    line_items: [
      {
        price_data: {
          currency: (currency || 'eur').toLowerCase(),
          product_data: { name: productName },
          unit_amount: amountCents
        },
        quantity: 1
      }
    ],
    ...(embedded ? { ui_mode: 'embedded_page', redirect_on_completion: 'never' } : { success_url: successUrl, cancel_url: cancelUrl }),
    client_reference_id: String(clientReferenceId),
    ...(manual ? { payment_intent_data: { capture_method: 'manual' } } : {}),
    // Code de test du fondateur (18/12/2026) : pas en capture manuelle, où un total à 0 € n'a pas de paiement à prélever.
    ...(manual ? {} : { allow_promotion_codes: true }),
    metadata: {
      paymentId: String(clientReferenceId),
      ...metadata
    }
  });
}

function paymentIntentFromSession(session) {
  const pi = session?.payment_intent;
  if (!pi) return null;
  if (typeof pi === 'string') return { id: pi, status: null };
  return pi;
}

/** Paramètres Stripe de l'abonnement d'une ligne (voir createPhoneLineSubscription). Fonction pure, testée sans Stripe. */
function buildPhoneLineSubscriptionParams({ customerId, productId, amountCents, currency, firstCycleAt, metadata = {} }) {
  return {
    customer: customerId,
    items: [{
      price_data: {
        currency: String(currency || 'eur').toLowerCase(),
        product: productId,
        unit_amount: amountCents,
        recurring: { interval: 'month' },
      },
    }],
    trial_end: Math.floor(new Date(firstCycleAt).getTime() / 1000),
    proration_behavior: 'none',
    trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
    collection_method: 'charge_automatically',
    payment_behavior: 'error_if_incomplete',
    metadata,
  };
}

let phoneLineProductIdCache = null;
/** Montants par devise du prix STRIPE_PRICE_PHONE_LINE (lecture seule, mis en cache 10 minutes) : `currency_options` comprises. */
let phoneLinePriceAmountsCache = null;
const PHONE_LINE_PRICE_CACHE_MS = 10 * 60 * 1000;

/**
 * Montants (centimes) du prix Stripe de la ligne, par devise prise en charge, ex. { eur: 1499, usd: 1499, gbp: 1499, cad: 2150 }.
 * Prix non configuré (absent ou valeur factice) : {}. Lève si Stripe ne répond pas.
 */
async function getPhoneLinePriceAmounts({ now = Date.now() } = {}) {
  const priceId = String(config.stripePricePhoneLine || '').trim();
  if (!priceId.startsWith('price_') || priceId.includes('placeholder')) return {};
  if (phoneLinePriceAmountsCache && phoneLinePriceAmountsCache.priceId === priceId && now - phoneLinePriceAmountsCache.at < PHONE_LINE_PRICE_CACHE_MS) {
    return phoneLinePriceAmountsCache.amounts;
  }
  const price = await getStripe().prices.retrieve(priceId, { expand: ['currency_options'] });
  const amounts = priceAmounts(price);
  phoneLinePriceAmountsCache = { priceId, amounts, at: now };
  return amounts;
}

/** Pour les tests : oublie les montants du prix de la ligne. */
function resetPhoneLinePriceAmountsCache() { phoneLinePriceAmountsCache = null; }

/** Produit Stripe de la ligne : STRIPE_PRODUCT_PHONE_LINE, sinon le produit du prix STRIPE_PRICE_PHONE_LINE existant. */
async function resolvePhoneLineProductId() {
  if (config.stripeProductPhoneLine) return config.stripeProductPhoneLine;
  if (phoneLineProductIdCache) return phoneLineProductIdCache;
  const priceId = config.stripePricePhoneLine;
  if (!priceId || priceId === 'price_phone_line_placeholder') {
    const err = new Error('Produit Stripe de la ligne introuvable : définissez STRIPE_PRODUCT_PHONE_LINE ou STRIPE_PRICE_PHONE_LINE.');
    err.code = 'STRIPE_PHONE_LINE_PRODUCT_MISSING';
    throw err;
  }
  const price = await getStripe().prices.retrieve(priceId);
  const productId = typeof price.product === 'string' ? price.product : price.product?.id;
  if (!productId) {
    const err = new Error(`Le prix Stripe ${priceId} n'a pas de produit.`);
    err.code = 'STRIPE_PHONE_LINE_PRODUCT_MISSING';
    throw err;
  }
  phoneLineProductIdCache = productId;
  return productId;
}

async function captureCheckoutSession(sessionId) {
  const session = await retrieveSession(sessionId);
  const pi = paymentIntentFromSession(session);
  if (!pi?.id) {
    const err = new Error('Stripe session has no payment intent to capture.');
    err.code = 'STRIPE_NOT_CAPTURABLE';
    throw err;
  }
  const intent = pi.status
    ? pi
    : await getStripe().paymentIntents.retrieve(pi.id);
  if (intent.status === 'succeeded') return intent;
  if (intent.status !== 'requires_capture') {
    const err = new Error(`Stripe payment is ${intent.status} and cannot be captured.`);
    err.code = 'STRIPE_NOT_CAPTURABLE';
    throw err;
  }
  return getStripe().paymentIntents.capture(intent.id);
}

/**
 * État réel d'un paiement Checkout : 'captured' (encaissé), 'refunded' (encaissé puis remboursé), 'authorized' (autorisé, pas
 * encaissé), 'canceled', ou 'unknown'. `payment_status = paid` seul ne suffit pas : il reste vrai après un remboursement.
 */
async function getCheckoutPaymentState(sessionId) {
  const session = await getStripe().checkout.sessions.retrieve(sessionId, { expand: ['payment_intent.latest_charge'] });
  const pi = session?.payment_intent;
  if (!pi || typeof pi !== 'object') return session?.payment_status === 'paid' ? 'captured' : 'unknown';
  const charge = pi.latest_charge && typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
  if (pi.status === 'succeeded') return charge && (charge.refunded || Number(charge.amount_refunded) > 0) ? 'refunded' : 'captured';
  if (pi.status === 'requires_capture') return 'authorized';
  if (pi.status === 'canceled') return 'canceled';
  return 'unknown';
}

async function cancelCheckoutAuthorization(sessionId) {
  const session = await retrieveSession(sessionId);
  const pi = paymentIntentFromSession(session);
  if (!pi?.id) return null;
  const intent = pi.status
    ? pi
    : await getStripe().paymentIntents.retrieve(pi.id);
  if (intent.status === 'requires_capture' || intent.status === 'requires_confirmation') {
    return getStripe().paymentIntents.cancel(intent.id);
  }
  return intent;
}

async function retrieveSession(sessionId) {
  // latest_charge déplié : un remboursement (charge.refunded / amount_refunded) se lit sans appel supplémentaire.
  return getStripe().checkout.sessions.retrieve(sessionId, {
    expand: ['payment_intent.latest_charge']
  });
}

/**
 * Refund a one-shot Checkout Session in full. Used when the downstream
 * provisioning fails after the customer has already been charged (e.g.
 * Twilio rejects the number with regulatory error 21649). Throws if
 * Stripe cannot identify a captured PaymentIntent for the session.
 *
 * @param {string} sessionId  Stripe Checkout Session id (cs_...).
 * @param {object} [opts]
 * @param {string} [opts.reason]  Free-form reason saved on the refund.
 * @returns {Promise<import('stripe').Stripe.Refund>}
 */
async function refundCheckoutSession(sessionId, { reason } = {}) {
  if (!sessionId) {
    const err = new Error('sessionId is required to issue a refund.');
    err.code = 'STRIPE_REFUND_NO_SESSION';
    throw err;
  }

  const session = await retrieveSession(sessionId);
  const paymentIntentId = typeof session.payment_intent === 'string'
    ? session.payment_intent
    : session.payment_intent?.id;

  if (!paymentIntentId) {
    const err = new Error(`Stripe session ${sessionId} has no PaymentIntent to refund.`);
    err.code = 'STRIPE_REFUND_NO_PAYMENT_INTENT';
    throw err;
  }

  return getStripe().refunds.create({
    payment_intent: paymentIntentId,
    reason: 'requested_by_customer',
    metadata: reason ? { reason } : undefined
  });
}

function isConfigured() {
  return Boolean(config.stripeSecretKey);
}

/**
 * Case/spacing-insensitive metadata lookup
 * (Stripe keys like "ACTIVE GIGS", "ACTIVE GIGS (Up to)", "COMMUNICATION MINUTES Included", …).
 */
function asMetadataObject(meta) {
  if (!meta) return {};
  if (meta instanceof Map) return Object.fromEntries(meta.entries());
  if (typeof meta === 'object') return meta;
  return {};
}

/** "ACTIVE LOCAL NUMBER (Included)" → "activelocalnumberincluded" */
function normalizeMetaKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * First metadata entry whose key equals or starts with a candidate.
 * Covers: ACTIVE GIGS, Active GIGs, ACTIVE REPS, COMMUNICATION MINUTES Included,
 * AI TOKEN (Million), ACTIVE LOCAL NUMBER (Included), Active local numbers.
 */
function metaFind(meta, ...candidates) {
  const source = asMetadataObject(meta);
  const wanted = candidates.map(normalizeMetaKey).filter(Boolean);
  const entries = Object.entries(source);
  for (const w of wanted) {
    for (const [key, value] of entries) {
      if (normalizeMetaKey(key) === w) return { key, value };
    }
  }
  for (const w of wanted) {
    for (const [key, value] of entries) {
      if (normalizeMetaKey(key).startsWith(w)) return { key, value };
    }
  }
  return null;
}

function metaGet(meta, ...candidates) {
  return metaFind(meta, ...candidates)?.value;
}

/** "120", "1.5", "1 Million" → first number. Null when the value has no digits. */
function parseMetaNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  const match = String(value ?? '').match(/(\d+(?:[.,]\d+)?)/);
  if (!match) return null;
  const n = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function metaKeyLooksLike(metaKey, ...prefixes) {
  const nk = String(metaKey || '').toLowerCase().replace(/[_\s-]+/g, '');
  return prefixes.some((p) => nk.startsWith(String(p).toLowerCase().replace(/[_\s-]+/g, '')));
}

/**
 * Plan feature bullets = Stripe Catalog "marketing features" only.
 * Quotas / limits stay in product.metadata (returned separately).
 */
export function extractStripeProductFeatures(product) {
  if (!product || typeof product === 'string') return [];

  const marketing = Array.isArray(product.marketing_features)
    ? product.marketing_features
        .map((f) => String(f?.name || f || '').trim())
        .filter(Boolean)
    : [];
  if (marketing.length) return [...new Set(marketing)];

  // Fallback only if Catalog marketing list is empty.
  const meta = product.metadata && typeof product.metadata === 'object' ? product.metadata : {};
  if (meta.features) {
    try {
      const parsed = JSON.parse(meta.features);
      if (Array.isArray(parsed)) {
        return [...new Set(parsed.map((x) => String(x).trim()).filter(Boolean))];
      }
    } catch {
      return [
        ...new Set(
          String(meta.features)
            .split(/[\n|;,]/)
            .map((s) => s.trim())
            .filter(Boolean)
        ),
      ];
    }
  }

  return Object.keys(meta)
    .filter((k) => /^feature[_-]?\d+$/i.test(k))
    .sort((a, b) => Number(a.replace(/\D/g, '')) - Number(b.replace(/\D/g, '')))
    .map((k) => String(meta[k]).trim())
    .filter(Boolean);
}

export function extractStripeProductLimits(product) {
  if (!product || typeof product === 'string') return {};
  const meta = asMetadataObject(product.metadata);
  const out = {};
  const gigs = parseMetaNumber(metaGet(meta, 'ACTIVE GIGS', 'Active GIGs', 'maxGigs'));
  const reps = parseMetaNumber(metaGet(meta, 'ACTIVE REPS', 'Active REPs', 'maxReps'));
  const minutes = parseMetaNumber(
    metaGet(meta, 'COMMUNICATION MINUTES Included', 'COMMUNICATION MINUTES', 'communication minutes')
  );
  const localNumbers = parseMetaNumber(
    metaGet(
      meta,
      'ACTIVE LOCAL NUMBER (Included)',
      'ACTIVE LOCAL NUMBER',
      'ACTIVE LOCAL NUMBERS',
      'Active local numbers'
    )
  );
  if (gigs != null) out.maxGigs = Math.round(gigs);
  if (reps != null) out.maxReps = Math.round(reps);
  if (minutes != null) out.communicationMinutes = Math.round(minutes);
  // NOMAD (120 min) et NOMAD Traveler (30 min) : minutes incluses fixées par règle de gestion (26/11/2026), quelle que soit la métadonnée.
  const forcedMinutes = INCLUDED_MINUTES_BY_TIER[callcenterTierFromMetadata(meta)];
  if (forcedMinutes != null) out.communicationMinutes = forcedMinutes;
  if (localNumbers != null) out.activeLocalNumbers = Math.round(localNumbers);

  const aiEntry = metaFind(meta, 'AI TOKEN (Million)', 'AI TOKEN');
  if (aiEntry && String(aiEntry.value ?? '').trim()) {
    out.aiToken = String(aiEntry.value).trim();
    const amount = parseMetaNumber(aiEntry.value);
    if (amount != null) {
      const inMillions = /million/i.test(aiEntry.key) || /million/i.test(out.aiToken);
      out.aiTokensIncluded = Math.round(inMillions ? amount * 1_000_000 : amount);
    }
  }

  for (const [key] of Object.entries(meta)) {
    if (metaKeyLooksLike(key, 'ACTIVE REPS') && /per\s*gig/i.test(key)) {
      out.repsPerGig = true;
    }
    if (metaKeyLooksLike(key, 'ACTIVE GIGS') && /up\s*to/i.test(key)) {
      out.gigsUpTo = true;
    }
  }
  return out;
}

/**
 * Public pricing bullets: quotas from metadata first, then Catalog marketing features.
 */
export function buildStripePlanDisplayFeatures(product) {
  const marketing = extractStripeProductFeatures(product);
  const limits = extractStripeProductLimits(product);
  const quotas = [];

  if (limits.maxGigs != null) {
    quotas.push(
      limits.gigsUpTo
        ? `Active GIGs: up to ${limits.maxGigs}`
        : `Active GIGs: ${limits.maxGigs}`
    );
  }
  if (limits.maxReps != null) {
    quotas.push(
      limits.repsPerGig
        ? `Active REPs: up to ${limits.maxReps} per Gig`
        : `Active REPs: ${limits.maxReps}`
    );
  }
  if (limits.communicationMinutes != null) {
    quotas.push(`Communication minutes: ${limits.communicationMinutes}`);
  }
  if (limits.activeLocalNumbers != null) {
    quotas.push(`Active local numbers: ${limits.activeLocalNumbers}`);
  }
  if (limits.aiToken) {
    quotas.push(`AI tokens: ${limits.aiToken}`);
  }

  const seen = new Set(quotas.map((q) => q.toLowerCase()));
  const out = [...quotas];
  for (const line of marketing) {
    const trimmed = String(line).trim();
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    // Prefer metadata quotas over any marketing bullets that duplicate them.
    if (limits.maxGigs != null && /^active\s+gigs?\b/i.test(trimmed)) continue;
    if (limits.maxReps != null && /^active\s+reps?\b/i.test(trimmed)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/** 'live' | 'test' | 'unknown' */
function getStripeMode() {
  const key = String(config.stripeSecretKey || '');
  if (key.startsWith('sk_live_')) return 'live';
  if (key.startsWith('sk_test_')) return 'test';
  return 'unknown';
}

function isTestLiveMismatchError(err) {
  const message = String(err?.message || err?.raw?.message || '').toLowerCase();
  return (
    message.includes('similar object exists in test mode')
    || message.includes('similar object exists in live mode')
    || (message.includes('no such price') && message.includes('live mode key'))
    || (message.includes('no such price') && message.includes('test mode key'))
  );
}

/** Stripe Catalog renames (DB may still say GROWTH while product is RUNNER). */
const PLAN_NAME_ALIASES = {
  STARTER: ['STARTER'],
  GROWTH: ['GROWTH', 'RUNNER'],
  RUNNER: ['RUNNER', 'GROWTH'],
  SCALE: ['SCALE', 'SCALER'],
  SCALER: ['SCALER', 'SCALE'],
};

function planNameCandidates(planName) {
  const key = String(planName || '').trim().toUpperCase();
  if (!key) return [];
  const aliases = PLAN_NAME_ALIASES[key];
  return aliases ? [...aliases] : [key];
}

function productMatchesPlanName(productName, planName) {
  const product = String(productName || '').trim().toUpperCase();
  if (!product) return false;
  return planNameCandidates(planName).some(
    (alias) => product === alias || product.includes(alias) || alias.includes(product)
  );
}

function configuredPriceIdForPlanName(planName) {
  const key = String(planName || '').trim().toUpperCase();
  const map = {
    STARTER: config.stripePriceStarter,
    GROWTH: config.stripePriceGrowth,
    RUNNER: config.stripePriceGrowth,
    SCALE: config.stripePriceScale,
    SCALER: config.stripePriceScale,
  };
  const id = map[key];
  if (!id || !String(id).startsWith('price_') || id.includes('placeholder')) {
    return null;
  }
  return id;
}

/**
 * Ensure priceId exists in the Stripe account matching STRIPE_SECRET_KEY (test vs live).
 * Falls back to STRIPE_PRICE_* env vars and active Stripe prices by product name
 * (including aliases GROWTH↔RUNNER, SCALE↔SCALER).
 */
async function resolveSubscriptionPriceId({ priceId, planName }) {
  const stripe = getStripe();
  const mode = getStripeMode();

  const tryId = async (candidate) => {
    if (!candidate || !String(candidate).startsWith('price_')) return null;
    try {
      const price = await stripe.prices.retrieve(candidate);
      if (!price?.active) return null;
      return candidate;
    } catch (err) {
      if (isTestLiveMismatchError(err)) return { mismatch: true, candidate };
      console.warn(`[stripe] lecture du tarif ${candidate} impossible :`, err?.code || err?.type || '', err?.message || err);
      return null;
    }
  };

  let resolved = await tryId(priceId);
  if (typeof resolved === 'string') return resolved;

  const fromEnv = configuredPriceIdForPlanName(planName);
  if (fromEnv && fromEnv !== priceId) {
    resolved = await tryId(fromEnv);
    if (typeof resolved === 'string') return resolved;
  }

  const candidates = planNameCandidates(planName);
  if (candidates.length) {
    try {
      const prices = await stripe.prices.list({ active: true, limit: 100, expand: ['data.product'] });
      const match = prices.data.find((p) =>
        productMatchesPlanName(p.product?.name, planName)
      );
      if (match?.id) return match.id;
    } catch (err) {
      console.warn('[stripe] resolveSubscriptionPriceId list failed:', err.message);
    }
  }

  const err = new Error(
    mode === 'live'
      ? `Le tarif Stripe « ${priceId} » est introuvable / inactif (plan ${planName || '?'}). Vérifiez STRIPE_PRICE_* et le produit Catalog (GROWTH/RUNNER, SCALE/SCALER).`
      : `Le tarif Stripe « ${priceId} » est en mode live alors que STRIPE_SECRET_KEY est en test. Alignez les price_id et la clé Stripe (test/live).`
  );
  err.code = 'STRIPE_PRICE_MODE_MISMATCH';
  throw err;
}

export const stripeService = {
  isConfigured,
  getSharedClient,
  createOneShotCheckoutSession,
  retrieveSession,
  captureCheckoutSession,
  cancelCheckoutAuthorization,
  getCheckoutPaymentState,
  refundCheckoutSession,
  createCheckoutSession: async (userId, priceId, successUrl, cancelUrl, metadata = {}, currency = null, { locale = null } = {}) => {
    try {
      const session = await getStripe().checkout.sessions.create(withoutPromotion({
        payment_method_types: ['card'],
        line_items: [
          {
            price: priceId,
            quantity: 1,
          },
        ],
        mode: 'subscription',
        // Prix multi-devises : la devise choisie (montant de cette devise dans currency_options, ex. CAD 29,99 pour Nomad Solo).
        ...(currency ? { currency: String(currency).toLowerCase() } : {}),
        locale: resolveStripeLocale(locale),
        // Pas d'essai : la carte est demandée dès qu'il y a un montant à payer (prix du catalogue, sans remise).
        payment_method_collection: 'if_required',
        success_url: successUrl,
        cancel_url: cancelUrl,
        redirect_on_completion: 'always',
        client_reference_id: userId.toString(),
        metadata: {
          userId: userId.toString(),
          ...metadata
        },
        subscription_data: {
          metadata: {
            userId: userId.toString(),
            ...metadata
          },
        },
      }));
      return session;
    } catch (error) {
      console.error('Error creating Stripe checkout session:', error);
      throw error;
    }
  },

  /**
   * Create an EMBEDDED Stripe Checkout Session (UI rendered inside HARX as a modal).
   * No redirect: the front uses onComplete + confirm endpoint.
   */
  createEmbeddedSubscriptionSession: async (userId, priceId, metadata = {}, currency = null, { locale = null } = {}) => {
    return getStripe().checkout.sessions.create(withoutPromotion({
      ui_mode: 'embedded_page',
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [{ price: priceId, quantity: 1 }],
      ...(currency ? { currency: String(currency).toLowerCase() } : {}),
      locale: resolveStripeLocale(locale),
      // Pas d'essai : carte demandée dès qu'il y a un montant à payer (voir createCheckoutSession).
      payment_method_collection: 'if_required',
      redirect_on_completion: 'never',
      client_reference_id: userId.toString(),
      metadata: { userId: userId.toString(), ...metadata },
      subscription_data: {
        metadata: { userId: userId.toString(), ...metadata },
      },
    }));
  },

  /** Métadonnées du produit Stripe d'un prix ; null si le prix est illisible (Stripe non configuré, prix inconnu). */
  priceProductMetadata: async (priceId) => {
    try {
      const price = await getStripe().prices.retrieve(String(priceId), { expand: ['product'] });
      const product = price?.product;
      return product && typeof product === 'object' ? product.metadata || {} : null;
    } catch (err) {
      console.warn('[subscription] priceProductMetadata:', err?.message);
      return null;
    }
  },

  handleWebhook: async (signature, rawBody) => {
    try {
      if (!config.stripeWebhookSecret) {
        throw new Error('STRIPE_WEBHOOK_SECRET is not configured in environment.');
      }
      // Log only a short prefix to confirm WHICH secret is loaded without
      // leaking the credential itself. Makes it trivial to spot test/live or
      // dashboard-vs-CLI secret mismatches in production logs.
      const secretPrefix = String(config.stripeWebhookSecret).slice(0, 8);
      const bodyKind = Buffer.isBuffer(rawBody)
        ? `Buffer(${rawBody.length})`
        : typeof rawBody;
      console.log(
        '[stripe-webhook] verifying signature (secret=%s…, body=%s)',
        secretPrefix,
        bodyKind
      );
      const event = getStripe().webhooks.constructEvent(
        rawBody,
        signature,
        config.stripeWebhookSecret
      );
      return event;
    } catch (error) {
      console.error('Error handling Stripe webhook:', error);
      throw error;
    }
  },

  getPublicPlans: async () => {
    try {
      const stripe = getStripe();
      const prices = await stripe.prices.list({
        active: true,
        expand: ['data.product', 'data.currency_options'],
        limit: 100,
      });

      const active = prices.data.filter((p) => {
        const product = p.product;
        if (!product || typeof product === 'string') return false;
        return product.active !== false;
      });

      // Re-fetch each product so marketing_features + description are complete
      // (expand on prices.list can omit Catalog marketing fields).
      // Lectures EN PARALLÈLE (une par produit) : lues l'une après l'autre, elles faisaient attendre environ 2 s chaque appel de
      // GET /api/subscriptions/plans, donc l'affichage du prix et de la devise sur les pages publiques (Nomad, Cloud).
      const productIds = [...new Set(active.map((price) => price.product.id))];
      const products = await Promise.all(productIds.map((id) => stripe.products.retrieve(id)));
      const productCache = new Map(productIds.map((id, i) => [id, products[i]]));
      for (const price of active) {
        price.product = productCache.get(price.product.id);
      }

      return active;
    } catch (error) {
      console.error('Error fetching plans from Stripe:', error);
      throw error;
    }
  },

  /** Retrieve one price + full product (used when missing from the active list cache). */
  retrievePriceWithProduct: async (priceId) => {
    if (!priceId || !String(priceId).startsWith('price_')) return null;
    const stripe = getStripe();
    const price = await stripe.prices.retrieve(priceId, { expand: ['product', 'currency_options'] });
    if (!price?.active) return null;
    let product = price.product;
    if (!product || typeof product === 'string') {
      product = await stripe.products.retrieve(String(product || price.product));
    } else {
      product = await stripe.products.retrieve(product.id);
    }
    if (product?.active === false) return null;
    price.product = product;
    return price;
  },

  getSubscription: async (subscriptionId) => {
    return await getStripe().subscriptions.retrieve(subscriptionId);
  },

  /** Résilie un abonnement Stripe tout de suite (celui qu'un changement d'offre vient de remplacer). */
  cancelSubscription: async (subscriptionId) => {
    return await getStripe().subscriptions.cancel(subscriptionId);
  },

  /**
   * PAY-19: does this Stripe customer have a payment method Stripe can charge
   * off-session (default on the customer, or at least one card on file)?
   */
  /**
   * Devise FIXÉE d'un client Stripe (en minuscules), ou null : Stripe la fixe au premier abonnement ou à la première facture,
   * et refuse ensuite tout abonnement dans une autre devise sur ce client. Client supprimé ou sans devise : null.
   */
  getCustomerCurrency: async (customerId) => {
    if (!customerId) return null;
    const customer = await getStripe().customers.retrieve(customerId);
    if (!customer || customer.deleted) return null;
    return customer.currency ? String(customer.currency).toLowerCase() : null;
  },

  hasUsablePaymentMethod: async (customerId) => {
    if (!customerId) return false;
    const stripe = getStripe();
    const customer = await stripe.customers.retrieve(customerId);
    if (customer?.deleted) return false;
    if (customer?.invoice_settings?.default_payment_method) return true;
    const methods = await stripe.paymentMethods.list({ customer: customerId, type: 'card', limit: 1 });
    return methods.data.length > 0;
  },

  /**
   * PAY-19: recurring monthly charge for a phone line past its free trial.
   * `error_if_incomplete` makes Stripe attempt the first charge synchronously
   * against the customer's default payment method and throw if it fails,
   * instead of leaving the subscription in a dangling `incomplete` state.
   */
  createRecurringSubscription: async ({ customerId, priceId, metadata = {} }) => {
    return getStripe().subscriptions.create({
      customer: customerId,
      items: [{ price: priceId }],
      collection_method: 'charge_automatically',
      payment_behavior: 'error_if_incomplete',
      metadata,
    });
  },

  /**
   * Abonnement mensuel d'UNE ligne (offres Call Centre) : prix EN LIGNE (price_data) sur le produit existant « Ligne
   * téléphonique — Abonnement mensuel » (aucun prix Stripe à créer), montant et devise fixés à l'achat, premier cycle
   * décalé à `firstCycleAt` (le 1er mois est déjà payé à l'achat) sans prorata. `error_if_incomplete` : Stripe lève si
   * le client ne peut pas être débité plus tard ; la clé d'idempotence évite tout doublon en cas de nouvel essai.
   */
  /**
   * Applications connectées (04/12/2026) : consommation du mois écoulé (coût opérateur + 30 %) ajoutée comme ligne en attente sur le
   * client Stripe, rattachée à son abonnement d'offre (`subscription`) : elle est prélevée avec la prochaine facture de cet abonnement.
   * La clé d'idempotence (application + mois) évite tout doublon en cas de nouvel essai.
   */
  createAppUsageInvoiceItem: async ({ customerId, subscriptionId = null, amountCents, currency, description, metadata = {}, idempotencyKey }) => {
    return getStripe().invoiceItems.create(
      {
        customer: customerId,
        amount: amountCents,
        currency: String(currency).toLowerCase(),
        description,
        metadata,
        ...(subscriptionId ? { subscription: subscriptionId } : {}),
      },
      idempotencyKey ? { idempotencyKey } : undefined
    );
  },

  getPhoneLinePriceAmounts,
  resetPhoneLinePriceAmountsCache,

  createPhoneLineSubscription: async ({ customerId, amountCents, currency, firstCycleAt, metadata = {}, idempotencyKey }) => {
    const productId = await resolvePhoneLineProductId();
    return getStripe().subscriptions.create(
      buildPhoneLineSubscriptionParams({ customerId, productId, amountCents, currency, firstCycleAt, metadata }),
      idempotencyKey ? { idempotencyKey } : undefined
    );
  },

  buildPhoneLineSubscriptionParams,

  /** Abonnements de ligne portant metadata.phoneNumberId = lineId (retrouver un orphelin dont l'id n'a pas été enregistré). */
  findPhoneLineSubscriptionIds: async (lineId) => {
    const safe = String(lineId).replace(/[^a-zA-Z0-9]/g, '');
    // La recherche Stripe n'accepte pas de mélanger AND et OR : filtre sur la métadonnée, statuts triés ici.
    const res = await getStripe().subscriptions.search({ query: `metadata['phoneNumberId']:'${safe}'`, limit: 10 });
    return (res?.data || []).filter((x) => ['active', 'trialing', 'past_due', 'unpaid', 'incomplete'].includes(x.status)).map((x) => x.id);
  },

  /** Résilie l'abonnement d'une ligne tout de suite. `prorate` / `invoiceNow` false : ni prorata ni facture finale. */
  cancelPhoneLineSubscription: async (subscriptionId, { prorate = false, invoiceNow = false } = {}) => {
    return getStripe().subscriptions.cancel(subscriptionId, { prorate, invoice_now: invoiceNow });
  },

  getStripeMode,
  isTestLiveMismatchError,
  resolveSubscriptionPriceId,
  extractStripeProductFeatures,
  extractStripeProductLimits,
  buildStripePlanDisplayFeatures,
};
