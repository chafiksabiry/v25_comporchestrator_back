// Run: NODE_ENV=test JWT_SECRET=x MONGODB_URI=mongodb://127.0.0.1:1/x node --test --test-force-exit src/tests/connectedApps.test.js
// Applications connectées (décision du fondateur du 05/12/2026, maquette maquette-dojoo/solde.html) : création (sous-compte → clone du
// dossier → déplacement du numéro → Auth Token du sous-compte rendu une fois, jamais enregistré), « Nouveau token » (rotation), ajout
// d'un numéro, passage périodique (débit idempotent du solde de minutes HARX, dette, pause, reprise, suspension manuelle jamais levée,
// alerte à 30 minutes une fois, garde des numéros), suppression multi-numéros, garde titulaire, numéro Telnyx refusé.
// Base, Twilio, solde et e-mails SIMULÉS (aucun réseau).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'x';
process.env.TELNYX_API_KEY = process.env.TELNYX_API_KEY || 'x';
process.env.TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || 'ACtest';
process.env.TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || 'x';

const S = await import('../services/connectedApps.js');
const P = await import('../services/connectedAppsPostpaid.js');
const { createConnectedAppsController } = await import('../controllers/connectedAppsController.js');
const { guardCompanyAccess } = await import('../middleware/companyGuard.js');
const { listLinesFor } = await import('../services/phoneNumberList.js');

const C1 = '64b0000000000000000000c1';
const C2 = '64b0000000000000000000c2';
const MAIN = 'AC00000000000000000000000000000main';
const SUB = 'ACsub0000000000000000000000000001';
const TOKEN = 'token-fictif-ne-doit-jamais-etre-enregistre';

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
    create: async (doc) => { const row = wrap({ _id: new mongoose.Types.ObjectId(), createdAt: new Date('2026-12-04T10:00:00Z'), staleKeySids: [], ...doc }); rows.push(row); return row; },
    find: (f) => chain(() => rows.filter((r) => match(r, f)).map(wrap)),
    findOne: (f) => chain(() => { const r = rows.find((x) => match(x, f)); return r ? wrap(r) : null; }),
    findOneAndUpdate: (f, u) => chain(() => { const r = rows.find((x) => match(x, f)); if (!r) return null; applyUpdate(r, u); return wrap(r); }),
    updateOne: async (f, u) => { const r = rows.find((x) => match(x, f)); if (r) applyUpdate(r, u); return { matchedCount: r ? 1 : 0 }; },
    deleteOne: async (f) => { const i = rows.findIndex((x) => match(x, f)); if (i >= 0) rows.splice(i, 1); },
  };
}

// ---------- Twilio simulé : chaque appel est noté dans l'ordre ----------
function fakeTwilio({ failOn = null } = {}) {
  const calls = [];
  let tokenN = 1;
  let addrN = 0;
  const subCalls = [];      // appels du sous-compte (Calls API)
  const subNumbers = [];    // numéros présents dans le sous-compte
  const note = (op, args) => { calls.push({ op, ...args }); if (failOn === op) { const e = new Error(`échec simulé ${op}`); e.code = 20001; throw e; } };
  return {
    calls,
    subCalls,
    subNumbers,
    ops: {
      mainAccountSid: MAIN,
      createSubaccount: async (friendlyName) => { note('createSubaccount', { friendlyName }); return { sid: SUB }; },
      setAccountStatus: async (accountSid, status) => { note('setAccountStatus', { accountSid, status }); },
      fetchAuthToken: async (accountSid) => { note('fetchAuthToken', { accountSid }); return `${TOKEN}-${tokenN}`; },
      rotateAuthToken: async (accountSid, currentToken) => { note('rotateAuthToken', { accountSid, usedCurrent: currentToken === `${TOKEN}-${tokenN}` }); tokenN += 1; },
      fetchNumber: async (accountSid, pnSid) => { note('fetchNumber', { accountSid, pnSid }); return { sid: pnSid, addressSid: 'ADmain', bundleSid: 'BUmain', voiceUrl: 'https://recette.example/api/phone-numbers/webhooks/twilio/inbound-call', voiceMethod: 'POST', smsUrl: '' }; },
      fetchAddress: async (accountSid, sid) => { note('fetchAddress', { accountSid, sid }); return { customerName: 'Entreprise Fictive', street: '1 rue Exemple', city: 'Paris', region: 'IDF', postalCode: '75001', isoCountry: 'FR' }; },
      createAddress: async (accountSid, fields) => { note('createAddress', { accountSid, fields }); return { sid: 'ADsub' }; },
      listAddresses: async (accountSid) => { note('listAddresses', { accountSid }); return Array.from({ length: addrN }, (_, i) => ({ sid: `ADclone${i + 1}` })); },
      cloneBundle: async (bundleSid, targetAccountSid) => { note('cloneBundle', { bundleSid, targetAccountSid }); addrN += 1; return { sid: `BUsub${addrN}`, status: 'twilio-approved' }; },
      moveNumber: async (args) => {
        note('moveNumber', args);
        if (args.toAccountSid === SUB) subNumbers.push({ sid: args.pnSid, phoneNumber: `num-${args.pnSid}` });
        else { const i = subNumbers.findIndex((n) => n.sid === args.pnSid); if (i >= 0) subNumbers.splice(i, 1); }
      },
      updateNumber: async (accountSid, pnSid, fields) => { note('updateNumber', { accountSid, pnSid, fields }); },
      listNumbers: async (accountSid) => { note('listNumbers', { accountSid }); return subNumbers.map((n) => ({ ...n })); },
      releaseNumber: async (accountSid, pnSid) => { note('releaseNumber', { accountSid, pnSid }); const i = subNumbers.findIndex((n) => n.sid === pnSid); if (i >= 0) subNumbers.splice(i, 1); },
      listCalls: async (accountSid, { endTimeAfter }) => { note('listCalls', { accountSid, endTimeAfter }); return subCalls.filter((c) => new Date(c.endTime) >= endTimeAfter).map((c) => ({ status: 'completed', ...c })); },
      deleteKey: async (accountSid, keySid) => { note('deleteKey', { accountSid, keySid }); },
      // Journal : pages de 2 appels, du plus récent au plus ancien ; page suivante = adresse Twilio du sous-compte.
      pageCalls: async (accountSid, { startTimeAfter, startTimeBefore, status, pageSize }, nextUrl) => {
        note('pageCalls', { accountSid, status, nextUrl, pageSize });
        const all = subCalls.filter((c) => (!status || (c.status || 'completed') === status)
          && (!c.startTime || (new Date(c.startTime) >= startTimeAfter && new Date(c.startTime) <= startTimeBefore)))
          .map((c) => ({ status: 'completed', direction: 'outbound-api', ...c }))
          .sort((a, b) => new Date(b.startTime || 0) - new Date(a.startTime || 0));
        const size = Math.min(pageSize, 2);
        const start = nextUrl ? Number(new URL(nextUrl).searchParams.get('Page')) * size : 0;
        const more = start + size < all.length;
        return { calls: all.slice(start, start + size), nextUrl: more ? `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Calls.json?Page=${start / size + 1}&PageSize=${size}` : null };
      },
    },
  };
}

// ---------- solde de minutes simulé (même règle que debitMinutesClamped : jamais sous 0, idempotent par clé) ----------
function fakeWallet(minutes = 100) {
  const w = { minutes, reserved: 0, charged: new Set(), debits: [] };
  w.api = {
    available: async () => Math.max(0, w.minutes - w.reserved),
    debit: async ({ keys, cost, seconds }) => {
      if (keys.some((k) => w.charged.has(k))) return null;
      const debit = Math.min(Math.max(0, cost), Math.max(0, w.minutes));
      w.minutes -= debit;
      keys.forEach((k) => w.charged.add(k));
      w.debits.push({ keys, cost, debit, seconds });
      return { wallet: {}, debit, waived: cost - debit };
    },
    charged: async (companyId, keys) => new Set(keys.filter((k) => w.charged.has(k))),
  };
  return w;
}

// ---------- Stripe simulé (factures postpayées) ----------
function fakeBilling() {
  const b = { ops: [], invoices: new Map(), failOn: null, n: 0 };
  const note = (op, args) => { b.ops.push({ op, ...args }); if (b.failOn === op) { b.failOn = null; throw new Error(`échec simulé ${op}`); } };
  const view = (inv) => ({ ...inv });
  b.api = {
    upsertCustomer: async (args) => { note('upsertCustomer', args); return args.customerId || 'cus_test1'; },
    createInvoice: async (args) => { note('createInvoice', args); b.n += 1; const inv = { id: `in_${b.n}`, status: 'draft', total: 0, currency: 'eur', lines: [] }; b.invoices.set(inv.id, inv); return view(inv); },
    addLine: async (args) => { note('addLine', args); const inv = b.invoices.get(args.invoiceId); inv.lines.push(args); inv.total = args.amountCents; },
    finalizeAndSend: async (id) => {
      note('finalizeAndSend', { id });
      const inv = b.invoices.get(id);
      Object.assign(inv, { status: 'open', number: `F-${id}`, due_date: Math.floor(Date.UTC(2027, 0, 31) / 1000), hosted_invoice_url: `https://pay.example/${id}`, invoice_pdf: `https://pay.example/${id}.pdf` });
      return view(inv);
    },
    fetchInvoice: async (id) => { note('fetchInvoice', { id }); return view(b.invoices.get(id)); },
  };
  return b;
}

