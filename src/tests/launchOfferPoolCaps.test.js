// Run: JWT_SECRET=t TELNYX_API_KEY=x node --test src/tests/launchOfferPoolCaps.test.js
// Opération « 1 mois offert » — décision du fondateur du 03/12/2026 sur les plafonds des réserves : « Réglables dans l'admin ».
// Les valeurs de LAUNCH_POOLS restent les valeurs PAR DÉFAUT ; l'admin les règle (PUT /admin/pools/:pool), la valeur est gardée en
// base et jamais réécrite au démarrage ; refus sous le nombre déjà utilisé (409) ; null = sans plafond ; changement journalisé.
// Le store MongoDB est testé avec des modèles factices au même contrat que mongoose (aucune base).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';

process.env.JWT_SECRET = process.env.JWT_SECRET || 't';
process.env.TELNYX_API_KEY = process.env.TELNYX_API_KEY || 'dummy';
process.env.TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || 'ACtest';
process.env.TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || 'x';

const cfg = await import('../services/launchOffer/config.js');
const { createLaunchOfferService, LaunchError } = await import('../services/launchOffer/service.js');
const { createMongoStore } = await import('../services/launchOffer/store.js');
const { createLaunchOfferRoutes } = await import('../routes/launchOffer.js');
const { createMemoryStore } = await import('./launchOfferMemoryStore.js');

// ---- Modèle mongoose factice (filtres : égalité, null = absent, $lt, $lte, $gt ; mises à jour : $set, $setOnInsert, $inc) -------
function fieldMatches(v, cond) {
  if (cond === null) return v == null;
  if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
    return Object.entries(cond).every(([op, x]) => {
      if (op === '$lt') return v != null && v < x;
      if (op === '$lte') return v != null && v <= x;
      if (op === '$gt') return v != null && v > x;
      throw new Error(`opérateur non géré : ${op}`);
    });
  }
  return v === cond;
}
const matches = (doc, filter) => Object.entries(filter).every(([k, c]) => fieldMatches(doc[k], c));
function applyUpdate(doc, update, inserting) {
  for (const [op, fields] of Object.entries(update)) {
    if (op === '$set') Object.assign(doc, fields);
    else if (op === '$setOnInsert') { if (inserting) Object.assign(doc, fields); }
    else if (op === '$inc') for (const [k, n] of Object.entries(fields)) doc[k] = (doc[k] || 0) + n;
    else throw new Error(`mise à jour non gérée : ${op}`);
  }
}
function fakeModel() {
  const docs = [];
  const copy = (d) => (d ? JSON.parse(JSON.stringify(d)) : null);
  const q = (v) => ({ lean: async () => v, then: (a, b) => Promise.resolve(v).then(a, b) });
  return {
    docs,
    findById: (id) => q(copy(docs.find((d) => d._id === id))),
    find: (filter = {}) => q(docs.filter((d) => matches(d, filter)).map(copy)),
    findOne: (filter = {}) => q(copy(docs.find((d) => matches(d, filter)))),
    async findOneAndUpdate(filter, update) {
      const d = docs.find((x) => matches(x, filter));
      if (!d) return null;
      const before = copy(d);
      applyUpdate(d, update, false);
      return before;
    },
    async updateOne(filter, update, opts = {}) {
      let d = docs.find((x) => matches(x, filter));
      if (!d && opts.upsert) {
        d = Object.fromEntries(Object.entries(filter).filter(([, v]) => v === null || typeof v !== 'object'));
        if ('_id' in filter) d._id = filter._id;
        applyUpdate(d, update, true);
        docs.push(d);
        return { modifiedCount: 0, upsertedCount: 1 };
      }
      if (!d) return { modifiedCount: 0 };
      applyUpdate(d, update, false);
      return { modifiedCount: 1 };
    },
  };
}
const fakeModels = () => ({
  LaunchCode: fakeModel(), LaunchPool: fakeModel(), LaunchRedemption: fakeModel(), ReferralCredit: fakeModel(),
  LaunchSavedCode: fakeModel(), LaunchNumberReserve: fakeModel(),
});
const poolDoc = (M, id) => M.LaunchPool.docs.find((d) => d._id === id);

