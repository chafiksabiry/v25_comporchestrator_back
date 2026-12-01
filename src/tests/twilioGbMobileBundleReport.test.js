// Run: node --test src/tests/twilioGbMobileBundleReport.test.js
// Diagnostic GB mobile (29/11/2026) : lecture seule, valeurs masquées sauf nom / site / pays, comparaison avec la règle. Twilio SIMULÉ.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const R = await import('../services/twilioGbMobileBundleReport.js');

const regulation = {
  sid: 'RN0000000000000000000000000000mob1',
  friendlyName: 'United Kingdom: Mobile - Business',
  requirements: {
    end_user: [{ type: 'business', fields: ['business_name', 'business_registration_identifier', 'business_registration_number', 'business_website', 'first_name', 'last_name', 'phone_number', 'email', 'business_identity', 'is_subassigned', 'comments'] }],
    supporting_document: [[{ name: 'Proof of Address', type: 'document', accepted_documents: [{ type: 'utility_bill', name: 'Utility Bill', fields: ['address_sids', 'business_name'] }, { type: 'commercial_registrar_excerpt', fields: ['address_sids'] }] }]],
  },
};

test('activation seulement avec LOG_TWILIO_GB_MOBILE_BUNDLE=1', () => {
  assert.equal(R.isLogGbMobileBundleEnabled({ LOG_TWILIO_GB_MOBILE_BUNDLE: '1' }), true);
  assert.equal(R.isLogGbMobileBundleEnabled({}), false);
  assert.equal(R.isLogGbMobileBundleEnabled({ LOG_TWILIO_GB_MOBILE_BUNDLE: 'true' }), false);
});

test('valeurs masquées sauf business_name, business_website et pays', () => {
  const s = R.describeAttributes({ business_name: 'HARX UK', business_website: 'https://harx.ai', first_name: 'Jean', email: 'a@b.c', business_registration_number: '123', iso_country: 'GB', empty: '' });
  assert.match(s, /business_name="HARX UK"/);
  assert.match(s, /business_website="https:\/\/harx.ai"/);
  assert.match(s, /iso_country="GB"/);
  assert.match(s, /first_name=\(renseigné\)/);
  assert.doesNotMatch(s, /Jean|a@b\.c|123/);
  assert.doesNotMatch(s, /empty/);
});

test('comparaison : champs disponibles / manquants ; pièce réutilisable si son type est accepté', () => {
  const cmp = R.compareToRegulation(regulation, {
    endUsers: [{ type: 'business', attributes: { business_name: 'HARX', business_website: 'x', first_name: 'a', last_name: 'b', email: 'e', phone_number: '+44' } }],
    documents: [{ type: 'utility_bill', status: 'twilio-approved', attributes: { address_sids: ['AD1'], business_name: 'HARX' } }],
  });
  assert.deepEqual(cmp.endUser[0].missing, ['business_registration_identifier', 'business_registration_number', 'business_identity', 'is_subassigned', 'comments']);
  assert.deepEqual(cmp.endUser[0].available, ['business_name', 'business_website', 'first_name', 'last_name', 'phone_number', 'email']);
  assert.deepEqual(cmp.documents[0].reusable, { type: 'utility_bill', status: 'twilio-approved', missingFields: [] });
  const none = R.compareToRegulation(regulation, { endUsers: [], documents: [{ type: 'passport', attributes: {} }] });
  assert.equal(none.documents[0].reusable, null);
  assert.equal(none.endUser[0].missing.length, 11);
});

test('dossier GB mobile existant repéré par règle ou par nom (aucun doublon plus tard)', () => {
  const b = [{ sid: 'BU1', regulationSid: 'RNlocal', friendlyName: 'HARX UK NEW IRONBRIDGE' }, { sid: 'BU2', regulationSid: regulation.sid, friendlyName: 'x' }, { sid: 'BU3', friendlyName: 'HARX GB MOBILE' }];
  assert.deepEqual(R.findExistingGbMobileBundle(b, [regulation.sid]).map((x) => x.sid), ['BU2', 'BU3']);
});

