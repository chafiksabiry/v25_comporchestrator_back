// Crédit d'appels NOMAD (décisions du fondateur du 10/12/2026) : 0,11 la minute, SMS = 1 minute par partie (envoyée ou reçue),
// 15 minutes incluses pour les appels REÇUS seulement, recharges par montant, destinations hors tarif bloquées.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CREDIT_PACKS_CENTS, MINUTE_RATE_CENTS, creditCentsOf, creditPurchaseMinutes, isInboundCall } from '../services/nomadCredit.js';
import { debitMinutesClamped } from '../services/minutesGrace.js';
import { checkCompanyDestination } from '../services/outboundPolicy.js';
import { isNomadOutOfTariff } from '../services/outboundDestinations.js';
import { debitSms, recordInbound, smsBalance } from '../services/smsService.js';

const C1 = '64b000000000000000000001';

/** Portefeuille en mémoire : filtre d'égalité sur les champs simples, $inc, $addToSet. */
function fakeWallet(initial) {
  const state = { w: { companyId: C1, chargedCallSids: [], ...initial } };
  const matches = (filter) => Object.entries(filter).every(([k, v]) => {
    if (k === 'companyId') return true;
    if (v && typeof v === 'object' && '$ne' in v) return !(state.w[k] || []).includes(v.$ne);
    if (v && typeof v === 'object' && '$nin' in v) return !v.$nin.some((x) => (state.w[k] || []).includes(x));
    if (v && typeof v === 'object' && '$gte' in v) return (Number(state.w[k]) || 0) >= v.$gte;
    return state.w[k] === v;
  });
  const apply = (u) => {
    for (const [k, v] of Object.entries(u.$inc || {})) state.w[k] = (Number(state.w[k]) || 0) + v;
    for (const [k, v] of Object.entries(u.$addToSet || {})) for (const x of v.$each || [v]) if (!state.w[k].includes(x)) state.w[k].push(x);
  };
  const lean = (p) => Object.assign(p, { lean: () => p });
  return {
    state,
    findOne: () => lean(Promise.resolve({ ...state.w })),
    findOneAndUpdate: (filter, u) => lean(Promise.resolve(matches(filter) ? (apply(u), { ...state.w }) : null)),
    create: async (d) => { state.w = { chargedCallSids: [], ...d }; return { ...state.w }; },
  };
}

test('recharges par montant : 10, 25, 50 ou par tranche de 5 ; 0,11 la minute ; affichage en argent', () => {
  assert.equal(MINUTE_RATE_CENTS, 11);
  assert.deepEqual([...CREDIT_PACKS_CENTS], [1000, 2500, 5000]);
  assert.equal(creditPurchaseMinutes(1000), 90.9091);
  assert.equal(creditCentsOf(creditPurchaseMinutes(1000)), 1000);
  assert.equal(creditCentsOf(creditPurchaseMinutes(2500)), 2500);
  assert.equal(creditCentsOf(creditPurchaseMinutes(5000)), 5000);
  assert.equal(creditPurchaseMinutes(1500) > 0, true, 'tranche de 5');
  for (const bad of [0, -500, 700, 499, 100500, '10', 12.5]) assert.equal(creditPurchaseMinutes(bad), null, String(bad));
  assert.equal(creditCentsOf(12), 132);
});

test('appel reçu : pris d\'abord sur les 15 minutes reçues incluses, le reste sur le crédit ; appel passé : crédit seulement', async () => {
  const W = fakeWallet({ minutes: 20, includedInboundMinutes: 15 });
  const r1 = await debitMinutesClamped({ companyId: C1, keys: ['CAin1'], cost: 4, seconds: 200, included: 4, Wallet: W });
  assert.equal(r1.fromIncluded, 4); assert.equal(r1.debit, 0);
  assert.equal(W.state.w.includedInboundMinutes, 11); assert.equal(W.state.w.minutes, 20);
  const r2 = await debitMinutesClamped({ companyId: C1, keys: ['CAin2'], cost: 14, seconds: 800, included: 14, Wallet: W });
  assert.equal(r2.fromIncluded, 11); assert.equal(r2.debit, 3);
  assert.equal(W.state.w.includedInboundMinutes, 0); assert.equal(W.state.w.minutes, 17);
  W.state.w.includedInboundMinutes = 15;
  const r3 = await debitMinutesClamped({ companyId: C1, keys: ['CAout'], cost: 5, seconds: 290, Wallet: W });
  assert.equal(r3.fromIncluded, 0); assert.equal(r3.debit, 5);
  assert.equal(W.state.w.includedInboundMinutes, 15, 'un appel passé ne touche jamais les minutes reçues incluses'); assert.equal(W.state.w.minutes, 12);
  assert.equal(await debitMinutesClamped({ companyId: C1, keys: ['CAin1'], cost: 4, seconds: 200, included: 4, Wallet: W }), null, 'idempotent');
  assert.equal(isInboundCall({ direction: 'inbound' }), true);
  assert.equal(isInboundCall({ path: 'inbound' }), true);
  assert.equal(isInboundCall({ direction: 'outbound-api' }), false);
});

