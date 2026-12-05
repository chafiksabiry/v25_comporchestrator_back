// Run: TELNYX_API_KEY=dummy node --test src/tests/launchOffer.test.js
// Opération « 1 mois offert » + parrainage (décisions du fondateur du 01/12/2026) : gardes, plafonds atomiques, pays, une fois par
// identité, date de fin, abonnement d'essai côté serveur, crédit parrain (3 au plus, idempotent, annulation), réserve du numéro,
// e-mails T15/T16, routes (limitation, admin). Aucune base ni Stripe : store en mémoire et faux client Stripe.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';

process.env.JWT_SECRET = process.env.JWT_SECRET || 't';
process.env.TELNYX_API_KEY = process.env.TELNYX_API_KEY || 'dummy';
process.env.TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || 'ACtest';
process.env.TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || 'x';

const cfg = await import('../services/launchOffer/config.js');
const { createLaunchOfferService, LaunchError, PassThrough } = await import('../services/launchOffer/service.js');
const { launchEmail, formatDate } = await import('../services/launchOffer/emails.js');
const { createLaunchOfferRoutes } = await import('../routes/launchOffer.js');
const { createRateLimiter } = await import('../integrations/rateLimit.js');
const { createMemoryStore } = await import('./launchOfferMemoryStore.js');
const { handleLaunchOfferEvent } = await import('../controllers/subscriptionController.js');

const T0 = Date.parse('2026-12-07T10:00:00Z');
const ENV_ON = { NOMAD_LAUNCH_OFFER: '2026-12' };
const DAY = 24 * 3600 * 1000;

function fakeStripe() {
  const calls = { subs: [], balance: [], canceled: [], sessions: [], updates: [] };
  const idem = new Map();
  let n = 0;
  const st = {
    calls,
    failNextCreate: false,
    failBalance: false,
    subscriptions: {
      create: async (params, opts) => {
        if (st.failNextCreate) { st.failNextCreate = false; throw new Error('stripe down'); }
        calls.subs.push({ params, opts });
        return { id: `sub_${++n}`, status: 'trialing' };
      },
      cancel: async (id) => { calls.canceled.push(id); return { id, status: 'canceled' }; },
      update: async (id, p) => { calls.updates.push({ id, p }); return { id }; },
    },
    customers: {
      createBalanceTransaction: async (customer, params, opts) => {
        if (st.failBalance) throw new Error('balance down');
        if (idem.has(opts.idempotencyKey)) return idem.get(opts.idempotencyKey);
        const tx = { id: `cbtxn_${++n}`, customer, ...params };
        idem.set(opts.idempotencyKey, tx);
        calls.balance.push({ customer, params, opts });
        return tx;
      },
      update: async (id, p) => { calls.updates.push({ id, p }); return { id }; },
    },
    checkout: {
      sessions: {
        create: async (p) => { calls.sessions.push(p); return { id: `cs_${++n}`, client_secret: 'cs_secret' }; },
        retrieve: async (id) => st.sessionStore[id],
      },
    },
    sessionStore: {},
    setupIntents: { retrieve: async () => ({ payment_method: 'pm_1' }) },
    paymentMethods: { retrieve: async () => ({ card: { fingerprint: 'fp_card_1' } }) },
    charges: { retrieve: async () => ({ customer: null }) },
  };
  return st;
}

const ALL_NOMAD = ['FR', 'US', 'GB', 'CA'];
function setup({ env = ENV_ON, now = T0, identities = {}, unpaid = new Set(), referrers = {}, gates = {}, verified = {}, extra = {} } = {}) {
  const store = createMemoryStore();
  const stripe = fakeStripe();
  const clock = { now };
  const emails = [];
  const svc = createLaunchOfferService({
    store, stripe, env, now: () => clock.now, log: () => {}, warn: () => {},
    existingGate: async () => gates.existing || { ok: true },
    eligibility: async () => gates.eligibility || { ok: true },
    paymentGate: async () => gates.payment || { ok: true },
    normalizeChosen: (c) => (c?.phoneNumber ? { phoneNumber: c.phoneNumber, country: cfg.normCountry(c.country) } : null),
    identityOf: async (companyId) => ({ key: identities[companyId] || `doc:${companyId}` }),
    // Pays vérifiés (résidence / nationalité) : les 4 pays NOMAD par défaut, sauf indication du test.
    verifiedCountries: async (companyId) => (verified[companyId] === null ? { verified: false, countries: [] } : { verified: true, countries: verified[companyId] || ALL_NOMAD }),
    hasUnpaidNomad: async ({ companyId, identityKey }) => unpaid.has(companyId) || unpaid.has(identityKey),
    resolvePlan: async () => ({ priceId: 'price_nomad', amounts: { eur: 1999, usd: 1999, gbp: 1999, cad: 2999 }, baseCurrency: 'eur' }),
    currencyFor: (country) => ({ US: 'usd', GB: 'gbp', CA: 'cad' }[country] || 'eur'),
    account: async (userId) => ({ email: `${userId}@test`, fullName: `Prenom${userId} Nom` }),
    ensureCustomer: async ({ companyId }) => `cus_${companyId}`,
    activateLocal: async () => ({}),
    purchaseNumber: async ({ chosen }) => ({ status: 'purchased', phoneNumber: chosen.phoneNumber }),
    nomadSubscriptionOf: async (companyId) => (referrers[companyId] ? { status: referrers[companyId].status || 'active' } : null),
    referrerSubscription: async (companyId) => referrers[companyId] || null,
    monthAmount: async ({ currency }) => ({ eur: 1999, usd: 1999, gbp: 1999, cad: 2999 }[currency]),
    linesOf: async () => [],
    hasCard: async () => false,
    activeNomadOwners: async () => [],
    sendEmail: async (kind, r) => { emails.push({ kind, r }); return true; },
    ...extra,
  });
  return { store, stripe, clock, emails, svc, ready: store.ensureSeed() };
}

const access = (i) => ({ companyId: `c${i}`, userId: `u${i}` });
const FR = (i) => ({ phoneNumber: `+33142${String(i).padStart(6, '0')}`, country: 'FR' });
const US = (i) => ({ phoneNumber: `+1212555${String(i).padStart(4, '0')}`, country: 'US' });

async function expectCode(promise, code, status) {
  await assert.rejects(promise, (e) => {
    const c = e instanceof PassThrough ? e.body.code : e.code;
    assert.equal(c, code);
    if (status) assert.equal(e.status, status);
    return true;
  });
}

// ---- Configuration ---------------------------------------------------------------------------------------------------------------
test('saisie insensible à la casse, accents/tirets/espaces retirés, 20 caractères', () => {
  assert.equal(cfg.normalizeCode(' nomad-Inès '), 'NOMADINES');
  assert.equal(cfg.normalizeCode('nomadfb'), 'NOMADFB');
  assert.equal(cfg.normalizeCode('NOMAD ABCDEFGHIJKLMNOPQRSTUVWXYZ').length, 20);
});

test('codes parrains : NOMAD+prénom, doublons NOMADSARA2…, mots réservés jamais générés', () => {
  assert.equal(cfg.referralCodeBase('Sara'), 'NOMADSARA');
  assert.equal(cfg.referralCodeCandidate('NOMADSARA', 2), 'NOMADSARA2');
  assert.equal(cfg.referralCodeBase('Us'), null);
  assert.equal(cfg.referralCodeBase('Fb'), null);
  assert.equal(cfg.referralCodeBase('李'), null);
  assert.match(cfg.randomReferralCode(), /^NOMAD[A-Z0-9]{4}$/);
  assert.equal(cfg.referralCodeBase('Maximiliano-Alessandro'), 'NOMADMAXIMILIANOALES');
});

