import test from 'node:test';
import assert from 'node:assert/strict';
import { nomadRate, nomadFactorFor, dialCountryOf } from '../services/nomadInternational.js';
import { checkCompanyDestination } from '../services/outboundPolicy.js';
import { outboundCreditDecision, planCreditCharging, debitsForCalls } from '../services/creditCoefficient.js';
import { decideOutboundCall, maxSecondsForBalance, spokenRefusal } from '../services/browserOutbound.js';

const FR_LINE = '+33142000001';
const lines = async () => [{ phoneNumber: FR_LINE }];
const yes = async () => true;
const no = async () => false;

test('grille NOMAD : numéro français → Belgique 0,11, Maroc 2,00, Malte non disponible, France 0,11 (même pays)', () => {
  assert.deepEqual(nomadRate(FR_LINE, '+32470123456'), { country: 'BE', cents: 11, international: true });
  assert.deepEqual(nomadRate(FR_LINE, '+212612345678'), { country: 'MA', cents: 200, international: true });
  assert.equal(nomadRate(FR_LINE, '+35679123456').cents, null);
  assert.deepEqual(nomadRate(FR_LINE, '+33612345678'), { country: 'FR', cents: 11, international: false });
  for (const [to, cents] of [['+385911234567', 11], ['+353851234567', 11], ['+421901234567', 11]]) assert.equal(nomadRate(FR_LINE, to).cents, cents, to);
  for (const to of ['+359881234567', '+35799123456', '+37121234567', '+4237912345', '+38641123456']) assert.equal(nomadRate(FR_LINE, to).cents, null, to);
});

test('grille NOMAD : +1 canadien reconnu, Canada ↔ États-Unis au prix national ; facteur = prix / 0,11', () => {
  assert.equal(dialCountryOf('+14165550000'), 'CA');
  assert.equal(dialCountryOf('+12125550000'), 'US');
  assert.equal(nomadRate('+14165550000', '+12125550000').international, false);
  assert.equal(nomadFactorFor(11), 1);
  assert.equal(nomadFactorFor(200), 18.1818);
});

test('destination NOMAD : autre pays autorisé au prix de la grille, destination sans prix refusée « hors tarif » ; autre offre : pays de la ligne seulement', async () => {
  const opts = { loadSaved: async () => undefined, loadLines: lines };
  assert.equal((await checkCompanyDestination('c1', '+212612345678', { ...opts, isCreditCompany: yes })).ok, true);
  const mt = await checkCompanyDestination('c1', '+35679123456', { ...opts, isCreditCompany: yes });
  assert.equal(mt.ok, false); assert.equal(mt.reason, 'out_of_tariff');
  const other = await checkCompanyDestination('c1', '+212612345678', { ...opts, isCreditCompany: no });
  assert.equal(other.ok, false); assert.equal(other.reason, 'not_line_country');
});

test('débit NOMAD : sortant vers le Maroc = 200 / 11 minutes du crédit par minute ; entrant et France = 1', async () => {
  const d = await outboundCreditDecision({ companyId: 'c1', limits: null, to: '+212612345678', lineNumber: FR_LINE, isCredit: yes });
  assert.equal(d.factor, 18.1818); assert.equal(d.zone, 'international'); assert.ok(d.coefficient > 1);
  assert.equal((await outboundCreditDecision({ companyId: 'c1', limits: null, to: '+33612345678', lineNumber: FR_LINE, isCredit: yes })).factor, 1);
  const plan = await planCreditCharging({ companyId: 'c1', calls: [], isCredit: yes, country: async () => FR_LINE, decisions: async () => new Map() });
  assert.equal(plan.factorOf({ direction: 'outbound-dial', to: '+212612345678', from: FR_LINE }), 18.1818);
  assert.equal(plan.factorOf({ direction: 'inbound', to: FR_LINE, from: '+212612345678' }), 1);
  const traced = await planCreditCharging({ companyId: 'c1', calls: [{ sid: 'CA1' }], isCredit: yes, country: async () => FR_LINE, decisions: async () => new Map([['CA1', { factor: 4.5455, zone: 'international' }]]) });
  assert.equal(traced.factorOf({ sid: 'CA1', direction: 'outbound-dial', to: '+212612345678' }), 4.5455);
  const j = await debitsForCalls({ companyId: 'c1', calls: [{ sid: 'CA2', direction: 'outbound-dial', to: '+212612345678', from: FR_LINE }, { sid: 'CA3', direction: 'outbound-dial', to: '+33612345678', from: FR_LINE }], isCredit: yes, country: async () => FR_LINE, decisions: async () => new Map() });
  assert.deepEqual(j, { CA2: { coefficient: 18.1818, zone: 'international' } });
});

test('plafond NOMAD : 12,32 € de crédit (112 min) → 6 minutes vers le Maroc ; crédit trop bas : refus parlé sans « N crédits »', () => {
  assert.equal(maxSecondsForBalance(112, { creditFactor: 18.1818 }), 6 * 60);
  const refused = decideOutboundCall({ to: '+212612345678', line: { phoneNumber: FR_LINE }, subscribed: true, minutes: 10, creditFactor: 18.1818 });
  assert.equal(refused.ok, false); assert.equal(refused.key, 'insufficient_call_credit_destination');
  assert.match(spokenRefusal(refused.key, 'fr'), /crédit d’appels est insuffisant pour cette destination/);
  assert.doesNotMatch(refused.message, /crédits\./);
  assert.match(spokenRefusal('out_of_tariff', 'fr'), /pas disponible avec HARX Nomad/);
});
