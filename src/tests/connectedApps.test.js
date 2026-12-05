// Run: NODE_ENV=test JWT_SECRET=x MONGODB_URI=mongodb://127.0.0.1:1/x node --test src/tests/connectedApps.test.js
// Applications connectées (décision du fondateur du 04/12/2026) : création (sous-compte → adresse → clone du dossier → déplacement du
// numéro → clé restreinte), secret jamais enregistré, nouveau secret, plafond (suspension / reprise), facturation coût + 30 % (arrondi
// au centime), ligne de facture mensuelle idempotente, suppression (numéro rendu au compte principal), garde titulaire, numéro Telnyx
// refusé, numéro sorti des lignes HARX. Base, Twilio et Stripe SIMULÉS (aucun réseau).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'x';
process.env.TELNYX_API_KEY = process.env.TELNYX_API_KEY || 'x';
process.env.TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || 'ACtest';
process.env.TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || 'x';

const S = await import('../services/connectedApps.js');
const { createConnectedAppsController } = await import('../controllers/connectedAppsController.js');
const { guardCompanyAccess } = await import('../middleware/companyGuard.js');
const { listLinesFor } = await import('../services/phoneNumberList.js');

const C1 = '64b0000000000000000000c1';
const C2 = '64b0000000000000000000c2';
const MAIN = 'AC00000000000000000000000000000main';
const SECRET = 'secret-fictif-ne-doit-jamais-etre-enregistre';

// ---------- base simulée ----------
const get = (doc, k) => k.split('.').reduce((o, p) => (o == null ? o : o[p]), doc);
const same = (a, b) => (a == null && b == null) || (a != null && b != null && String(a) === String(b));
function match(doc, f) {
  return Object.entries(f || {}).every(([k, v]) => {
    if (k === '$or') return v.some((sub) => match(doc, sub));
    const val = get(doc, k);
    if (v && typeof v === 'object' && !(v instanceof mongoose.Types.ObjectId) && !(v instanceof Date)) {
      if ('$in' in v) return v.$in.some((x) => same(x, val));
      if ('$nin' in v) return !v.$nin.some((x) => same(x, val));
      if ('$lt' in v) return val < v.$lt;
      if ('$gte' in v) return val >= v.$gte;
      if ('$exists' in v) return (val !== undefined) === v.$exists;
    }
    if (v === null) return val == null;
    return same(val, v);
  });
}
const chain = (fn) => { const c = { sort: () => c, select: () => c, lean: async () => { const r = await fn(); return r && JSON.parse(JSON.stringify(r)); }, then: (a, b) => Promise.resolve(fn()).then(a, b) }; return c; };
const applyUpdate = (doc, u) => {
  for (const [k, v] of Object.entries(u.$set || {})) doc[k] = v;
  for (const k of Object.keys(u.$unset || {})) delete doc[k];
};
function collection(name, { asDocs = false } = {}) {
  const rows = [];
  const wrap = (row) => {
    if (asDocs && !row.save) Object.defineProperty(row, 'save', { enumerable: false, value: async function save() { return this; } });
    return row;
  };
  return {
    rows,
    create: async (doc) => { const row = wrap({ _id: new mongoose.Types.ObjectId(), createdAt: new Date('2026-12-04T10:00:00Z'), staleKeySids: [], ...doc }); if (name === 'periods' && rows.some((r) => same(r.appId, row.appId) && r.month === row.month)) { const e = new Error('dup'); e.code = 11000; throw e; } rows.push(row); return row; },
    find: (f) => chain(() => rows.filter((r) => match(r, f)).map(wrap)),
    findOne: (f) => chain(() => { const r = rows.find((x) => match(x, f)); return r ? wrap(r) : null; }),
    findOneAndUpdate: (f, u) => chain(() => { const r = rows.find((x) => match(x, f)); if (!r) return null; applyUpdate(r, u); return wrap(r); }),
    updateOne: async (f, u) => { const r = rows.find((x) => match(x, f)); if (r) applyUpdate(r, u); return { matchedCount: r ? 1 : 0 }; },
    deleteOne: async (f) => { const i = rows.findIndex((x) => match(x, f)); if (i >= 0) rows.splice(i, 1); },
  };
}