test('date de fin en dur 31/12/2026 23:59 Paris et interrupteur NOMAD_LAUNCH_OFFER=2026-12', () => {
  assert.equal(cfg.LAUNCH_OFFER_END.toISOString(), '2026-12-31T22:59:00.000Z');
  assert.equal(cfg.launchOfferOpen({ env: ENV_ON, now: T0 }), true);
  assert.equal(cfg.launchOfferOpen({ env: {}, now: T0 }), false);
  assert.equal(cfg.launchOfferOpen({ env: { NOMAD_LAUNCH_OFFER: '2027-01' }, now: T0 }), false);
  assert.equal(cfg.launchOfferOpen({ env: ENV_ON, now: Date.parse('2026-12-31T22:58:59Z') }), true);
  assert.equal(cfg.launchOfferOpen({ env: ENV_ON, now: Date.parse('2026-12-31T22:59:00Z') }), false);
});

test('mois calendaire : 07/12 -> 07/01, 31/01 -> 28/02', () => {
  assert.equal(cfg.addOneCalendarMonth(new Date('2026-12-07T10:00:00Z')).toISOString(), '2027-01-07T10:00:00.000Z');
  assert.equal(cfg.addOneCalendarMonth(new Date('2027-01-31T08:00:00Z')).toISOString(), '2027-02-28T08:00:00.000Z');
});

// ---- Vérification du code --------------------------------------------------------------------------------------------------------
test('vérification : canal valide, inconnu, opération close, expiré après la date de fin', async () => {
  const { svc, ready } = setup();
  await ready;
  const ok = await svc.checkCode('nomadfb');
  assert.equal(ok.valid, true); assert.equal(ok.country, 'FR'); assert.equal(ok.kind, 'channel');
  const unk = await svc.checkCode('NOMADZZZ');
  assert.equal(unk.valid, false); assert.equal(unk.reason, 'unknown'); assert.equal(unk.errorCode, 'LAUNCH_CODE_UNKNOWN');
  const off = setup({ env: {} }); await off.ready;
  assert.equal((await off.svc.checkCode('NOMADFB')).reason, 'closed');
  const late = setup({ now: Date.parse('2027-01-02T00:00:00Z') }); await late.ready;
  assert.equal((await late.svc.checkCode('NOMADFB')).reason, 'expired');
});

// ---- Activation ------------------------------------------------------------------------------------------------------------------
test('activation : abonnement Stripe côté serveur, essai d\'un mois calendaire, arrêt sans carte, métadonnée harx_launch_offer', async () => {
  const { svc, stripe, store, ready } = setup();
  await ready;
  const out = await svc.activate({ req: {}, access: access(1), body: { code: 'nomadfb', chosenNumber: FR(1) } });
  assert.equal(out.activated, true);
  assert.equal(out.trialEndsAt, '2027-01-07T10:00:00.000Z');
  assert.equal(out.numberPurchase.status, 'purchased');
  const { params, opts } = stripe.calls.subs[0];
  assert.equal(params.trial_end, Date.parse('2027-01-07T10:00:00Z') / 1000);
  assert.deepEqual(params.trial_settings, { end_behavior: { missing_payment_method: 'cancel' } });
  assert.equal(params.metadata.harx_launch_offer, '2026-12');
  assert.equal(params.currency, 'eur');
  assert.deepEqual(params.items, [{ price: 'price_nomad' }]);
  assert.equal('discounts' in params || 'coupon' in params || 'promotion_code' in params, false);
  assert.match(opts.idempotencyKey, /^harx-launch-/);
  assert.equal(store.pools.get('fr_facebook').used, 1);
  assert.equal(stripe.calls.sessions.length, 0, 'aucune session Checkout créée');
});

test('activation refusée après la date de fin ou interrupteur éteint : 410 LAUNCH_OFFER_CLOSED', async () => {
  const late = setup({ now: Date.parse('2026-12-31T22:59:00Z') }); await late.ready;
  await expectCode(late.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } }), 'LAUNCH_OFFER_CLOSED', 410);
  const off = setup({ env: {} }); await off.ready;
  await expectCode(off.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } }), 'LAUNCH_OFFER_CLOSED', 410);
});

test('pays du code = pays du numéro : NOMADFB avec un numéro US -> 409 LAUNCH_CODE_COUNTRY, rien de pris', async () => {
  const { svc, store, stripe, ready } = setup();
  await ready;
  await assert.rejects(svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: US(1) } }), (e) => {
    assert.equal(e.code, 'LAUNCH_CODE_COUNTRY'); assert.equal(e.status, 409);
    assert.equal(e.extra.codeCountry, 'FR'); assert.equal(e.extra.chosenCountry, 'US');
    return true;
  });
  assert.equal(store.pools.get('fr_facebook').used, 0);
  assert.equal(store.redemptions.size, 0);
  assert.equal(stripe.calls.subs.length, 0);
});

test('gardes NOMAD existantes relayées telles quelles (abonnement existant, essai, identité)', async () => {
  const s1 = setup({ gates: { existing: { ok: false, status: 409, body: { code: 'NOMAD_SUBSCRIPTION_EXISTS' } } } }); await s1.ready;
  await expectCode(s1.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } }), 'NOMAD_SUBSCRIPTION_EXISTS', 409);
  const s2 = setup({ gates: { payment: { ok: false, status: 409, body: { code: 'TRIAL_REQUIRED' } } } }); await s2.ready;
  await expectCode(s2.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } }), 'TRIAL_REQUIRED', 409);
  const s3 = setup({ gates: { eligibility: { ok: false, status: 403, body: { code: 'IDENTITY_NOT_VERIFIED' } } } }); await s3.ready;
  await expectCode(s3.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } }), 'IDENTITY_NOT_VERIFIED', 403);
  assert.equal(s1.store.pools.get('fr_facebook').used + s2.store.pools.get('fr_facebook').used + s3.store.pools.get('fr_facebook').used, 0);
});

test('plafond atomique : 40 activations simultanées sur NOMADFB -> exactement 25 acceptées', async () => {
  const { svc, store, ready } = setup();
  await ready;
  const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => svc.activate({ req: {}, access: access(i), body: { code: 'NOMADFB', chosenNumber: FR(i) } })));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 25);
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.code === 'LAUNCH_CODE_FULL'));
  assert.equal(store.pools.get('fr_facebook').used, 25);
  assert.equal([...store.redemptions.values()].length, 25, 'les refusés ne laissent aucune trace');
  assert.equal((await svc.checkCode('NOMADFB')).reason, 'full');
});

test('une fois par personne vérifiée (deux sociétés, même document) : ALREADY_USED seulement si un mois offert a déjà été obtenu', async () => {
  const { svc, ready } = setup({ identities: { c1: 'doc:SAME', c2: 'doc:SAME' } });
  await ready;
  await svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  await expectCode(svc.activate({ req: {}, access: access(2), body: { code: 'NOMADFB', chosenNumber: FR(2) } }), 'LAUNCH_CODE_ALREADY_USED', 409);
  await expectCode(svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } }), 'LAUNCH_CODE_ALREADY_USED', 409);
  assert.equal(cfg.errorBody('LAUNCH_CODE_ALREADY_USED').message, 'Vous avez déjà bénéficié du mois offert.');
  assert.equal(cfg.errorBody('LAUNCH_CODE_ALREADY_USED').messages.en, 'You’ve already had your free month.');
});

