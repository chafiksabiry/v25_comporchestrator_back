// Run: node --test src/tests/twilioGbMobileBundleSetup.test.js
// Dossier GB mobile (29/11/2026) : création idempotente, rattachement des éléments du dossier source, évaluation, soumission seulement
// si conforme, jamais de doublon. Twilio SIMULÉ (aucun appel réel).
import { test } from 'node:test';
import assert from 'node:assert/strict';

const S = await import('../services/twilioGbMobileBundleSetup.js');

const REG = 'RN00000000000000000000000000003452';
const SRC = 'BU0000000000000000000000000000d8dc';
const IT = 'IT00000000000000000000000000009a52';
const RD = 'RD0000000000000000000000000000c7fb';

function fakeTwilio({ bundles = [], evaluation = 'compliant', failures = [] } = {}) {
  const w = { bundles: bundles.map((b) => ({ ...b })), created: [], assigned: {}, updates: [], evaluations: 0 };
  w.assigned[SRC] = [IT, RD];
  const bundleApi = (sid) => ({
    fetch: async () => w.bundles.find((b) => b.sid === sid),
    update: async (o) => { w.updates.push([sid, o]); const b = w.bundles.find((x) => x.sid === sid); b.status = o.status; return b; },
    itemAssignments: {
      list: async () => (w.assigned[sid] || []).map((objectSid) => ({ objectSid })),
      create: async ({ objectSid }) => { (w.assigned[sid] = w.assigned[sid] || []).push(objectSid); return { objectSid }; },
    },
    evaluations: { create: async () => { w.evaluations += 1; return { sid: 'EL00000000000000000000000000000001', status: evaluation, results: failures }; } },
  });
  const rc = {
    regulations: { list: async (q) => (q.isoCountry === 'GB' && q.numberType === 'mobile' && q.endUserType === 'business' ? [{ sid: REG }] : []) },
    bundles: Object.assign(bundleApi, {
      list: async () => w.bundles,
      create: async (o) => { const b = { sid: `BU${String(w.created.length + 1).padStart(32, '0')}`, status: 'draft', regulationSid: o.regulationSid, ...o }; w.created.push(o); w.bundles.push(b); return b; },
    }),
  };
  return { w, client: { numbers: { v2: { regulatoryCompliance: rc } } } };
}
const source = { sid: SRC, friendlyName: 'HARX UK NEW IRONBRIDGE', status: 'twilio-approved', regulationSid: 'RNlocal', email: 'contact@exemple.test' };
const run = (client, logs = []) => S.setupGbMobileBundle({ twilioClient: client, sourceBundleSid: SRC, log: (l) => logs.push(l) });

test('activation seulement avec GB_MOBILE_BUNDLE_SETUP=1', () => {
  assert.equal(S.isGbMobileSetupEnabled({ GB_MOBILE_BUNDLE_SETUP: '1' }), true);
  assert.equal(S.isGbMobileSetupEnabled({ GB_MOBILE_BUNDLE_SETUP: '0' }), false);
  assert.equal(S.isGbMobileSetupEnabled({}), false);
});

test('aucun dossier GB mobile : création (nom clair, email du source, règle GB mobile), éléments du source, évaluation conforme -> soumis', async () => {
  const { w, client } = fakeTwilio({ bundles: [source] });
  const logs = [];
  const r = await run(client, logs);
  assert.equal(r.status, 'submitted');
  assert.deepEqual(w.created, [{ friendlyName: 'HARX UK MOBILE NEW IRONBRIDGE', email: 'contact@exemple.test', regulationSid: REG }]);
  assert.deepEqual(w.assigned[r.bundleSid], [IT, RD]);
  assert.equal(w.evaluations, 1);
  assert.deepEqual(w.updates, [[r.bundleSid, { status: 'pending-review' }]]);
  const out = logs.join('\n');
  assert.doesNotMatch(out, /contact@exemple/, 'email jamais journalisé');
  assert.doesNotMatch(out, new RegExp(r.bundleSid), 'SID masqué');
});

test('évaluation non conforme : dossier laissé en brouillon, jamais soumis, points journalisés', async () => {
  const failures = [{ passed: false, object_type: 'end_user', friendly_name: 'Business', fields: [{ object_field: 'business_registration_identifier', passed: false, failure_reason: 'invalid' }, { object_field: 'email', passed: true }] }];
  const { w, client } = fakeTwilio({ bundles: [source], evaluation: 'noncompliant', failures });
  const logs = [];
  const r = await run(client, logs);
  assert.equal(r.status, 'noncompliant');
  assert.deepEqual(w.updates, []);
  assert.match(logs.join('\n'), /business_registration_identifier \(invalid\)/);
  assert.doesNotMatch(logs.join('\n'), /champs : .*email/);
});

test('idempotence : 2e exécution après soumission -> rien de créé ni de soumis', async () => {
  const { w, client } = fakeTwilio({ bundles: [source] });
  await run(client);
  const r2 = await run(client);
  assert.equal(r2.status, 'exists');
  assert.equal(w.created.length, 1);
  assert.equal(w.updates.length, 1);
});

test('brouillon existant (même nom) : repris sans doublon, éléments déjà rattachés non re-rattachés', async () => {
  const draft = { sid: 'BU00000000000000000000000000draft1', friendlyName: 'HARX UK MOBILE NEW IRONBRIDGE', status: 'draft', regulationSid: REG };
  const { w, client } = fakeTwilio({ bundles: [source, draft] });
  w.assigned[draft.sid] = [IT];
  const r = await run(client);
  assert.equal(r.status, 'submitted');
  assert.equal(w.created.length, 0);
  assert.deepEqual(w.assigned[draft.sid], [IT, RD]);
});

test('dossier GB mobile déjà soumis/approuvé (autre nom, même règle) ou plusieurs : rien n\'est fait', async () => {
  for (const status of ['pending-review', 'in-review', 'twilio-approved', 'twilio-rejected']) {
    const { w, client } = fakeTwilio({ bundles: [source, { sid: 'BU000000000000000000000000000other', friendlyName: 'Autre', status, regulationSid: REG }] });
    assert.equal((await run(client)).status, 'exists', status);
    assert.equal(w.created.length + w.updates.length + w.evaluations, 0, status);
  }
  const { w, client } = fakeTwilio({ bundles: [source, { sid: 'BU1', status: 'draft', regulationSid: REG }, { sid: 'BU2', status: 'draft', friendlyName: 'HARX UK MOBILE NEW IRONBRIDGE' }] });
  assert.equal((await run(client)).status, 'several_existing');
  assert.equal(w.created.length + w.updates.length, 0);
});

test('dossier source absent ou non approuvé : rien n\'est créé', async () => {
  const { w, client } = fakeTwilio({ bundles: [{ ...source, status: 'draft' }] });
  assert.equal((await run(client)).status, 'no_source');
  assert.equal(w.created.length, 0);
});