function setup({ twilio = fakeTwilio(), lines, now = new Date('2026-12-05T10:00:00Z'), minutes = 100 } = {}) {
  // Taux BCE simulé : 1 € = 1,3 $ (le prix de vente en centimes d'euro vaut alors le coût Twilio en cents de dollar).
  const fx = { rate: { usdPerEur: 1.3, date: '2026-12-04' }, fail: false, calls: 0 };
  fx.api = { usdPerEur: async () => { fx.calls += 1; if (fx.fail) throw new Error('BCE indisponible'); return fx.rate; } };
  const ConnectedApp = collection('apps', { asDocs: true });
  const PhoneNumber = collection('lines');
  const L1 = new mongoose.Types.ObjectId();
  const L2 = new mongoose.Types.ObjectId();
  const LT = new mongoose.Types.ObjectId();
  for (const l of lines || [
    { _id: L1, companyId: new mongoose.Types.ObjectId(C1), phoneNumber: '+33188000001', provider: 'twilio', twilioId: 'PN0001', status: 'active', connectedAppId: null },
    { _id: L2, companyId: new mongoose.Types.ObjectId(C1), phoneNumber: '+33188000004', provider: 'twilio', twilioId: 'PN0004', status: 'active', connectedAppId: null },
    { _id: LT, companyId: new mongoose.Types.ObjectId(C1), phoneNumber: '+33188000002', provider: 'telnyx', telnyxId: 'tx1', status: 'active', connectedAppId: null },
  ]) PhoneNumber.rows.push(l);
  let clock = now;
  const logs = [];
  const log = { log: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) };
  const wallet = fakeWallet(minutes);
  const mails = [];
  const billing = fakeBilling();
  const service = S.createConnectedAppsService({
    twilio: async () => twilio.ops,
    models: async () => ({ ConnectedApp, PhoneNumber }),
    companyName: async () => 'NIPUX EXPERTS',
    wallet: wallet.api,
    ownerEmail: async () => 'titulaire@example.test',
    sendEmail: async (m) => { mails.push(m); return true; },
    billing: billing.api,
    fx: fx.api,
    concurrency: 2,
    now: () => clock,
    log,
  });
  return { service, twilio, ConnectedApp, PhoneNumber, L1, L2, LT, logs, wallet, mails, billing, fx, setNow: (d) => { clock = d; } };
}
const at = (iso) => new Date(iso);
const createDojoo = (env) => env.service.create({ companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1), createdBy: 'u1' });

// ---------- création ----------
test('création : sous-compte → clone du dossier → adresse du clone → déplacement → Auth Token du sous-compte ; aucune clé', async () => {
  const env = setup();
  const out = await createDojoo(env);
  const ops = env.twilio.calls.map((c) => c.op).filter((op) => ['createSubaccount', 'createAddress', 'cloneBundle', 'listAddresses', 'moveNumber', 'fetchAuthToken', 'createKey'].includes(op));
  assert.deepEqual(ops, ['createSubaccount', 'cloneBundle', 'listAddresses', 'moveNumber', 'fetchAuthToken']);
  const c = Object.fromEntries(env.twilio.calls.map((x) => [x.op, x]));
  assert.equal(c.createSubaccount.friendlyName, 'NIPUX EXPERTS – Dojoo');
  assert.deepEqual(c.moveNumber, { op: 'moveNumber', fromAccountSid: MAIN, pnSid: 'PN0001', toAccountSid: SUB, addressSid: 'ADclone1', bundleSid: 'BUsub1' });
  assert.equal(c.fetchAuthToken.accountSid, SUB);
  // Réglages voix HARX retirés du numéro déplacé.
  assert.equal(c.updateNumber.accountSid, SUB);
  assert.equal(c.updateNumber.fields.voiceUrl, '');
  // Réponse : token une fois ; vue conforme au contrat.
  assert.equal(out.authToken, `${TOKEN}-1`);
  assert.deepEqual(Object.keys(out.app).sort(), ['accountSid', 'billing', 'createdAt', 'id', 'name', 'numbers', 'owedMinutes', 'phoneNumber', 'status', 'suspendedReason', 'usage'].sort());
  assert.equal(out.app.accountSid, SUB);
  assert.equal(out.app.status, 'active');
  assert.equal(out.app.suspendedReason, null);
  assert.deepEqual(out.app.numbers, [{ phoneNumberId: String(env.L1), phoneNumber: '+33188000001', sms: false }]);
  assert.equal(out.app.phoneNumber, '+33188000001');
  assert.equal(out.app.owedMinutes, 0);
  assert.deepEqual(out.app.usage, { month: '2026-12', minutes: 0, calls: 0 });
  // Rétablissement par numéro enregistré ; point de départ du décompte = création.
  const row = env.ConnectedApp.rows[0];
  assert.equal(row.numbers[0].twilioNumberSid, 'PN0001');
  assert.equal(row.numbers[0].mainBundleSid, 'BUmain');
  assert.match(row.numbers[0].harxVoiceSnapshot.voiceUrl, /inbound-call/);
  assert.equal(row.numbers[0].pending, false);
  assert.equal(row.apiKeySid ?? null, null);
  assert.deepEqual(row.usageCursor, at('2026-12-05T10:00:00Z'));
  // Le numéro sort des lignes HARX (marqué, statut mis de côté), sans être supprimé.
  const line = env.PhoneNumber.rows.find((l) => same(l._id, env.L1));
  assert.ok(same(line.connectedAppId, out.app.id));
  assert.equal(line.status, 'connected_app');
  assert.equal(line.connectedAppPreviousStatus, 'active');
});

test('le token n\'est jamais enregistré ni journalisé (création, nouveau token, liste)', async () => {
  const env = setup();
  const out = await createDojoo(env);
  const rot = await env.service.rotateSecret(C1, out.app.id);
  assert.equal(rot.authToken, `${TOKEN}-2`);
  assert.ok(!JSON.stringify([env.ConnectedApp.rows, env.PhoneNumber.rows]).includes(TOKEN), 'aucun token en base');
  assert.ok(!JSON.stringify(env.logs).includes(TOKEN), 'aucun token dans les journaux');
  assert.ok(!JSON.stringify(await env.service.list(C1)).includes(TOKEN));
  assert.ok(!('authToken' in out.app) && !('authToken' in rot.app));
});

test('nouveau token : rotation au nom du sous-compte avec le token en cours, puis relecture ; ancienne clé supprimée', async () => {
  const env = setup();
  const out = await createDojoo(env);
  // Application d'avant le 05/12/2026 : clé restreinte encore enregistrée (et une clé à reprendre).
  Object.assign(env.ConnectedApp.rows[0], { apiKeySid: 'SKold', staleKeySids: ['SKstale'] });
  env.twilio.calls.length = 0;
  const rot = await env.service.rotateSecret(C1, out.app.id);
  assert.deepEqual(env.twilio.calls.map((c) => c.op), ['fetchAuthToken', 'rotateAuthToken', 'fetchAuthToken', 'deleteKey', 'deleteKey']);
  assert.equal(env.twilio.calls[1].accountSid, SUB);
  assert.equal(env.twilio.calls[1].usedCurrent, true);
  assert.deepEqual(env.twilio.calls.filter((c) => c.op === 'deleteKey').map((c) => c.keySid), ['SKold', 'SKstale']);
  assert.equal(rot.authToken, `${TOKEN}-2`);
  assert.equal(env.ConnectedApp.rows[0].apiKeySid, null);
  assert.deepEqual(env.ConnectedApp.rows[0].staleKeySids, []);
  // Échec de la rotation : 502, l'ancien token reste valable.
  env.twilio.ops.rotateAuthToken = async () => { throw new Error('refus'); };
  await assert.rejects(env.service.rotateSecret(C1, out.app.id), (e) => e.code === 'APP_TOKEN_ROTATE_FAILED' && e.status === 502);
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
  await createDojoo(env);
  await assert.rejects(env.service.create({ companyId: C1, name: 'Autre', phoneNumberId: String(env.L1) }), (e) => e.code === 'NUMBER_ALREADY_CONNECTED' && e.status === 409);
});

test('échec à la lecture du token : retour en arrière (numéro rendu, sous-compte fermé, ligne HARX rétablie)', async () => {
  const env = setup({ twilio: fakeTwilio({ failOn: 'fetchAuthToken' }) });
  await assert.rejects(createDojoo(env), (e) => e.code === 'APP_CREATE_FAILED' && e.status === 502);
  const moves = env.twilio.calls.filter((c) => c.op === 'moveNumber');
  assert.equal(moves.length, 2);
  assert.deepEqual([moves[1].fromAccountSid, moves[1].toAccountSid, moves[1].addressSid, moves[1].bundleSid], [SUB, MAIN, 'ADmain', 'BUmain']);
  assert.ok(env.twilio.calls.some((c) => c.op === 'setAccountStatus' && c.status === 'closed'));
  const line = env.PhoneNumber.rows.find((l) => same(l._id, env.L1));
  assert.equal(line.connectedAppId, null);
  assert.equal(line.status, 'active');
  assert.equal(env.ConnectedApp.rows[0].status, 'closed');
});