test('décision du 02/12 : ancien abonné NOMAD à jour → éligible ; impayé (société ou même identité) → LAUNCH_UNPAID_BALANCE', async () => {
  // c3 : ancien abonné (abonnement terminé, payé) : plus aucune exclusion.
  const ok = setup();
  await ok.ready;
  const me3 = await ok.svc.me({ companyId: 'c3', userId: 'u3', req: {} });
  assert.equal(me3.eligible, true); assert.equal(me3.ineligibleReason, null);
  assert.equal((await ok.svc.activate({ req: {}, access: access(3), body: { code: 'NOMADFB', chosenNumber: FR(3) } })).activated, true);
  // Impayé sur une autre société avec le même document : refus distinct, rien de pris.
  const bad = setup({ identities: { c4: 'doc:DEBT' }, unpaid: new Set(['doc:DEBT']) });
  await bad.ready;
  const me4 = await bad.svc.me({ companyId: 'c4', userId: 'u4', req: {} });
  assert.equal(me4.eligible, false); assert.equal(me4.ineligibleReason, 'UNPAID');
  await expectCode(bad.svc.activate({ req: {}, access: access(4), body: { code: 'NOMADFB', chosenNumber: FR(4) } }), 'LAUNCH_UNPAID_BALANCE', 409);
  assert.equal(bad.store.pools.get('fr_facebook').used, 0);
  assert.equal(bad.stripe.calls.subs.length, 0);
  const body = cfg.errorBody('LAUNCH_UNPAID_BALANCE');
  assert.equal(body.message, 'Un paiement HARX Nomad est en attente : régularisez-le pour profiter de l’offre.');
  assert.equal(body.messages.en, 'A HARX Nomad payment is outstanding: settle it to use this offer.');
});

test('échec Stripe : place rendue, aucune activation enregistrée, réessai possible', async () => {
  const { svc, store, stripe, ready } = setup();
  await ready;
  stripe.failNextCreate = true;
  await expectCode(svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } }), 'LAUNCH_STRIPE_FAILED', 502);
  assert.equal(store.pools.get('fr_facebook').used, 0);
  assert.equal(store.redemptions.size, 0);
  const ok = await svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  assert.equal(ok.activated, true);
});

async function referrer(t, companyIdx = 100) {
  const ref = await t.svc.ensureReferralCode({ companyId: `c${companyIdx}`, userId: `u${companyIdx}`, firstName: 'Sara' });
  return ref.code;
}

test('code parrain : plus de limite de filleuls (6e accepté), réserve FR 35 commune, filleuls US dans la réserve US (avec NOMADUS)', async () => {
  const t = setup({ referrers: { c100: { status: 'active', customerId: 'cus_ref', currency: 'eur', priceId: 'p' } } });
  await t.ready;
  const code = await referrer(t);
  assert.equal(code, 'NOMADSARA');
  const second = await t.svc.ensureReferralCode({ companyId: 'c101', userId: 'u101', firstName: 'Sara' });
  assert.equal(second.code, 'NOMADSARA2');
  const check = await t.svc.checkCode('nomadsara');
  assert.equal(check.valid, true); assert.equal(check.referrerFirstName, 'Sara'); assert.equal(check.country, null);
  // 1 filleul US + 5 FR = 6 : le 6e est accepté (décision du 03/12/2026, plus de limite par code).
  await t.svc.activate({ req: {}, access: access(1), body: { code, chosenNumber: US(1) } });
  for (let i = 2; i <= 6; i += 1) await t.svc.activate({ req: {}, access: access(i), body: { code, chosenNumber: FR(i) } });
  assert.equal(t.store.pools.get('US').used, 1);
  assert.equal(t.store.pools.get('fr_referral').used, 5);
  assert.equal(t.store.codes.get(code).used, 6, 'compteur de suivi tenu, sans plafond');
  const us = [...t.store.redemptions.values()].find((r) => r.country === 'US');
  assert.equal(us.channel, 'us_referral');
  // Réserve US commune avec NOMADUS : 19 places restantes.
  const results = await Promise.allSettled(Array.from({ length: 25 }, (_, i) => t.svc.activate({ req: {}, access: access(200 + i), body: { code: 'NOMADUS', chosenNumber: US(200 + i) } })));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 19);
});

test('réserve parrainage FR : 35 au total pour tous les codes parrains', async () => {
  const t = setup();
  await t.ready;
  const codes = [];
  for (let k = 0; k < 8; k += 1) codes.push((await t.svc.ensureReferralCode({ companyId: `r${k}`, userId: `ur${k}`, firstName: `P${k}` })).code);
  const results = await Promise.allSettled(Array.from({ length: 40 }, (_, i) => t.svc.activate({ req: {}, access: access(i), body: { code: codes[i % 8], chosenNumber: FR(i) } })));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 35);
  assert.equal(t.store.pools.get('fr_referral').used, 35);
});

// ---- Parrain ---------------------------------------------------------------------------------------------------------------------
async function referees(t, code, n) {
  const subs = [];
  for (let i = 1; i <= n; i += 1) {
    await t.svc.activate({ req: {}, access: access(i), body: { code, chosenNumber: FR(i) } });
    subs.push([...t.store.redemptions.values()].find((r) => r.companyId === `c${i}`).subscriptionId);
  }
  return subs;
}

test('crédit parrain : au premier paiement > 0, 3 mois max, idempotent (webhook rejoué), devise du parrain', async () => {
  const t = setup({ referrers: { c100: { status: 'active', customerId: 'cus_ref', currency: 'gbp', priceId: 'p' } } });
  await t.ready;
  const code = await referrer(t);
  const subs = await referees(t, code, 4);
  assert.equal((await t.svc.onInvoicePaid({ id: 'in_0', amount_paid: 0, subscription: subs[0] })).handled, false, 'facture à 0 ignorée');
  const r1 = await t.svc.onInvoicePaid({ id: 'in_1', amount_paid: 1999, subscription: subs[0] });
  assert.equal(r1.credit.status, 'granted');
  const replay = await t.svc.onInvoicePaid({ id: 'in_1', amount_paid: 1999, subscription: subs[0] });
  assert.equal(replay.first, false);
  await t.svc.onInvoicePaid({ id: 'in_1b', amount_paid: 1999, parent: { subscription_details: { subscription: subs[0] } } });
  await t.svc.onInvoicePaid({ id: 'in_2', amount_paid: 1999, subscription: subs[1] });
  await t.svc.onInvoicePaid({ id: 'in_3', amount_paid: 1999, subscription: subs[2] });
  const fourth = await t.svc.onInvoicePaid({ id: 'in_4', amount_paid: 1999, subscription: subs[3] });
  assert.equal(fourth.credit.status, 'skipped'); assert.equal(fourth.credit.reason, 'max_months');
  assert.equal(t.stripe.calls.balance.length, 3);
  assert.deepEqual(t.stripe.calls.balance[0].params.amount, -1999);
  assert.equal(t.stripe.calls.balance[0].params.currency, 'gbp');
  assert.equal(t.stripe.calls.balance[0].customer, 'cus_ref');
  const view = await t.svc.myReferral({ companyId: 'c100', userId: 'u100' });
  assert.equal(view.monthsEarned, 3); assert.equal(view.count, 4);
  assert.equal(view.referrals.filter((x) => x.status === 'paying').length, 4);
});