// ---- Store MongoDB -------------------------------------------------------------------------------------------------------------
test('store Mongo : la graine crée les réserves avec les plafonds par défaut (FR FB 25, FR parrainage 35, US 20, UK 15, CA 5)', async () => {
  const M = fakeModels();
  const store = await createMongoStore({ models: M });
  await store.ensureSeed();
  const caps = Object.fromEntries((await store.listPools()).map((p) => [p.pool, p.cap]));
  assert.deepEqual(caps, { fr_facebook: 25, fr_referral: 35, US: 20, GB: 15, CA: 5 });
});

test('store Mongo : un redémarrage (nouvelle graine) ne réécrase PAS un plafond réglé dans l\'admin, ni un « sans plafond »', async () => {
  const M = fakeModels();
  const store = await createMongoStore({ models: M });
  await store.ensureSeed();
  assert.equal((await store.setPoolCap('CA', 12)).ok, true);
  assert.equal((await store.setPoolCap('US', null)).ok, true);
  // Redémarrage : nouveau store, nouvelle graine, même base.
  const again = await createMongoStore({ models: M });
  await again.ensureSeed();
  assert.equal(poolDoc(M, 'CA').cap, 12, 'plafond admin conservé');
  assert.equal(poolDoc(M, 'US').cap, null, 'sans plafond conservé');
  assert.equal(poolDoc(M, 'GB').cap, 15, 'les autres restent à leur valeur par défaut');
  assert.equal(M.LaunchPool.docs.length, 5, 'aucune réserve dupliquée');
});

test('store Mongo : la prise de place lit le plafond COURANT ; refus sous les places utilisées ; null = illimité', async () => {
  const M = fakeModels();
  const store = await createMongoStore({ models: M });
  await store.ensureSeed();
  assert.equal(await store.takePool('CA'), true);
  assert.equal(await store.takePool('CA'), true);
  const refused = await store.setPoolCap('CA', 1);
  assert.deepEqual(refused, { ok: false, reason: 'below_used', used: 2 });
  assert.equal(poolDoc(M, 'CA').cap, 5, 'plafond inchangé après refus');
  assert.deepEqual(await store.setPoolCap('CA', 2), { ok: true, previous: 5, used: 2 });
  assert.equal(await store.takePool('CA'), false, 'nouveau plafond (2) atteint');
  assert.deepEqual(await store.setPoolCap('CA', null), { ok: true, previous: 2, used: 2 });
  for (let i = 0; i < 10; i += 1) assert.equal(await store.takePool('CA'), true, 'sans plafond : toujours une place');
  assert.equal(poolDoc(M, 'CA').used, 12);
  assert.deepEqual(await store.setPoolCap('CA', 11), { ok: false, reason: 'below_used', used: 12 });
  assert.deepEqual(await store.setPoolCap('XX', 3), { ok: false, reason: 'not_found', used: 0 });
});

test('store Mongo : plafond changé entre la lecture et l\'écriture d\'une prise de place : on relit, jamais au-delà', async () => {
  const M = fakeModels();
  const store = await createMongoStore({ models: M });
  await store.ensureSeed();
  const real = M.LaunchPool.findOneAndUpdate;
  let once = true;
  M.LaunchPool.findOneAndUpdate = async (filter, update) => {
    if (once && update.$inc) { once = false; poolDoc(M, 'GB').cap = 0; } // l'admin ferme la réserve juste avant l'écriture
    return real(filter, update);
  };
  assert.equal(await store.takePool('GB'), false);
  assert.equal(poolDoc(M, 'GB').used, 0);
});

// ---- Service ---------------------------------------------------------------------------------------------------------------------
const T0 = Date.parse('2026-12-07T10:00:00Z');
const US = (i) => ({ phoneNumber: `+1212555${String(i).padStart(4, '0')}`, country: 'US' });
const access = (i) => ({ companyId: `c${i}`, userId: `u${i}` });