// ---------- Twilio simulé : chaque appel est noté dans l'ordre ----------
function fakeTwilio({ failOn = null, usage = {} } = {}) {
  const calls = [];
  let keyN = 0;
  const note = (op, args) => { calls.push({ op, ...args }); if (failOn === op) { const e = new Error(`échec simulé ${op}`); e.code = 20001; throw e; } };
  const usageRows = (period) => {
    const u = usage[period] || {};
    return [
      { category: 'calls', usage: String((u.out || 0) + (u.in || 0)), price: u.cost ?? '0', priceUnit: u.currency || 'eur' },
      { category: 'calls-outbound', usage: String(u.out || 0), price: '0', priceUnit: u.currency || 'eur' },
      { category: 'calls-inbound', usage: String(u.in || 0), price: '0', priceUnit: u.currency || 'eur' },
      { category: 'phonenumbers', usage: '1', price: '1.15', priceUnit: u.currency || 'eur' },
    ];
  };
  return {
    calls,
    usage,
    ops: {
      mainAccountSid: MAIN,
      createSubaccount: async (friendlyName) => { note('createSubaccount', { friendlyName }); return { sid: 'ACsub0000000000000000000000000001' }; },
      setAccountStatus: async (accountSid, status) => { note('setAccountStatus', { accountSid, status }); },
      fetchNumber: async (accountSid, pnSid) => { note('fetchNumber', { accountSid, pnSid }); return { sid: pnSid, addressSid: 'ADmain', bundleSid: 'BUmain', voiceUrl: 'https://recette.example/api/phone-numbers/webhooks/twilio/inbound-call', voiceMethod: 'POST', smsUrl: '' }; },
      fetchAddress: async (accountSid, sid) => { note('fetchAddress', { accountSid, sid }); return { customerName: 'Entreprise Fictive', street: '1 rue Exemple', city: 'Paris', region: 'IDF', postalCode: '75001', isoCountry: 'FR' }; },
      createAddress: async (accountSid, fields) => { note('createAddress', { accountSid, fields }); return { sid: 'ADsub' }; },
      listAddresses: async (accountSid) => { note('listAddresses', { accountSid }); return [{ sid: 'ADclone' }]; },
      cloneBundle: async (bundleSid, targetAccountSid) => { note('cloneBundle', { bundleSid, targetAccountSid }); return { sid: 'BUsub', status: 'twilio-approved' }; },
      moveNumber: async (args) => { note('moveNumber', args); },
      updateNumber: async (accountSid, pnSid, fields) => { note('updateNumber', { accountSid, pnSid, fields }); },
      createKey: async (accountSid, friendlyName, policy) => { note('createKey', { accountSid, friendlyName, policy }); keyN += 1; return { sid: `SKkey${keyN}`, secret: `${SECRET}-${keyN}` }; },
      deleteKey: async (accountSid, keySid) => { note('deleteKey', { accountSid, keySid }); },
      usage: async (accountSid, period) => { note('usage', { accountSid, period }); return usageRows(period); },
    },
  };
}

function setup({ twilio = fakeTwilio(), lines, now = new Date('2026-12-04T10:00:00Z'), stripe, rate = 1 } = {}) {
  const ConnectedApp = collection('apps', { asDocs: true });
  const AppBillingPeriod = collection('periods');
  const PhoneNumber = collection('lines');
  const L1 = new mongoose.Types.ObjectId();
  const LT = new mongoose.Types.ObjectId();
  for (const l of lines || [
    { _id: L1, companyId: new mongoose.Types.ObjectId(C1), phoneNumber: '+33188000001', provider: 'twilio', twilioId: 'PN0001', status: 'active', connectedAppId: null },
    { _id: LT, companyId: new mongoose.Types.ObjectId(C1), phoneNumber: '+33188000002', provider: 'telnyx', telnyxId: 'tx1', status: 'active', connectedAppId: null },
  ]) PhoneNumber.rows.push(l);
  const invoiceItems = [];
  const stripeFake = stripe || {
    customerCurrency: async () => 'eur',
    createInvoiceItem: async (p) => { invoiceItems.push(p); return { id: `ii_${invoiceItems.length}` }; },
  };
  let clock = now;
  const logs = [];
  const log = { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };
  const service = S.createConnectedAppsService({
    twilio: async () => twilio.ops,
    models: async () => ({ ConnectedApp, AppBillingPeriod, PhoneNumber }),
    companyName: async () => 'NIPUX EXPERTS',
    billingTarget: async () => ({ customerId: 'cus_fictif', subscriptionId: 'sub_fictif' }),
    stripe: async () => stripeFake,
    now: () => clock,
    usdEurRate: () => rate,
    log,
  });
  return { service, twilio, ConnectedApp, AppBillingPeriod, PhoneNumber, L1, LT, invoiceItems, logs, setNow: (d) => { clock = d; } };
}