test('création sans dossier réglementaire (numéro US) : adresse du numéro recréée dans le sous-compte, aucun clone', async () => {
  const tw = fakeTwilio();
  const fetchNumber = tw.ops.fetchNumber;
  tw.ops.fetchNumber = async (...a) => ({ ...(await fetchNumber(...a)), bundleSid: null });
  const env = setup({ twilio: tw });
  await createDojoo(env);
  const ops = env.twilio.calls.map((c) => c.op).filter((op) => ['createAddress', 'cloneBundle', 'listAddresses', 'moveNumber'].includes(op));
  assert.deepEqual(ops, ['createAddress', 'moveNumber']);
  const move = env.twilio.calls.find((c) => c.op === 'moveNumber');
  assert.deepEqual([move.addressSid, move.bundleSid ?? null], ['ADsub', null]);
});

test('création : dossier cloné sans adresse dans le sous-compte → échec explicite, retour en arrière', async () => {
  const tw = fakeTwilio();
  tw.ops.listAddresses = async () => [];
  const env = setup({ twilio: tw });
  await assert.rejects(createDojoo(env));
  assert.ok(!env.twilio.calls.some((c) => c.op === 'moveNumber'));
  assert.ok(env.twilio.calls.some((c) => c.op === 'setAccountStatus' && c.status === 'closed'));
});

test('création : numéro avec dossier mais sans adresse (mobile UK) → dossier cloné transmis seul, aucune adresse cherchée', async () => {
  const tw = fakeTwilio();
  const fetchNumber = tw.ops.fetchNumber;
  tw.ops.fetchNumber = async (...a) => ({ ...(await fetchNumber(...a)), addressSid: null });
  tw.ops.listAddresses = async () => { throw new Error('ne doit pas être appelé'); };
  const env = setup({ twilio: tw });
  await createDojoo(env);
  const move = env.twilio.calls.find((c) => c.op === 'moveNumber');
  assert.deepEqual([move.addressSid ?? null, move.bundleSid], [null, 'BUsub1']);
  assert.ok(!env.twilio.calls.some((c) => c.op === 'createAddress'));
});

// ---------- ajout d'un numéro ----------
test('ajout d\'un numéro : même dossier → clone repris (aucun nouveau clone), numéro déplacé, ligne prise', async () => {
  const env = setup();
  const out = await createDojoo(env);
  env.twilio.calls.length = 0;
  const added = await env.service.addNumber(C1, out.app.id, String(env.L2));
  assert.ok(!env.twilio.calls.some((c) => c.op === 'cloneBundle'));
  const move = env.twilio.calls.find((c) => c.op === 'moveNumber');
  assert.deepEqual(move, { op: 'moveNumber', fromAccountSid: MAIN, pnSid: 'PN0004', toAccountSid: SUB, addressSid: 'ADclone1', bundleSid: 'BUsub1' });
  assert.deepEqual(added.app.numbers.map((n) => n.phoneNumber), ['+33188000001', '+33188000004']);
  assert.equal(added.app.phoneNumber, '+33188000001');
  const line = env.PhoneNumber.rows.find((l) => same(l._id, env.L2));
  assert.equal(line.status, 'connected_app');
  // Déjà attribué, ou Telnyx : refusé.
  await assert.rejects(env.service.addNumber(C1, out.app.id, String(env.L2)), (e) => e.code === 'NUMBER_ALREADY_CONNECTED');
  await assert.rejects(env.service.addNumber(C1, out.app.id, String(env.LT)), (e) => e.code === 'NUMBER_PROVIDER_NOT_SUPPORTED');
});

test('ajout d\'un numéro : autre dossier → nouveau clone, adresse apparue avec CE clone ; échec du déplacement → tout rétabli', async () => {
  const tw = fakeTwilio();
  const env = setup({ twilio: tw });
  const out = await createDojoo(env);
  const fetchNumber = tw.ops.fetchNumber;
  tw.ops.fetchNumber = async (a, pn) => ({ ...(await fetchNumber(a, pn)), bundleSid: 'BUautre', addressSid: 'ADautre' });
  await env.service.addNumber(C1, out.app.id, String(env.L2));
  const move = env.twilio.calls.filter((c) => c.op === 'moveNumber').at(-1);
  assert.deepEqual([move.addressSid, move.bundleSid], ['ADclone2', 'BUsub2']);
  // Retrait puis nouvel essai en échec : ligne rendue, numéro absent de l'application.
  const env2 = setup();
  const out2 = await createDojoo(env2);
  env2.twilio.ops.moveNumber = async () => { throw new Error('refus'); };
  await assert.rejects(env2.service.addNumber(C1, out2.app.id, String(env2.L2)), (e) => e.code === 'APP_NUMBER_ADD_FAILED' && e.status === 502);
  assert.deepEqual(env2.ConnectedApp.rows[0].numbers.map((n) => n.twilioNumberSid), ['PN0001']);
  const line = env2.PhoneNumber.rows.find((l) => same(l._id, env2.L2));
  assert.equal(line.connectedAppId, null);
  assert.equal(line.status, 'active');
});

// ---------- passage périodique ----------
const call = (sid, seconds, endIso, price = null) => ({ sid, duration: String(seconds), endTime: endIso, price, priceUnit: 'USD' });

test('passage : appels décomptés (1 minute entamée = 1 minute), entrants comme sortants, débit idempotent par appel', async () => {
  const env = setup({ minutes: 100 });
  const out = await createDojoo(env);
  env.twilio.subCalls.push(call('CA1', 61, '2026-12-05T10:05:00Z'), call('CA2', 30, '2026-12-05T10:06:00Z'), call('CA3', 0, '2026-12-05T10:06:30Z'));
  env.setNow(at('2026-12-05T10:07:00Z'));
  const r1 = await env.service.syncApps();
  assert.equal(r1.debitedMinutes, 3);
  assert.equal(env.wallet.minutes, 97);
  assert.deepEqual(env.wallet.debits.map((d) => d.keys[0]), ['app-call:CA1', 'app-call:CA2']);
  // Deuxième passage (même liste relue avec le recouvrement) : rien de plus.
  env.setNow(at('2026-12-05T10:08:00Z'));
  await env.service.syncApps();
  assert.equal(env.wallet.minutes, 97);
  const { apps, balanceMinutes } = await env.service.list(C1);
  assert.equal(balanceMinutes, 97);
  assert.deepEqual(apps[0].usage, { month: '2026-12', minutes: 3, calls: 2 });
  assert.deepEqual(env.ConnectedApp.rows[0].usageCursor, at('2026-12-05T10:06:30Z'));
  // Un appel antérieur à la création n'est jamais décompté.
  env.twilio.subCalls.push(call('CAold', 120, '2026-12-04T09:00:00Z'));
  await env.service.syncApps();
  assert.equal(env.wallet.minutes, 97);
  assert.ok(out.app.id);
});

test('passage : application d\'avant le 05/12/2026 (sans curseur ni numbers) → point de départ, rien de rétroactif ; numéro lu comme numbers[0]', async () => {
  const env = setup();
  env.ConnectedApp.rows.push(Object.assign({
    _id: new mongoose.Types.ObjectId(), companyId: new mongoose.Types.ObjectId(C1), name: 'Dojoo', subaccountSid: SUB, apiKeySid: 'SKold',
    phoneNumberId: env.L1, phoneNumber: '+33188000001', twilioNumberSid: 'PN0001', mainAddressSid: 'ADmain', mainBundleSid: 'BUmain',
    status: 'active', suspendedReason: null, createdAt: at('2026-12-04T10:00:00Z'), staleKeySids: [],
  }));
  Object.defineProperty(env.ConnectedApp.rows[0], 'save', { enumerable: false, value: async function save() { return this; } });
  env.twilio.subNumbers.push({ sid: 'PN0001', phoneNumber: '+33188000001' });
  env.twilio.subCalls.push(call('CAold', 600, '2026-12-05T09:00:00Z'));
  const r = await env.service.syncApps();
  assert.equal(r.debitedMinutes, 0);
  assert.equal(r.removedNumbers, 0, 'le numéro historique n\'est pas pris pour un numéro acheté par l\'application');
  assert.equal(env.wallet.minutes, 100);
  const { apps } = await env.service.list(C1);
  assert.deepEqual(apps[0].numbers, [{ phoneNumberId: String(env.L1), phoneNumber: '+33188000001', sms: false }]);
  assert.ok(!('apiKeySid' in apps[0]));
});