function setup({ logs = [] } = {}) {
  const store = createMemoryStore();
  let n = 0;
  const stripe = {
    subscriptions: { create: async () => ({ id: `sub_${++n}`, status: 'trialing' }), cancel: async (id) => ({ id }), update: async (id) => ({ id }) },
    customers: { createBalanceTransaction: async () => ({ id: 'cbtxn' }), update: async (id) => ({ id }) },
  };
  const svc = createLaunchOfferService({
    store, stripe, env: { NOMAD_LAUNCH_OFFER: '2026-12' }, now: () => T0, log: (...a) => logs.push(['[mois-offert]', ...a].join(' ')), warn: () => {},
    existingGate: async () => ({ ok: true }), eligibility: async () => ({ ok: true }), paymentGate: async () => ({ ok: true }),
    normalizeChosen: (c) => (c?.phoneNumber ? { phoneNumber: c.phoneNumber, country: cfg.normCountry(c.country) } : null),
    identityOf: async (companyId) => ({ key: `doc:${companyId}` }),
    verifiedCountries: async () => ({ verified: true, countries: ['FR', 'US', 'GB', 'CA'] }),
    hasUnpaidNomad: async () => false,
    resolvePlan: async () => ({ priceId: 'price_nomad', amounts: { eur: 1999, usd: 1999, gbp: 1999, cad: 2999 }, baseCurrency: 'eur' }),
    currencyFor: (country) => ({ US: 'usd', GB: 'gbp', CA: 'cad' }[country] || 'eur'),
    account: async (userId) => ({ email: `${userId}@test`, fullName: `Prenom${userId} Nom` }),
    ensureCustomer: async ({ companyId }) => `cus_${companyId}`,
    activateLocal: async () => ({}),
    purchaseNumber: async ({ chosen }) => ({ status: 'purchased', phoneNumber: chosen.phoneNumber }),
    nomadSubscriptionOf: async () => null, referrerSubscription: async () => null, monthAmount: async () => 1999,
    linesOf: async () => [], hasCard: async () => false, activeNomadOwners: async () => [], sendEmail: async () => true,
  });
  return { store, svc, logs, ready: store.ensureSeed() };
}
async function expectCode(promise, code, status) {
  await assert.rejects(promise, (e) => e instanceof LaunchError && e.code === code && e.status === status);
}

test('service : plafond modifié persisté, visible dans le tableau admin (plafond, défaut, restantes, total) et journalisé', async () => {
  const t = setup();
  await t.ready;
  const out = await t.svc.adminSetPoolCap('CA', 9, { adminId: 'adm-7' });
  assert.equal(out.cap, 9); assert.equal(out.previousCap, 5); assert.equal(out.defaultCap, 5); assert.equal(out.remaining, 9);
  assert.equal(t.store.pools.get('CA').cap, 9, 'persisté dans le store');
  const s = await t.svc.adminSummary();
  const ca = s.pools.find((p) => p.pool === 'CA');
  assert.deepEqual({ cap: ca.cap, defaultCap: ca.defaultCap, label: ca.label }, { cap: 9, defaultCap: 5, label: 'Canada' });
  assert.equal(s.totals.cap, 104, 'total = plafonds en vigueur (25+35+20+15+9)');
  assert.deepEqual(s.pools.map((p) => p.pool), ['fr_facebook', 'fr_referral', 'US', 'GB', 'CA'], 'ordre stable');
  assert.ok(t.logs.includes('[mois-offert] plafond CA : 5 → 9 par admin adm-7'), t.logs.join('\n'));
  await t.svc.adminSetPoolCap('CA', null, { adminId: 'adm-7' });
  assert.ok(t.logs.includes('[mois-offert] plafond CA : 9 → sans plafond par admin adm-7'));
  assert.equal((await t.svc.adminSummary()).totals.cap, null, 'une réserve sans plafond : total sans plafond');
});