// ---------- tests ----------
test('création : sous-compte → clone du dossier → adresse du clone → déplacement du numéro → clé restreinte, dans cet ordre', async () => {
  const env = setup();
  const out = await env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1), createdBy: 'u1' });
  const ops = env.twilio.calls.map((c) => c.op).filter((op) => ['createSubaccount', 'createAddress', 'cloneBundle', 'listAddresses', 'moveNumber', 'createKey'].includes(op));
  // Avec dossier réglementaire : AUCUNE adresse recréée (Twilio la refuse : « not contained in bundle »), celle du clone est utilisée.
  assert.deepEqual(ops, ['createSubaccount', 'cloneBundle', 'listAddresses', 'moveNumber', 'createKey']);
  const c = Object.fromEntries(env.twilio.calls.map((x) => [x.op, x]));
  assert.equal(c.createSubaccount.friendlyName, 'NIPUX EXPERTS – Dojoo');
  assert.equal(c.listAddresses.accountSid, 'ACsub0000000000000000000000000001');
  assert.deepEqual([c.cloneBundle.bundleSid, c.cloneBundle.targetAccountSid], ['BUmain', 'ACsub0000000000000000000000000001']);
  assert.deepEqual(c.moveNumber, { op: 'moveNumber', fromAccountSid: MAIN, pnSid: 'PN0001', toAccountSid: 'ACsub0000000000000000000000000001', addressSid: 'ADclone', bundleSid: 'BUsub' });
  assert.equal(c.createKey.accountSid, 'ACsub0000000000000000000000000001');
  assert.deepEqual(c.createKey.policy, S.APP_KEY_POLICY);
  // Droits : voix et numéros en lecture / mise à jour, jamais d'achat de numéro ni de gestion du compte ou des clés.
  assert.ok(S.APP_KEY_POLICY.allow.includes('/twilio/voice/calls/create'));
  // Liste exacte, testée droit par droit contre l'API Twilio le 05/12/2026 (calls-recordings refusés ; barre initiale partout).
  assert.deepEqual([...S.APP_KEY_POLICY.allow], ['/twilio/voice/calls/create', '/twilio/voice/calls/read', '/twilio/voice/calls/list',
    '/twilio/voice/calls/update', '/twilio/voice/recordings/list', '/twilio/voice/recordings/read', '/twilio/phone-numbers/active-numbers/list',
    '/twilio/phone-numbers/active-numbers/read', '/twilio/phone-numbers/active-numbers/update']);
  assert.ok(!S.APP_KEY_POLICY.allow.some((p) => p.includes('calls-recordings')));
  assert.ok(!S.APP_KEY_POLICY.allow.some((p) => /active-numbers\/(create|delete)|available-numbers|iam|accounts|regulatory/.test(p)));
  // Réponse : identifiants et secret (une fois).
  assert.equal(out.app.accountSid, 'ACsub0000000000000000000000000001');
  assert.equal(out.app.apiKeySid, 'SKkey1');
  assert.equal(out.apiKeySecret, `${SECRET}-1`);
  assert.equal(out.app.status, 'active');
  assert.equal(out.app.monthlyCapCents, null);
  // Le numéro sort des lignes HARX (marqué, statut mis de côté), sans être supprimé.
  const line = env.PhoneNumber.rows.find((l) => same(l._id, env.L1));
  assert.ok(same(line.connectedAppId, out.app.id));
  assert.equal(line.status, 'connected_app');
  assert.equal(line.connectedAppPreviousStatus, 'active');
  // Réglages voix HARX retirés du numéro déplacé (l'application branche son propre webhook).
  assert.equal(c.updateNumber.accountSid, 'ACsub0000000000000000000000000001');
  assert.equal(c.updateNumber.fields.voiceUrl, '');
});

test('le secret de la clé n\'est jamais enregistré (création et nouveau secret)', async () => {
  const env = setup();
  const out = await env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1) });
  const rot = await env.service.rotateSecret(C1, out.app.id);
  const stored = JSON.stringify([env.ConnectedApp.rows, env.PhoneNumber.rows, env.AppBillingPeriod.rows]);
  assert.ok(!stored.includes(SECRET), 'aucun secret en base');
  assert.ok(!JSON.stringify(env.logs).includes(SECRET), 'aucun secret dans les journaux');
  assert.ok(!('apiKeySecret' in rot.app) && !('apiKeySecret' in out.app));
  // Vue de liste : jamais de secret.
  const listed = await env.service.list(C1);
  assert.ok(!JSON.stringify(listed).includes(SECRET));
});

test('nouveau secret : nouvelle clé créée PUIS ancienne supprimée ; nouveau secret rendu une fois', async () => {
  const env = setup();
  const out = await env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1) });
  env.twilio.calls.length = 0;
  const rot = await env.service.rotateSecret(C1, out.app.id);
  assert.deepEqual(env.twilio.calls.map((c) => c.op), ['createKey', 'deleteKey']);
  assert.equal(env.twilio.calls[1].keySid, 'SKkey1');
  assert.equal(rot.app.apiKeySid, 'SKkey2');
  assert.equal(rot.apiKeySecret, `${SECRET}-2`);
  // Autre entreprise : introuvable.
  await assert.rejects(env.service.rotateSecret(C2, out.app.id), (e) => e.code === 'APP_NOT_FOUND' && e.status === 404);
});

