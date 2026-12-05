import crypto from 'crypto';
import {
  CHANNEL_CODES, CHANNEL_LABELS, ERR, LAUNCH_METADATA_KEY, LAUNCH_OFFER_END, LAUNCH_OFFER_ID, LAUNCH_POOLS, MAX_REFERRAL_MONTHS,
  NUMBER_RESERVE_MS, REASON_OF, REFERRAL_CHANNEL_BY_COUNTRY, REFERRAL_CLAWBACK_MS, REFERRAL_POOL_BY_COUNTRY,
  STATUS_OF, addOneCalendarMonth, errorBody, firstNameOf, launchOfferOpen, normCountry, normalizeCode, offerStatus, poolHasRoom,
  randomReferralCode, referralCodeBase, referralCodeCandidate, totalCap,
} from './config.js';
import { sameNumberZone } from '../../utils/numberZone.js';

/**
 * Service de l'opération « 1 mois offert » + parrainage (NOTE.md §2 à §7, décisions du 01/12/2026). Toutes les dépendances
 * (base, Stripe, gardes NOMAD existantes, achat du numéro, e-mails) sont injectées : les tests tournent sans base ni Stripe.
 *
 * Règles :
 *  - place prise à l'ACTIVATION (jamais à la saisie) : réserve du pays / du canal (un code parrain n'a plus de limite de filleuls,
 *    décision du 03/12/2026 ; son compteur `used` reste tenu pour le suivi) ; toute prise est rendue si une étape suivante échoue ;
 *  - numéro attribué seulement dans un pays de résidence ou de nationalité VÉRIFIÉ, même règle pour FR, US, GB et CA (03/12/2026) ;
 *  - une fois par personne vérifiée (empreinte du document, index unique) et par société ; jamais pour un ancien abonné NOMAD ;
 *  - pays du code = pays du numéro choisi (codes de canal) ; codes parrains valables dans les 4 pays NOMAD, réserve du pays ;
 *  - abonnement Stripe créé côté serveur, sans Checkout : trial_end = activation + 1 mois calendaire, arrêt sans carte ;
 *  - parrain : 1 mois (solde client Stripe, sa devise) au PREMIER paiement > 0 de chaque filleul, 3 au plus, idempotent ; rien si le
 *    parrain a arrêté ; annulé si remboursement / contestation du filleul sous 30 jours ; suspendu si un signal de fraude existe ;
 *  - code parrain créé dès l'activation réussie (03/12/2026), en plus de l'ouverture de la carte et de la tâche horaire.
 */
export class LaunchError extends Error {
  constructor(code, status, extra = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}
const refuse = (code, extra) => new LaunchError(code, STATUS_OF[code] || 409, extra);
/** Refus d'une garde existante ({status, body}) relayé tel quel. */
class PassThrough extends Error {
  constructor(status, body) { super(body?.code || 'refused'); this.status = status; this.body = body; }
}

const ACTIVE_SUB = ['active', 'trialing', 'past_due', 'unpaid'];
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 32);
const iso = (d) => (d ? new Date(d).toISOString() : null);
const subIdOfInvoice = (inv) => {
  const s = inv?.subscription ?? inv?.parent?.subscription_details?.subscription ?? inv?.lines?.data?.[0]?.subscription ?? null;
  return s && typeof s === 'object' ? s.id : s;
};
const metaOfInvoice = (inv) => inv?.subscription_details?.metadata || inv?.parent?.subscription_details?.metadata || {};
const customerIdOf = (x) => (x && typeof x === 'object' ? x.id : x) || null;

