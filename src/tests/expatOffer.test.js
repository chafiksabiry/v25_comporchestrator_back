// Run: JWT_SECRET=t TELNYX_API_KEY=x TWILIO_ACCOUNT_SID=ACtest TWILIO_AUTH_TOKEN=x node --test src/tests/expatOffer.test.js
// Offre EXPAT (décision du fondateur du 16/12/2026) : palier `nomad_expat` reconnu partout comme NOMAD, minute du crédit à 0,15
// (grille internationale NOMAD avec un plancher de 0,15), SMS envoyés et reçus à 1 minute EXPAT par partie ; NOMAD devient « sans SMS »
// (envoi refusé 403 SMS_NOT_IN_OFFER, SMS reçu ignoré). Base et Twilio SIMULÉS (aucun réseau).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

process.env.JWT_SECRET = process.env.JWT_SECRET || 't';
process.env.TELNYX_API_KEY = process.env.TELNYX_API_KEY || 'x';
process.env.TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || 'ACtest';
process.env.TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || 'x';

const T = await import('../services/callcenterTier.js');
const C = await import('../services/nomadCredit.js');
const O = await import('../services/nomadOffers.js');
const S = await import('../services/smsService.js');
const { nomadFactorFor } = await import('../services/nomadInternational.js');
const { outboundCreditDecision, planCreditCharging, debitsForCalls } = await import('../services/creditCoefficient.js');
const { isNomadSubscription } = await import('../services/nomadNumberLifecycle.js');
const { offerKind } = await import('../services/lineAssignment.js');
const { isLineIncluded } = await import('../services/lineTrialPolicy.js');

const C1 = '64b0000000000000000000e1';
const FR_LINE = '+33939000001';
const subsOf = (tier) => ({ findSubscriptions: async () => [{ planId: { metadata: { harx_product: 'callcenter', callcenter_tier: tier } } }] });

// ---------- reconnaissance du palier ----------
test('EXPAT : palier nomad_expat reconnu comme NOMAD (abonnement, 1 ligne, 15 minutes reçues incluses)', async () => {
  assert.ok(T.CALLCENTER_TIERS.includes('nomad_expat'));
  assert.equal(T.normalizeCallcenterTier('Nomad Expat'), 'nomad_expat');
  assert.equal(T.normalizeCallcenterTier('EXPAT'), 'nomad_expat');
  assert.equal(T.callcenterTierFromMetadata({ harx_product: 'callcenter', ' Callcenter_Tier ': 'nomad_expat' }), 'nomad_expat');
  assert.equal(T.isNomadTier('nomad_expat'), true);
  assert.equal(T.isNomadSubscriptionTier('nomad_expat'), true);
  assert.equal(T.isNomadSubscriptionTier('nomad_solo'), true);
  assert.equal(T.isNomadSubscriptionTier('nomad_traveler'), false, 'Traveler : paiement unique, pas un abonnement');
  assert.equal(T.CALLCENTER_TIER_LINES.nomad_expat, 1);
  assert.equal(T.INCLUDED_MINUTES_BY_TIER.nomad_expat, 60);
  assert.equal(O.EXPAT_TIER, 'nomad_expat');
  assert.equal(O.EXPAT_INCLUDED_MINUTES, 60);
  assert.equal(O.includedMinutesForTier('nomad_expat'), 60);
  assert.equal(C.isInboundOnlyIncludedTier('nomad_expat'), true, 'minutes incluses pour les appels REÇUS seulement, comme NOMAD');
  assert.equal(isNomadSubscription({ planId: { metadata: { callcenter_tier: 'nomad_expat' } } }), true, 'même cycle de vie du numéro');
  assert.equal(offerKind({ product: 'callcenter', callcenterTier: 'nomad_expat' }), 'nomad');
  assert.equal(isLineIncluded({ product: 'callcenter', callcenterTier: 'nomad_expat' }, 0), true);
  assert.equal(await C.creditTierOfCompany('c1', subsOf('nomad_expat')), 'nomad_expat');
  assert.equal(await C.isNomadCreditCompany('c1', subsOf('nomad_expat')), true);
});