test('numéro Telnyx refusé : 409 NUMBER_PROVIDER_NOT_SUPPORTED, aucun appel Twilio', async () => {
  const env = setup();
  await assert.rejects(env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.LT) }), (e) => {
    assert.equal(e.status, 409);
    assert.equal(e.code, 'NUMBER_PROVIDER_NOT_SUPPORTED');
    assert.match(e.message, /Twilio/);
    return true;
  });
  assert.equal(env.twilio.calls.length, 0);
  assert.equal(env.ConnectedApp.rows.length, 0);
});

test('un numéro d\'une autre entreprise, ou déjà attribué, est refusé', async () => {
  const env = setup();
  await assert.rejects(env.service.create({ companyId: C2, name: 'Dojoo', phoneNumberId: String(env.L1) }), (e) => e.code === 'NUMBER_NOT_FOUND');
  await env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1) });
  await assert.rejects(env.service.create({ companyId: C1, name: 'Autre', phoneNumberId: String(env.L1) }), (e) => e.code === 'NUMBER_ALREADY_CONNECTED' && e.status === 409);
});

test('échec à la création de la clé : retour en arrière (numéro rendu, sous-compte fermé, ligne HARX rétablie)', async () => {
  const env = setup({ twilio: fakeTwilio({ failOn: 'createKey' }) });
  await assert.rejects(env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1) }), (e) => e.code === 'APP_CREATE_FAILED' && e.status === 502);
  const moves = env.twilio.calls.filter((c) => c.op === 'moveNumber');
  assert.equal(moves.length, 2);
  assert.deepEqual([moves[1].fromAccountSid, moves[1].toAccountSid, moves[1].addressSid, moves[1].bundleSid], ['ACsub0000000000000000000000000001', MAIN, 'ADmain', 'BUmain']);
  assert.ok(env.twilio.calls.some((c) => c.op === 'setAccountStatus' && c.status === 'closed'));
  const line = env.PhoneNumber.rows.find((l) => same(l._id, env.L1));
  assert.equal(line.connectedAppId, null);
  assert.equal(line.status, 'active');
  assert.equal(env.ConnectedApp.rows[0].status, 'closed');
});

test('clé créée sans ses droits : son SID est lu dans l’erreur Twilio pour la supprimer', () => {
  const fake = `SK${'0a'.repeat(16)}`; // SID factice
  assert.equal(S.orphanKeySid(new Error(`bad request when creating policy/assignment for key ${fake}`)), fake);
  assert.equal(S.orphanKeySid(new Error('autre erreur')), null);
  assert.equal(S.orphanKeySid(null), null);
});

test('facturation : coût opérateur + 30 %, arrondi au centime', () => {
  assert.equal(S.billedCentsFromCostMicros(S.toMicros('14.1538')), 1840); // 14,1538 × 1,3 = 18,39994 → 18,40
  assert.equal(S.billedCentsFromCostMicros(S.toMicros('10')), 1300);
  assert.equal(S.billedCentsFromCostMicros(S.toMicros('0.0115')), 1); // 0,01495 → 0,01
  assert.equal(S.billedCentsFromCostMicros(S.toMicros('0.05')), 7); // 0,065 → 0,07 (demi-centime vers le haut)
  assert.equal(S.billedCentsFromCostMicros(S.toMicros('-2.5')), 325); // prix rendu négatif par l'API : valeur absolue
  assert.equal(S.billedCentsFromCostMicros(0), 0);
  const s = S.summarizeUsage([
    { category: 'calls', usage: '470', price: '14.1538', priceUnit: 'USD' },
    { category: 'calls-outbound', usage: '342', price: '11', priceUnit: 'USD' },
    { category: 'calls-inbound', usage: '128', price: '3.15', priceUnit: 'USD' },
    { category: 'phonenumbers', usage: '1', price: '1.15', priceUnit: 'USD' },
    { category: 'sms', usage: '3', price: '0.2', priceUnit: 'USD' },
  ], { rate: S.DEFAULT_USD_EUR_RATE });
  // Seul le total des appels est facturé ; le numéro (déjà facturé 14,99 €) n'est pas refacturé.
  // Facturé en euros au taux des minutes (1 $ = 1 €) : 14,1538 $ → 14,1538 € ; × 1,3 = 18,39994 € → 1840 centimes d'euro.
  assert.deepEqual(s, {
    outboundMinutes: 342, inboundMinutes: 128, costMicros: 14153800, numbersCostMicros: 1150000, currency: 'usd',
    usdEurRate: 1, costEurMicros: 14153800, billedCents: 1840, billedCurrency: 'eur',
  });
  // Coût déjà en euros : aucune conversion ; autre devise : non facturable (null) ; aucune consommation : 0 €.
  assert.equal(S.summarizeUsage([{ category: 'calls', usage: '1', price: '10', priceUnit: 'EUR' }]).billedCents, 1300);
  assert.equal(S.summarizeUsage([{ category: 'calls', usage: '1', price: '10', priceUnit: 'GBP' }]).billedCents, null);
  assert.equal(S.summarizeUsage([{ category: 'calls', usage: '0', price: '0', priceUnit: 'GBP' }]).billedCents, 0);
  // Taux des minutes HARX : même chiffre en $ et en € (30 min = 5 € = 5 $).
  assert.equal(S.DEFAULT_USD_EUR_RATE, 1);
  assert.equal(S.costMicrosInEur(10_000_000, 'usd', S.DEFAULT_USD_EUR_RATE), 10_000_000);
  // Un autre taux injecté est appliqué tel quel (aucun taux caché).
  assert.equal(S.summarizeUsage([{ category: 'calls', usage: '1', price: '10', priceUnit: 'USD' }], { rate: 0.5 }).billedCents, 650);
  assert.equal(S.invoiceDescription('Dojoo', '2026-11'), 'Application Dojoo — consommation novembre 2026 (coût opérateur + 30 %)');
  assert.equal(S.previousMonthKey(new Date('2026-01-01T00:30:00Z')), '2025-12');
});