test('passage : solde épuisé pendant un appel → l\'appel va au bout, dette, pause (e-mail) ; recharge → dette prise d\'abord puis reprise', async () => {
  const env = setup({ minutes: 5 });
  const out = await createDojoo(env);
  env.twilio.subCalls.push(call('CA1', 8 * 60 + 1, '2026-12-05T10:10:00Z')); // 9 minutes, 5 au solde
  env.setNow(at('2026-12-05T10:11:00Z'));
  const r = await env.service.syncApps();
  assert.equal(r.suspended, 1);
  assert.equal(env.wallet.minutes, 0);
  let row = env.ConnectedApp.rows[0];
  assert.equal(row.owedMinutes, 4);
  assert.deepEqual([row.status, row.suspendedReason], ['suspended', 'balance']);
  assert.ok(env.twilio.calls.some((c) => c.op === 'setAccountStatus' && c.accountSid === SUB && c.status === 'suspended'));
  assert.equal(env.mails.length, 1);
  assert.match(env.mails[0].subject, /en pause/);
  assert.match(env.mails[0].text, /4 minutes consommées au-delà du solde/);
  assert.match(env.mails[0].html, /<b>NIPUX EXPERTS<\/b>/, 'HTML aux couleurs HARX, nom de l’entreprise');
  assert.match(env.mails[0].html, /<b>4 minutes<\/b>|4 minutes consommées/);
  // « Reprendre » refusé tant que le solde est nul ou la dette impayée.
  await assert.rejects(env.service.resume(C1, out.app.id), (e) => e.code === 'APP_NO_BALANCE' && e.status === 409 && e.extra.owedMinutes === 4);
  // Recharge partielle (3) : dette ramenée à 1, toujours en pause.
  env.wallet.minutes = 3;
  await env.service.syncApps();
  row = env.ConnectedApp.rows[0];
  assert.deepEqual([row.owedMinutes, env.wallet.minutes, row.status], [1, 0, 'suspended']);
  // Recharge (60) : dette payée (1), reprise automatique.
  env.wallet.minutes = 60;
  const r2 = await env.service.syncApps();
  row = env.ConnectedApp.rows[0];
  assert.equal(r2.resumed, 1);
  assert.deepEqual([row.owedMinutes, env.wallet.minutes, row.status, row.suspendedReason], [0, 59, 'active', null]);
  assert.equal(env.twilio.calls.filter((c) => c.op === 'setAccountStatus').at(-1).status, 'active');
  const view = (await env.service.list(C1)).apps[0];
  assert.deepEqual([view.status, view.suspendedReason, view.owedMinutes], ['active', null, 0]);
});

test('passage : une suspension MANUELLE n\'est jamais levée ni touchée ; « Reprendre » la lève si le solde est positif', async () => {
  const env = setup({ minutes: 50 });
  const out = await createDojoo(env);
  await env.service.suspend(C1, out.app.id);
  env.twilio.calls.length = 0;
  const r = await env.service.syncApps();
  assert.equal(r.checked, 0);
  assert.ok(!env.twilio.calls.some((c) => c.op === 'setAccountStatus'));
  assert.equal(env.ConnectedApp.rows[0].suspendedReason, 'manual');
  const resumed = await env.service.resume(C1, out.app.id);
  assert.deepEqual([resumed.app.status, resumed.app.suspendedReason], ['active', null]);
  // Solde nul : « Reprendre » refusé.
  await env.service.suspend(C1, out.app.id);
  env.wallet.minutes = 0;
  await assert.rejects(env.service.resume(C1, out.app.id), (e) => e.code === 'APP_NO_BALANCE');
});

test('passage : alerte à 30 minutes envoyée UNE fois, réarmée quand le solde repasse au-dessus', async () => {
  const env = setup({ minutes: 40 });
  await createDojoo(env);
  await env.service.syncApps();
  assert.equal(env.mails.length, 0);
  env.wallet.minutes = 30;
  const r = await env.service.syncApps();
  assert.equal(r.alerts, 1);
  await env.service.syncApps();
  env.wallet.minutes = 12;
  await env.service.syncApps();
  assert.equal(env.mails.length, 1, 'une seule alerte');
  assert.match(env.mails[0].subject, /plus que 30 minutes/);
  assert.equal(env.mails[0].to, 'titulaire@example.test');
  env.wallet.minutes = 200;
  await env.service.syncApps();
  assert.equal(env.ConnectedApp.rows[0].lowBalanceAlertAt, null);
  env.wallet.minutes = 25;
  await env.service.syncApps();
  assert.equal(env.mails.length, 2, 'réarmée');
  // Disponible = minutes − réserve des appels en cours.
  env.wallet.minutes = 40; env.wallet.reserved = 15;
  assert.equal((await env.service.list(C1)).balanceMinutes, 25);
});

test('garde des numéros : un numéro acheté par l\'application dans son sous-compte est retiré, journalisé, titulaire prévenu', async () => {
  const env = setup();
  await createDojoo(env);
  env.twilio.subNumbers.push({ sid: 'PNachat', phoneNumber: '+33999000000' });
  const r = await env.service.syncApps();
  assert.equal(r.removedNumbers, 1);
  assert.deepEqual(env.twilio.calls.filter((c) => c.op === 'releaseNumber').map((c) => [c.accountSid, c.pnSid]), [[SUB, 'PNachat']]);
  assert.ok(!env.twilio.calls.some((c) => c.op === 'releaseNumber' && c.pnSid === 'PN0001'));
  assert.ok(env.logs.some((m) => /retiré.*\+33999000000/.test(m)));
  assert.equal(env.mails.length, 1);
  assert.match(env.mails[0].text, /\+33999000000/);
  assert.match(env.mails[0].text, /Seul HARX achète les numéros/);
});

test('passage : un échec Twilio sur une application n\'empêche pas les autres', async () => {
  const env = setup();
  await createDojoo(env);
  env.twilio.ops.listCalls = async () => { throw new Error('indisponible'); };
  env.ConnectedApp.rows[0].usageCursor = at('2026-12-05T09:00:00Z');
  const r = await env.service.syncApps();
  assert.equal(r.failed, 1);
});

// ---------- suppression ----------
test('suppression : TOUS les numéros rendus au compte principal (adresse et dossier d\'origine), réglages HARX rétablis, sous-compte fermé', async () => {
  const env = setup();
  const out = await createDojoo(env);
  await env.service.addNumber(C1, out.app.id, String(env.L2));
  env.ConnectedApp.rows[0].apiKeySid = 'SKold';
  env.twilio.calls.length = 0;
  const del = await env.service.remove(C1, out.app.id);
  const moves = env.twilio.calls.filter((c) => c.op === 'moveNumber');
  assert.deepEqual(moves.map((m) => [m.fromAccountSid, m.pnSid, m.toAccountSid, m.addressSid, m.bundleSid]), [
    [SUB, 'PN0001', MAIN, 'ADmain', 'BUmain'], [SUB, 'PN0004', MAIN, 'ADmain', 'BUmain'],
  ]);
  const restores = env.twilio.calls.filter((c) => c.op === 'updateNumber');
  assert.ok(restores.every((u) => u.accountSid === MAIN && /inbound-call/.test(u.fields.voiceUrl)));
  assert.equal(restores.length, 2);
  assert.ok(env.twilio.calls.some((c) => c.op === 'deleteKey' && c.keySid === 'SKold'));
  const last = env.twilio.calls.at(-1);
  assert.deepEqual([last.op, last.status], ['setAccountStatus', 'closed']);
  assert.equal(del.app.status, 'closed');
  for (const id of [env.L1, env.L2]) {
    const line = env.PhoneNumber.rows.find((l) => same(l._id, id));
    assert.equal(line.connectedAppId, null);
    assert.equal(line.status, 'active');
    assert.ok(!('connectedAppPreviousStatus' in line));
  }
  assert.deepEqual((await env.service.list(C1)).apps, []);
});

