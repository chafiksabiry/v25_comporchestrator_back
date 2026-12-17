import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendTravelerEsim, parseSendRequest, MAX_SENDS_PER_ESIM } from '../services/travelerEsimSend.js';

const AC = 'LPA:1$rsp.example$K2-ABC';
function fakePayment(row) {
  const pushes = [];
  return {
    pushes,
    findOne: () => ({ select: () => ({ lean: async () => row }) }),
    updateOne: async (_q, u) => { pushes.push(u.$push['meta.esimSends']); },
  };
}
const ready = (sends = []) => ({ _id: 'p1', meta: { dataPlan: { destination: 'US', gb: 3, days: 15 }, esim: { status: 'ready', ac: AC, qrCodeUrl: 'https://qr.example/1.png', destination: 'US' }, esimSends: sends } });
const ENV_MAIL = { BREVO_API_KEY: 'x', BREVO_SENDER_EMAIL: 'noreply@harx.ai' };

test('envoi par e-mail : lien iPhone, QR, code, et enregistrement du dernier envoi', async () => {
  const P = fakePayment(ready());
  let mail;
  const out = await sendTravelerEsim({ companyId: 'c1', esimId: 'p1', body: { name: 'Léa Martin', email: 'Lea@Example.com' } }, { Payment: P, env: ENV_MAIL, sendMail: async (m) => { mail = m; } });
  assert.deepEqual(out, { name: 'Léa Martin', to: 'lea@example.com' });
  assert.equal(mail.to[0].email, 'lea@example.com');
  assert.match(mail.textContent, /esimsetup\.apple\.com/);
  assert.match(mail.textContent, /qr\.example/);
  assert.match(mail.textContent, /K2-ABC/);
  assert.match(mail.textContent, /3 Go de data mobile pendant 15 jours, États-Unis/);
  assert.equal(P.pushes[0].channel, 'email');
});

test('envoi par SMS vers un mobile, texte anglais', async () => {
  const P = fakePayment(ready());
  let sms;
  const env = { TRIAL_CALL_SMS_FROM: '+15550100000', TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32), TWILIO_AUTH_TOKEN: 't' };
  const out = await sendTravelerEsim({ companyId: 'c1', esimId: 'p1', body: { name: 'Sam', phone: '+33 6 12 34 56 78' }, lang: 'en' }, { Payment: P, env, sendSms: async (m) => { sms = m; } });
  assert.equal(out.to, '+33612345678');
  assert.match(sms.body, /^Sam, your HARX eSIM \(3 GB, 15 days, United States\)/);
});

test('refus : eSIM pas prête, limite atteinte, contact invalide, e-mail non configuré', async () => {
  const notReady = { ...ready(), meta: { ...ready().meta, esim: { status: 'ordered' } } };
  await assert.rejects(sendTravelerEsim({ companyId: 'c1', esimId: 'p1', body: { name: 'A', email: 'a@b.fr' } }, { Payment: fakePayment(notReady), env: ENV_MAIL, sendMail: async () => {} }), { code: 'ESIM_NOT_READY' });
  const full = ready(Array.from({ length: MAX_SENDS_PER_ESIM }, () => ({ name: 'x', to: 'y' })));
  await assert.rejects(sendTravelerEsim({ companyId: 'c1', esimId: 'p1', body: { name: 'A', email: 'a@b.fr' } }, { Payment: fakePayment(full), env: ENV_MAIL, sendMail: async () => {} }), { code: 'SEND_LIMIT' });
  assert.throws(() => parseSendRequest({ name: 'A', email: 'pas-un-email' }), { code: 'EMAIL_INVALID' });
  assert.throws(() => parseSendRequest({ name: 'A', phone: '123' }), { code: 'PHONE_INVALID' });
  assert.throws(() => parseSendRequest({ email: 'a@b.fr' }), { code: 'NAME_REQUIRED' });
  await assert.rejects(sendTravelerEsim({ companyId: 'c1', esimId: 'p1', body: { name: 'A', email: 'a@b.fr' } }, { Payment: fakePayment(ready()), env: {}, sendMail: async () => {} }), { code: 'EMAIL_UNAVAILABLE' });
});

test('achat sans compte : envoi par la session de paiement, réponse à l’acheteur, filtre invité', async () => {
  let q;
  const row = { ...ready(), meta: { ...ready().meta, buyerEmail: 'acheteur@example.com' } };
  const P = { pushes: [], findOne: (f) => { q = f; return { select: () => ({ lean: async () => row }) }; }, updateOne: async (_q, u) => { P.pushes.push(u.$push['meta.esimSends']); } };
  let mail;
  const out = await sendTravelerEsim({ sessionId: 'cs_test_abcdefghijkl', body: { name: 'Léa', email: 'lea@example.com' } }, { Payment: P, env: ENV_MAIL, sendMail: async (m) => { mail = m; } });
  assert.deepEqual(q, { providerRef: 'cs_test_abcdefghijkl', purpose: 'traveler_data', 'meta.guest': true, status: 'succeeded', 'meta.dataPlan': { $exists: true } });
  assert.equal(out.to, 'lea@example.com');
  assert.equal(mail.replyTo.email, 'acheteur@example.com');
  assert.equal(P.pushes.length, 1);
});

test('achat sans compte : session inconnue → ESIM_NOT_FOUND', async () => {
  await assert.rejects(sendTravelerEsim({ sessionId: 'cs_test_inconnue0000', body: { name: 'A', email: 'a@b.fr' } }, { Payment: fakePayment(null), env: ENV_MAIL, sendMail: async () => {} }), { code: 'ESIM_NOT_FOUND' });
});