test('plafond : suspension du sous-compte au-delà, reprise refusée tant qu\'il est atteint, relèvement = reprise', async () => {
  const env = setup({ twilio: fakeTwilio({ usage: { this: { out: 300, in: 100, cost: '80' } } }) }); // 80 × 1,3 = 104,00
  const out = await env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1) });
  // Sans plafond : jamais suspendue.
  assert.deepEqual(await env.service.checkCaps(), { checked: 1, suspended: 0, resumed: 0, failed: 0 });
  await env.service.setCap(C1, out.app.id, 20000); // 200 €
  assert.equal(env.ConnectedApp.rows[0].status, 'active');
  env.ConnectedApp.rows[0].monthlyCapCents = 10000; // 100 € : 104 € ≥ 100 €
  env.twilio.calls.length = 0;
  const r = await env.service.checkCaps();
  assert.equal(r.suspended, 1);
  assert.deepEqual(env.twilio.calls.filter((c) => c.op === 'setAccountStatus').map((c) => [c.accountSid, c.status]), [['ACsub0000000000000000000000000001', 'suspended']]);
  assert.equal(env.ConnectedApp.rows[0].status, 'suspended');
  assert.equal(env.ConnectedApp.rows[0].suspendedReason, 'cap');
  // « Reprendre » alors que le plafond est atteint : refusé, rien ne change.
  await assert.rejects(env.service.resume(C1, out.app.id), (e) => e.code === 'APP_CAP_REACHED' && e.status === 409);
  assert.equal(env.ConnectedApp.rows[0].status, 'suspended');
  // Plafond relevé au-dessus de la consommation : reprise immédiate du sous-compte.
  const raised = await env.service.setCap(C1, out.app.id, 15000);
  assert.equal(raised.app.status, 'active');
  assert.equal(raised.app.suspendedReason, null);
  assert.ok(env.twilio.calls.some((c) => c.op === 'setAccountStatus' && c.status === 'active'));
  // Plafond invalide refusé.
  await assert.rejects(env.service.setCap(C1, out.app.id, -1), (e) => e.code === 'APP_CAP_INVALID');
  await assert.rejects(env.service.setCap(C1, out.app.id, 12.5), (e) => e.code === 'APP_CAP_INVALID');
});

test('suspension manuelle : jamais levée par la vérification du plafond ; « Reprendre » la lève', async () => {
  const env = setup({ twilio: fakeTwilio({ usage: { this: { out: 1, in: 1, cost: '0.10' } } }) });
  const out = await env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1) });
  await env.service.suspend(C1, out.app.id);
  assert.equal(env.ConnectedApp.rows[0].suspendedReason, 'manual');
  await env.service.checkCaps();
  assert.equal(env.ConnectedApp.rows[0].status, 'suspended');
  const resumed = await env.service.resume(C1, out.app.id);
  assert.equal(resumed.app.status, 'active');
});