test('crédit parrain : 3 paiements simultanés de 5 filleuls -> jamais plus de 3 crédits', async () => {
  const t = setup({ referrers: { c100: { status: 'active', customerId: 'cus_ref', currency: 'eur', priceId: 'p' } } });
  await t.ready;
  const code = await referrer(t);
  const subs = await referees(t, code, 5);
  await Promise.all(subs.flatMap((s, i) => [t.svc.onInvoicePaid({ id: `in_${i}`, amount_paid: 1999, subscription: s }), t.svc.onInvoicePaid({ id: `in_${i}`, amount_paid: 1999, subscription: s })]));
  assert.equal(t.stripe.calls.balance.length, 3);
  assert.equal(t.store.codes.get(code).creditsGranted, 3);
});

test('parrain arrêté : aucun crédit', async () => {
  const t = setup({ referrers: { c100: { status: 'canceled', customerId: 'cus_ref', currency: 'eur', priceId: 'p' } } });
  await t.ready;
  const code = await referrer(t);
  const [sub] = await referees(t, code, 1);
  const r = await t.svc.onInvoicePaid({ id: 'in_1', amount_paid: 1999, subscription: sub });
  assert.equal(r.credit.status, 'skipped'); assert.equal(r.credit.reason, 'referrer_stopped');
  assert.equal(t.stripe.calls.balance.length, 0);
});

test('remboursement / contestation du filleul sous 30 jours : crédit annulé (transaction inverse), place du compteur rendue', async () => {
  const t = setup({ referrers: { c100: { status: 'active', customerId: 'cus_ref', currency: 'eur', priceId: 'p' } } });
  await t.ready;
  const code = await referrer(t);
  const [s1, s2] = await referees(t, code, 2);
  await t.svc.onInvoicePaid({ id: 'in_1', amount_paid: 1999, subscription: s1 });
  t.clock.now += 10 * DAY;
  const rev = await t.svc.onRefundOrDispute({ customer: 'cus_c1' }, 'refunded');
  assert.equal(rev.credit.status, 'reverted');
  assert.equal(t.stripe.calls.balance.at(-1).params.amount, 1999);
  assert.equal(t.store.codes.get(code).creditsGranted, 0);
  assert.equal((await t.svc.onRefundOrDispute({ customer: 'cus_c1' }, 'disputed')).credit.status, 'reverted', 'idempotent');
  assert.equal(t.stripe.calls.balance.length, 2);
  // Au-delà de 30 jours : rien.
  await t.svc.onInvoicePaid({ id: 'in_2', amount_paid: 1999, subscription: s2 });
  t.clock.now += 31 * DAY;
  assert.equal((await t.svc.onRefundOrDispute({ customer: 'cus_c2' }, 'refunded')).handled, false);
});

test('crédit Stripe en échec : en attente puis accordé par la tâche horaire (même clé d\'idempotence)', async () => {
  const t = setup({ referrers: { c100: { status: 'active', customerId: 'cus_ref', currency: 'eur', priceId: 'p' } } });
  await t.ready;
  const code = await referrer(t);
  const [sub] = await referees(t, code, 1);
  t.stripe.failBalance = true;
  assert.equal((await t.svc.onInvoicePaid({ id: 'in_1', amount_paid: 1999, subscription: sub })).credit.status, 'pending');
  assert.equal(t.store.codes.get(code).creditsGranted, 0);
  t.stripe.failBalance = false;
  const jobs = await t.svc.runJobs();
  assert.equal(jobs.credits, 1);
  assert.equal(t.store.codes.get(code).creditsGranted, 1);
});

test('signal de fraude (même IP que le parrain) : crédit suspendu, liste « À vérifier », décision admin', async () => {
  const t = setup({ referrers: { c100: { status: 'active', customerId: 'cus_ref', currency: 'eur', priceId: 'p' } } });
  await t.ready;
  const code = await referrer(t);
  t.store.codes.get(code).referrerIpHash = 'h';
  const [sub] = await referees(t, code, 1);
  await t.store.addRedemptionFlags([...t.store.redemptions.values()][0].id, ['same_ip_as_referrer']);
  const r = await t.svc.onInvoicePaid({ id: 'in_1', amount_paid: 1999, subscription: sub });
  assert.equal(r.credit.status, 'suspended');
  const review = await t.svc.adminToReview();
  assert.ok(review.items.some((x) => x.kind === 'credit'));
  const credit = review.items.find((x) => x.kind === 'credit');
  assert.equal((await t.svc.adminDecideCredit(credit.id, 'grant')).status, 'granted');
});

// ---- Fin sans carte, carte, rappels --------------------------------------------------------------------------------------------
test('fin du mois offert sans carte : arrêté, numéro en réserve 30 jours, jamais redonné à la même personne', async () => {
  const t = setup({ identities: { c1: 'doc:P1' } });
  await t.ready;
  await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  const r = [...t.store.redemptions.values()][0];
  const out = await t.svc.onSubscriptionDeleted({ id: r.subscriptionId, status: 'canceled' });
  assert.equal(out.stopped, true);
  const reserve = t.store.reserves.get(FR(1).phoneNumber);
  assert.equal(new Date(reserve.until).getTime(), T0 + 30 * DAY);
  assert.deepEqual(reserve.identityKeys, ['doc:P1']);
  assert.deepEqual([...(await t.store.reservedAmong([FR(1).phoneNumber], T0 + 29 * DAY))], [FR(1).phoneNumber]);
  assert.equal((await t.store.reservedAmong([FR(1).phoneNumber], T0 + 31 * DAY)).size, 0);
  assert.equal((await t.svc.me({ companyId: 'c1', userId: 'u1' })).redemption.status, 'stopped');
});

test('carte ajoutée (Checkout intégré mode setup) : session sans montant ni promo, carte par défaut de l\'abonnement', async () => {
  const t = setup();
  await t.ready;
  await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  const setupOut = await t.svc.cardSetup({ companyId: 'c1', locale: 'fr' });
  assert.equal(setupOut.clientSecret, 'cs_secret');
  const p = t.stripe.calls.sessions[0];
  assert.equal(p.mode, 'setup'); assert.equal(p.customer, 'cus_c1'); assert.equal(p.currency, 'eur');
  assert.equal('line_items' in p || 'discounts' in p || 'allow_promotion_codes' in p, false);
  t.stripe.sessionStore[setupOut.sessionId] = { id: setupOut.sessionId, mode: 'setup', status: 'complete', customer: 'cus_c1', setup_intent: { payment_method: 'pm_1' }, metadata: p.metadata };
  const conf = await t.svc.cardConfirm({ companyId: 'c1', sessionId: setupOut.sessionId });
  assert.equal(conf.cardAdded, true);
  assert.ok(t.stripe.calls.updates.some((u) => u.p.default_payment_method === 'pm_1'));
  await assert.rejects(t.svc.cardConfirm({ companyId: 'c9', sessionId: setupOut.sessionId }), (e) => e.status === 403);
  // Rappel J-3 : jamais pour un compte avec carte.
  t.clock.now = Date.parse('2027-01-04T12:00:00Z');
  assert.equal((await t.svc.runJobs()).reminders, 0);
});