// ---------- minute à 0,15 ----------
test('EXPAT : minute du crédit à 0,15 (NOMAD 0,11 et Traveler 0,19 inchangés) ; recharge de 15 = 100 minutes', async () => {
  assert.equal(C.EXPAT_MINUTE_RATE_CENTS, 15);
  assert.equal(C.minuteRateForTier('nomad_expat'), 15);
  assert.equal(C.minuteRateForTier('nomad_solo'), 11);
  assert.equal(C.minuteRateForTier('nomad_traveler'), 19);
  assert.equal(await C.creditRateOfCompany('c1', subsOf('nomad_expat')), 15);
  assert.equal(C.creditPurchaseMinutes(1500, 15), 100);
  assert.equal(C.creditCentsOf(C.creditPurchaseMinutes(1000, 15), 15), 1000);
});

test('EXPAT international : grille NOMAD avec un plancher de 0,15 (minutes EXPAT débitées = max(prix, 15) / 15)', async () => {
  assert.equal(C.intlBaseCentsForTier('nomad_expat'), 15);
  assert.equal(C.intlBaseCentsForTier('nomad_solo'), 11);
  assert.equal(C.intlBaseCentsForTier('nomad_traveler'), 11);
  assert.equal(nomadFactorFor(11, 15), 1, 'destination à 0,11 chez NOMAD : 0,15 chez EXPAT (1 minute)');
  assert.equal(nomadFactorFor(25, 15), 1.6667);
  assert.equal(nomadFactorFor(200), 18.1818, 'NOMAD inchangé');
  const expat = async () => 'nomad_expat';
  const nomad = async () => 'nomad_solo';
  // Maroc depuis un numéro français : 2,00 la minute.
  assert.equal((await outboundCreditDecision({ companyId: C1, limits: null, to: '+212612345678', lineNumber: FR_LINE, isCredit: expat })).factor, 13.3333);
  assert.equal((await outboundCreditDecision({ companyId: C1, limits: null, to: '+212612345678', lineNumber: FR_LINE, isCredit: nomad })).factor, 18.1818);
  // Allemagne (0,11 dans la grille) et France : 1 minute EXPAT.
  assert.equal((await outboundCreditDecision({ companyId: C1, limits: null, to: '+4915112345678', lineNumber: FR_LINE, isCredit: expat })).factor, 1);
  assert.equal((await outboundCreditDecision({ companyId: C1, limits: null, to: '+33612345678', lineNumber: FR_LINE, isCredit: expat })).factor, 1);
  const plan = await planCreditCharging({ companyId: C1, calls: [], isCredit: expat, country: async () => FR_LINE, decisions: async () => new Map() });
  assert.equal(plan.factorOf({ direction: 'outbound-dial', to: '+212612345678', from: FR_LINE }), 13.3333);
  assert.equal(plan.factorOf({ direction: 'inbound', to: FR_LINE, from: '+212612345678' }), 1);
  const j = await debitsForCalls({ companyId: C1, calls: [{ sid: 'CA1', direction: 'outbound-dial', to: '+212612345678', from: FR_LINE }], isCredit: expat, country: async () => FR_LINE, decisions: async () => new Map() });
  assert.deepEqual(j, { CA1: { coefficient: 13.3333, zone: 'international' } });
});