test('facturation mensuelle : une ligne Stripe par application et par mois, idempotente ; facturée en euros au taux des minutes (1 $ = 1 €)', async () => {
  const env = setup({ twilio: fakeTwilio({ usage: { last: { out: 342, in: 128, cost: '14.1538', currency: 'eur' } } }) });
  const out = await env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1) });
  env.setNow(new Date('2027-01-01T01:00:00Z')); // décembre facturé au changement de mois (application créée le 04/12/2026)
  const r1 = await env.service.billPreviousMonth();
  const r2 = await env.service.billPreviousMonth();
  assert.equal(r1.invoiced, 1);
  assert.equal(r2.invoiced, 0);
  assert.equal(r2.skipped, 1);
  assert.equal(env.invoiceItems.length, 1);
  const item = env.invoiceItems[0];
  assert.deepEqual(
    { customerId: item.customerId, subscriptionId: item.subscriptionId, amountCents: item.amountCents, currency: item.currency, description: item.description, idempotencyKey: item.idempotencyKey },
    { customerId: 'cus_fictif', subscriptionId: 'sub_fictif', amountCents: 1840, currency: 'eur', description: 'Application Dojoo — consommation décembre 2026 (coût opérateur + 30 %)', idempotencyKey: `connected-app-${out.app.id}-2026-12` },
  );
  assert.equal(env.AppBillingPeriod.rows.length, 1);
  assert.equal(env.AppBillingPeriod.rows[0].status, 'invoiced');
  assert.equal(env.AppBillingPeriod.rows[0].month, '2026-12');

  // Twilio en dollars : converti au taux des minutes (1 $ = 1 €), puis + 30 %, facturé en euros. 10 $ → 10 € → 13,00 €.
  const env2 = setup({ twilio: fakeTwilio({ usage: { last: { out: 10, in: 0, cost: '10', currency: 'USD' } } }) });
  await env2.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env2.L1) });
  env2.setNow(new Date('2027-01-01T01:00:00Z'));
  const r3 = await env2.service.billPreviousMonth();
  assert.equal(r3.invoiced, 1);
  assert.equal(env2.invoiceItems[0].amountCents, 1300);
  assert.equal(env2.invoiceItems[0].currency, 'eur');
  const p2 = env2.AppBillingPeriod.rows[0];
  assert.deepEqual(
    { status: p2.status, currency: p2.currency, usdEurRate: p2.usdEurRate, costEurMicros: p2.costEurMicros, billedCents: p2.billedCents, billedCurrency: p2.billedCurrency },
    { status: 'invoiced', currency: 'usd', usdEurRate: 1, costEurMicros: 10000000, billedCents: 1300, billedCurrency: 'eur' },
  );

  // Devise Twilio ni USD ni EUR : aucun taux décidé, rien n'est facturé.
  const env3 = setup({ twilio: fakeTwilio({ usage: { last: { out: 10, in: 0, cost: '1', currency: 'GBP' } } }) });
  await env3.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env3.L1) });
  env3.setNow(new Date('2027-01-01T01:00:00Z'));
  assert.equal((await env3.service.billPreviousMonth()).mismatch, 1);
  assert.equal(env3.invoiceItems.length, 0);
  assert.equal(env3.AppBillingPeriod.rows[0].status, 'currency_mismatch');

  // Client Stripe déjà dans une autre devise : une ligne en euros est impossible, rien n'est facturé.
  const usdItems = [];
  const env4 = setup({
    twilio: fakeTwilio({ usage: { last: { out: 10, in: 0, cost: '10', currency: 'USD' } } }),
    stripe: { customerCurrency: async () => 'usd', createInvoiceItem: async (p) => { usdItems.push(p); return { id: 'ii_x' }; } },
  });
  await env4.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env4.L1) });
  env4.setNow(new Date('2027-01-01T01:00:00Z'));
  assert.equal((await env4.service.billPreviousMonth()).mismatch, 1);
  assert.equal(usdItems.length, 0);
  assert.equal(env4.AppBillingPeriod.rows[0].status, 'currency_mismatch');
});

test('application créée ce mois-ci : rien à facturer pour le mois précédent', async () => {
  const env = setup({ twilio: fakeTwilio({ usage: { last: { out: 10, in: 0, cost: '1' } } }) });
  await env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1) });
  const r = await env.service.billPreviousMonth(); // 04/12/2026 : novembre, application pas encore créée
  assert.equal(r.invoiced, 0);
  assert.equal(env.invoiceItems.length, 0);
});

test('suppression : numéro rendu au compte principal (adresse et dossier d\'origine), réglages HARX rétablis, clé supprimée, sous-compte fermé', async () => {
  const env = setup();
  const out = await env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1) });
  env.twilio.calls.length = 0;
  const del = await env.service.remove(C1, out.app.id);
  const move = env.twilio.calls.find((c) => c.op === 'moveNumber');
  assert.deepEqual(move, { op: 'moveNumber', fromAccountSid: 'ACsub0000000000000000000000000001', pnSid: 'PN0001', toAccountSid: MAIN, addressSid: 'ADmain', bundleSid: 'BUmain' });
  const restore = env.twilio.calls.find((c) => c.op === 'updateNumber');
  assert.equal(restore.accountSid, MAIN);
  assert.match(restore.fields.voiceUrl, /inbound-call/);
  assert.ok(env.twilio.calls.some((c) => c.op === 'deleteKey' && c.keySid === 'SKkey1'));
  const last = env.twilio.calls.at(-1);
  assert.deepEqual([last.op, last.status], ['setAccountStatus', 'closed']);
  assert.equal(del.app.status, 'closed');
  const line = env.PhoneNumber.rows.find((l) => same(l._id, env.L1));
  assert.equal(line.connectedAppId, null);
  assert.equal(line.status, 'active');
  assert.ok(!('connectedAppPreviousStatus' in line));
  assert.deepEqual(await env.service.list(C1), []);
});

