import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import CompanyPayment from '../models/CompanyPayment.js';
import { maskEmail, sendBuyerEsim, claimGuestEsims, refreshOrderedEsim, finalizeGuestPayment, guestSessionView } from '../services/travelerGuest.js';

const AC = 'LPA:1$rsp.example$K2-ABC';
const ENV_MAIL = { BREVO_API_KEY: 'x', BREVO_SENDER_EMAIL: 'noreply@harx.ai', NOMAD_PUBLIC_BASE_URL: 'https://harx.ai' };

/** Faux modèle CompanyPayment en mémoire (une ligne), avec les opérateurs utilisés par le service. */
function fakeStore(row) {
  const get = (o, path) => path.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);
  const set = (o, path, v) => { const ks = path.split('.'); let t = o; ks.slice(0, -1).forEach((k) => { t[k] = t[k] ?? {}; t = t[k]; }); t[ks.at(-1)] = v; };
  const unset = (o, path) => { const ks = path.split('.'); const t = ks.slice(0, -1).reduce((a, k) => a?.[k], o); if (t) delete t[ks.at(-1)]; };
  const matches = (q) => Object.entries(q).every(([k, v]) => {
    if (k === '_id') return true;
    if (k === '$or') return v.some((x) => matches(x));
    const cur = get(row, k);
    if (v === null) return cur == null;
    if (v && typeof v === 'object' && '$exists' in v) return (cur !== undefined) === v.$exists;
    return cur === v;
  });
  const apply = (u) => { Object.entries(u.$set || {}).forEach(([k, v]) => set(row, k, v)); Object.keys(u.$unset || {}).forEach((k) => unset(row, k)); };
  return {
    row,
    findOne: (q) => ({ select: () => ({ lean: async () => (matches(q) ? JSON.parse(JSON.stringify(row)) : null) }) }),
    findOneAndUpdate: async (q, u) => (matches(q) ? (apply(u), row) : null),
    updateOne: async (q, u) => (matches(q) ? (apply(u), { modifiedCount: 1 }) : { modifiedCount: 0 }),
    updateMany: async (q, u) => (matches(q) ? (apply(u), { modifiedCount: 1 }) : { modifiedCount: 0 }),
  };
}
const guestRow = (esim = { status: 'ready', ac: AC, qrCodeUrl: 'https://qr.example/1.png', destination: 'US' }) => ({
  _id: 'p1', status: 'succeeded', providerRef: 'cs_test_abcdefghijkl',
  meta: { guest: true, lang: 'fr', buyerEmail: 'lea@example.com', dataPlan: { destination: 'US', pack: 1, gb: 3, days: 15 }, esim },
});

test('e-mail masqué', () => {
  assert.equal(maskEmail('Lea@Example.com'), 'l***@example.com');
  assert.equal(maskEmail(''), '');
});

test('acheteur sans compte : eSIM envoyée une seule fois, avec le lien de création de compte', async () => {
  const P = fakeStore(guestRow());
  const mails = [];
  const deps = { Payment: P, env: ENV_MAIL, findUserByEmail: async () => null, sendMail: async (m) => { mails.push(m); } };
  assert.equal(await sendBuyerEsim('p1', deps), true);
  assert.equal(await sendBuyerEsim('p1', deps), false);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to[0].email, 'lea@example.com');
  assert.match(mails[0].textContent, /^Bonjour,/);
  assert.match(mails[0].textContent, /esimsetup\.apple\.com/);
  assert.match(mails[0].textContent, /K2-ABC/);
  assert.match(mails[0].textContent, /https:\/\/harx\.ai\/nomad\/inscription\?email=lea%40example\.com&lang=fr/);
  assert.ok(P.row.meta.buyerMail.sentAt);
});

test('acheteur avec un compte : lien de connexion, en anglais', async () => {
  const row = guestRow(); row.meta.lang = 'en';
  const P = fakeStore(row);
  let mail;
  await sendBuyerEsim('p1', { Payment: P, env: ENV_MAIL, findUserByEmail: async () => ({ _id: 'u1' }), sendMail: async (m) => { mail = m; } });
  assert.match(mail.textContent, /^Hi,/);
  assert.match(mail.textContent, /Find this eSIM in your HARX account: https:\/\/harx\.ai\/nomad\/connexion/);
});

test('eSIM pas prête : rien n\'est envoyé ; échec d\'envoi : nouvel essai possible', async () => {
  const P = fakeStore(guestRow({ status: 'ordering' }));
  assert.equal(await sendBuyerEsim('p1', { Payment: P, env: ENV_MAIL, findUserByEmail: async () => null, sendMail: async () => { throw new Error('x'); } }), false);
  const Q = fakeStore(guestRow());
  assert.equal(await sendBuyerEsim('p1', { Payment: Q, env: ENV_MAIL, findUserByEmail: async () => null, sendMail: async () => { throw new Error('down'); } }), false);
  assert.equal(Q.row.meta.buyerMail.claimedAt, undefined);
  assert.equal(await sendBuyerEsim('p1', { Payment: Q, env: ENV_MAIL, findUserByEmail: async () => null, sendMail: async () => {} }), true);
});

