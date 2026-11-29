// Run: JWT_SECRET=t TELNYX_API_KEY=x TWILIO_ACCOUNT_SID=ACtest TWILIO_AUTH_TOKEN=x node --test src/tests/gbMobileBundle.test.js
// Dossier GB mobile résolu automatiquement (29/11/2026) : variable prioritaire, sinon dossier `twilio-approved` GB / mobile / business
// lu chez Twilio (le plus récent), cache 1 h, adresse de sa pièce ; interrupteur Traveler et achat d'un +447. Twilio SIMULÉ.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.JWT_SECRET ||= 't';
process.env.TELNYX_API_KEY ||= 'x';
process.env.TWILIO_ACCOUNT_SID ||= 'ACtest';
process.env.TWILIO_AUTH_TOKEN ||= 'x';
delete process.env.TWILIO_GB_MOBILE_BUNDLE_SID;
delete process.env.TWILIO_GB_MOBILE_ADDRESS_SID;

const G = await import('../services/gbMobileBundle.js');
const O = await import('../services/nomadOffers.js');
const T = await import('../services/nomadTraveler.js');

const REG_MOB = 'RN00000000000000000000000000003452';
const saved = { warn: console.warn, log: console.log };
beforeEach(() => { G.resetGbMobileBundleCache(); console.warn = () => {}; console.log = () => {}; });
after(() => Object.assign(console, saved));

function fakeRc({ bundles, docs = {}, items = {}, fail = false } = {}) {
  const calls = { regs: 0, bundles: 0 };
  const rc = {
    regulations: { list: async (q) => { calls.regs += 1; if (fail) throw new Error('down'); return q.isoCountry === 'GB' && q.numberType === 'mobile' && q.endUserType === 'business' ? [{ sid: REG_MOB }] : []; } },
    bundles: Object.assign((sid) => ({ itemAssignments: { list: async () => (items[sid] || []).map((objectSid) => ({ objectSid })) } }), { list: async () => { calls.bundles += 1; return bundles; } }),
    supportingDocuments: (sid) => ({ fetch: async () => docs[sid] }),
  };
  return { calls, client: { numbers: { v2: { regulatoryCompliance: rc } } } };
}
const approvedOld = { sid: 'BU000000000000000000000000000old1', friendlyName: 'Ancien', status: 'twilio-approved', regulationSid: REG_MOB, dateUpdated: '2026-03-01T00:00:00Z' };
const approvedNew = { sid: 'BU000000000000000000000000000new1', friendlyName: 'United Kingdom: Mobile - My first Twilio account', status: 'twilio-approved', regulationSid: REG_MOB, dateUpdated: '2026-11-29T09:00:00Z' };
const pending = { sid: 'BU0000000000000000000000000004191', friendlyName: 'HARX UK MOBILE NEW IRONBRIDGE', status: 'pending-review', regulationSid: REG_MOB, dateUpdated: '2026-11-29T10:02:00Z' };
const local = { sid: 'BU00000000000000000000000000000d8dc', friendlyName: 'HARX UK NEW IRONBRIDGE', status: 'twilio-approved', regulationSid: 'RNlocal', dateUpdated: '2026-11-29T11:00:00Z' };

test('API : dossier approuvé GB mobile business le plus récent ; brouillon / revue / autre règle ignorés ; adresse de sa pièce', async () => {
  const { client } = fakeRc({ bundles: [approvedOld, pending, local, approvedNew], items: { [approvedNew.sid]: ['IT1', 'RD1'] }, docs: { RD1: { attributes: { address_sids: ['AD0000000000000000000000000000add1'] } } } });
  const r = await G.resolveGbMobileBundle({ twilioClient: client });
  assert.deepEqual(r, { bundleSid: approvedNew.sid, addressSid: 'AD0000000000000000000000000000add1', friendlyName: approvedNew.friendlyName, status: 'twilio-approved', source: 'api' });
});

test('API : dossier sans pièce d’adresse -> aucune adresse ; aucun dossier approuvé -> null', async () => {
  assert.equal((await G.resolveGbMobileBundle({ twilioClient: fakeRc({ bundles: [approvedNew] }).client })).addressSid, null);
  G.resetGbMobileBundleCache();
  assert.equal(await G.resolveGbMobileBundle({ twilioClient: fakeRc({ bundles: [pending, local] }).client }), null);
});

test('variable TWILIO_GB_MOBILE_BUNDLE_SID prioritaire (aucun appel API)', async () => {
  const { calls, client } = fakeRc({ bundles: [approvedNew] });
  const env = { TWILIO_GB_MOBILE_BUNDLE_SID: 'BUenv', TWILIO_GB_MOBILE_ADDRESS_SID: 'ADenv' };
  assert.deepEqual(await G.resolveGbMobileBundle({ twilioClient: client, env }), { bundleSid: 'BUenv', addressSid: 'ADenv', source: 'env' });
  assert.equal(calls.regs, 0);
});