// ---------- SMS ----------
const chain = (get) => { const c = { sort: () => c, select: () => c, limit: () => c, lean: async () => get(), then: (r, j) => Promise.resolve(get()).then(r, j) }; return c; };
function fakeDb(minutes) {
  const messages = [];
  const wallet = { companyId: C1, minutes };
  const line = { _id: new mongoose.Types.ObjectId(), companyId: C1, phoneNumber: FR_LINE, provider: 'twilio', status: 'active', features: { sms: true }, metadata: { smsCheckedAt: new Date() } };
  const SmsMessage = {
    create: async (doc) => { const m = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), refundedAt: null, ...doc }; messages.push(m); return m; },
    updateOne: async (f, u, o = {}) => {
      let m = messages.find((x) => (f._id ? String(x._id) === String(f._id) : x.twilioSid === f.twilioSid));
      if (!m && o.upsert) { messages.push({ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...u.$setOnInsert }); return { upsertedCount: 1 }; }
      if (m && u.$set) Object.assign(m, u.$set);
      return { upsertedCount: 0 };
    },
    findById: (i) => chain(() => messages.find((m) => String(m._id) === String(i)) || null),
    findOne: (f) => chain(() => messages.find((m) => m.twilioSid === f.twilioSid) || null),
    countDocuments: async () => 0,
  };
  const PhoneNumber = { findOne: () => chain(() => line), updateOne: async () => ({}) };
  const Contact = { find: () => chain(() => []) };
  const MinutesCompany = {
    findOne: () => chain(() => ({ ...wallet })),
    findOneAndUpdate: (f, u) => chain(() => {
      if (f.minutes?.$gte !== undefined ? wallet.minutes < f.minutes.$gte : f.minutes !== undefined && wallet.minutes !== f.minutes) return null;
      wallet.minutes += u.$inc.minutes;
      return { ...wallet };
    }),
  };
  return { messages, wallet, models: { SmsMessage, PhoneNumber, Contact, SmsCompany: {} }, MinutesCompany };
}
const twilioOk = (sent) => ({ messages: { create: async (o) => { sent.push(o); return { sid: `SM${sent.length}`, status: 'queued' }; } } });
const depsOf = (db, tier, extra = {}) => ({ models: db.models, MinutesCompany: db.MinutesCompany, creditTier: tier, trialNumbers: [], twilioClient: twilioOk([]), statusCallbackUrl: () => '', notify: async () => {}, ...extra });

test('EXPAT : SMS envoyé, chaque partie = 1 minute EXPAT (0,15) du crédit', async () => {
  const db = fakeDb(10);
  const sent = [];
  const out = await S.sendSms({ companyId: C1, to: '+33612345678', body: 'a'.repeat(200) }, depsOf(db, 'nomad_expat', { twilioClient: twilioOk(sent) }));
  assert.equal(sent.length, 1);
  assert.deepEqual([out.message.parts, out.message.charged, out.balance], [2, 2, 8]);
  assert.equal(db.wallet.minutes, 8, '2 parties : 2 minutes, soit 0,30');
  assert.equal(C.creditCentsOf(2, C.minuteRateForTier('nomad_expat')), 30);
  const status = await S.smsStatus(C1, depsOf(db, 'nomad_expat'));
  assert.equal(status.inOffer, true);
  assert.equal(status.credit, true);
});

test('EXPAT : SMS reçu enregistré, 1 minute EXPAT par partie', async () => {
  const db = fakeDb(5);
  const r = await S.recordInbound({ To: FR_LINE, From: '+33612345678', Body: 'Bonjour', MessageSid: 'SMx1', NumSegments: '1' }, depsOf(db, 'nomad_expat'));
  assert.equal(r.stored, true);
  assert.equal(db.messages[0].charged, 1);
  assert.equal(db.wallet.minutes, 4);
});