test('eSIM commandée : lue chez eSIM Access puis prête', async () => {
  const P = fakeStore(guestRow({ status: 'ordered', orderNo: 'B1', destination: 'US' }));
  const esim = await refreshOrderedEsim(P.row, { Payment: P, client: { query: async () => [{ ac: AC, iccid: '89', qrCodeUrl: 'q' }] } });
  assert.equal(esim.status, 'ready');
  assert.equal(P.row.meta.esim.ac, AC);
});

test('finalisation : e-mail lu sur la session Stripe et enregistré', async () => {
  const row = guestRow(); delete row.meta.buyerEmail;
  const P = fakeStore(row);
  let mail;
  const email = await finalizeGuestPayment(row, { Payment: P, env: ENV_MAIL, noRetry: true, findUserByEmail: async () => null, retrieveSession: async () => ({ customer_details: { email: 'Sam@Example.com' } }), sendMail: async (m) => { mail = m; } });
  assert.equal(email, 'sam@example.com');
  assert.equal(P.row.meta.buyerEmail, 'sam@example.com');
  assert.equal(mail.to[0].email, 'sam@example.com');
});

test('vue publique : e-mail masqué, compte existant, jamais le coût ni les références', async () => {
  const row = guestRow(); row.meta.esim.costUsd = 1.2; row.meta.esim.orderNo = 'B1'; row.meta.buyerMail = { sentAt: new Date() };
  const v = await guestSessionView(row, { Payment: fakeStore(row), findUserByEmail: async () => ({ _id: 'u1' }) });
  assert.equal(v.emailMasked, 'l***@example.com');
  assert.equal(v.hasAccount, true);
  assert.equal(v.esim.status, 'ready');
  assert.equal(v.esim.activationCode, AC);
  assert.ok(!JSON.stringify(v).includes('B1') && !JSON.stringify(v).includes('1.2') && !JSON.stringify(v).includes('lea@'));
});

test('rattachement au compte : seulement avec une adresse vérifiée', async () => {
  const cid = new mongoose.Types.ObjectId().toString();
  const P = fakeStore(guestRow());
  assert.equal(await claimGuestEsims({ companyId: cid, userId: 'u1' }, { Payment: P, findUserById: async () => ({ email: 'lea@example.com', isVerified: false }) }), 0);
  assert.equal(P.row.companyId, undefined);
  assert.equal(await claimGuestEsims({ companyId: cid, userId: 'u1' }, { Payment: P, findUserById: async () => ({ email: 'LEA@example.com', isVerified: true }) }), 1);
  assert.equal(String(P.row.companyId), cid);
  assert.equal(await claimGuestEsims({ companyId: cid, userId: 'u2' }, { Payment: P, findUserById: async () => ({ email: 'autre@example.com', isVerified: true }) }), 0);
});

test('paiement : société obligatoire, sauf achat sans compte', () => {
  const base = { purpose: 'traveler_data', provider: 'stripe', amount: 999, currency: 'EUR', status: 'pending' };
  assert.ok(new CompanyPayment({ ...base, meta: {} }).validateSync()?.errors?.companyId);
  assert.equal(new CompanyPayment({ ...base, meta: { guest: true } }).validateSync(), undefined);
});

test('finalisation sans dépendance injectée : la session est lue avec le client Stripe partagé (plus d’erreur retrieveSession)', async () => {
  const { __setStripeClientForTests } = await import('../services/stripeService.js');
  let asked = null;
  __setStripeClientForTests({ checkout: { sessions: { retrieve: async (id) => { asked = id; return { customer_details: { email: 'Ali@Example.com' } }; } } } });
  try {
    const row = guestRow(); delete row.meta.buyerEmail; row.providerRef = 'cs_test_x';
    const P = fakeStore(row);
    const email = await finalizeGuestPayment(row, { Payment: P, env: ENV_MAIL, noRetry: true, findUserByEmail: async () => null, sendMail: async () => {} });
    assert.equal(asked, 'cs_test_x');
    assert.equal(email, 'ali@example.com');
  } finally { __setStripeClientForTests(null); }
});

test('vue publique : adresse absente du paiement relue chez Stripe, puis masquée', async () => {
  const row = guestRow(); delete row.meta.buyerEmail; row.providerRef = 'cs_test_y'; row.meta.buyerMail = { sentAt: new Date() };
  const v = await guestSessionView(row, { Payment: fakeStore(row), findUserByEmail: async () => null, retrieveSession: async () => ({ customer_details: { email: 'sam@example.com' } }) });
  assert.equal(v.emailMasked, 's***@example.com');
});