test('destinations hors tarif : refusées pour NOMAD (4 langues), acceptées pour les autres offres', async () => {
  const lines = (n) => async () => [{ phoneNumber: n }];
  const loadSaved = async () => undefined;
  for (const [line, to] of [['+33912345678', '+33852345678'], ['+33912345678', '+33806123456'], ['+442071234567', '+448431234567'], ['+442071234567', '+447417912345'], ['+14155550100', '+19075551234'], ['+16045550100', '+18675551234']]) {
    assert.equal(isNomadOutOfTariff(to), true, to);
    const nomad = await checkCompanyDestination(C1, to, { loadSaved, loadLines: lines(line), isCreditCompany: async () => true });
    assert.equal(nomad.ok, false, to); assert.equal(nomad.reason, 'out_of_tariff', to);
    for (const k of ['message', 'messageEn', 'messageEs', 'messageAr']) assert.ok(nomad[k], `${to} ${k}`);
    const other = await checkCompanyDestination(C1, to, { loadSaved, loadLines: lines(line), isCreditCompany: async () => false });
    assert.equal(other.ok, true, `${to} : autre offre`);
  }
  for (const [line, to] of [['+33912345678', '+33612345678'], ['+33912345678', '+33145678901'], ['+442071234567', '+447700900123'], ['+14155550100', '+12125550100']]) {
    assert.equal((await checkCompanyDestination(C1, to, { loadSaved, loadLines: lines(line), isCreditCompany: async () => true })).ok, true, to);
  }
});

test('SMS NOMAD : 1 minute du crédit par partie envoyée ; solde insuffisant : rien n\'est débité', async () => {
  const W = fakeWallet({ minutes: 2.5 });
  const deps = { creditMode: true, MinutesCompany: W };
  assert.equal((await smsBalance(C1, deps)).sms, 2);
  assert.equal((await debitSms(C1, 2, deps)).sms, 0);
  assert.equal(W.state.w.minutes, 0.5);
  assert.equal(await debitSms(C1, 1, deps), null);
  assert.equal(W.state.w.minutes, 0.5);
});

test('SMS NOMAD reçu : 1 minute du crédit par partie, borné par le solde ; le SMS est toujours enregistré', async () => {
  const W = fakeWallet({ minutes: 1 });
  const saved = [];
  const SmsMessage = {
    updateOne: async (filter, u) => {
      if (u.$setOnInsert) { if (saved.some((m) => m.twilioSid === filter.twilioSid)) return { upsertedCount: 0 }; saved.push({ ...u.$setOnInsert }); return { upsertedCount: 1 }; }
      const m = saved.find((x) => x.twilioSid === filter.twilioSid); Object.assign(m, u.$set); return { modifiedCount: 1 };
    },
    findOne: (f) => ({ lean: async () => saved.find((m) => m.twilioSid === f.twilioSid) || null }),
  };
  const PhoneNumber = { findOne: () => ({ lean: async () => ({ _id: 'L1', companyId: C1, phoneNumber: '+33912345678' }) }) };
  const Contact = { find: () => ({ select: () => ({ lean: async () => [] }), lean: async () => [] }) };
  const deps = { creditMode: true, MinutesCompany: W, models: { SmsMessage, PhoneNumber, Contact, SmsCompany: {} }, notify: async () => {} };
  const r = await recordInbound({ To: '+33912345678', From: '+33612345678', Body: 'Code 123456', MessageSid: 'SM1', NumSegments: '2' }, deps);
  assert.equal(r.stored, true);
  assert.equal(saved[0].charged, 1, '2 parties, 1 minute de crédit : 1 seule débitée');
  assert.equal(W.state.w.minutes, 0);
  await recordInbound({ To: '+33912345678', From: '+33612345678', Body: 'Autre', MessageSid: 'SM2', NumSegments: '1' }, deps);
  assert.equal(saved.length, 2, 'crédit à 0 : le SMS est quand même reçu');
  assert.equal(saved[1].charged, 0);
});

test('NOMAD Traveler (10/12/2026) : crédit à 0,19 la minute ; société Traveler au crédit d\'appels', async () => {
  const C = await import('../services/nomadCredit.js');
  assert.equal(C.minuteRateForTier('nomad_traveler'), 19);
  assert.equal(C.minuteRateForTier('nomad_solo'), 11);
  assert.equal(C.creditPurchaseMinutes(1000, 19), 52.6316);
  assert.equal(C.creditCentsOf(C.creditPurchaseMinutes(1000, 19), 19), 1000);
  const subs = (tier) => ({ findSubscriptions: async () => [{ planId: { metadata: { callcenter_tier: tier } } }] });
  assert.equal(await C.creditTierOfCompany('c1', subs('nomad_traveler')), 'nomad_traveler');
  assert.equal(await C.isNomadCreditCompany('c1', subs('nomad_traveler')), true);
  assert.equal(await C.creditRateOfCompany('c1', subs('nomad_traveler')), 19);
  assert.equal(await C.creditRateOfCompany('c1', subs('nomad_solo')), 11);
  assert.equal(await C.isNomadCreditCompany('c1', subs('accueil')), false);
});