test('rappel J-3 (comptes sans carte) une seule fois ; e-mail 1 à l\'activation', async () => {
  const t = setup();
  await t.ready;
  await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(t.emails.filter((e) => e.kind === 'welcome').length, 1);
  assert.equal((await t.svc.runJobs()).reminders, 0, 'trop tôt');
  t.clock.now = Date.parse('2027-01-04T11:00:00Z');
  assert.equal((await t.svc.runJobs()).reminders, 1);
  assert.equal((await t.svc.runJobs()).reminders, 0);
  const r = [...t.store.redemptions.values()][0];
  assert.equal((await t.svc.onTrialWillEnd({ id: r.subscriptionId })).sent, false);
  assert.equal(t.emails.filter((e) => e.kind === 'reminder').length, 1);
});

test('T14 : code parrain toujours ouvert après 5 filleuls ; fermé seulement à la fin de l’opération', async () => {
  const t = setup({ referrers: { c100: { status: 'active', customerId: 'cus_ref', currency: 'eur', priceId: 'p' } } });
  await t.ready;
  const code = await referrer(t);
  await referees(t, code, 5);
  const v = await t.svc.myReferral({ companyId: 'c100', userId: 'u100' });
  assert.equal(v.closed, false); assert.equal(v.closedReason, null);
  assert.equal(v.count, 5); assert.equal(v.maxReferrals, null);
  assert.equal(v.shareUrl, `/nomad/inscription?code=${code}`);
  t.clock.now = Date.parse('2027-01-01T00:00:00Z');
  const after = await t.svc.myReferral({ companyId: 'c100', userId: 'u100' });
  assert.equal(after.closed, true); assert.equal(after.closedReason, 'offer_ended');
});

test('03/12 : 10 filleuls sur un même code tous acceptés (6e et 10e compris) ; crédit du parrain toujours ≤ 3 mois', async () => {
  const t = setup({ referrers: { c100: { status: 'active', customerId: 'cus_ref', currency: 'eur', priceId: 'p' } } });
  await t.ready;
  const code = await referrer(t);
  const subs = [];
  for (let i = 1; i <= 10; i += 1) {
    const res = await t.svc.activate({ req: {}, access: access(i), body: { code, chosenNumber: FR(i) } });
    assert.equal(res.activated, true, `filleul ${i} accepté`);
    subs.push([...t.store.redemptions.values()].find((r) => r.companyId === `c${i}`).subscriptionId);
  }
  assert.equal((await t.svc.checkCode(code)).valid, true, 'le code reste valable après 10 filleuls');
  assert.equal(t.store.pools.get('fr_referral').used, 10);
  await Promise.all(subs.map((sub, i) => t.svc.onInvoicePaid({ id: `in_${i}`, amount_paid: 1999, subscription: sub })));
  assert.equal(t.stripe.calls.balance.length, 3, 'jamais plus de 3 mois crédités');
  assert.equal(t.store.codes.get(code).creditsGranted, 3);
  const v = await t.svc.myReferral({ companyId: 'c100', userId: 'u100' });
  assert.equal(v.count, 10); assert.equal(v.monthsEarned, 3); assert.equal(v.maxMonths, 3); assert.equal(v.closed, false);
  const admin = (await t.svc.adminReferrers()).referrers.find((r) => r.code === code);
  assert.equal(admin.referrals, 10); assert.equal(admin.maxReferrals, null); assert.equal(admin.monthsEarned, 3);
  const row = (await t.svc.adminSummary()).codes.find((c) => c.code === code);
  assert.equal(row.cap, null); assert.equal(row.open, true);
});

test('03/12 : code parrain créé dès l’activation (prénom du compte, identité, empreinte IP) et renvoyé', async () => {
  const t = setup({ extra: { ipOf: (req) => req?.ip || '' } });
  await t.ready;
  const res = await t.svc.activate({ req: { ip: '203.0.113.7', headers: {} }, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  assert.equal(res.referralCode, 'NOMADPRENOMU1');
  const doc = t.store.codes.get('NOMADPRENOMU1');
  assert.ok(doc, 'code créé avant la réponse');
  assert.equal(doc.kind, 'referral'); assert.equal(doc.referrerCompanyId, 'c1'); assert.equal(doc.referrerUserId, 'u1');
  assert.equal(doc.referrerFirstName, 'Prenomu1');
  assert.equal(doc.referrerIdentityKey, 'doc:c1');
  assert.match(String(doc.referrerIpHash), /^[0-9a-f]{32}$/);
  // Le code est valable tout de suite pour un filleul, et l'e-mail 1 (T15) reprend le même code.
  assert.equal((await t.svc.checkCode('nomadprenomu1')).valid, true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(t.emails.find((e) => e.kind === 'welcome')?.r.referralCode, 'NOMADPRENOMU1');
});

test('03/12 : échec de création du code parrain → activation quand même réussie (rattrapée plus tard)', async () => {
  const t = setup();
  await t.ready;
  const insert = t.store.insertCode;
  t.store.insertCode = async () => { throw new Error('base indisponible'); };
  const res = await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  assert.equal(res.activated, true); assert.equal(res.referralCode, null);
  t.store.insertCode = insert;
});

test('03/12 : abonné payant sans mois offert → code parrain toujours créé par les voies existantes (carte, tâche horaire)', async () => {
  const t = setup({ referrers: { c300: { status: 'active' } }, extra: { activeNomadOwners: async () => [{ companyId: 'c301', userId: 'u301', fullName: 'Lina Doe' }] } });
  await t.ready;
  const view = await t.svc.myReferral({ companyId: 'c300', userId: 'u300', req: {} });
  assert.equal(view.code, 'NOMADPRENOMU300');
  assert.equal((await t.svc.runJobs()).referralCodes, 1);
  assert.ok(t.store.codes.get('NOMADLINA'));
});

test('point 4 (03/12) : numéro seulement dans un pays de résidence ou de nationalité vérifié, même règle FR, US, GB, CA', async () => {
  const GB = (i) => ({ phoneNumber: `+44207${String(i).padStart(7, '0')}`, country: 'GB' });
  const CA = (i) => ({ phoneNumber: `+1416555${String(i).padStart(4, '0')}`, country: 'CA' });
  const t = setup({ verified: { c1: ['FR'], c2: ['US'], c3: ['GB'], c4: ['CA'], c5: ['DE'], c6: ['GB'], c7: ['FR'], c8: ['DE', 'MA'], c9: null } });
  await t.ready;
  // Pays vérifié = pays du numéro : accepté dans les 4 pays.
  assert.equal((await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } })).activated, true);
  assert.equal((await t.svc.activate({ req: {}, access: access(2), body: { code: 'NOMADUS', chosenNumber: US(2) } })).activated, true);
  assert.equal((await t.svc.activate({ req: {}, access: access(3), body: { code: 'NOMADUK', chosenNumber: GB(3) } })).activated, true);
  assert.equal((await t.svc.activate({ req: {}, access: access(4), body: { code: 'NOMADCA', chosenNumber: CA(4) } })).activated, true);
  // Zone Europe NON appliquée : résident allemand -> FR refusé ; résident britannique -> FR refusé ; résident français -> GB refusé.
  const ref = (await t.svc.ensureReferralCode({ companyId: 'c100', userId: 'u100', firstName: 'Sara' })).code;
  await expectCode(t.svc.activate({ req: {}, access: access(5), body: { code: 'NOMADFB', chosenNumber: FR(5) } }), 'COUNTRY_NOT_ALLOWED', 403);
  await expectCode(t.svc.activate({ req: {}, access: access(6), body: { code: ref, chosenNumber: FR(6) } }), 'COUNTRY_NOT_ALLOWED', 403);
  await expectCode(t.svc.activate({ req: {}, access: access(7), body: { code: ref, chosenNumber: GB(7) } }), 'COUNTRY_NOT_ALLOWED', 403);
  await expectCode(t.svc.activate({ req: {}, access: access(8), body: { code: 'NOMADUS', chosenNumber: US(8) } }), 'COUNTRY_NOT_ALLOWED', 403);
  await expectCode(t.svc.activate({ req: {}, access: access(9), body: { code: 'NOMADFB', chosenNumber: FR(9) } }), 'IDENTITY_NOT_VERIFIED', 409);
  // Aucun refus ne prend de place ni ne crée d'abonnement.
  assert.equal(t.store.pools.get('fr_facebook').used, 1); assert.equal(t.store.pools.get('fr_referral').used, 0);
  assert.equal(t.store.pools.get('GB').used, 1); assert.equal(t.store.pools.get('US').used, 1); assert.equal(t.store.pools.get('CA').used, 1);
  assert.equal(t.stripe.calls.subs.length, 4);
});