test('suppression : numéro non rendu chez l\'opérateur = application gardée (502), numéro toujours hors HARX', async () => {
  const env = setup({ twilio: fakeTwilio() });
  const out = await env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1) });
  env.twilio.ops.moveNumber = async () => { throw new Error('refus'); };
  await assert.rejects(env.service.remove(C1, out.app.id), (e) => e.code === 'APP_NUMBER_RETURN_FAILED' && e.status === 502);
  assert.equal(env.ConnectedApp.rows[0].status, 'active');
  assert.equal(env.PhoneNumber.rows.find((l) => same(l._id, env.L1)).status, 'connected_app');
});

// ---------- contrôleur : garde titulaire ----------
const resMock = () => {
  const res = { statusCode: 200, body: null, headers: {} };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  return res;
};
const guardAs = (access) => (req, res, companyId, opts) => guardCompanyAccess(req, res, companyId, { ...opts, resolveAccess: async () => access });

test('garde : un membre (non titulaire) reçoit 403 et le service n\'est jamais appelé', async () => {
  let called = 0;
  const service = new Proxy({}, { get: () => async () => { called += 1; return { app: {} }; } });
  const c = createConnectedAppsController({ guard: guardAs({ userId: 'u2', companyId: C1, role: 'member', isOwner: false }), service });
  for (const [fn, req] of [
    ['list', { query: { companyId: C1 } }],
    ['create', { body: { companyId: C1, name: 'Dojoo', phoneNumberId: '64b0000000000000000000a1' } }],
    ['rotateSecret', { params: { id: 'x' }, body: { companyId: C1 } }],
    ['suspend', { params: { id: 'x' }, body: { companyId: C1 } }],
    ['resume', { params: { id: 'x' }, body: { companyId: C1 } }],
    ['setCap', { params: { id: 'x' }, body: { companyId: C1, monthlyCapCents: 100 } }],
    ['remove', { params: { id: 'x' }, query: { companyId: C1 } }],
  ]) {
    const res = resMock();
    await c[fn](req, res);
    assert.equal(res.statusCode, 403, fn);
  }
  // Titulaire d'une AUTRE entreprise : 403 aussi.
  const other = createConnectedAppsController({ guard: guardAs({ userId: 'u3', companyId: C2, role: 'owner', isOwner: true }), service });
  const res = resMock();
  await other.list({ query: { companyId: C1 } }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(called, 0);
});

test('contrôleur : le titulaire crée (201, secret dans la réponse seulement, pas de cache) ; numéro Telnyx → 409 avec message français', async () => {
  const env = setup();
  const c = createConnectedAppsController({ guard: guardAs({ userId: 'u1', companyId: C1, role: 'owner', isOwner: true }), service: env.service });
  const res = resMock();
  await c.create({ body: { companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1) } }, res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.data.apiKeySecret, `${SECRET}-1`);
  assert.equal(res.body.data.accountSid, 'ACsub0000000000000000000000000001');
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(env.ConnectedApp.rows[0].createdBy, 'u1');
  const res2 = resMock();
  await c.create({ body: { companyId: C1, name: 'Autre', phoneNumberId: String(env.LT) } }, res2);
  assert.equal(res2.statusCode, 409);
  assert.equal(res2.body.code, 'NUMBER_PROVIDER_NOT_SUPPORTED');
  assert.match(res2.body.message, /n'est pas fourni par Twilio/);
  const res3 = resMock();
  await c.list({ query: { companyId: 'pas-un-id' } }, res3);
  assert.equal(res3.statusCode, 400);
  const res4 = resMock();
  await c.setCap({ params: { id: res.body.data.id }, body: { companyId: C1 } }, res4);
  assert.equal(res4.statusCode, 400);
  assert.equal(res4.body.code, 'APP_CAP_INVALID');
});

test('liste des lignes HARX : un numéro attribué à une application connectée n\'y figure plus', async () => {
  const rows = [
    { _id: new mongoose.Types.ObjectId(), companyId: C1, phoneNumber: '+33188000001', status: 'connected_app', connectedAppId: new mongoose.Types.ObjectId() },
    { _id: new mongoose.Types.ObjectId(), companyId: C1, phoneNumber: '+33188000003', status: 'active', connectedAppId: null },
  ];
  const req = { user: { userId: 'u1' }, query: {} };
  const out = await listLinesFor(req, { access: async () => ({ companyId: C1, role: 'owner', companyIds: [C1] }), find: async () => rows, limits: async () => ({}) });
  assert.deepEqual(out.map((l) => l.phoneNumber), ['+33188000003']);
});

test('clé : droit déclaré invalide par Twilio retiré puis clé recréée sans lui (jamais de droit en plus)', async () => {
  const seen = [];
  const errors = [];
  const t = { createKey: async (sid, name, policy) => {
    seen.push(policy.allow);
    if (policy.allow.includes('/twilio/phone-numbers/active-numbers/update')) throw new Error("assertion '/twilio/phone-numbers/active-numbers/update' is invalid");
    return { sid: 'SKok', secret: 'x' };
  } };
  const key = await S.createRestrictedKey(t, 'ACsub', 'Dojoo (HARX)', { error: (m) => errors.push(m) });
  assert.equal(key.sid, 'SKok');
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1], S.APP_KEY_POLICY.allow.filter((p) => p !== '/twilio/phone-numbers/active-numbers/update'));
  assert.match(errors[0], /retiré de la clé : \/twilio\/phone-numbers\/active-numbers\/update/);
  // Toute autre erreur remonte sans nouvel essai.
  let n = 0;
  await assert.rejects(S.createRestrictedKey({ createKey: async () => { n += 1; throw new Error('boom'); } }, 'ACsub', 'X', {}), /boom/);
  assert.equal(n, 1);
});