test('suppression : second numéro non rendu = application gardée (502) avec ce seul numéro ; le premier est rendu à HARX', async () => {
  const env = setup();
  const out = await createDojoo(env);
  await env.service.addNumber(C1, out.app.id, String(env.L2));
  const move = env.twilio.ops.moveNumber;
  env.twilio.ops.moveNumber = async (a) => { if (a.pnSid === 'PN0004') throw new Error('refus'); return move(a); };
  await assert.rejects(env.service.remove(C1, out.app.id), (e) => e.code === 'APP_NUMBER_RETURN_FAILED' && e.status === 502 && /\+33188000004/.test(e.message));
  const row = env.ConnectedApp.rows[0];
  assert.equal(row.status, 'active');
  assert.deepEqual(row.numbers.map((n) => n.twilioNumberSid), ['PN0004']);
  assert.equal(env.PhoneNumber.rows.find((l) => same(l._id, env.L1)).status, 'active');
  assert.equal(env.PhoneNumber.rows.find((l) => same(l._id, env.L2)).status, 'connected_app');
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
  assert.equal(c.setCap, undefined, 'plus de plafond');
  for (const [fn, req] of [
    ['list', { query: { companyId: C1 } }],
    ['create', { body: { companyId: C1, name: 'Dojoo', phoneNumberId: '64b0000000000000000000a1' } }],
    ['rotateSecret', { params: { id: 'x' }, body: { companyId: C1 } }],
    ['addNumber', { params: { id: 'x' }, body: { companyId: C1, phoneNumberId: '64b0000000000000000000a1' } }],
    ['suspend', { params: { id: 'x' }, body: { companyId: C1 } }],
    ['resume', { params: { id: 'x' }, body: { companyId: C1 } }],
    ['remove', { params: { id: 'x' }, query: { companyId: C1 } }],
  ]) {
    const res = resMock();
    await c[fn](req, res);
    assert.equal(res.statusCode, 403, fn);
  }
  const other = createConnectedAppsController({ guard: guardAs({ userId: 'u3', companyId: C2, role: 'owner', isOwner: true }), service });
  const res = resMock();
  await other.list({ query: { companyId: C1 } }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(called, 0);
});

test('contrôleur : création 201 { app, authToken } sans cache ; liste { apps, balanceMinutes } ; reprise sans solde → 409 ; Telnyx → 409', async () => {
  const env = setup({ minutes: 0 });
  const c = createConnectedAppsController({ guard: guardAs({ userId: 'u1', companyId: C1, role: 'owner', isOwner: true }), service: env.service });
  const res = resMock();
  await c.create({ body: { companyId: C1, name: 'Dojoo', phoneNumberId: String(env.L1) } }, res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.authToken, `${TOKEN}-1`);
  assert.equal(res.body.app.accountSid, SUB);
  assert.deepEqual(res.body.data, { app: res.body.app, authToken: res.body.authToken });
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(env.ConnectedApp.rows[0].createdBy, 'u1');
  const resL = resMock();
  await c.list({ query: { companyId: C1 } }, resL);
  assert.deepEqual(Object.keys(resL.body.data).sort(), ['apps', 'balanceMinutes']);
  assert.equal(resL.body.balanceMinutes, 0);
  assert.equal(resL.body.apps.length, 1);
  const resS = resMock();
  await c.suspend({ params: { id: res.body.app.id }, body: { companyId: C1 } }, resS);
  assert.equal(resS.body.app.suspendedReason, 'manual');
  const resR = resMock();
  await c.resume({ params: { id: res.body.app.id }, body: { companyId: C1 } }, resR);
  assert.equal(resR.statusCode, 409);
  assert.equal(resR.body.code, 'APP_NO_BALANCE');
  const res2 = resMock();
  await c.create({ body: { companyId: C1, name: 'Autre', phoneNumberId: String(env.LT) } }, res2);
  assert.equal(res2.statusCode, 409);
  assert.equal(res2.body.code, 'NUMBER_PROVIDER_NOT_SUPPORTED');
  assert.match(res2.body.message, /n'est pas fourni par Twilio/);
  const res3 = resMock();
  await c.list({ query: { companyId: 'pas-un-id' } }, res3);
  assert.equal(res3.statusCode, 400);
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

test('twilioOpsFrom : token lu par le compte principal ; rotation faite AU NOM du sous-compte (secondaire puis promotion)', async () => {
  const seen = [];
  const main = { api: { v2010: { accounts: (sid) => ({ fetch: async () => { seen.push(['fetch', sid]); return { sid, authToken: 'tok' }; } }) } } };
  const clientFor = (sid, token) => {
    seen.push(['clientFor', sid, token]);
    return { accounts: { v1: {
      secondaryAuthToken: () => ({ create: async () => { seen.push(['secondary']); } }),
      authTokenPromotion: () => ({ update: async () => { seen.push(['promote']); } }),
    } } };
  };
  const ops = S.twilioOpsFrom(main, 'ACmain', { clientFor });
  assert.equal(await ops.fetchAuthToken('ACsub'), 'tok');
  await ops.rotateAuthToken('ACsub', 'tok');
  assert.deepEqual(seen, [['fetch', 'ACsub'], ['clientFor', 'ACsub', 'tok'], ['secondary'], ['promote']]);
});

test('minutes décomptées : 1 minute entamée = 1 minute', () => {
  assert.deepEqual([0, 1, 59, 60, 61, 120, 121].map(S.billedMinutes), [0, 1, 1, 1, 2, 2, 3]);
});

// ---------- journal de l'application (maquette validée le 07/12/2026) ----------
const jcall = (sid, o) => ({ sid, from: '+33188000001', to: '+33763123412', direction: 'outbound-api', status: 'completed', ...o });

test('journal : appels de la période, décompte de chacun, correspondant masqué, numéro de l\'application en clair, pages suivantes', async () => {
  const env = setup({ minutes: 100 });
  const out = await createDojoo(env);
  env.twilio.subCalls.push(
    jcall('CAold', { duration: '120', startTime: '2026-12-05T09:30:00Z', endTime: '2026-12-05T09:32:00Z' }),
    jcall('CAok', { duration: '214', startTime: '2026-12-05T10:01:00Z', endTime: '2026-12-05T10:04:34Z' }),
    jcall('CAbusy', { status: 'busy', duration: '0', startTime: '2026-12-05T10:05:00Z', endTime: '2026-12-05T10:05:05Z' }),
  );
  env.setNow(at('2026-12-05T10:07:00Z'));
  await env.service.syncApps(); // CAok décompté
  // CAin terminé après ce passage : décompté au passage suivant.
  env.twilio.subCalls.push(jcall('CAin', { direction: 'inbound', from: '+33669001177', to: '+33188000001', duration: '123', startTime: '2026-12-05T10:06:00Z', endTime: '2026-12-05T10:08:03Z' }));
  env.setNow(at('2026-12-05T10:09:00Z'));
  const range = { from: '2026-12-05T00:00:00Z', to: '2026-12-05T23:59:59Z' };
  const p1 = await env.service.journal(C1, out.app.id, range);
  assert.deepEqual(p1.calls.map((c) => [c.sid, c.direction, c.status, c.billing, c.minutes]), [
    ['CAin', 'inbound', 'completed', 'pending', 3],
    ['CAbusy', 'outbound', 'busy', 'none', 0],
  ]);
  assert.equal(p1.calls[0].from, '+33669••••77');
  assert.equal(p1.calls[0].to, '+33188000001');
  assert.equal(p1.calls[1].to, '+33763••••12');
  assert.ok(p1.cursor && p1.cursor.startsWith(`https://api.twilio.com/2010-04-01/Accounts/${SUB}/Calls.json?`));
  assert.deepEqual(p1.usage, { month: '2026-12', minutes: 4, calls: 1 });
  assert.equal(p1.balanceMinutes, 96);
  assert.deepEqual(p1.events.map((e) => [e.type, e.phoneNumber]), [['created', '+33188000001']]);
  const p2 = await env.service.journal(C1, out.app.id, { ...range, cursor: p1.cursor });
  assert.deepEqual(p2.calls.map((c) => [c.sid, c.billing, c.minutes]), [['CAok', 'debited', 4], ['CAold', 'not_billed', 0]]);
  assert.equal(p2.cursor, null);
  assert.deepEqual(p2.events, []);
  // Filtres
  const missed = await env.service.journal(C1, out.app.id, { ...range, filter: 'missed' });
  assert.deepEqual(missed.calls.map((c) => c.sid), ['CAbusy']);
  const done = await env.service.journal(C1, out.app.id, { ...range, filter: 'completed' });
  assert.ok(done.calls.every((c) => c.status === 'completed'));
  assert.equal(env.twilio.calls.filter((c) => c.op === 'pageCalls').at(-1).status, 'completed');
});

test('journal : page suivante d\'un autre compte ou d\'une autre adresse refusée ; période invalide ou trop longue refusée', async () => {
  const env = setup();
  const out = await createDojoo(env);
  for (const cursor of ['https://evil.example/x', `https://api.twilio.com/2010-04-01/Accounts/${MAIN}/Calls.json?Page=1`, `https://api.twilio.com/2010-04-01/Accounts/${SUB}/Recordings.json?Page=1`]) {
    await assert.rejects(env.service.journal(C1, out.app.id, { cursor }), (e) => e.code === 'APP_JOURNAL_CURSOR' && e.status === 400);
  }
  await assert.rejects(env.service.journal(C1, out.app.id, { from: '2026-12-06T00:00:00Z', to: '2026-12-05T00:00:00Z' }), (e) => e.code === 'APP_JOURNAL_RANGE');
  await assert.rejects(env.service.journal(C1, out.app.id, { from: '2026-08-01T00:00:00Z', to: '2026-12-05T00:00:00Z' }), (e) => e.code === 'APP_JOURNAL_RANGE');
  await assert.rejects(env.service.journal(C2, out.app.id, {}), (e) => e.code === 'APP_NOT_FOUND');
});

test('journal : événements (nouveau token, pause et reprise manuelles, pause et reprise du solde, alerte, numéro ajouté et retiré)', async () => {
  const env = setup({ minutes: 40 });
  const out = await createDojoo(env);
  const step = (iso) => env.setNow(at(iso));
  step('2026-12-05T10:01:00Z'); await env.service.rotateSecret(C1, out.app.id);
  step('2026-12-05T10:02:00Z'); await env.service.addNumber(C1, out.app.id, String(env.L2));
  step('2026-12-05T10:03:00Z'); await env.service.suspend(C1, out.app.id);
  step('2026-12-05T10:04:00Z'); await env.service.resume(C1, out.app.id);
  env.twilio.subCalls.push(call('CA1', 15 * 60, '2026-12-05T10:04:30Z'));
  step('2026-12-05T10:05:00Z'); await env.service.syncApps(); // 40 → 25 : alerte
  env.twilio.subCalls.push(call('CA2', 30 * 60, '2026-12-05T10:05:30Z'));
  step('2026-12-05T10:06:00Z'); await env.service.syncApps(); // solde à 0, dette 5 : pause
  env.twilio.subNumbers.push({ sid: 'PNintrus', phoneNumber: '+33100000009' });
  env.wallet.minutes = 50;
  step('2026-12-05T10:07:00Z'); await env.service.syncApps(); // dette payée, reprise, numéro intrus retiré
  const j = await env.service.journal(C1, out.app.id, { from: '2026-12-05T00:00:00Z', to: '2026-12-05T23:00:00Z' });
  assert.deepEqual(j.events.map((e) => e.type).reverse(), ['created', 'token', 'number_added', 'paused_manual', 'resumed_manual', 'low_balance', 'paused_balance', 'resumed_balance', 'number_removed']);
  const ev = Object.fromEntries(j.events.map((e) => [e.type, e]));
  assert.equal(ev.low_balance.minutes, 25);
  assert.equal(ev.paused_balance.minutes, 5);
  assert.equal(ev.number_added.phoneNumber, '+33188000004');
  assert.equal(ev.number_removed.phoneNumber, '+33100000009');
  assert.ok(!JSON.stringify(j).includes(TOKEN));
});

test('journal : application d\'avant le journal → création reconstituée ; au plus 200 événements gardés', async () => {
  const env = setup();
  const out = await createDojoo(env);
  const row = env.ConnectedApp.rows[0];
  row.events = [];
  assert.deepEqual((await env.service.journal(C1, out.app.id, {})).events.map((e) => e.type), ['created']);
  for (let i = 0; i < 210; i += 1) { env.setNow(new Date(Date.UTC(2026, 11, 5, 11, 0, i))); await env.service.suspend(C1, out.app.id); await env.service.resume(C1, out.app.id); }
  assert.equal(row.events.length, S.MAX_EVENTS);
});

test('export CSV : toute la période, numéros complets, heure locale, cellules protégées', async () => {
  const env = setup();
  const out = await createDojoo(env);
  env.ConnectedApp.rows[0].name = 'Dojoo, l\'app';
  for (let i = 0; i < 5; i += 1) env.twilio.subCalls.push(jcall(`CA${i}`, { duration: '61', startTime: `2026-12-05T12:0${i}:00Z`, endTime: `2026-12-05T12:0${i}:59Z` }));
  env.twilio.subCalls.push(jcall('CAx', { to: '=HYPERLINK("x")', status: 'failed', duration: '0', startTime: '2026-12-05T13:00:00Z' }));
  env.setNow(at('2026-12-05T14:00:00Z'));
  const r = await env.service.journalExport(C1, out.app.id, { from: '2026-12-05T00:00:00Z', to: '2026-12-05T23:00:00Z', tz: 'Europe/Paris' });
  assert.equal(r.count, 6);
  assert.equal(r.filename, 'journal-Dojoo-l-app.csv');
  const lines = r.csv.replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(lines[0], 'Date et heure;Sens;De;Vers;État;Durée (s);Minutes décomptées;Décompte');
  assert.equal(lines.length, 7);
  assert.match(lines[1], /^05\/12\/2026 14:00:00;Sortant;"\+33188000001";"'=HYPERLINK\(""x""\)";Échec;0;0;$/);
  assert.match(lines[2], /;"\+33763123412";Abouti;61;2;En cours de décompte$/);
  assert.ok(!r.csv.includes('••••'));
  const bad = await env.service.journalExport(C1, out.app.id, { tz: 'Pas/UnFuseau' });
  assert.ok(bad.csv.length > 0);
});

test('contrôleur : journal et export réservés au titulaire ; export en text/csv sans cache', async () => {
  let called = 0;
  const service = new Proxy({}, { get: () => async () => { called += 1; return {}; } });
  const member = createConnectedAppsController({ guard: guardAs({ userId: 'u2', companyId: C1, role: 'member', isOwner: false }), service });
  for (const fn of ['journal', 'journalExport']) {
    const res = resMock();
    await member[fn]({ params: { id: 'x' }, query: { companyId: C1 } }, res);
    assert.equal(res.statusCode, 403, fn);
  }
  assert.equal(called, 0);
  const env = setup();
  const out = await createDojoo(env);
  const c = createConnectedAppsController({ guard: guardAs({ userId: 'u1', companyId: C1, role: 'owner', isOwner: true }), service: env.service });
  const res = resMock();
  await c.journal({ params: { id: out.app.id }, query: { companyId: C1 } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(Object.keys(res.body.data).sort(), ['balanceMinutes', 'calls', 'cursor', 'events', 'usage']);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  const resC = resMock();
  resC.send = (b) => { resC.body = b; return resC; };
  await c.journalExport({ params: { id: out.app.id }, query: { companyId: C1 } }, resC);
  assert.equal(resC.statusCode, 200);
  assert.equal(resC.headers['Content-Type'], 'text/csv; charset=utf-8');
  assert.match(resC.headers['Content-Disposition'], /^attachment; filename="journal-Dojoo\.csv"$/);
  assert.equal(resC.headers['Cache-Control'], 'no-store');
  const resBad = resMock();
  await c.journal({ params: { id: out.app.id }, query: { companyId: C1, cursor: 'https://evil.example' } }, resBad);
  assert.equal(resBad.statusCode, 400);
});

// ---------- e-mails aux couleurs HARX (maquette validée le 07/12/2026) ----------
test('e-mails : HTML aux couleurs HARX (logo, étiquette, bouton vers le portail, entreprise), texte brut inchangé, jamais sous 14 px', () => {
  const env = { FRONTEND_BASE_URL: 'https://harx.ai/' };
  const low = S.appEmail('low_balance', { name: 'Dojoo', available: 26 });
  assert.equal(low.subject, "HARX – plus que 26 minutes pour l'application Dojoo");
  assert.ok(!low.text.includes('**'), 'pas de balises dans le texte brut');
  const html = S.emailHtml(low, { company: 'DIGITAL <ASSURANCE>', env });
  assert.match(html, /<img src="https:\/\/harx\.ai\/logo_harx\.png"/);
  assert.match(html, />Solde bas</);
  assert.match(html, /<b>26 minutes<\/b>/);
  assert.match(html, /href="https:\/\/harx\.ai\/cloud\/receptionist\/facturation"[^>]*>Recharger mon solde</);
  assert.match(html, /<b>DIGITAL &lt;ASSURANCE&gt;<\/b>/, 'nom échappé');
  for (const px of html.matchAll(/font-size:(\d+)px/g)) assert.ok(Number(px[1]) >= 14, `texte à ${px[1]} px`);
  const removed = S.emailHtml(S.appEmail('number_removed', { name: 'Dojoo', phoneNumber: '+33999000000' }), { env });
  assert.match(removed, /href="https:\/\/harx\.ai\/cloud\/receptionist\/applications"/);
  assert.match(removed, /titulaire du compte HARX de votre entreprise/);
  const paused = S.appEmail('paused', { name: 'Dojoo', owed: 0 });
  assert.ok(!S.emailHtml(paused, { env: {} }).includes('<a href'), 'sans adresse du portail : pas de bouton');
  assert.ok(!S.emailHtml(paused, { env }).includes('fff1f2;font-size:15px'), 'sans dette : pas d’encadré');
  assert.equal(S.emailCtaUrl('billing', { FRONTEND_BASE_URL: 'javascript:alert(1)' }), null);
  assert.match(S.emailHtml('Bonjour,\n\nTexte'), /<p style="margin:0 0 14px;font-size:16px;">Texte<\/p>/, 'ancien appel conservé');
});


// ---------- facturation postpayée (maquette maquette-postpaid validée le 07/12/2026) ----------
const DOJOO_CLIENT = { name: 'DOJOO SAS', email: 'Compta@Dojoo.example', country: 'fr', vatNumber: 'FR12 345678901' };
const postpaid = (extra = {}) => ({ mode: 'postpaid', customer: DOJOO_CLIENT, monthlyCapCents: 30000, atCap: 'pause', ...extra });

test('postpayé : réglages validés, client Stripe enregistré, calcul « coût × 1,3 », événement au journal', async () => {
  const env = setup();
  const out = await createDojoo(env);
  await assert.rejects(env.service.setBilling(C1, out.app.id, { mode: 'postpaid', customer: { ...DOJOO_CLIENT, email: 'x' }, monthlyCapCents: 100 }), (e) => e.code === 'APP_BILLING_INVALID' && e.status === 400);
  await assert.rejects(env.service.setBilling(C1, out.app.id, { mode: 'autre' }), (e) => e.code === 'APP_BILLING_INVALID');
  const r = await env.service.setBilling(C1, out.app.id, postpaid());
  assert.equal(r.app.billing.mode, 'postpaid');
  assert.deepEqual(r.app.billing.customer, { name: 'DOJOO SAS', email: 'compta@dojoo.example', country: 'FR', vatNumber: 'FR12345678901' });
  assert.ok(!('pricePer30Cents' in r.app.billing) && !('unitPriceCents' in r.app.billing), 'plus de tarif à la tranche de 30 min');
  assert.equal(env.ConnectedApp.rows[0].billing.pricing, 'cost_x1.3');
  assert.ok(!('stripeCustomerId' in r.app.billing) && !('seenSids' in r.app.billing), 'aucun identifiant interne dans la vue');
  assert.equal(env.billing.ops[0].op, 'upsertCustomer');
  assert.equal(env.ConnectedApp.rows[0].billing.stripeCustomerId, 'cus_test1');
  assert.ok(env.ConnectedApp.rows[0].events.some((e) => e.type === 'billing_postpaid'));
  // Stripe en échec : réglage refusé, rien d'enregistré de faux.
  env.billing.failOn = 'upsertCustomer';
  await assert.rejects(env.service.setBilling(C1, out.app.id, postpaid({ monthlyCapCents: 1 })), (e) => e.code === 'APP_BILLING_STRIPE' && e.status === 502);
  assert.equal(env.ConnectedApp.rows[0].billing.monthlyCapCents, 30000);
});

test('postpayé : appels comptés par mois sans toucher au solde ; application en pause pour le solde reprise ; idempotent', async () => {
  const env = setup({ minutes: 0 });
  const out = await createDojoo(env);
  await env.service.syncApps(); // solde nul : pause « balance »
  assert.equal(env.ConnectedApp.rows[0].suspendedReason, 'balance');
  await env.service.setBilling(C1, out.app.id, postpaid());
  env.twilio.subCalls.push(call('CA1', 25, '2026-12-05T10:05:00Z', '-0.04040'), call('CA2', 61, '2026-12-05T10:06:00Z', '-0.08080'));
  env.setNow(at('2026-12-05T10:07:00Z'));
  const r = await env.service.syncApps();
  await env.service.syncApps(); // relecture avec recouvrement : rien compté deux fois
  const row = env.ConnectedApp.rows[0];
  assert.equal(r.resumed, 1);
  assert.deepEqual([row.status, row.suspendedReason], ['active', null]);
  assert.equal(env.wallet.debits.length, 0, 'le solde de l’entreprise n’est pas touché');
  assert.deepEqual(P.periodOf(row, '2026-12'), { month: '2026-12', minutes: 3, calls: 2, costMicroUsd: 121200 });
  const view = (await env.service.list(C1)).apps[0];
  // 0,1212 $ × 1,3 / 1,3 = 12 centimes ; 4 c la minute en moyenne.
  assert.deepEqual([view.billing.current.minutes, view.billing.current.amountCents, view.billing.current.avgMinuteCents, view.billing.current.pendingCalls], [3, 12, 4, 0]);
  assert.equal(view.billing.nextInvoiceAt, '2027-01-01T00:00:00.000Z');
});

test('postpayé : alerte à 80 % (titulaire et client, une fois), pause au plafond, reprise le mois suivant ; « prévenir seulement »', async () => {
  const env = setup();
  const out = await createDojoo(env);
  await env.service.setBilling(C1, out.app.id, postpaid({ monthlyCapCents: 1000 })); // plafond 10 €
  env.twilio.subCalls.push(call('CA1', 48 * 60, '2026-12-05T10:05:00Z', '-8.00')); // 8 $ × 1,3 / 1,3 = 8 € = 80 %
  env.setNow(at('2026-12-05T10:06:00Z'));
  await env.service.syncApps();
  assert.equal(env.mails.length, 2);
  assert.deepEqual(env.mails.map((m) => m.to), ['titulaire@example.test', 'compta@dojoo.example']);
  assert.match(env.mails[0].subject, /80 % du plafond mensuel/);
  assert.match(env.mails[1].html, /contact de facturation de <b>DOJOO SAS<\/b>/);
  assert.ok(!env.mails[1].html.includes('<a href'), 'pas de bouton vers le portail pour le client');
  env.twilio.subCalls.push(call('CA2', 12 * 60, '2026-12-05T10:20:00Z', '-2.00')); // 10 € : plafond
  env.setNow(at('2026-12-05T10:21:00Z'));
  const r = await env.service.syncApps();
  let row = env.ConnectedApp.rows[0];
  assert.equal(r.suspended, 1);
  assert.deepEqual([row.status, row.suspendedReason], ['suspended', 'cap']);
  assert.equal(env.mails.length, 3);
  assert.match(env.mails[2].subject, /a atteint son plafond mensuel/);
  await assert.rejects(env.service.resume(C1, out.app.id), (e) => e.code === 'APP_CAP_REACHED');
  assert.ok(row.events.some((e) => e.type === 'paused_cap'));
  // Mois suivant : reprise automatique.
  env.setNow(at('2027-01-01T00:01:00Z'));
  await env.service.syncApps();
  row = env.ConnectedApp.rows[0];
  assert.deepEqual([row.status, row.suspendedReason], ['active', null]);
  assert.ok(row.events.some((e) => e.type === 'resumed_billing'));
  // « Prévenir seulement » : jamais de pause au plafond.
  await env.service.setBilling(C1, out.app.id, postpaid({ monthlyCapCents: 100, atCap: 'notify' }));
  env.twilio.subCalls.push(call('CA3', 30 * 60, '2027-01-01T00:30:00Z', '-1.00'));
  env.setNow(at('2027-01-01T00:31:00Z'));
  await env.service.syncApps();
  assert.equal(env.ConnectedApp.rows[0].status, 'active');
});

test('postpayé : facture du mois émise le 1er à partir de 2 h (coût × 1,3 au taux BCE du jour), une seule fois, reprise après un échec', async () => {
  const env = setup();
  const out = await createDojoo(env);
  await env.service.setBilling(C1, out.app.id, postpaid());
  env.twilio.subCalls.push(call('CA1', 30 * 60, '2026-12-31T23:59:00Z', '-5.00'));
  env.setNow(at('2027-01-01T00:30:00Z'));
  await env.service.syncApps();
  assert.ok(!env.billing.ops.some((o) => o.op === 'createInvoice'), 'pas avant 02:00');
  assert.deepEqual(P.periodOf(env.ConnectedApp.rows[0], '2026-12').minutes, 30, 'appel compté au mois de sa fin');
  env.billing.failOn = 'addLine';
  env.fx.rate = { usdPerEur: 1.0865, date: '2026-12-31' }; // taux du jour de la facture
  env.setNow(at('2027-01-01T02:01:00Z'));
  await env.service.syncApps();
  assert.equal(env.ConnectedApp.rows[0].billing.invoices[0].lineAdded, false);
  env.setNow(at('2027-01-01T02:02:00Z'));
  const r = await env.service.syncApps();
  await env.service.syncApps();
  assert.equal(r.invoices, 1);
  const ops = env.billing.ops.map((o) => o.op).filter((o) => o !== 'upsertCustomer' && o !== 'fetchInvoice');
  assert.deepEqual(ops, ['createInvoice', 'addLine', 'addLine', 'finalizeAndSend']);
  const line = env.billing.ops.find((o) => o.op === 'addLine');
  // 5 $ × 1,3 / 1,0865 = 5,98 €.
  assert.deepEqual([line.minutes, line.amountCents, line.month, line.currency], [30, 598, '2026-12', 'EUR']);
  const inv = env.ConnectedApp.rows[0].billing.invoices[0];
  assert.deepEqual([inv.month, inv.status, inv.totalCents, inv.number], ['2026-12', 'open', 598, 'F-in_1']);
  assert.deepEqual([inv.costMicroUsd, inv.fxRate, inv.fxDate, inv.amountCents], [5000000, 1.0865, '2026-12-31', 598]);
  const view = (await env.service.list(C1)).apps[0].billing.invoices[0];
  assert.deepEqual([view.month, view.status, view.hostedUrl, view.minutes], ['2026-12', 'open', 'https://pay.example/in_1', 30]);
  assert.ok(env.ConnectedApp.rows[0].events.some((e) => e.type === 'invoice_sent'));
});

test('postpayé : facture impayée 15 jours après l’échéance → pause (e-mail) ; payée → reprise', async () => {
  const env = setup();
  const out = await createDojoo(env);
  await env.service.setBilling(C1, out.app.id, postpaid());
  env.twilio.subCalls.push(call('CA1', 60, '2026-12-10T10:00:00Z', '-0.04040'));
  env.setNow(at('2026-12-10T10:01:00Z'));
  await env.service.syncApps();
  env.setNow(at('2027-01-01T03:00:00Z'));
  await env.service.syncApps(); // facture émise, échéance 31/01/2027
  env.setNow(at('2027-02-14T23:59:00Z'));
  await env.service.syncApps();
  assert.equal(env.ConnectedApp.rows[0].status, 'active', 'pas avant échéance + 15 jours');
  env.setNow(at('2027-02-15T00:01:00Z'));
  await env.service.syncApps();
  let row = env.ConnectedApp.rows[0];
  assert.deepEqual([row.status, row.suspendedReason], ['suspended', 'unpaid']);
  assert.match(env.mails.at(-1).subject, /facture impayée/);
  await assert.rejects(env.service.resume(C1, out.app.id), (e) => e.code === 'APP_UNPAID');
  env.billing.invoices.get('in_1').status = 'paid';
  env.setNow(at('2027-02-15T01:10:00Z')); // relue au plus toutes les heures
  await env.service.syncApps();
  row = env.ConnectedApp.rows[0];
  assert.deepEqual([row.status, row.suspendedReason], ['active', null]);
});

test('postpayé : route PUT /:id/billing réservée au titulaire', async () => {
  const env = setup();
  const out = await createDojoo(env);
  const res = resMock();
  const member = createConnectedAppsController({ guard: guardAs({ userId: 'u2', companyId: C1, role: 'member', isOwner: false }), service: env.service });
  await member.setBilling({ params: { id: out.app.id }, body: { companyId: C1, billing: postpaid() }, query: {} }, res);
  assert.equal(res.statusCode, 403);
  const ok = resMock();
  const owner = createConnectedAppsController({ guard: guardAs({ userId: 'u1', companyId: C1, role: 'owner', isOwner: true }), service: env.service });
  await owner.setBilling({ params: { id: out.app.id }, body: { companyId: C1, billing: postpaid() }, query: {} }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.app.billing.mode, 'postpaid');
});

test('postpayé : appels Stripe (facture « send_invoice » à 30 jours, prix TTC sans taxe ajoutée, clés d’idempotence, montant en euros)', async () => {
  const calls = [];
  const stripe = {
    customers: {
      create: async (f) => { calls.push(['customers.create', f]); return { id: 'cus_1' }; },
      update: async (id, f) => { calls.push(['customers.update', id, f]); return { id }; },
      listTaxIds: async () => ({ data: [] }),
      createTaxId: async (id, f) => { calls.push(['createTaxId', id, f]); return {}; },
    },
    invoices: {
      create: async (f, o) => { calls.push(['invoices.create', f, o]); return { id: 'in_1', status: 'draft' }; },
      retrieve: async (id) => ({ id, status: 'draft' }),
      finalizeInvoice: async (id) => { calls.push(['finalize', id]); return { id, status: 'open' }; },
      sendInvoice: async (id) => { calls.push(['send', id]); return { id, status: 'open', total: 500, currency: 'eur', number: 'F-1', due_date: 1801440000 }; },
    },
    invoiceItems: { create: async (f, o) => { calls.push(['invoiceItems.create', f, o]); return {}; } },
  };
  const ops = P.stripeBillingOps(() => stripe);
  assert.equal(await ops.upsertCustomer({ customerId: null, customer: { name: 'DOJOO SAS', email: 'c@d.example', country: 'FR', vatNumber: 'FR12345678901' }, appId: 'a1', companyId: C1 }), 'cus_1');
  assert.deepEqual(calls.find((c) => c[0] === 'createTaxId')[2], { type: 'eu_vat', value: 'FR12345678901' });
  const inv = await ops.createInvoice({ customerId: 'cus_1', month: '2026-12', appId: 'a1', companyId: C1, appName: 'DOJOO', currency: 'EUR', daysUntilDue: 30 });
  assert.equal(inv.id, 'in_1');
  const creates = calls.filter((c) => c[0] === 'invoices.create');
  assert.equal(creates.length, 1, 'une seule création de facture');
  const [, f, o] = creates[0];
  assert.deepEqual([f.collection_method, f.days_until_due, f.currency, f.automatic_tax.enabled], ['send_invoice', 30, 'eur', false], 'prix TTC : aucune taxe ajoutée');
  assert.equal(f.description, 'Appels DOJOO — décembre 2026');
  assert.equal(o.idempotencyKey, 'harx-app-invoice-a1-2026-12');
  await ops.addLine({ customerId: 'cus_1', invoiceId: 'in_1', month: '2026-12', appId: 'a1', appName: 'DOJOO', minutes: 186, amountCents: 899, currency: 'EUR' });
  const item = calls.find((c) => c[0] === 'invoiceItems.create');
  assert.deepEqual([item[1].amount, item[1].currency, item[1].invoice, item[2].idempotencyKey], [899, 'eur', 'in_1', 'harx-app-invoice-line-a1-2026-12-v2']);
  assert.equal(item[1].description, 'Appels DOJOO — décembre 2026 (186 min)');
  assert.ok(!('quantity' in item[1]) && !('unit_amount_decimal' in item[1]), 'ni prix unitaire ni coefficient sur la facture');
  const sent = await ops.finalizeAndSend('in_1');
  assert.deepEqual(calls.slice(-2).map((c) => c[0]), ['finalize', 'send']);
  assert.equal(P.invoiceFields(sent).totalCents, 500);
  assert.equal(P.eurCents(7514400, 1.0865), 899, 'coût Twilio de décembre (7,5144 $) × 1,3 au taux 1,0865 = 8,99 €');
  assert.equal(P.eurCents(1000, null), null, 'sans taux, pas de montant');
});

test('postpayé : appel sans prix Twilio attendu (mois non facturé tant qu’il manque), compté dès que le prix arrive ; 24 h → coût moyen', async () => {
  const env = setup();
  const out = await createDojoo(env);
  await env.service.setBilling(C1, out.app.id, postpaid());
  env.twilio.subCalls.push(call('CA1', 120, '2026-12-31T23:00:00Z', '-0.08080'), call('CA2', 60, '2026-12-31T23:50:00Z'));
  env.setNow(at('2026-12-31T23:55:00Z'));
  await env.service.syncApps();
  let row = env.ConnectedApp.rows[0];
  assert.deepEqual(P.periodOf(row, '2026-12'), { month: '2026-12', minutes: 2, calls: 1, costMicroUsd: 80800 });
  assert.equal(row.billing.unpricedCount, 1);
  let view = (await env.service.list(C1)).apps[0].billing.current;
  assert.equal(view.pendingCalls, 1);
  // Le 1er à 3 h : le mois attend encore le prix de CA2.
  env.setNow(at('2027-01-01T03:00:00Z'));
  await env.service.syncApps();
  assert.ok(!env.billing.ops.some((o) => o.op === 'createInvoice'), 'facture retenue tant qu’un appel du mois n’a pas de prix');
  // Le prix arrive : compté une seule fois, facture émise.
  env.twilio.subCalls[1].price = '-0.04040';
  env.setNow(at('2027-01-01T03:05:00Z'));
  await env.service.syncApps();
  await env.service.syncApps();
  row = env.ConnectedApp.rows[0];
  assert.deepEqual(P.periodOf(row, '2026-12'), { month: '2026-12', minutes: 3, calls: 2, costMicroUsd: 121200 });
  assert.equal(row.billing.unpricedCount, 0);
  assert.equal(env.billing.ops.filter((o) => o.op === 'createInvoice').length, 1);
  assert.equal(env.billing.ops.find((o) => o.op === 'addLine').amountCents, 12);

  // Toujours sans prix après 24 h : compté au coût moyen de la minute du mois.
  env.twilio.subCalls.push(call('CA3', 120, '2027-01-02T10:00:00Z', '-0.40000'), call('CA4', 60, '2027-01-02T10:10:00Z'));
  env.setNow(at('2027-01-02T10:15:00Z'));
  await env.service.syncApps();
  assert.equal(P.periodOf(env.ConnectedApp.rows[0], '2027-01').calls, 1);
  env.setNow(at('2027-01-03T10:11:00Z'));
  await env.service.syncApps();
  row = env.ConnectedApp.rows[0];
  assert.deepEqual(P.periodOf(row, '2027-01'), { month: '2027-01', minutes: 3, calls: 2, costMicroUsd: 600000 });
  assert.equal(row.billing.unpricedCount, 0);
});

test('postpayé : mois non facturés recomptés au coût × 1,3 (ancien calcul), sans compter deux fois l’usage', async () => {
  const env = setup();
  const out = await createDojoo(env);
  await env.service.setBilling(C1, out.app.id, postpaid());
  const row = env.ConnectedApp.rows[0];
  // État laissé par l'ancien calcul (tranche de 30 min) : 3 minutes comptées sans coût.
  Object.assign(row.billing, { pricing: null, periods: [{ month: '2026-12', minutes: 3, calls: 2 }], seenSids: ['CA1', 'CA2'] });
  row.usage = { month: '2026-12', minutes: 3, calls: 2 };
  row.usageCursor = at('2026-12-05T10:06:00Z');
  env.twilio.subCalls.push(call('CA1', 25, '2026-12-05T10:05:00Z', '-0.04040'), call('CA2', 61, '2026-12-05T10:06:00Z', '-0.08080'));
  env.setNow(at('2026-12-05T10:07:00Z'));
  await env.service.syncApps();
  await env.service.syncApps();
  assert.equal(row.billing.pricing, 'cost_x1.3');
  assert.deepEqual(P.periodOf(row, '2026-12'), { month: '2026-12', minutes: 3, calls: 2, costMicroUsd: 121200 });
  assert.deepEqual([row.usage.minutes, row.usage.calls], [3, 2], 'usage général inchangé');
  assert.deepEqual([...row.billing.repriceSids], []);
});

test('postpayé : taux BCE indisponible → estimation au dernier taux connu, facture reportée ; jamais de coût Twilio, de coefficient ni de taux dans la vue', async () => {
  const env = setup();
  const out = await createDojoo(env);
  await env.service.setBilling(C1, out.app.id, postpaid());
  env.twilio.subCalls.push(call('CA1', 60, '2026-12-10T10:00:00Z', '-0.04040'));
  env.setNow(at('2026-12-10T10:01:00Z'));
  await env.service.syncApps();
  env.fx.fail = true;
  env.setNow(at('2027-01-01T03:00:00Z'));
  await env.service.syncApps();
  assert.ok(!env.billing.ops.some((o) => o.op === 'createInvoice'), 'pas de facture sans le taux du jour');
  assert.equal(env.ConnectedApp.rows[0].billing.fx.usdPerEur, 1.3, 'dernier taux connu gardé');
  env.fx.fail = false;
  env.fx.rate = { usdPerEur: 1.0865, date: '2026-12-31' };
  env.setNow(at('2027-01-01T04:00:00Z'));
  await env.service.syncApps();
  assert.equal(env.billing.ops.filter((o) => o.op === 'createInvoice').length, 1);
  const view = (await env.service.list(C1)).apps[0].billing;
  const text = JSON.stringify(view);
  for (const banned of ['twilio', 'Twilio', 'usdPerEur', 'fxRate', 'costMicro', 'USD', '1.3', 'markup', 'pricing']) assert.ok(!text.includes(banned), `« ${banned} » absent de la vue`);
});