test('NOMAD sans SMS : envoi et devis refusés 403 SMS_NOT_IN_OFFER (4 langues), avant Twilio et sans débit', async () => {
  const db = fakeDb(10);
  const sent = [];
  const deps = depsOf(db, 'nomad_solo', { twilioClient: twilioOk(sent) });
  const refused = (e) => e instanceof S.SmsError && e.status === 403 && e.code === 'SMS_NOT_IN_OFFER' && e.code === S.SMS_NOT_IN_OFFER
    && /NOMAD/.test(e.message) && /NOMAD/.test(e.extra.messageEn) && /NOMAD/.test(e.extra.messageEs) && /NOMAD/.test(e.extra.messageAr);
  await assert.rejects(S.sendSms({ companyId: C1, to: '+33612345678', body: 'Bonjour' }, deps), refused);
  await assert.rejects(S.quoteSms({ companyId: C1, to: '+33612345678', segments: 1 }, deps), refused);
  assert.equal(sent.length, 0);
  assert.equal(db.messages.length, 0);
  assert.equal(db.wallet.minutes, 10);
  const status = await S.smsStatus(C1, deps);
  assert.deepEqual([status.available, status.inOffer, status.code], [false, false, 'SMS_NOT_IN_OFFER']);
  assert.equal(C.smsAllowedForTier('nomad_solo'), false);
  assert.equal(C.smsAllowedForTier('nomad_expat'), true);
  assert.equal(C.smsAllowedForTier('nomad_traveler'), true, 'Traveler inchangé');
});

test('NOMAD sans SMS : SMS reçu ignoré (ni enregistré, ni décompté, ni notifié)', async () => {
  const db = fakeDb(5);
  let notified = 0;
  const r = await S.recordInbound({ To: FR_LINE, From: '+33612345678', Body: 'Bonjour', MessageSid: 'SMn1', NumSegments: '1' }, depsOf(db, 'nomad_solo', { notify: async () => { notified += 1; } }));
  assert.deepEqual([r.stored, r.reason], [false, 'not_in_offer']);
  assert.equal(db.messages.length, 0);
  assert.equal(db.wallet.minutes, 5);
  assert.equal(notified, 0);
});

test('NOMAD Traveler : SMS inchangés (envoi 1 minute Traveler par partie)', async () => {
  const db = fakeDb(3);
  const out = await S.sendSms({ companyId: C1, to: '+33612345678', body: 'Bonjour' }, depsOf(db, 'nomad_traveler'));
  assert.deepEqual([out.message.charged, db.wallet.minutes], [1, 2]);
});

test('EXPAT : facteur entier (3,00 / 0,15 = 20) : message du crédit d\'appels, jamais « 20 crédits »', async () => {
  const { internationalInsufficientText, decideOutboundCall } = await import('../services/browserOutbound.js');
  const { insufficientInternationalMessages } = await import('../services/creditCoefficient.js');
  const credit = internationalInsufficientText('fr', 20, true);
  assert.equal(credit, internationalInsufficientText('fr', 18.1818));
  assert.ok(!credit.includes('20'));
  assert.equal(insufficientInternationalMessages(20, true).messageFr, credit);
  const d = decideOutboundCall({ to: '+212600000000', line: { phoneNumber: '+33612345678' }, subscribed: true, minutes: 5, creditFactor: 20, callCredit: true });
  assert.equal(d.ok, false);
  assert.equal(d.key, 'insufficient_call_credit_destination');
  // Hors crédit d'appels (coefficient entier d'une offre entreprise) : inchangé, « N crédits ».
  assert.ok(internationalInsufficientText('fr', 20).includes('20'));
});

test('EXPAT : 60 minutes incluses pour les appels émis ET reçus ; NOMAD et Traveler : reçus seulement ; international à N crédits : jamais inclus', async () => {
  const { includedCoversCall } = await import('../services/nomadCredit.js');
  const out = { direction: 'outbound-dial', to: '+33612345678' };
  const inb = { direction: 'inbound', to: '+33612345678' };
  assert.equal(includedCoversCall('nomad_expat', out, 1), true);
  assert.equal(includedCoversCall('nomad_expat', inb, 1), true);
  assert.equal(includedCoversCall('nomad_expat', out, 13.3333), false);
  assert.equal(includedCoversCall('nomad_solo', out, 1), false);
  assert.equal(includedCoversCall('nomad_solo', inb, 1), true);
  assert.equal(includedCoversCall('nomad_traveler', out, 1), false);
  assert.equal(includedCoversCall(null, out, 1), false);
});