test('twilioOpsFrom : clé du sous-compte créée avec le client du compte principal (AccountSid = sous-compte) ; orpheline supprimée', async () => {
  const S = await import('../services/connectedApps.js');
  const seen = [];
  let fail = false;
  const main = { iam: { v1: {
    newApiKey: { create: async (p) => { seen.push(['create', p]); if (fail) throw new Error(`bad request when creating policy/assignment for key SK${'a'.repeat(32)}`); return { sid: 'SKnew', secret: 'sec' }; } },
    apiKey: (sid) => ({ remove: async () => { seen.push(['remove', sid]); } }),
  } } };
  const ops = S.twilioOpsFrom(main, 'ACmain');
  assert.deepEqual(await ops.createKey('ACsub', 'App (HARX)', S.APP_KEY_POLICY), { sid: 'SKnew', secret: 'sec' });
  assert.equal(seen[0][1].accountSid, 'ACsub');
  assert.equal(seen[0][1].keyType, 'restricted');
  fail = true;
  await assert.rejects(ops.createKey('ACsub', 'X', { allow: [] }), /policy\/assignment/);
  assert.deepEqual(seen.at(-1), ['remove', `SK${'a'.repeat(32)}`]);
});

test('création sans dossier réglementaire (numéro US) : adresse du numéro recréée dans le sous-compte, aucun clone', async () => {
  const tw = fakeTwilio();
  const fetchNumber = tw.ops.fetchNumber;
  tw.ops.fetchNumber = async (...a) => ({ ...(await fetchNumber(...a)), bundleSid: null });
  const env = setup({ twilio: tw });
  await env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1), createdBy: 'u1' });
  const ops = env.twilio.calls.map((c) => c.op).filter((op) => ['createAddress', 'cloneBundle', 'listAddresses', 'moveNumber'].includes(op));
  assert.deepEqual(ops, ['createAddress', 'moveNumber']);
  const move = env.twilio.calls.find((c) => c.op === 'moveNumber');
  assert.deepEqual([move.addressSid, move.bundleSid ?? null], ['ADsub', null]);
});

test('création : dossier cloné sans adresse dans le sous-compte → échec explicite, retour en arrière', async () => {
  const tw = fakeTwilio();
  tw.ops.listAddresses = async () => [];
  const env = setup({ twilio: tw });
  await assert.rejects(env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1), createdBy: 'u1' }));
  assert.ok(!env.twilio.calls.some((c) => c.op === 'moveNumber'));
  assert.ok(env.twilio.calls.some((c) => c.op === 'setAccountStatus' && c.status === 'closed'));
});

test('création : numéro avec dossier mais sans adresse (mobile UK) → dossier cloné transmis seul, aucune adresse cherchée', async () => {
  const tw = fakeTwilio();
  const fetchNumber = tw.ops.fetchNumber;
  tw.ops.fetchNumber = async (...a) => ({ ...(await fetchNumber(...a)), addressSid: null });
  tw.ops.listAddresses = async () => { throw new Error('ne doit pas être appelé'); };
  const env = setup({ twilio: tw });
  await env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1), createdBy: 'u1' });
  const move = env.twilio.calls.find((c) => c.op === 'moveNumber');
  assert.deepEqual([move.addressSid ?? null, move.bundleSid], [null, 'BUsub']);
  assert.ok(!env.twilio.calls.some((c) => c.op === 'createAddress'));
});
