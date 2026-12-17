// Run: node --test src/tests/travelerPlus.test.js
// NOMAD Traveler+ (16/12/2026) : prix par destination et par pack data, signature eSIM Access, commande de l'eSIM après paiement
// (une seule fois, coupée sans ESIM_ORDERS_ENABLED, plafond de coût par forfait), vue client sans coût d'achat. Aucun appel réseau.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';

const { signHeaders, createEsimAccessClient, esimAccessConfigured } = await import('../services/esimAccess.js');
const plus = await import('../services/travelerPlus.js');

function memoryPayments(doc) {
  const store = { doc: structuredClone(doc) };
  const get = (o, path) => path.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
  const set = (o, path, v) => { const ks = path.split('.'); let c = o; for (const k of ks.slice(0, -1)) c = (c[k] ??= {}); c[ks.at(-1)] = v; };
  return {
    store,
    async findOneAndUpdate(q, u) {
      const cur = get(store.doc, 'meta.esim.status');
      if (q['meta.esim.status']?.$nin?.includes(cur)) return null;
      for (const [k, v] of Object.entries(u.$set)) set(store.doc, k, v);
      return store.doc;
    },
    async updateOne(_q, u) { for (const [k, v] of Object.entries(u.$set)) set(store.doc, k, v); },
    findById() { return { lean: async () => store.doc }; },
  };
}
const payment = (dest = 'MA', pack = 1) => ({ _id: 'p1', meta: { dataPlan: { destination: dest, pack, gb: plus.DATA_PACKS[pack].gb, days: plus.DATA_PACKS[pack].days } } });
const fakeClient = (over = {}) => {
  const calls = [];
  return {
    calls,
    packages: async (cc) => { calls.push(['packages', cc]); return [{ slug: `${cc}_3_15`, packageCode: 'PK3', price: 31900, duration: 15 }, { slug: `${cc}_1_7`, packageCode: 'PK1', price: 11000 }]; },
    order: async (o) => { calls.push(['order', o]); return { orderNo: 'B1' }; },
    query: async () => [{ iccid: '8901', esimTranNo: 'T1', ac: 'LPA:1$smdp.example$ABC', qrCodeUrl: 'https://q/x.png' }],
    ...over,
  };
};

test('prix Traveler+ : data du pays de destination (formule) + part numéro + eSIM 2,99, devise du numéro', () => {
  // Émirats, 3 Go 15 j : data (formule) + 5 € + 2,99 €.
  const ae = plus.dataPriceCents('EUR', 'AE', 1);
  assert.equal(ae % 100, 99, 'arrondi au .99');
  assert.deepEqual(plus.travelerPlusPriceFor('FR', 'AE', 1), { cents: ae + 500 + 299, currency: 'EUR', destination: 'AE', pack: 1, gb: 3, days: 15, dataCents: ae, esimCents: 299 });
  assert.ok(plus.dataPriceCents('EUR', 'AE', 0) < ae && ae < plus.dataPriceCents('EUR', 'AE', 2));
  assert.equal(plus.travelerPlusPriceFor('GB', 'AE', 1).cents, plus.dataPriceCents('GBP', 'AE', 1) + 700 + 199, 'eSIM en £ : 1,99');
  assert.equal(plus.travelerPlusPriceFor('FR', 'MA').pack, 1, 'pack par défaut : 3 Go');
  assert.equal(plus.travelerPlusPriceFor('FR', 'AE', 3), null, 'pack inconnu');
  assert.equal(plus.travelerPlusPriceFor('FR', 'ZZ', 1), null, 'destination inconnue');
  assert.equal(plus.travelerPlusPriceFor('DE', 'MA', 1), null, 'numéro hors Traveler');
});

test('signature eSIM Access : HMAC-SHA256 avec la SecretKey sur timestamp + requestId + accessCode + corps', () => {
  const h = signHeaders('{}', { accessCode: 'AC', secretKey: 'SK', now: 1000, requestId: 'r1' });
  assert.equal(h['RT-Signature'], crypto.createHmac('sha256', 'SK').update('1000r1AC{}').digest('hex'));
  assert.equal(h['RT-AccessCode'], 'AC');
  assert.equal(h['RT-Timestamp'], '1000');
});

test('client eSIM Access sans clés : refus propre, aucun appel', async () => {
  let called = false;
  const c = createEsimAccessClient({ env: {}, fetchImpl: async () => { called = true; } });
  assert.equal(esimAccessConfigured({}), false);
  await assert.rejects(() => c.balanceUsd(), (e) => e.code === 'ESIM_NOT_CONFIGURED');
  assert.equal(called, false);
});

test('commandes coupées : eSIM à commander, aucun appel à eSIM Access', async () => {
  const CompanyPayment = memoryPayments(payment());
  const client = fakeClient();
  const r = await plus.fulfillTravelerPlusData(payment(), { CompanyPayment, client, ordersEnabled: false });
  assert.equal(r.status, 'waiting_activation');
  assert.equal(client.calls.length, 0);
});