test('point 3 (préparé, inchangé) : plafonds actuels 60 FR (35 + 25), 20 US, 15 UK, 5 CA ; réserve à null = sans plafond', async () => {
  assert.deepEqual(Object.fromEntries(Object.entries(cfg.LAUNCH_POOLS).map(([k, p]) => [k, p.cap])), { fr_facebook: 25, fr_referral: 35, US: 20, GB: 15, CA: 5 });
  assert.equal(cfg.totalCap(Object.values(cfg.LAUNCH_POOLS)), 100);
  assert.equal(cfg.poolHasRoom({ cap: 5, used: 5 }), false);
  assert.equal(cfg.poolHasRoom({ cap: null, used: 999 }), true);
  assert.equal(cfg.totalCap([{ cap: 5 }, { cap: null }]), null);
  const t = setup();
  await t.ready;
  t.store.pools.get('CA').cap = null;
  const CA = (i) => ({ phoneNumber: `+1416555${String(i).padStart(4, '0')}`, country: 'CA' });
  for (let i = 1; i <= 7; i += 1) assert.equal((await t.svc.activate({ req: {}, access: access(i), body: { code: 'NOMADCA', chosenNumber: CA(i) } })).activated, true);
  assert.equal(t.store.pools.get('CA').used, 7);
  assert.equal((await t.svc.checkCode('NOMADCA')).valid, true);
});

test('webhook : handleLaunchOfferEvent route les événements et ne lève jamais', async () => {
  const seen = [];
  const fake = { onInvoicePaid: async () => seen.push('paid'), onSubscriptionDeleted: async () => seen.push('deleted'), onSubscriptionUpdated: async () => seen.push('updated'), onTrialWillEnd: async () => seen.push('j3'), applySetupSession: async () => seen.push('setup'), onRefundOrDispute: async (_o, k) => seen.push(k) };
  const service = async () => fake;
  for (const type of ['invoice.paid', 'customer.subscription.deleted', 'customer.subscription.trial_will_end', 'charge.refunded', 'charge.dispute.created']) await handleLaunchOfferEvent({ type, data: { object: {} } }, { service });
  await handleLaunchOfferEvent({ type: 'checkout.session.completed', data: { object: { mode: 'setup' } } }, { service });
  await handleLaunchOfferEvent({ type: 'checkout.session.completed', data: { object: { mode: 'subscription' } } }, { service });
  assert.deepEqual(seen, ['paid', 'deleted', 'j3', 'refunded', 'disputed', 'setup']);
  assert.equal(await handleLaunchOfferEvent({ type: 'invoice.paid', data: { object: {} } }, { service: async () => { throw new Error('x'); } }), null);
});

// ---- Administration --------------------------------------------------------------------------------------------------------------
test('tableau admin : par code, canal, pays, réserves', async () => {
  const t = setup();
  await t.ready;
  await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  await t.svc.activate({ req: {}, access: access(2), body: { code: 'NOMADUS', chosenNumber: US(2) } });
  const s = await t.svc.adminSummary();
  assert.equal(s.totals.cap, 100);
  assert.equal(s.totals.signedUp, 2);
  assert.equal(s.codes.find((c) => c.code === 'NOMADFB').used, 1);
  assert.equal(s.channels.find((c) => c.channel === 'us').signedUp, 1);
  assert.equal(s.countries.find((c) => c.country === 'FR').signedUp, 1);
  assert.equal((await t.svc.adminSummary({ filter: 'closed' })).codes.length, 0);
});