export function createLaunchOfferService(deps) {
  const store = deps.store;
  const now = () => (deps.now ? deps.now() : Date.now());
  const env = deps.env || process.env;
  const log = deps.log || ((...a) => console.log('[mois-offert]', ...a));
  const warn = deps.warn || ((...a) => console.warn('[mois-offert]', ...a));
  const isOpen = () => launchOfferOpen({ env, now: now() });

  /** État d'un code pour la vérification publique et l'activation (sans prendre de place). */
  async function inspectCode(raw) {
    const code = normalizeCode(raw);
    if (!code) return { code, error: ERR.UNKNOWN };
    if (!isOpen()) {
      // Opération close : un code connu « a expiré » (T4), un code inconnu reste inconnu.
      const known = await store.findCode(code);
      return { code, doc: known, error: known ? (now() >= LAUNCH_OFFER_END.getTime() ? ERR.EXPIRED : ERR.CLOSED) : ERR.UNKNOWN };
    }
    const doc = await store.findCode(code);
    if (!doc) return { code, error: ERR.UNKNOWN };
    if (doc.active === false) return { code, doc, error: ERR.EXPIRED };
    if (doc.kind === 'referral') {
      // Aucune limite de filleuls par code (03/12/2026) : « complet » seulement si toutes les réserves des pays sont prises.
      const pools = await store.listPools();
      const anyRoom = pools.some((p) => Object.values(REFERRAL_POOL_BY_COUNTRY).includes(p.pool) && poolHasRoom(p));
      if (!anyRoom) return { code, doc, error: ERR.FULL };
      return { code, doc };
    }
    const pool = (await store.listPools()).find((p) => p.pool === doc.pool);
    if (!poolHasRoom(pool)) return { code, doc, error: ERR.FULL };
    return { code, doc };
  }

  function publicCheck({ code, doc, error }) {
    if (error) return { valid: false, code, reason: REASON_OF[error] || 'unknown', errorCode: error, ...pickMsg(error) };
    return {
      valid: true,
      code,
      kind: doc.kind,
      country: doc.kind === 'channel' ? doc.country : null,
      channel: doc.kind === 'channel' ? doc.channel : null,
      ...(doc.kind === 'referral' ? { referrerFirstName: doc.referrerFirstName || null } : {}),
      endsAt: LAUNCH_OFFER_END.toISOString(),
      offerOpen: true,
    };
  }
  const pickMsg = (error) => { const b = errorBody(error); return { message: b.message, messages: b.messages }; };

  async function checkCode(raw) {
    return publicCheck(await inspectCode(raw));
  }

  /**
   * PUT /saved-code. `companyId` null = inscription web, la société n'existe pas encore : le code est gardé pour l'utilisateur
   * (`userId`) et retrouvé par me() / activate() quand il est titulaire de sa société. Ne prend aucune place.
   */
  async function saveCode({ companyId, userId, code: raw }) {
    if (!companyId && !userId) throw new LaunchError('forbidden', 403);
    if (raw == null || String(raw).trim() === '') {
      await store.setSavedCode(companyId, userId, null);
      return { savedCode: null };
    }
    const inspected = await inspectCode(raw);
    if (inspected.error === ERR.UNKNOWN) throw refuse(ERR.UNKNOWN);
    await store.setSavedCode(companyId, userId, inspected.code);
    return { savedCode: inspected.code, check: publicCheck(inspected) };
  }

  /**
   * Mois offert RÉELLEMENT déjà obtenu par cette personne vérifiée ou cette société. Décision du fondateur (02/12/2026) : un ancien
   * abonné NOMAD à jour de ses paiements peut en profiter ; seul un impayé l'empêche (voir hasUnpaid).
   */
  async function alreadyServed({ companyId, identityKey }) {
    if (identityKey && (await store.findRedemption({ identityKey }))) return true;
    return Boolean(await store.findRedemption({ companyId: String(companyId) }));
  }
  /** Impayé NOMAD (abonnement `past_due` / `unpaid`) de cette société ou d'une autre société vérifiée avec le même document. */
  const hasUnpaid = async ({ companyId, identityKey }) => Boolean(await deps.hasUnpaidNomad({ companyId, identityKey }));

  /**
   * POST /activate. `req` sert aux gardes NOMAD existantes (jeton) ; `access` = titulaire contrôlé par la route.
   * @returns {Promise<object>} réponse 201
   */
  async function activate({ req, access, body = {} }) {
    const companyId = String(access.companyId);
    const userId = String(access.userId);
    if (!isOpen()) throw refuse(ERR.CLOSED);
    const raw = body.code != null && String(body.code).trim() !== '' ? body.code : await store.getSavedCode(companyId, userId);
    const inspected = await inspectCode(raw);
    if (inspected.error) throw refuse(inspected.error);
    const codeDoc = inspected.doc;

    // Gardes NOMAD de checkout/init, dans le même ordre : abonnement existant, identité vérifiée, puis numéro (essai + disponibilité).
    const existing = await deps.existingGate(companyId);
    if (!existing.ok) throw new PassThrough(existing.status, existing.body);
    const eligibility = await deps.eligibility(req, companyId);
    if (!eligibility.ok) throw new PassThrough(eligibility.status, eligibility.body);
    const chosen = deps.normalizeChosen(body.chosenNumber);
    if (!chosen) throw new PassThrough(400, { error: 'Chosen number required', code: 'CHOSEN_NUMBER_REQUIRED' });
    const country = normCountry(chosen.country);
    let pool; let channel;
    if (codeDoc.kind === 'channel') {
      if (normCountry(codeDoc.country) !== country) throw refuse(ERR.COUNTRY, { codeCountry: codeDoc.country, chosenCountry: country });
      pool = codeDoc.pool; channel = codeDoc.channel;
    } else {
      pool = REFERRAL_POOL_BY_COUNTRY[country]; channel = REFERRAL_CHANNEL_BY_COUNTRY[country];
      if (!pool) throw refuse(ERR.COUNTRY, { codeCountry: null, chosenCountry: country });
      if (String(codeDoc.referrerCompanyId) === companyId) throw refuse(ERR.ALREADY_USED);
    }
    // Pays du numéro = pays de résidence ou de nationalité VÉRIFIÉ, même règle pour les 4 pays (FR, US, GB, CA ; zone +1 US/CA
    // partagée comme partout). Contrôle identique à celui de l'achat du numéro (nomadSoloPayment.buyChosen), fait AVANT toute prise de
    // place : la garde de paiement applique encore la zone Europe aux sociétés hors NOMAD Solo (FR/GB), ce qui laissait activer un mois
    // offert avec un numéro FR ou GB qu'on ne pouvait pas attribuer ensuite.
    let verified;
    try { verified = await deps.verifiedCountries(companyId); } catch {
      throw new PassThrough(503, { error: 'Identity verification lookup failed', code: 'IDENTITY_LOOKUP_FAILED', retryable: true });
    }
    if (!verified?.verified) throw new PassThrough(409, { error: 'Identity documents are not verified', code: 'IDENTITY_NOT_VERIFIED' });
    const verifiedCountries = (verified.countries || []).map(normCountry);
    if (!verifiedCountries.some((c) => sameNumberZone(c, country))) {
      throw new PassThrough(403, { error: 'Country not allowed', code: 'COUNTRY_NOT_ALLOWED', allowedCountries: verifiedCountries, chosenCountry: country });
    }
    const gate = await deps.paymentGate(req, { companyId, userId, chosenNumber: body.chosenNumber });
    if (!gate.ok) throw new PassThrough(gate.status, gate.body);

    const identity = await deps.identityOf(companyId);
    if (!identity?.key) throw new PassThrough(403, { error: 'Identity not verified', code: 'IDENTITY_NOT_VERIFIED' });
    const identityKey = identity.key;
    if (await alreadyServed({ companyId, identityKey })) throw refuse(ERR.ALREADY_USED);
    if (await hasUnpaid({ companyId, identityKey })) throw refuse(ERR.UNPAID);
    // Numéro gardé en réserve après un mois offert arrêté : jamais redonné à la même personne vérifiée.
    const reserve = await store.findReserve(chosen.phoneNumber);
    if (reserve && (new Date(reserve.until).getTime() > now() || (reserve.identityKeys || []).includes(identityKey))) {
      throw new PassThrough(409, { error: 'Number no longer available', code: 'NUMBER_NO_LONGER_AVAILABLE' });
    }

    const account = (await deps.account(userId).catch(() => null)) || {};
    const firstName = firstNameOf(account.fullName);
    const ipHash = deps.ipOf ? sha(deps.ipOf(req) || '') : null;
    const deviceHash = req?.headers?.['x-harx-device'] ? sha(req.headers['x-harx-device']) : null;
    const flags = [];
    if (codeDoc.kind === 'referral') {
      if (codeDoc.referrerIdentityKey && codeDoc.referrerIdentityKey === identityKey) flags.push('same_identity_as_referrer');
      if (ipHash && codeDoc.referrerIpHash && codeDoc.referrerIpHash === ipHash) flags.push('same_ip_as_referrer');
    }

    // 1) Identité + société (index uniques), 2) place du code parrain, 3) réserve : chaque prise rendue si la suite échoue.
    const ins = await store.insertRedemption({
      offer: LAUNCH_OFFER_ID, code: inspected.code, kind: codeDoc.kind, channel, country, pool, companyId, userId, firstName,
      identityKey, referrerCode: codeDoc.kind === 'referral' ? inspected.code : null, referrerCompanyId: codeDoc.referrerCompanyId || null,
      phoneNumber: chosen.phoneNumber, ipHash, deviceHash, flags, status: 'activating',
    });
    if (!ins.ok) throw refuse(ERR.ALREADY_USED);
    const redemptionId = ins.id;
    const undo = [() => store.deleteRedemption(redemptionId)];
    const rollback = async () => { for (const f of undo.reverse()) { try { await f(); } catch (e) { warn('retour arrière incomplet :', e?.message || e); } } };
    try {
      if (codeDoc.kind === 'referral') {
        // Compteur de suivi sans plafond (`null`) : refusé seulement si le code a été désactivé.
        if (!(await store.takeCodeSlot(inspected.code, null))) throw refuse(ERR.EXPIRED);
        undo.push(() => store.releaseCodeSlot(inspected.code));
      }
      if (!(await store.takePool(pool))) throw refuse(ERR.FULL);
      undo.push(() => store.releasePool(pool));
    } catch (e) {
      await rollback();
      throw e;
    }

    // Abonnement Stripe côté serveur (aucune session Checkout, aucun code promo Stripe).
    let plan; let customerId; let subscription;
    const activatedAt = new Date(now());
    const trialEndsAt = addOneCalendarMonth(activatedAt);
    try {
      plan = await deps.resolvePlan(body.priceId);
      const currency = deps.currencyFor(country, plan);
      customerId = await deps.ensureCustomer({ companyId, userId, email: account.email, name: account.fullName, country });
      subscription = await deps.stripe.subscriptions.create({
        customer: customerId,
        items: [{ price: plan.priceId }],
        currency,
        trial_end: Math.floor(trialEndsAt.getTime() / 1000),
        trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
        payment_settings: { save_default_payment_method: 'on_subscription' },
        metadata: {
          [LAUNCH_METADATA_KEY]: LAUNCH_OFFER_ID, userId, companyId, code: inspected.code, country, channel,
          redemptionId, ...(codeDoc.referrerCompanyId ? { referrerCompanyId: String(codeDoc.referrerCompanyId) } : {}),
        },
      }, { idempotencyKey: `harx-launch-${redemptionId}` });
      undo.push(() => deps.stripe.subscriptions.cancel(subscription.id));
      plan.currency = currency;
    } catch (e) {
      warn(`activation ${redemptionId} : Stripe en échec, place rendue :`, e?.message || e);
      await rollback();
      throw new LaunchError('LAUNCH_STRIPE_FAILED', 502, { retryable: true });
    }
    try {
      await deps.activateLocal({ userId, companyId, subscriptionId: subscription.id, customerId });
    } catch (e) {
      warn(`activation ${redemptionId} : enregistrement de l'abonnement en échec, abonnement Stripe arrêté et place rendue :`, e?.message || e);
      await rollback();
      throw new LaunchError('LAUNCH_STATE_UNAVAILABLE', 503, { retryable: true });
    }
    const priceCents = plan.amounts?.[plan.currency] ?? null;
    await store.updateRedemption(redemptionId, {
      status: 'trialing', stripeCustomerId: customerId, subscriptionId: subscription.id, currency: String(plan.currency).toUpperCase(),
      priceCents, activatedAt, trialEndsAt,
    });
    log(`mois offert activé : société ${companyId}, code ${inspected.code}, canal ${channel}, jusqu'au ${trialEndsAt.toISOString()}`);

    let numberPurchase = null;
    try {
      numberPurchase = await deps.purchaseNumber({ companyId, userId, chosen, currency: String(plan.currency).toUpperCase(), redemptionId });
      await store.updateRedemption(redemptionId, { numberPurchase });
    } catch (e) {
      warn(`achat du numéro après activation ${redemptionId} en échec :`, e?.message || e);
      numberPurchase = { status: 'failed', code: 'NUMBER_PURCHASE_FAILED', phoneNumber: chosen.phoneNumber };
    }
    await store.setSavedCode(companyId, userId, null).catch(() => undefined);
    // Code parrain créé TOUT DE SUITE (décision du 03/12/2026) : prénom du compte, personne vérifiée, empreinte IP. Jamais bloquant :
    // en cas d'échec, l'ouverture de la carte (GET /referral) et la tâche horaire le créent ensuite.
    let referralCode = null;
    try {
      referralCode = (await ensureReferralCode({ companyId, userId, firstName, identityKey, ipHash }))?.code || null;
    } catch (e) {
      warn(`code parrain de ${companyId} non créé à l'activation (réessayé plus tard) :`, e?.message || e);
    }
    // Jamais bloquant : e-mail 1 (T15), qui reprend le code parrain déjà créé.
    Promise.resolve().then(() => sendWelcome(redemptionId)).catch(() => undefined);
    return {
      activated: true, code: inspected.code, channel, country, trialEndsAt: iso(trialEndsAt), currency: String(plan.currency).toUpperCase(),
      priceCents, subscriptionStatus: subscription.status || 'trialing', numberPurchase, referralCode,
    };
  }

  /** Code parrain NOMAD+prénom de cet abonné (créé au premier appel, jamais réutilisé). */
  async function ensureReferralCode({ companyId, userId, firstName, identityKey = null, ipHash = null }) {
    const existing = await store.findReferralCodeOfCompany(companyId);
    if (existing) {
      if (ipHash && existing.referrerIpHash !== ipHash) await store.updateCode(existing.code, { referrerIpHash: ipHash });
      return existing;
    }
    const base = referralCodeBase(firstName);
    const doc = (code) => ({
      code, kind: 'referral', country: null, channel: null, pool: null, used: 0, active: true, creditsGranted: 0,
      referrerUserId: String(userId || ''), referrerCompanyId: String(companyId), referrerFirstName: firstName || null,
      referrerIdentityKey: identityKey, referrerIpHash: ipHash,
    });
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const code = base ? referralCodeCandidate(base, attempt) : randomReferralCode(deps.random);
      if (await store.insertCode(doc(code))) return store.findCode(code);
      // Insertion refusée parce que la société a déjà son code (course entre deux appels) : on le relit.
      const mine = await store.findReferralCodeOfCompany(companyId);
      if (mine) return mine;
    }
    throw new Error('referral code generation exhausted');
  }

  async function referralView(companyId) {
    const doc = await store.findReferralCodeOfCompany(companyId);
    if (!doc) return null;
    const reds = (await store.listRedemptions({ referrerCode: doc.code })).filter((r) => r.status !== 'activating');
    const credits = await store.listCredits({ referrerCode: doc.code });
    const count = reds.length;
    // Plus de limite de filleuls (03/12/2026) : le code ne ferme qu'à la fin de l'opération (ou parrain non abonné, myReferral).
    const closedReason = !isOpen() ? 'offer_ended' : null;
    return {
      code: doc.code,
      closed: Boolean(closedReason),
      closedReason,
      referrals: reds.map((r) => ({ firstName: r.firstName || null, country: r.country, status: r.status === 'paid' ? 'paying' : r.status === 'stopped' ? 'stopped' : 'signed_up', activatedAt: iso(r.activatedAt) })),
      count,
      maxReferrals: null,
      monthsEarned: credits.filter((c) => c.status === 'granted').length,
      maxMonths: MAX_REFERRAL_MONTHS,
      shareUrl: `/nomad/inscription?code=${doc.code}`,
    };
  }

  /** GET /referral : crée le code si la société a un abonnement NOMAD actif. */
  async function myReferral({ companyId, userId, req }) {
    const nomad = await deps.nomadSubscriptionOf(companyId);
    const existing = await store.findReferralCodeOfCompany(companyId);
    if (!existing) {
      if (!nomad || !ACTIVE_SUB.includes(nomad.status)) return null;
      const account = (await deps.account(userId).catch(() => null)) || {};
      const identity = await deps.identityOf(companyId).catch(() => null);
      await ensureReferralCode({ companyId, userId, firstName: firstNameOf(account.fullName), identityKey: identity?.key || null, ipHash: deps.ipOf ? sha(deps.ipOf(req) || '') : null });
    } else if (deps.ipOf && req) {
      await ensureReferralCode({ companyId, userId, firstName: existing.referrerFirstName, ipHash: sha(deps.ipOf(req) || '') });
    }
    const view = await referralView(companyId);
    if (view && (!nomad || !ACTIVE_SUB.includes(nomad.status)) && !view.closed) { view.closed = true; view.closedReason = 'not_subscribed'; }
    return view;
  }

  function redemptionView(r) {
    if (!r || r.status === 'activating') return null;
    const end = r.trialEndsAt ? new Date(r.trialEndsAt).getTime() : null;
    return {
      code: r.code, channel: r.channel, country: r.country, status: r.status, activatedAt: iso(r.activatedAt), trialEndsAt: iso(r.trialEndsAt),
      cardAdded: Boolean(r.cardAddedAt), cardAddedAt: iso(r.cardAddedAt),
      reminderDue: r.status === 'trialing' && !r.cardAddedAt && end != null && end - now() <= 3 * 24 * 3600 * 1000 && end > now(),
      phoneNumber: r.phoneNumber || null, currency: r.currency || null, priceCents: r.priceCents ?? null,
    };
  }

  async function me({ companyId, userId, req }) {
    const redemption = await store.findRedemption({ companyId: String(companyId) });
    const savedCode = await store.getSavedCode(companyId, userId);
    let eligible = true; let ineligibleReason = null;
    if (redemption && redemption.status !== 'activating') { eligible = false; ineligibleReason = 'ALREADY_USED'; }
    else if (!isOpen()) { eligible = false; ineligibleReason = 'CLOSED'; }
    else {
      const nomad = await deps.nomadSubscriptionOf(companyId).catch(() => null);
      if (nomad && ACTIVE_SUB.includes(nomad.status)) { eligible = false; ineligibleReason = 'SUBSCRIBED'; }
      else {
        const identity = await deps.identityOf(companyId).catch(() => null);
        if (identity?.key && (await alreadyServed({ companyId, identityKey: identity.key }))) { eligible = false; ineligibleReason = 'ALREADY_USED'; }
        else if (await hasUnpaid({ companyId, identityKey: identity?.key || null }).catch(() => false)) { eligible = false; ineligibleReason = 'UNPAID'; }
      }
    }
    return {
      offer: offerStatus({ env, now: now() }),
      savedCode,
      savedCodeCheck: savedCode ? await checkCode(savedCode) : null,
      eligible,
      ineligibleReason,
      redemption: redemptionView(redemption),
      referral: await myReferral({ companyId, userId, req }).catch(() => null),
    };
  }

  // ---- Carte ----------------------------------------------------------------------------------------------------------------
  async function currentTrial(companyId) {
    const r = await store.findRedemption({ companyId: String(companyId) });
    if (!r || r.status === 'activating' || !r.subscriptionId) throw new LaunchError('LAUNCH_REDEMPTION_NOT_FOUND', 404);
    return r;
  }

  async function cardSetup({ companyId, locale }) {
    const r = await currentTrial(companyId);
    if (r.status !== 'trialing') throw new LaunchError('LAUNCH_CARD_NOT_NEEDED', 409);
    // Checkout intégré en mode `setup` (doc Stripe « Set up future payments ») : aucun montant, aucun code promo ; la carte est
    // rattachée au client Stripe du mois offert, puis posée comme moyen de paiement par défaut (confirm / webhook).
    const session = await deps.stripe.checkout.sessions.create({
      mode: 'setup',
      ui_mode: deps.embeddedUiMode || 'embedded_page',
      customer: r.stripeCustomerId,
      currency: String(r.currency || 'eur').toLowerCase(),
      payment_method_types: ['card'],
      redirect_on_completion: 'never',
      ...(locale ? { locale } : {}),
      metadata: { [LAUNCH_METADATA_KEY]: LAUNCH_OFFER_ID, redemptionId: r.id, companyId: String(companyId), subscriptionId: r.subscriptionId },
      setup_intent_data: { metadata: { [LAUNCH_METADATA_KEY]: LAUNCH_OFFER_ID, redemptionId: r.id, subscriptionId: r.subscriptionId } },
    });
    return { clientSecret: session.client_secret, sessionId: session.id, uiMode: 'embedded' };
  }

  /** Session `setup` terminée -> carte par défaut de l'abonnement et du client. Idempotent (confirm du navigateur + webhook). */
  async function applySetupSession(session, { companyId = null } = {}) {
    if (session?.mode !== 'setup' || session?.metadata?.[LAUNCH_METADATA_KEY] !== LAUNCH_OFFER_ID) return { applied: false, reason: 'not_launch' };
    const r = await store.findRedemption({ subscriptionId: String(session.metadata.subscriptionId || '') });
    if (!r || String(r.id) !== String(session.metadata.redemptionId)) return { applied: false, reason: 'unknown_redemption' };
    if (companyId && String(r.companyId) !== String(companyId)) throw new LaunchError('forbidden', 403);
    if (customerIdOf(session.customer) && customerIdOf(session.customer) !== r.stripeCustomerId) return { applied: false, reason: 'customer_mismatch' };
    if (session.status !== 'complete') throw new LaunchError('LAUNCH_CARD_NOT_COMPLETED', 402);
    const si = typeof session.setup_intent === 'object' && session.setup_intent ? session.setup_intent : await deps.stripe.setupIntents.retrieve(session.setup_intent);
    const pm = customerIdOf(si?.payment_method);
    if (!pm) throw new LaunchError('LAUNCH_CARD_NOT_COMPLETED', 402);
    await deps.stripe.subscriptions.update(r.subscriptionId, { default_payment_method: pm });
    await deps.stripe.customers.update(r.stripeCustomerId, { invoice_settings: { default_payment_method: pm } });
    const at = r.cardAddedAt ? new Date(r.cardAddedAt) : new Date(now());
    let fingerprint = null;
    try { fingerprint = (await deps.stripe.paymentMethods.retrieve(pm))?.card?.fingerprint || null; } catch { fingerprint = null; }
    await store.updateRedemption(r.id, { cardAddedAt: at, ...(fingerprint ? { cardFingerprint: fingerprint } : {}) });
    if (fingerprint) {
      const same = (await store.listRedemptions({ cardFingerprint: fingerprint })).filter((x) => x.id !== r.id);
      if (same.length) {
        await store.addRedemptionFlags(r.id, ['same_card']);
        for (const x of same) await store.addRedemptionFlags(x.id, ['same_card']);
      }
    }
    return { applied: true, cardAdded: true, cardAddedAt: iso(at), trialEndsAt: iso(r.trialEndsAt) };
  }

  async function cardConfirm({ companyId, sessionId }) {
    if (!sessionId) throw new LaunchError('LAUNCH_CARD_NOT_COMPLETED', 400);
    const session = await deps.stripe.checkout.sessions.retrieve(String(sessionId), { expand: ['setup_intent'] });
    const out = await applySetupSession(session, { companyId });
    if (!out.applied) throw new LaunchError('LAUNCH_REDEMPTION_NOT_FOUND', 404);
    return { cardAdded: true, cardAddedAt: out.cardAddedAt, trialEndsAt: out.trialEndsAt };
  }

  // ---- Parrain -------------------------------------------------------------------------------------------------------------
  /** Crédit d'un mois au parrain pour CE filleul : une seule fois (index unique), 3 au plus par code. */
  async function grantReferralCredit(redemption) {
    if (!redemption?.referrerCode) return { status: 'none' };
    const ins = await store.insertCredit({
      redemptionId: String(redemption.id), referrerCode: redemption.referrerCode, referrerCompanyId: redemption.referrerCompanyId,
      refereeCompanyId: redemption.companyId, status: 'pending',
    });
    const credit = await store.findCredit({ redemptionId: String(redemption.id) });
    if (!ins.ok && credit?.status !== 'pending') return { status: credit?.status || 'unknown', idempotent: true };
    return settleCredit(credit, redemption);
  }

  async function settleCredit(credit, redemption) {
    if ((redemption.flags || []).length && credit.reason !== 'admin_granted') {
      await store.updateCredit(credit.id, { status: 'suspended', reason: `flags:${redemption.flags.join(',')}` }, { status: 'pending' });
      return { status: 'suspended' };
    }
    const ref = await deps.referrerSubscription(redemption.referrerCompanyId);
    if (!ref || !ACTIVE_SUB.includes(ref.status) || ref.cancelAtPeriodEnd || !ref.customerId) {
      await store.updateCredit(credit.id, { status: 'skipped', reason: 'referrer_stopped' }, { status: 'pending' });
      return { status: 'skipped', reason: 'referrer_stopped' };
    }
    if (!credit.counted) {
      // Prise du compteur « 3 mois » réservée à un seul traitement (webhook rejoué, tâche horaire en parallèle).
      if (!(await store.updateCredit(credit.id, { counted: true }, { counted: false, status: 'pending' }))) return { status: 'pending', busy: true };
      if (!(await store.takeCreditSlot(redemption.referrerCode, MAX_REFERRAL_MONTHS))) {
        await store.updateCredit(credit.id, { status: 'skipped', reason: 'max_months', counted: false }, { status: 'pending' });
        return { status: 'skipped', reason: 'max_months' };
      }
    }
    const currency = String(ref.currency || 'eur').toLowerCase();
    let amount;
    try {
      amount = await deps.monthAmount({ priceId: ref.priceId, currency });
      if (!Number.isFinite(amount) || amount <= 0) throw new Error('month amount unknown');
      const tx = await deps.stripe.customers.createBalanceTransaction(ref.customerId, {
        amount: -amount, currency,
        description: 'HARX Nomad : 1 mois offert (parrainage)',
        metadata: { [LAUNCH_METADATA_KEY]: LAUNCH_OFFER_ID, redemptionId: String(redemption.id), refereeCompanyId: String(redemption.companyId) },
      }, { idempotencyKey: `harx-referral-credit-${redemption.id}` });
      await store.updateCredit(credit.id, { status: 'granted', amount, currency: currency.toUpperCase(), stripeCustomerId: ref.customerId, balanceTransactionId: tx?.id || null, grantedAt: new Date(now()), lastError: null });
      log(`parrain ${redemption.referrerCompanyId} crédité d'un mois (${amount} ${currency}) pour le filleul ${redemption.companyId}`);
      return { status: 'granted', amount, currency };
    } catch (e) {
      // Place du compteur rendue ; réessayé par la tâche horaire (même clé d'idempotence : jamais deux crédits).
      await store.releaseCreditSlot(redemption.referrerCode);
      await store.updateCredit(credit.id, { counted: false, lastError: String(e?.message || e).slice(0, 300) });
      warn(`crédit parrain ${credit.id} en échec, réessayé :`, e?.message || e);
      return { status: 'pending', error: true };
    }
  }

  async function revertReferralCredit(redemption, reason) {
    const credit = await store.findCredit({ redemptionId: String(redemption.id) });
    if (!credit || credit.status === 'reverted' || credit.status === 'skipped') return { status: credit?.status || 'none' };
    if (credit.status === 'granted') {
      const tx = await deps.stripe.customers.createBalanceTransaction(credit.stripeCustomerId, {
        amount: credit.amount, currency: String(credit.currency).toLowerCase(),
        description: 'HARX Nomad : mois de parrainage annulé (remboursement ou contestation du filleul)',
        metadata: { [LAUNCH_METADATA_KEY]: LAUNCH_OFFER_ID, redemptionId: String(redemption.id), reason },
      }, { idempotencyKey: `harx-referral-revert-${redemption.id}` });
      if (await store.updateCredit(credit.id, { status: 'reverted', reason, revertTransactionId: tx?.id || null, revertedAt: new Date(now()) }, { status: 'granted' })) {
        await store.releaseCreditSlot(redemption.referrerCode);
      }
      return { status: 'reverted' };
    }
    if (credit.counted) await store.releaseCreditSlot(redemption.referrerCode);
    await store.updateCredit(credit.id, { status: 'reverted', reason, revertedAt: new Date(now()), counted: false });
    return { status: 'reverted' };
  }

  // ---- Webhooks Stripe ------------------------------------------------------------------------------------------------------
  async function onInvoicePaid(invoice) {
    if (!(Number(invoice?.amount_paid) > 0)) return { handled: false };
    const subId = subIdOfInvoice(invoice);
    let r = subId ? await store.findRedemption({ subscriptionId: String(subId) }) : null;
    if (!r && metaOfInvoice(invoice)?.[LAUNCH_METADATA_KEY] === LAUNCH_OFFER_ID && metaOfInvoice(invoice).redemptionId) {
      r = await store.findRedemption({ subscriptionId: String(subId || '') });
    }
    if (!r || r.status === 'activating') return { handled: false };
    // Premier vrai paiement : une seule fois (condition atomique sur firstPaidAt).
    const first = await store.updateRedemption(r.id, { status: 'paid', firstPaidInvoiceId: invoice.id || null, firstPaidAt: new Date(now()) }, { firstPaidAt: null });
    if (!first) return { handled: true, first: false };
    const fresh = await store.findRedemption({ subscriptionId: String(r.subscriptionId) });
    const credit = await grantReferralCredit(fresh);
    return { handled: true, first: true, credit };
  }

  /** Remboursement ou contestation d'un paiement du filleul sous 30 jours après son premier paiement : crédit du parrain annulé. */
  async function onRefundOrDispute(obj, kind) {
    let customer = customerIdOf(obj?.customer) || customerIdOf(obj?.charge?.customer);
    if (!customer && typeof obj?.charge === 'string') {
      try { customer = customerIdOf((await deps.stripe.charges.retrieve(obj.charge))?.customer); } catch { customer = null; }
    }
    if (!customer) return { handled: false };
    const r = await store.findRedemption({ stripeCustomerId: String(customer) });
    if (!r?.firstPaidAt) return { handled: false };
    if (now() - new Date(r.firstPaidAt).getTime() > REFERRAL_CLAWBACK_MS) return { handled: false, reason: 'after_30_days' };
    await store.updateRedemption(r.id, { refundedAt: new Date(now()) });
    await store.addRedemptionFlags(r.id, [kind]);
    return { handled: true, credit: await revertReferralCredit(r, kind) };
  }

  async function onSubscriptionDeleted(sub) {
    const r = sub?.id ? await store.findRedemption({ subscriptionId: String(sub.id) }) : null;
    if (!r) return { handled: false };
    if (r.status === 'trialing' && !r.firstPaidAt) {
      // Fin du mois offert sans carte : abonnement arrêté (Stripe), numéro retiré par le cycle NOMAD existant, puis gardé 30 jours en
      // réserve (jamais proposé) et jamais redonné à cette personne vérifiée.
      await store.updateRedemption(r.id, { status: 'stopped', stoppedAt: new Date(now()) }, { status: 'trialing' });
      const until = new Date(now() + NUMBER_RESERVE_MS);
      const numbers = new Set([r.phoneNumber, ...((await deps.linesOf(r.companyId).catch(() => [])) || []).map((l) => l.phoneNumber)].filter(Boolean));
      for (const phoneNumber of numbers) await store.addReserve({ phoneNumber, until, identityKey: r.identityKey, companyId: r.companyId });
      log(`mois offert arrêté sans carte : société ${r.companyId}, numéro(s) ${[...numbers].join(', ')} en réserve jusqu'au ${until.toISOString()}`);
      return { handled: true, stopped: true, reserved: [...numbers] };
    }
    return { handled: true, stopped: false };
  }

  /** Carte ajoutée par un autre chemin (portail client Stripe) : relevée sur l'abonnement. */
  async function onSubscriptionUpdated(sub) {
    if (!sub?.id || !sub.default_payment_method) return { handled: false };
    const r = await store.findRedemption({ subscriptionId: String(sub.id) });
    if (!r || r.cardAddedAt) return { handled: false };
    await store.updateRedemption(r.id, { cardAddedAt: new Date(now()) }, { cardAddedAt: null });
    return { handled: true };
  }

  // ---- E-mails ---------------------------------------------------------------------------------------------------------------
  async function sendWelcome(redemptionId) {
    const r = await store.findRedemptionById(redemptionId);
    if (!r || !(await store.claimWelcome(r.id, now()))) return false;
    const code = (await store.findReferralCodeOfCompany(r.companyId).catch(() => null))?.code
      || (await ensureReferralCode({ companyId: r.companyId, userId: r.userId, firstName: r.firstName, identityKey: r.identityKey }).catch(() => null))?.code || null;
    return deps.sendEmail('welcome', { ...r, referralCode: code }).catch((e) => { warn('e-mail 1 en échec :', e?.message || e); return false; });
  }

  async function sendReminder(r) {
    if (!r || r.status !== 'trialing' || r.cardAddedAt) return false;
    if (deps.hasCard && (await deps.hasCard(r.stripeCustomerId).catch(() => false))) {
      await store.updateRedemption(r.id, { cardAddedAt: new Date(now()) }, { cardAddedAt: null });
      return false;
    }
    if (!(await store.claimReminder(r.id, now()))) return false;
    return deps.sendEmail('reminder', r).catch((e) => { warn('e-mail J-3 en échec :', e?.message || e); return false; });
  }

  async function onTrialWillEnd(sub) {
    const r = sub?.id ? await store.findRedemption({ subscriptionId: String(sub.id) }) : null;
    return { handled: Boolean(r), sent: r ? await sendReminder(r) : false };
  }

  /** Tâche horaire : rappels J-3, crédits parrains en attente, codes parrains des abonnés NOMAD actifs. */
  async function runJobs() {
    const out = { reminders: 0, credits: 0, referralCodes: 0 };
    for (const r of (await store.dueReminders(now())) || []) if (await sendReminder(r)) out.reminders += 1;
    for (const c of (await store.listCredits({ status: 'pending' })) || []) {
      const r = (await store.listRedemptions({ referrerCode: c.referrerCode })).find((x) => x.id === c.redemptionId);
      if (r) { const s = await settleCredit(c, r); if (s.status === 'granted') out.credits += 1; }
    }
    for (const o of (await deps.activeNomadOwners().catch(() => [])) || []) {
      if (await store.findReferralCodeOfCompany(o.companyId)) continue;
      try {
        await ensureReferralCode({ companyId: o.companyId, userId: o.userId, firstName: firstNameOf(o.fullName) });
        out.referralCodes += 1;
      } catch (e) { warn(`code parrain de ${o.companyId} non créé :`, e?.message || e); }
    }
    return out;
  }

  // ---- Administration ---------------------------------------------------------------------------------------------------------
  const tally = (rows) => ({
    signedUp: rows.length,
    identityVerified: rows.length,
    cardAdded: rows.filter((r) => r.cardAddedAt).length,
    paying: rows.filter((r) => r.status === 'paid').length,
    stoppedWithoutCard: rows.filter((r) => r.status === 'stopped' && !r.firstPaidAt).length,
  });

  async function adminSummary({ filter = 'all' } = {}) {
    const reds = (await store.listRedemptions({})).filter((r) => r.status !== 'activating');
    const pools = await poolsView();
    const open = isOpen();
    const codes = (await store.listCodes()).map((c) => {
      const rows = reds.filter((r) => r.code === c.code);
      const pool = pools.find((p) => p.pool === c.pool);
      const used = c.kind === 'channel' ? (pool?.used ?? rows.length) : rows.length;
      // Code parrain : aucune limite de filleuls (cap null). Code de canal : plafond de sa réserve (null = sans plafond).
      const cap = c.kind === 'channel' ? (pool?.cap ?? null) : null;
      return { code: c.code, kind: c.kind, channel: c.channel, country: c.country, referrerFirstName: c.referrerFirstName || null, used, cap, ...tally(rows), open: open && c.active !== false && (cap == null || used < cap) };
    }).filter((c) => (filter === 'open' ? c.open : filter === 'closed' ? !c.open : true));
    const channels = Object.entries(CHANNEL_LABELS).map(([channel, label]) => ({ channel, label, ...tally(reds.filter((r) => r.channel === channel)) }));
    const countries = ['FR', 'US', 'GB', 'CA'].map((country) => ({ country, ...tally(reds.filter((r) => r.country === country)) }));
    // Plafonds en vigueur (réglés dans l'admin), pas les valeurs par défaut.
    const cap = totalCap(pools);
    return { offer: offerStatus({ env, now: now() }), totals: { cap, used: pools.reduce((a, p) => a + p.used, 0), ...tally(reds) }, pools, codes, channels, countries };
  }

  /** Réserves dans l'ordre de LAUNCH_POOLS, avec le plafond en vigueur, le plafond par défaut et les places restantes. */
  async function poolsView() {
    const order = Object.keys(LAUNCH_POOLS);
    return (await store.listPools())
      .map((p) => {
        const cap = p.cap ?? null;
        const used = p.used || 0;
        return { pool: p.pool, cap, used, remaining: cap == null ? null : Math.max(0, cap - used), defaultCap: LAUNCH_POOLS[p.pool]?.cap ?? null, label: LAUNCH_POOLS[p.pool]?.label || p.pool };
      })
      .sort((a, b) => (order.indexOf(a.pool) + 1 || 99) - (order.indexOf(b.pool) + 1 || 99));
  }

  /**
   * Décision du fondateur du 03/12/2026 (« Réglables dans l'admin ») : plafond d'une réserve, entier ≥ places déjà utilisées, ou
   * null = sans plafond. Persisté en base (jamais réécrit au démarrage) ; chaque changement est journalisé.
   */
  async function adminSetPoolCap(pool, cap, { adminId = 'admin' } = {}) {
    const id = String(pool || '');
    if (!Object.prototype.hasOwnProperty.call(LAUNCH_POOLS, id)) {
      throw new LaunchError('POOL_NOT_FOUND', 404, { message: 'Réserve inconnue.' });
    }
    if (cap !== null && !(Number.isInteger(cap) && cap >= 0 && cap <= 100000)) {
      throw new LaunchError('INVALID_CAP', 400, { message: 'Le plafond doit être un nombre entier positif, ou « Sans plafond ».' });
    }
    const r = await store.setPoolCap(id, cap);
    if (!r.ok && r.reason === 'not_found') throw new LaunchError('POOL_NOT_FOUND', 404, { message: 'Réserve inconnue.' });
    if (!r.ok) {
      throw new LaunchError('POOL_CAP_BELOW_USED', 409, {
        used: r.used,
        message: `Plafond refusé : ${r.used} place${r.used > 1 ? 's sont' : ' est'} déjà utilisée${r.used > 1 ? 's' : ''} dans cette réserve. Le plafond doit être au moins ${r.used}.`,
      });
    }
    const show = (v) => (v == null ? 'sans plafond' : String(v));
    log(`plafond ${id} : ${show(r.previous)} → ${show(cap)} par admin ${adminId}`);
    const view = (await poolsView()).find((p) => p.pool === id);
    return { ...view, previousCap: r.previous };
  }

  async function adminReferrers() {
    const reds = (await store.listRedemptions({})).filter((r) => r.status !== 'activating' && r.referrerCode);
    const credits = await store.listCredits({});
    const codes = (await store.listCodes()).filter((c) => c.kind === 'referral');
    return {
      referrers: codes.map((c) => {
        const mine = reds.filter((r) => r.referrerCode === c.code);
        const cr = credits.filter((x) => x.referrerCode === c.code);
        return {
          referrerUserId: c.referrerUserId, referrerCompanyId: c.referrerCompanyId, firstName: c.referrerFirstName, code: c.code,
          referrals: mine.length, maxReferrals: null, paying: mine.filter((r) => r.status === 'paid').length,
          monthsEarned: cr.filter((x) => x.status === 'granted').length, maxMonths: MAX_REFERRAL_MONTHS,
          credits: cr.map((x) => ({ id: x.id, status: x.status, reason: x.reason || null, amount: x.amount ?? null, currency: x.currency || null, at: iso(x.grantedAt || x.revertedAt || x.updatedAt) })),
        };
      }),
    };
  }

  async function adminToReview() {
    const reds = (await store.listRedemptions({})).filter((r) => (r.flags || []).length);
    const credits = await store.listCredits({ status: 'suspended' });
    return {
      items: [
        ...reds.map((r) => ({ kind: 'redemption', id: r.id, code: r.code, companyId: r.companyId, flags: r.flags, at: iso(r.activatedAt) })),
        ...credits.map((c) => ({ kind: 'credit', id: c.id, code: c.referrerCode, companyId: c.refereeCompanyId, flags: [c.reason], at: iso(c.updatedAt) })),
      ],
    };
  }

  async function adminDecideCredit(creditId, decision) {
    const credit = (await store.listCredits({ status: 'suspended' })).find((c) => c.id === String(creditId));
    if (!credit) throw new LaunchError('CREDIT_NOT_FOUND', 404);
    if (decision === 'reject') {
      await store.updateCredit(credit.id, { status: 'skipped', reason: 'admin_rejected' }, { status: 'suspended' });
      return { status: 'skipped' };
    }
    if (decision !== 'grant') throw new LaunchError('INVALID_DECISION', 400);
    const r = (await store.listRedemptions({ referrerCode: credit.referrerCode })).find((x) => x.id === credit.redemptionId);
    await store.updateCredit(credit.id, { status: 'pending', reason: 'admin_granted' }, { status: 'suspended' });
    return settleCredit({ ...credit, status: 'pending', reason: 'admin_granted' }, r);
  }

  // ---- Recette : annulation d'un mois offert de test ---------------------------------------------------------------------------
  /** Interrupteur de recette (jamais posé en production) : LAUNCH_OFFER_TEST_RESET=1. */
  const testResetEnabled = () => String(env.LAUNCH_OFFER_TEST_RESET ?? '') === '1';
  /** Clé Stripe live (sk_live_ / rk_live_) : l'annulation de test est toujours refusée. */
  const stripeIsLive = () => (deps.stripeIsLive ? Boolean(deps.stripeIsLive()) : /^(sk|rk)_live_/.test(String(env.STRIPE_SECRET_KEY || '')));

  /** GET /admin/redemptions : activations (id, code, société, date, statut), les plus récentes d'abord. */
  async function adminRedemptions() {
    const reds = (await store.listRedemptions({})).filter((r) => r.status !== 'activating');
    const names = deps.companyNames ? await deps.companyNames([...new Set(reds.map((r) => String(r.companyId)))]).catch(() => ({})) : {};
    return {
      redemptions: reds
        .map((r) => ({
          id: r.id, code: r.code, companyId: r.companyId, companyName: names?.[String(r.companyId)] || null, firstName: r.firstName || null,
          country: r.country, channel: r.channel, phoneNumber: r.phoneNumber || null, status: r.status,
          activatedAt: iso(r.activatedAt), trialEndsAt: iso(r.trialEndsAt), cardAdded: Boolean(r.cardAddedAt),
        }))
        .sort((a, b) => String(b.activatedAt || '').localeCompare(String(a.activatedAt || ''))),
    };
  }

  /**
   * POST /admin/redemptions/:id/cancel-test (recette seulement) : supprime la redemption (place du code et de la réserve rendues,
   * empreinte d'identité libérée pour une nouvelle activation), arrête l'abonnement Stripe d'essai s'il vit encore (mode test
   * uniquement), retire la réserve de numéro liée et le crédit parrain éventuel. Jamais avec une clé Stripe live.
   */
  async function cancelTestRedemption(id, { adminId = 'admin' } = {}) {
    if (!testResetEnabled()) throw new LaunchError('NOT_FOUND', 404);
    if (stripeIsLive()) {
      warn(`annulation de test refusée (clé Stripe live) : redemption ${id} par admin ${adminId}`);
      throw new LaunchError('LAUNCH_TEST_RESET_LIVE_REFUSED', 403);
    }
    const r = await store.findRedemptionById(String(id));
    if (!r) throw new LaunchError('LAUNCH_REDEMPTION_NOT_FOUND', 404);

    // 1) Abonnement Stripe d'essai : arrêté s'il vit encore. Échec -> rien n'est supprimé (502), l'admin peut réessayer.
    let subscriptionCanceled = false;
    if (r.subscriptionId) {
      let live = null;
      try { live = await deps.stripe.subscriptions.retrieve(r.subscriptionId); } catch (e) {
        if (e?.statusCode !== 404 && e?.code !== 'resource_missing') { warn(`annulation de test ${r.id} : lecture Stripe en échec :`, e?.message || e); throw new LaunchError('LAUNCH_STRIPE_FAILED', 502, { retryable: true }); }
      }
      if (live?.livemode === true) throw new LaunchError('LAUNCH_TEST_RESET_LIVE_REFUSED', 403);
      if (live && !['canceled', 'incomplete_expired'].includes(String(live.status))) {
        try {
          const canceled = await deps.stripe.subscriptions.cancel(r.subscriptionId);
          subscriptionCanceled = true;
          if (deps.subscriptionEnded) await deps.subscriptionEnded(canceled && canceled.id ? canceled : { ...live, status: 'canceled' }).catch((e) => warn(`annulation de test ${r.id} : abonnement local non mis à jour :`, e?.message || e));
        } catch (e) {
          warn(`annulation de test ${r.id} : arrêt Stripe en échec :`, e?.message || e);
          throw new LaunchError('LAUNCH_STRIPE_FAILED', 502, { retryable: true });
        }
      }
    }
    // 2) Crédit parrain lié à ce filleul : annulé puis supprimé.
    const credit = await store.findCredit({ redemptionId: String(r.id) });
    if (credit) {
      await revertReferralCredit(r, 'test_reset').catch((e) => warn(`annulation de test ${r.id} : crédit parrain non annulé :`, e?.message || e));
      await store.deleteCredit(credit.id);
    }
    // 3) Réserve(s) de numéro liées à ce mois offert (numéro choisi, ou réservé pour cette société et cette personne).
    const reservesRemoved = await store.removeReserves({ phoneNumber: r.phoneNumber || null, companyId: String(r.companyId), identityKey: r.identityKey });
    // 4) Places rendues puis redemption supprimée (l'index unique d'identité / de société est libéré).
    if (r.pool) await store.releasePool(r.pool);
    if (r.kind === 'referral' && r.referrerCode) await store.releaseCodeSlot(r.referrerCode);
    await store.deleteRedemption(r.id);
    log(`annulation de test effectuée : redemption ${r.id} par admin ${adminId} (société ${r.companyId}, code ${r.code}, abonnement Stripe ${r.subscriptionId || 'aucun'}${subscriptionCanceled ? ' arrêté' : ''})`);
    return { cancelled: true, id: r.id, code: r.code, companyId: r.companyId, subscriptionCanceled, poolReleased: r.pool || null, reservesRemoved };
  }

  return {
    isOpen, checkCode, saveCode, activate, me, myReferral, ensureReferralCode, cardSetup, cardConfirm, applySetupSession,
    grantReferralCredit, revertReferralCredit, onInvoicePaid, onRefundOrDispute, onSubscriptionDeleted, onSubscriptionUpdated,
    onTrialWillEnd, sendReminder, sendWelcome, runJobs, adminSummary, adminSetPoolCap, adminReferrers, adminToReview, adminDecideCredit,
    adminRedemptions, cancelTestRedemption, testResetEnabled,
  };
}

export { PassThrough };
export { CHANNEL_CODES };