test('rapport complet : uniquement des lectures (list/fetch), SID masqués, valeurs personnelles absentes du journal', async () => {
  const calls = [];
  const rd = (name, v) => async (...a) => { calls.push(name); return v; };
  const rc = {
    bundles: Object.assign((sid) => ({ itemAssignments: { list: rd('items', [{ objectSid: 'IT00000000000000000000000000000eu1' }, { objectSid: 'RD00000000000000000000000000000rd1' }]) } }), { list: rd('bundles', [{ sid: 'BU0000000000000000000000000000iron', friendlyName: 'HARX UK NEW IRONBRIDGE', status: 'twilio-approved', regulationSid: 'RNlocal000000000000000000000000001' }]) }),
    regulations: Object.assign(() => ({ fetch: rd('regFetch', { friendlyName: 'United Kingdom: Local - Business', isoCountry: 'GB', numberType: 'local', endUserType: 'business' }) }), { list: rd('regList', [regulation]) }),
    endUsers: () => ({ fetch: rd('eu', { type: 'business', attributes: { business_name: 'HARX UK', first_name: 'Secret', email: 'secret@x.y' } }) }),
    supportingDocuments: () => ({ fetch: rd('doc', { type: 'utility_bill', status: 'twilio-approved', attributes: { address_sids: ['AD00000000000000000000000000000ad1'], business_name: 'HARX UK' } }) }),
  };
  const client = { numbers: { v2: { regulatoryCompliance: rc } }, addresses: () => ({ fetch: rd('addr', { isoCountry: 'GB', city: 'Telford', street: '1 Secret Street' }) }) };
  const lines = [];
  await R.logGbMobileBundleReport({ twilioClient: client, sourceBundleSid: 'BU0000000000000000000000000000iron', log: (l) => lines.push(l) });
  const out = lines.join('\n');
  assert.doesNotMatch(out, /Secret|secret@|1 Secret Street|BU0000000000000000000000000000iron/);
  assert.match(out, /GB Telford/);
  assert.match(out, /MANQUANTS=business_registration_identifier\/business_registration_number\/business_website\/last_name\/phone_number\/business_identity\/is_subassigned\/comments/);
  assert.match(out, /réutilisable \(type utility_bill/);
  assert.match(out, /dossiers GB mobile déjà sur le compte : aucun/);
  assert.match(out, /dossier GB mobile RETENU : aucun/);
  assert.ok(out.endsWith('fin'));
});

test('rapport : dossier GB mobile approuvé retenu (nom, statut, SID masqué) et recherche Traveler UK (+44 20 / +447)', async () => {
  const { resetGbMobileBundleCache } = await import('../services/gbMobileBundle.js');
  resetGbMobileBundleCache();
  const mob = { sid: 'BU0000000000000000000000000000ab12', friendlyName: 'United Kingdom: Mobile - My first Twilio account', status: 'twilio-approved', regulationSid: regulation.sid };
  const rc = {
    bundles: Object.assign(() => ({ itemAssignments: { list: async () => [] } }), { list: async () => [mob] }),
    regulations: Object.assign(() => ({ fetch: async () => ({}) }), { list: async () => [regulation] }),
    endUsers: () => ({ fetch: async () => ({}) }),
    supportingDocuments: () => ({ fetch: async () => ({}) }),
  };
  const lines = [];
  await R.logGbMobileBundleReport({ twilioClient: { numbers: { v2: { regulatoryCompliance: rc } } }, searchTraveler: async () => [{ phoneNumber: '+442079460958', sms: false }, { phoneNumber: '+447426780951', sms: true }], log: (l) => lines.push(l) });
  const out = lines.join('\n');
  assert.match(out, /RETENU : …ab12 « United Kingdom: Mobile - My first Twilio account » statut=twilio-approved source=api adresse=aucune/);
  assert.match(out, /1 fixe\(s\) \+44 20, 1 mobile\(s\) \+447 \(ex\. \+447426780951, sms=true\)/);
  assert.doesNotMatch(out, /BU0000000000000000000000000000ab12/);
  resetGbMobileBundleCache();
});