// ---- E-mails -----------------------------------------------------------------------------------------------------------------------
test('e-mails T15/T16 : FR avec **21*, EN sans **21*, dates par pays, prix du pays', () => {
  const fr = launchEmail('welcome', { firstName: 'Sara', country: 'FR', trialEndsAt: '2027-01-07T10:00:00Z', referralCode: 'NOMADSARA' });
  assert.equal(fr.subject, 'Votre mois offert HARX Nomad commence');
  assert.match(fr.text, /jusqu'au 07\/01\/2027/);
  assert.match(fr.text, /\*\*21\*/);
  assert.match(fr.text, /NOMADSARA/);
  const en = launchEmail('welcome', { firstName: 'Sam', country: 'US', trialEndsAt: '2027-01-07T10:00:00Z' });
  assert.doesNotMatch(en.text + en.html, /\*\*21\*/);
  assert.match(en.text, /until 01\/07\/2027/);
  const j3 = launchEmail('reminder', { firstName: 'Sara', country: 'FR', trialEndsAt: '2027-01-07T10:00:00Z', priceCents: 1999, currency: 'EUR' });
  assert.equal(j3.subject, 'Votre mois offert se termine le 07/01/2027');
  assert.match(j3.text, /19,99\s€ par mois TTC/);
  const uk = launchEmail('reminder', { firstName: 'Ann', country: 'GB', trialEndsAt: '2027-01-07T10:00:00Z', priceCents: 1999, currency: 'GBP' });
  assert.match(uk.subject, /07\/01\/2027/); assert.match(uk.text, /£19\.99\/month/);
  assert.doesNotMatch(fr.html, /font-size:1[0-3]px/, 'aucun texte sous 14 px');
  assert.equal(formatDate('2027-01-07T10:00:00Z', 'CA'), '07/01/2027');
});

// ---- Routes --------------------------------------------------------------------------------------------------------------------------
async function serve(router) {
  const app = express();
  app.use(express.json());
  app.use('/api/nomad/launch-offer', router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}/api/nomad/launch-offer`;
  return { base, close: () => new Promise((r) => server.close(r)) };
}

test('routes : vérification limitée à 10 essais / heure / IP, admin protégé, erreurs T19', async () => {
  const t = setup();
  await t.ready;
  const router = createLaunchOfferRoutes({
    service: t.svc,
    limiter: createRateLimiter(cfg.CHECK_RATE),
    auth: (req, _res, next) => next(),
    isAdmin: (req) => req.headers.authorization === 'Bearer admin',
  });
  const { base, close } = await serve(router);
  try {
    for (let i = 0; i < 10; i += 1) assert.equal((await fetch(`${base}/codes/nomadfb`)).status, 200);
    const limited = await fetch(`${base}/codes/nomadfb`);
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get('retry-after'));
    assert.equal((await fetch(`${base}/admin/summary`)).status, 401);
    const ok = await fetch(`${base}/admin/summary`, { headers: { authorization: 'Bearer admin' } });
    assert.equal(ok.status, 200);
    const st = await (await fetch(`${base}/status`)).json();
    assert.equal(st.endsAt, '2026-12-31T22:59:00.000Z');
  } finally { await close(); }
});

test('erreurs T19 : corps FR/EN', () => {
  const b = cfg.errorBody('LAUNCH_CODE_ALREADY_USED');
  assert.equal(b.message, 'Vous avez déjà bénéficié du mois offert.');
  assert.equal(b.messages.en, 'You’ve already had your free month.');
  assert.equal(cfg.errorBody('LAUNCH_OFFER_CLOSED').messages.fr, 'L’opération « 1 mois offert » est terminée.');
  assert.ok(new LaunchError('X', 400) instanceof Error);
});

test('cycle de vie NOMAD : la résiliation Twilio attend 30 jours APRÈS la réserve du mois offert', async () => {
  const { releaseUnclaimedNomadNumbers } = await import('../services/nomadNumberLifecycle.js');
  const now = T0 + 40 * DAY;
  const entry = { phoneNumber: '+33142000001', phoneNumberId: 'l1', status: 'detached', detachedAt: new Date(T0) };
  const released = [];
  const deps = (reserveUntil) => ({
    subscriptionsWithEntries: async () => [{ _id: 's1', numberLifecycle: [{ ...entry }] }],
    recordsOf: async () => [], heldNumbers: async () => new Set(), twilioNumber: async () => ({ sid: 'PN1', voiceUrl: '' }),
    excludedNumbers: () => [], trialNumbers: () => [], foreignHost: () => false,
    setEntry: async () => true, releaseTwilio: async (sid) => released.push(sid), log: () => {}, warn: () => {},
    reserveUntil: async () => reserveUntil,
  });
  const waiting = await releaseUnclaimedNomadNumbers({ now, releaseEnabled: true, deps: deps(T0 + 30 * DAY) });
  assert.equal(waiting.waiting, 1); assert.equal(released.length, 0);
  const done = await releaseUnclaimedNomadNumbers({ now, releaseEnabled: true, deps: deps(null) });
  assert.equal(done.released, 1); assert.deepEqual(released, ['PN1']);
});

// ---- Code saisi à l'inscription, avant la création de la société (recette 02/12/2026 : PUT /saved-code -> 403) ---------------------
test('code saisi à l\'inscription sans société : enregistré pour l\'utilisateur, retrouvé par /me et /activate une fois la société créée', async () => {
  const t = setup();
  await t.ready;
  // Annuaire simulé (service d'inscription) : u1 sans société au moment de l'inscription, puis titulaire de c1.
  const people = {
    u1: { userId: 'u1', companyId: null, companyIds: [], role: 'owner', isOwner: false },
    m1: { userId: 'm1', companyId: 'c9', companyIds: ['c9'], role: 'member', isOwner: false },
    a1: { userId: 'a1', companyId: null, companyIds: [], role: 'agent', isOwner: false },
  };
  const router = createLaunchOfferRoutes({
    service: t.svc,
    auth: (req, res, next) => {
      const id = String(req.headers.authorization || '').replace('Bearer ', '');
      if (!id) return res.status(401).json({ code: 'AUTH_REQUIRED' });
      req.user = { userId: id };
      return next();
    },
    accessOf: async (req) => people[req.user.userId],
  });
  const { base, close } = await serve(router);
  const call = (who, method, path, body) => fetch(`${base}${path}`, {
    method, headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });
  try {
    const saved = await call('u1', 'PUT', '/saved-code', { code: 'nomadfb' });
    assert.equal(saved.status, 200, 'inscription : la société n\'existe pas encore, le code doit être gardé');
    assert.equal((await saved.json()).savedCode, 'NOMADFB');
    // Les autres routes gardent la garde titulaire + société.
    assert.equal((await call('u1', 'GET', '/me')).status, 403);
    assert.equal((await call('u1', 'POST', '/activate', { chosenNumber: FR(1) })).status, 403);
    // Membre d'une société et agent : toujours refusés.
    assert.equal((await call('m1', 'PUT', '/saved-code', { code: 'NOMADFB' })).status, 403);
    assert.equal((await call('a1', 'PUT', '/saved-code', { code: 'NOMADFB' })).status, 403);
    assert.equal((await fetch(`${base}/saved-code`, { method: 'PUT' })).status, 401);

    // Mise en route : la société existe, u1 en est le titulaire.
    people.u1 = { userId: 'u1', companyId: 'c1', companyIds: ['c1'], role: 'owner', isOwner: true };
    const me = await (await call('u1', 'GET', '/me')).json();
    assert.equal(me.savedCode, 'NOMADFB');
    assert.equal(me.savedCodeCheck.country, 'FR');

    // Correction du code (NOMADUS -> NOMADFB) : la valeur de la société l'emporte, puis l'effacement efface tout.
    assert.equal((await call('u1', 'PUT', '/saved-code', { code: 'NOMADUS' })).status, 200);
    assert.equal((await (await call('u1', 'GET', '/me')).json()).savedCode, 'NOMADUS');
    assert.equal((await call('u1', 'PUT', '/saved-code', { code: null })).status, 200);
    assert.equal((await (await call('u1', 'GET', '/me')).json()).savedCode, null, 'effacer le code efface aussi celui de l\'inscription');
    assert.equal((await call('u1', 'PUT', '/saved-code', { code: 'NOMADFB' })).status, 200);

    const act = await call('u1', 'POST', '/activate', { chosenNumber: FR(1) });
    assert.equal(act.status, 201);
    assert.equal((await act.json()).code, 'NOMADFB');
    assert.equal((await (await call('u1', 'GET', '/me')).json()).savedCode, null, 'code enregistré effacé après activation');
  } finally { await close(); }
});

test('service : code enregistré par utilisateur (sans société) utilisé par activate quand la société existe', async () => {
  const { svc, store, ready } = setup();
  await ready;
  const out = await svc.saveCode({ companyId: null, userId: 'u1', code: 'nomadfb' });
  assert.equal(out.savedCode, 'NOMADFB');
  assert.equal(await store.getSavedCode('c1', 'u1'), 'NOMADFB');
  assert.equal(await store.getSavedCode('c1', 'u2'), null, 'jamais le code d\'un autre utilisateur');
  assert.equal((await svc.me({ companyId: 'c1', userId: 'u1', req: {} })).savedCode, 'NOMADFB');
  const act = await svc.activate({ req: {}, access: access(1), body: { chosenNumber: FR(1) } });
  assert.equal(act.code, 'NOMADFB');
  assert.equal(await store.getSavedCode('c1', 'u1'), null);
  await expectCode(svc.saveCode({ companyId: null, userId: 'u1', code: 'NOMADZZZ' }), 'LAUNCH_CODE_UNKNOWN', 404);
});

// ---- Recette : annuler un mois offert de test (LAUNCH_OFFER_TEST_RESET=1, jamais avec une clé Stripe live) ------------------------
const ENV_RESET = { ...ENV_ON, LAUNCH_OFFER_TEST_RESET: '1', STRIPE_SECRET_KEY: 'sk_test_x' };
function withRetrieve(stripe) {
  stripe.subscriptions.retrieve = async (id) => ({ id, status: stripe.calls.canceled.includes(id) ? 'canceled' : 'trialing', livemode: false });
  return stripe;
}
async function resetRoutes(t, env) {
  const router = createLaunchOfferRoutes({
    service: t.svc,
    env,
    auth: (_req, _res, next) => next(),
    isAdmin: (req) => (req.headers.authorization === 'Bearer admin' ? 'admin-1' : null),
  });
  return serve(router);
}
const asAdmin = { headers: { authorization: 'Bearer admin' } };

test('annulation de test : 404 sans LAUNCH_OFFER_TEST_RESET=1 (liste et annulation), même pour un admin', async () => {
  const t = setup(); await t.ready; withRetrieve(t.stripe);
  const out = await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  assert.equal(out.activated, true);
  const id = [...t.store.redemptions.keys()][0];
  const { base, close } = await resetRoutes(t, ENV_ON);
  try {
    assert.equal((await fetch(`${base}/admin/redemptions`, asAdmin)).status, 404);
    assert.equal((await fetch(`${base}/admin/redemptions/${id}/cancel-test`, { method: 'POST', ...asAdmin })).status, 404);
    assert.equal(t.store.redemptions.size, 1, 'rien supprimé');
  } finally { await close(); }
  await expectCode(t.svc.cancelTestRedemption(id, { adminId: 'a' }), 'NOT_FOUND', 404);
});

test('annulation de test : refusée sans jeton admin (401)', async () => {
  const t = setup({ env: ENV_RESET }); await t.ready; withRetrieve(t.stripe);
  await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  const id = [...t.store.redemptions.keys()][0];
  const { base, close } = await resetRoutes(t, ENV_RESET);
  try {
    assert.equal((await fetch(`${base}/admin/redemptions`)).status, 401);
    assert.equal((await fetch(`${base}/admin/redemptions/${id}/cancel-test`, { method: 'POST', headers: { authorization: 'Bearer user' } })).status, 401);
    assert.equal(t.store.redemptions.size, 1);
    assert.equal(t.stripe.calls.canceled.length, 0);
  } finally { await close(); }
});

test('annulation de test : liste, suppression effective (place, réserve, abonnement Stripe) puis nouvelle activation pour la même identité', async () => {
  const t = setup({ env: ENV_RESET, identities: { c1: 'doc:same', c2: 'doc:same' } }); await t.ready; withRetrieve(t.stripe);
  await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  const id = [...t.store.redemptions.keys()][0];
  assert.equal(t.store.pools.get('fr_facebook').used, 1);
  await t.store.addReserve({ phoneNumber: FR(1).phoneNumber, until: new Date(T0 + 30 * DAY), identityKey: 'doc:same', companyId: 'c1' });
  // Même personne vérifiée, autre société : refusée tant que la redemption existe.
  await expectCode(t.svc.activate({ req: {}, access: access(2), body: { code: 'NOMADFB', chosenNumber: FR(2) } }), 'LAUNCH_CODE_ALREADY_USED', 409);

  const logs = [];
  const origLog = console.log;
  console.log = (...a) => { logs.push(a.join(' ')); };
  const { base, close } = await resetRoutes(t, ENV_RESET);
  try {
    const list = await (await fetch(`${base}/admin/redemptions`, asAdmin)).json();
    assert.equal(list.redemptions.length, 1);
    assert.equal(list.redemptions[0].id, id);
    assert.equal(list.redemptions[0].code, 'NOMADFB');
    assert.equal(list.redemptions[0].companyId, 'c1');
    assert.equal(list.redemptions[0].status, 'trialing');
    assert.ok(list.redemptions[0].activatedAt);
    const res = await fetch(`${base}/admin/redemptions/${id}/cancel-test`, { method: 'POST', ...asAdmin });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.cancelled, true);
    assert.equal(body.subscriptionCanceled, true);
    assert.equal(body.reservesRemoved, 1);
    assert.equal((await fetch(`${base}/admin/redemptions/${id}/cancel-test`, { method: 'POST', ...asAdmin })).status, 404, 'déjà supprimée');
  } finally { console.log = origLog; await close(); }
  assert.ok(logs.some((l) => l.includes(`[mois-offert] annulation de test : redemption ${id} par admin admin-1`)), 'appel journalisé');
  assert.equal(t.store.redemptions.size, 0);
  assert.equal(t.store.pools.get('fr_facebook').used, 0, 'place rendue');
  assert.equal(t.store.reserves.size, 0, 'réserve du numéro retirée');
  assert.deepEqual(t.stripe.calls.canceled, ['sub_1'], 'abonnement Stripe d\'essai arrêté');
  // Nouvelle activation possible pour la même identité (même société, puis le numéro n'est plus en réserve).
  const again = await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  assert.equal(again.activated, true);
  assert.equal(t.store.pools.get('fr_facebook').used, 1);
});

test('annulation de test : code parrain -> place du code rendue ; abonnement déjà arrêté -> pas de second arrêt', async () => {
  const t = setup({ env: ENV_RESET, referrers: { c9: { status: 'active', customerId: 'cus_c9', priceId: 'p', currency: 'eur' } } }); await t.ready; withRetrieve(t.stripe);
  const ref = await t.svc.ensureReferralCode({ companyId: 'c9', userId: 'u9', firstName: 'Sara' });
  await t.svc.activate({ req: {}, access: access(1), body: { code: ref.code, chosenNumber: FR(1) } });
  assert.equal(t.store.codes.get(ref.code).used, 1);
  const id = [...t.store.redemptions.keys()][0];
  t.stripe.calls.canceled.push('sub_1');
  const out = await t.svc.cancelTestRedemption(id, { adminId: 'a' });
  assert.equal(out.subscriptionCanceled, false);
  assert.equal(t.store.codes.get(ref.code).used, 0);
  assert.equal(t.store.pools.get('fr_referral').used, 0);
});

test('annulation de test : refusée avec une clé Stripe live (sk_live), rien supprimé', async () => {
  const live = { ...ENV_RESET, STRIPE_SECRET_KEY: 'sk_live_x' };
  const t = setup({ env: live }); await t.ready; withRetrieve(t.stripe);
  await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  const id = [...t.store.redemptions.keys()][0];
  const { base, close } = await resetRoutes(t, live);
  try {
    const res = await fetch(`${base}/admin/redemptions/${id}/cancel-test`, { method: 'POST', ...asAdmin });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'LAUNCH_TEST_RESET_LIVE_REFUSED');
  } finally { await close(); }
  assert.equal(t.store.redemptions.size, 1);
  assert.equal(t.stripe.calls.canceled.length, 0);
  assert.equal(t.store.pools.get('fr_facebook').used, 1);
  // Abonnement Stripe en mode live même avec une clé test : refusé aussi.
  const t2 = setup({ env: ENV_RESET }); await t2.ready;
  t2.stripe.subscriptions.retrieve = async (sid) => ({ id: sid, status: 'trialing', livemode: true });
  await t2.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADFB', chosenNumber: FR(1) } });
  await expectCode(t2.svc.cancelTestRedemption([...t2.store.redemptions.keys()][0]), 'LAUNCH_TEST_RESET_LIVE_REFUSED', 403);
  assert.equal(t2.store.redemptions.size, 1);
});