test('cache 1 h : pas de relecture avant, relecture après ; lecture impossible -> dernier connu, nouvel essai 5 min plus tard', async () => {
  let t = 1_000_000;
  const now = () => t;
  const f = fakeRc({ bundles: [approvedNew] });
  await G.resolveGbMobileBundle({ twilioClient: f.client, now });
  await G.resolveGbMobileBundle({ twilioClient: f.client, now });
  assert.equal(f.calls.bundles, 1);
  t += G.GB_MOBILE_CACHE_MS + 1;
  const down = fakeRc({ bundles: [], fail: true });
  assert.equal((await G.resolveGbMobileBundle({ twilioClient: down.client, now })).bundleSid, approvedNew.sid, 'dernier connu gardé');
  G.resetGbMobileBundleCache();
  assert.equal(await G.resolveGbMobileBundle({ twilioClient: down.client, now }), null, 'jamais deviné');
});

test('Traveler : +447 proposables dès qu’un dossier GB mobile approuvé est trouvé ; Londres +44 20 toujours proposé', async () => {
  assert.equal(O.travelerNumberCountry('+447700900101'), null, 'avant résolution');
  const f = fakeRc({ bundles: [approvedNew] });
  const calls = [];
  const svc = {
    findClaimableInventoryNumber: async () => ({ owned: false }),
    twilioClient: {
      ...f.client,
      availablePhoneNumbers: () => new Proxy({}, { get: (_, type) => ({ list: async (o) => { calls.push(type); return type === 'local' ? [{ phoneNumber: '+442079460958', capabilities: { SMS: false } }] : [{ phoneNumber: '+447700900101', capabilities: { SMS: true } }, { phoneNumber: '+447012345678', capabilities: { SMS: true } }]; } }) }),
    },
  };
  const rows = await T.searchTravelerNumbers('GB', { service: svc });
  assert.deepEqual(calls, ['local', 'mobile']);
  assert.deepEqual(rows.map((r) => [r.phoneNumber, r.type, r.sms]), [['+442079460958', 'local', false], ['+447700900101', 'mobile', true]]);
  // Page par défaut (30) : fixes et mobiles alternés, jamais seulement des fixes.
  const many = { ...svc, twilioClient: { ...svc.twilioClient, availablePhoneNumbers: () => new Proxy({}, { get: (_, type) => ({ list: async () => Array.from({ length: 30 }, (_, i) => ({ phoneNumber: type === 'local' ? `+4420794601${String(i).padStart(2, '0')}` : `+4477009001${String(i).padStart(2, '0')}`, capabilities: { SMS: type !== 'local' } })) }) }) } };
  const page = await T.searchTravelerNumbers('GB', { service: many });
  assert.equal(page.length, 30);
  assert.equal(page.filter((r) => r.type === 'mobile').length, 15);
  assert.deepEqual(page.slice(0, 2).map((r) => r.type), ['local', 'mobile']);
  assert.equal(O.gbMobileTravelerEnabled(), true);
  assert.equal(O.travelerNumberCountry('+447700900101'), 'GB');
  assert.equal(O.travelerNumberCountry('+442079460958'), 'GB');
});

test('Traveler, garde du paiement : le dossier est résolu avant le contrôle d’un +447', async () => {
  const f = fakeRc({ bundles: [approvedNew] });
  const now = () => Date.parse('2026-11-29T12:00:00Z');
  const deps = { now, resolveGbMobile: () => G.resolveGbMobileBundle({ twilioClient: f.client }), verifiedIdentity: async () => ({ verified: true, nationality: 'FR' }), documentOf: async () => ({ status: 'approved' }), liveSubscriptions: async () => [] };
  assert.deepEqual(await T.travelerPaymentGate('c1', { chosenNumber: { phoneNumber: '+447700900101' } }, deps), { ok: true, chosen: { phoneNumber: '+447700900101', country: 'GB' } });
});

test('achat d’un +447 : dossier et adresse résolus automatiquement quand la variable est vide', async () => {
  const { phoneNumberService } = await import('../services/phoneNumberService.js');
  const f = fakeRc({ bundles: [approvedNew], items: { [approvedNew.sid]: ['RD1'] }, docs: { RD1: { attributes: { address_sids: ['AD0000000000000000000000000000add1'] } } } });
  const created = [];
  phoneNumberService.twilioClient = { ...f.client, incomingPhoneNumbers: { create: async (o) => { created.push(o); return { sid: 'PNx', phoneNumber: o.phoneNumber, capabilities: {} }; } } };
  try { await phoneNumberService.purchaseTwilioNumber('+447426780951', 'https://x.test', null, 'c1', {}); } catch { /* base non simulée */ }
  assert.equal(created.length, 1);
  assert.equal(created[0].bundleSid, approvedNew.sid);
  assert.equal(created[0].addressSid, 'AD0000000000000000000000000000add1');
});