test('service : la prise de place respecte le nouveau plafond (baissé, puis null = illimité)', async () => {
  const t = setup();
  await t.ready;
  await t.svc.adminSetPoolCap('US', 1, { adminId: 'a' });
  assert.equal((await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADUS', chosenNumber: US(1) } })).activated, true);
  await expectCode(t.svc.activate({ req: {}, access: access(2), body: { code: 'NOMADUS', chosenNumber: US(2) } }), cfg.ERR.FULL, 409);
  assert.equal((await t.svc.checkCode('NOMADUS')).valid, false, 'code annoncé complet (T4/T19 conservés)');
  await t.svc.adminSetPoolCap('US', null, { adminId: 'a' });
  assert.equal((await t.svc.checkCode('NOMADUS')).valid, true);
  for (let i = 3; i < 30; i += 1) {
    assert.equal((await t.svc.activate({ req: {}, access: access(i), body: { code: 'NOMADUS', chosenNumber: US(i) } })).activated, true, `activation ${i}`);
  }
  assert.equal(t.store.pools.get('US').used, 28, 'au-delà du plafond par défaut (20)');
});

test('service : plafond inférieur aux places déjà utilisées refusé (409, message clair), valeurs invalides refusées', async () => {
  const t = setup();
  await t.ready;
  await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADUS', chosenNumber: US(1) } });
  await t.svc.activate({ req: {}, access: access(2), body: { code: 'NOMADUS', chosenNumber: US(2) } });
  await assert.rejects(t.svc.adminSetPoolCap('US', 1, { adminId: 'a' }), (e) => {
    assert.equal(e.status, 409); assert.equal(e.code, 'POOL_CAP_BELOW_USED'); assert.equal(e.extra.used, 2);
    assert.equal(e.extra.message, 'Plafond refusé : 2 places sont déjà utilisées dans cette réserve. Le plafond doit être au moins 2.');
    return true;
  });
  assert.equal(t.store.pools.get('US').cap, 20, 'inchangé');
  assert.equal((await t.svc.adminSetPoolCap('US', 2, { adminId: 'a' })).cap, 2, 'égal aux places utilisées : accepté');
  for (const bad of [-1, 2.5, '30', undefined, true, 1e9]) await expectCode(t.svc.adminSetPoolCap('US', bad, {}), 'INVALID_CAP', 400);
  await expectCode(t.svc.adminSetPoolCap('XX', 3, {}), 'POOL_NOT_FOUND', 404);
  await expectCode(t.svc.adminSetPoolCap('__proto__', 3, {}), 'POOL_NOT_FOUND', 404);
});

// ---- Route -----------------------------------------------------------------------------------------------------------------------
async function serve(router) {
  const app = express();
  app.use(express.json());
  app.use('/api/nomad/launch-offer', router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  return { base: `http://127.0.0.1:${server.address().port}/api/nomad/launch-offer`, close: () => new Promise((r) => server.close(r)) };
}
const put = (url, body, auth) => fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });

test('route PUT /admin/pools/:pool : admin seulement (401 sinon), 200 persisté, 409 sous les utilisées, 400, 404', async () => {
  const t = setup();
  await t.ready;
  const router = createLaunchOfferRoutes({ service: t.svc, auth: (_q, _s, next) => next(), isAdmin: (req) => (req.headers.authorization === 'Bearer admin' ? 'admin-1' : null) });
  const { base, close } = await serve(router);
  try {
    assert.equal((await put(`${base}/admin/pools/CA`, { cap: 9 })).status, 401, 'sans jeton');
    assert.equal((await put(`${base}/admin/pools/CA`, { cap: 9 }, 'Bearer user')).status, 401, 'jeton non admin');
    assert.equal(t.store.pools.get('CA').cap, 5, 'non-admin : rien changé');
    const ok = await put(`${base}/admin/pools/CA`, { cap: 9 }, 'Bearer admin');
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).cap, 9);
    assert.ok(t.logs.includes('[mois-offert] plafond CA : 5 → 9 par admin admin-1'));
    const sum = await (await fetch(`${base}/admin/summary`, { headers: { authorization: 'Bearer admin' } })).json();
    assert.equal(sum.pools.find((p) => p.pool === 'CA').cap, 9);
    assert.equal((await (await put(`${base}/admin/pools/CA`, { cap: null }, 'Bearer admin')).json()).cap, null);
    await t.svc.activate({ req: {}, access: access(1), body: { code: 'NOMADUS', chosenNumber: US(1) } });
    const below = await put(`${base}/admin/pools/US`, { cap: 0 }, 'Bearer admin');
    assert.equal(below.status, 409);
    const b = await below.json();
    assert.equal(b.code, 'POOL_CAP_BELOW_USED'); assert.equal(b.used, 1); assert.match(b.message, /au moins 1/);
    assert.equal((await put(`${base}/admin/pools/US`, {}, 'Bearer admin')).status, 400, 'cap absent');
    assert.equal((await put(`${base}/admin/pools/US`, { cap: 'abc' }, 'Bearer admin')).status, 400);
    assert.equal((await put(`${base}/admin/pools/ZZ`, { cap: 3 }, 'Bearer admin')).status, 404);
  } finally { await close(); }
});