test('commande : forfait 3 Go 15 jours, une seule fois, code d’installation enregistré', async () => {
  const CompanyPayment = memoryPayments(payment());
  const client = fakeClient();
  const deps = { CompanyPayment, client, ordersEnabled: true, sleep: async () => {}, pollMs: 0 };
  const r = await plus.fulfillTravelerPlusData(payment(), deps);
  assert.equal(r.status, 'ready');
  assert.equal(r.ac, 'LPA:1$smdp.example$ABC');
  assert.deepEqual(client.calls.find((c) => c[0] === 'order')[1], { transactionId: 'harx_tp_p1', packageCode: 'PK3', priceUnits: 31900 });
  const again = await plus.fulfillTravelerPlusData(payment(), deps);
  assert.equal(again.status, 'ready');
  assert.equal(client.calls.filter((c) => c[0] === 'order').length, 1, 'jamais deux commandes pour un paiement');
});

test('coût d’achat au-dessus du plafond du forfait : pas de commande', async () => {
  const CompanyPayment = memoryPayments(payment('MA'));
  const client = fakeClient({ packages: async (cc) => [{ slug: `${cc}_3_15`, packageCode: 'PK3', price: 90000 }] });
  const r = await plus.fulfillTravelerPlusData(payment('MA'), { CompanyPayment, client, ordersEnabled: true, sleep: async () => {} });
  assert.equal(r.status, 'failed');
  assert.equal(r.code, 'DATA_COST_ABOVE_LIMIT');
  assert.equal(client.calls.filter((c) => c[0] === 'order').length, 0);
});

test('vue client : lien d’installation iPhone, jamais le coût ni les références', () => {
  const v = plus.publicEsimView({ status: 'ready', destination: 'MA', ac: 'LPA:1$s$A', qrCodeUrl: 'q', costUsd: 3.34, orderNo: 'B1', iccid: '89' });
  assert.equal(v.iosInstallUrl, 'https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=LPA%3A1%24s%24A');
  assert.equal(v.costUsd, undefined);
  assert.equal(v.orderNo, undefined);
  assert.equal(plus.publicEsimView({ status: 'waiting_activation', destination: 'MA' }).status, 'preparing');
});

test('data seule : prix du pack + eSIM 2,99 dans la devise choisie, montant contrôlé avant commande', async () => {
  const ae = plus.dataPriceCents('EUR', 'AE', 1);
  assert.deepEqual(plus.travelerDataPriceFor('EUR', 'AE', 1), { cents: ae + 299, currency: 'EUR', destination: 'AE', pack: 1, gb: 3, days: 15, dataCents: ae, esimCents: 299 });
  assert.equal(plus.travelerDataPriceFor('AED', 'FR', 1).currency, 'AED', 'devise convertible du client');
  assert.equal(plus.travelerDataPriceFor('AED', 'FR', 1).cents, plus.dataPriceCents('AED', 'FR', 1) + 999, 'eSIM convertie : 9,99 AED');
  assert.equal(plus.travelerDataPriceFor('USD', 'AE', 0).cents, plus.dataPriceCents('USD', 'AE', 0) + 299);
  assert.equal(plus.travelerDataPriceFor('MAD', 'AE', 1), null, 'devise hors offre');
  assert.equal(plus.travelerDataPriceFor('EUR', 'ZZ', 1), null, 'destination inconnue');
  const pay = { _id: 'd1', amount: ae + 299, currency: 'eur', meta: { dataPlan: { destination: 'AE', pack: 1, gb: 3, days: 15 } } };
  const CompanyPayment = memoryPayments(pay);
  const r = await plus.fulfillTravelerData(pay, { CompanyPayment, ordersEnabled: false });
  assert.equal(r.esim.status, 'waiting_activation');
  await assert.rejects(plus.fulfillTravelerData({ ...pay, amount: 100 }, { CompanyPayment: memoryPayments(pay), ordersEnabled: false }), /TRAVELER_DATA_AMOUNT_MISMATCH/);
});

test('vente de data fermée tant que l\'eSIM ne peut pas être commandée (clés + ESIM_ORDERS_ENABLED)', async () => {
  const { dataSalesOpen } = await import('../services/travelerPlus.js');
  assert.equal(dataSalesOpen({}), false);
  assert.equal(dataSalesOpen({ ESIM_ORDERS_ENABLED: 'true' }), false);
  assert.equal(dataSalesOpen({ ESIMACCESS_ACCESS_CODE: 'a', ESIMACCESS_SECRET_KEY: 'b' }), false);
  assert.equal(dataSalesOpen({ ESIM_ORDERS_ENABLED: 'true', ESIMACCESS_ACCESS_CODE: 'a', ESIMACCESS_SECRET_KEY: 'b' }), true);
});
