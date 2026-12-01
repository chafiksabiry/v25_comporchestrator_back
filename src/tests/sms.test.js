// Run: JWT_SECRET=t TELNYX_API_KEY=x TWILIO_ACCOUNT_SID=ACtest TWILIO_AUTH_TOKEN=x node --test src/tests/sms.test.js
// SMS (maquette validée le 28/11/2026) : découpage GSM-7 / Unicode, packs, envoi (solde atomique, même indicatif, courts / surtaxés
// bloqués, refus Twilio rendu), statuts, SMS entrant (une fois, notification), webhooks signés, branchement smsUrl (jamais un numéro
// d'un autre environnement), recherche avec / sans SMS, journal. Base et Twilio SIMULÉS (aucun réseau).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

process.env.JWT_SECRET = process.env.JWT_SECRET || 't';
process.env.TELNYX_API_KEY = process.env.TELNYX_API_KEY || 'x';
process.env.TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || 'ACtest';
process.env.TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || 'x';

const { smsSegments } = await import('../services/smsSegments.js');
const { smsBlockPriceCents, smsPacksFor } = await import('../services/smsOffers.js');
const S = await import('../services/smsService.js');
const { syncLineSms, smsWebhookRefusal } = await import('../services/smsLine.js');
const { createSmsController } = await import('../controllers/smsController.js');
const { buildSmsRows } = await import('../services/consumptionJournal.js');
const { phoneNumberService, interleaveBySms } = await import('../services/phoneNumberService.js');
const { mergeSearchResults } = await import('../services/numberSearchMerge.js');
const { travelerNumberCountry } = await import('../services/nomadOffers.js');
const { smsPayload } = await import('../services/webPush.js');

const C1 = '64b0000000000000000000c1';
const RECETTE = { RAILWAY_PUBLIC_DOMAIN: 'v25comporchestratorback-recette.up.railway.app' };

// ---------- base simulée (formes de requêtes utilisées par smsService) ----------
const match = (doc, f) => Object.entries(f).every(([k, v]) => {
  const val = k.split('.').reduce((o, p) => (o == null ? o : o[p]), doc);
  if (v && typeof v === 'object' && !(v instanceof mongoose.Types.ObjectId) && !(v instanceof Date)) {
    if ('$gte' in v) return Number(val) >= v.$gte;
    if ('$gt' in v) return Number(val) > v.$gt;
    if ('$in' in v) return Array.isArray(val) ? val.some((x) => v.$in.includes(x?.number ?? x)) : v.$in.includes(val);
    if ('$type' in v) return typeof val === v.$type;
  }
  if (v === null) return val == null;
  return String(val) === String(v);
});
const chain = (get) => { const c = { sort: () => c, select: () => c, limit: () => c, lean: async () => get(), then: (r, j) => Promise.resolve(get()).then(r, j) }; return c; };
function fakeDb({ lines = [], balance = null, contacts = [] } = {}) {
  let n = 0;
  const id = () => new mongoose.Types.ObjectId();
  const messages = [];
  const wallets = balance === null ? [] : [{ companyId: C1, sms: balance, purchasedSms: balance, sentSms: 0 }];
  const apply = (doc, u) => {
    for (const [k, v] of Object.entries(u.$inc || {})) doc[k] = (doc[k] || 0) + v;
    for (const [k, v] of Object.entries(u.$set || {})) doc[k] = v;
  };
  const SmsCompany = {
    findOne: (f) => chain(() => wallets.find((w) => match(w, f)) || null),
    findOneAndUpdate: (f, u, o = {}) => chain(() => {
      let w = wallets.find((x) => match(x, f));
      if (!w && o.upsert) { w = { companyId: f.companyId, sms: 0, purchasedSms: 0, sentSms: 0 }; wallets.push(w); }
      if (!w) return null;
      apply(w, u); return { ...w };
    }),
  };
  const SmsMessage = {
    create: async (doc) => { const m = { _id: id(), createdAt: new Date(Date.now() + (n++)), readAt: null, refundedAt: null, errorCode: null, ...doc }; messages.push(m); return m; },
    updateOne: async (f, u, o = {}) => {
      let m = messages.find((x) => match(x, f));
      if (!m && o.upsert) { m = { _id: id(), createdAt: new Date(), readAt: null, refundedAt: null, ...u.$setOnInsert }; messages.push(m); return { upsertedCount: 1 }; }
      if (m && u.$set) apply(m, u);
      return { upsertedCount: 0, modifiedCount: m ? 1 : 0 };
    },
    updateMany: async (f, u) => { const all = messages.filter((x) => match(x, f)); all.forEach((m) => apply(m, u)); return { modifiedCount: all.length }; },
    findById: (i) => chain(() => messages.find((m) => String(m._id) === String(i)) || null),
    findOne: (f) => chain(() => messages.find((m) => match(m, f)) || null),
    findOneAndUpdate: (f, u) => chain(() => { const m = messages.find((x) => match(x, f)); if (!m) return null; apply(m, u); return { ...m }; }),
    find: (f) => chain(() => messages.filter((m) => match(m, f)).sort((a, b) => b.createdAt - a.createdAt)),
    countDocuments: async (f) => messages.filter((m) => match(m, f)).length,
    aggregate: async ([{ $match: f }]) => {
      const by = new Map();
      for (const m of messages.filter((x) => match(x, f)).sort((a, b) => b.createdAt - a.createdAt)) {
        const g = by.get(m.counterpart) || { _id: m.counterpart, last: m, unread: 0 };
        if (m.direction === 'inbound' && m.readAt == null) g.unread += 1;
        by.set(m.counterpart, g);
      }
      return [...by.values()];
    },
  };
  const PhoneNumber = {
    findOne: (f) => chain(() => lines.find((l) => match(l, f)) || null),
    updateOne: async (f, u) => { const l = lines.find((x) => match(x, f)); if (l) for (const [k, v] of Object.entries(u.$set || {})) { const p = k.split('.'); let o = l; while (p.length > 1) { const h = p.shift(); o[h] = o[h] || {}; o = o[h]; } o[p[0]] = v; } return {}; },
  };
  const Contact = { find: (f) => chain(() => contacts.filter((c) => String(c.companyId) === String(f.companyId) && c.phones.some((p) => f['phones.number'].$in.includes(p.number)))) };
  return { models: { SmsCompany, SmsMessage, PhoneNumber, Contact }, messages, wallets, lines };
}
const smsLine = (extra = {}) => ({ _id: new mongoose.Types.ObjectId(), companyId: C1, phoneNumber: '+33939000001', provider: 'twilio', twilioId: 'PN1', status: 'active', createdAt: new Date('2026-01-01'), features: { sms: true }, metadata: { smsCheckedAt: new Date(), smsWebhook: 'https://v25comporchestratorback-recette.up.railway.app/api/sms/webhooks/twilio/inbound' }, ...extra });
const twilioOk = (sent) => ({ messages: { create: async (o) => { sent.push(o); return { sid: `SM${sent.length}`, status: 'queued' }; } } });
const depsOf = (db, extra = {}) => ({ models: db.models, env: RECETTE, trialNumbers: [], twilioClient: twilioOk([]), statusCallbackUrl: () => 'https://recette.test/api/sms/webhooks/twilio/status', notify: async () => {}, ...extra });

// ---------- découpage ----------
test('découpage : 22/160 · 1 SMS ; accents GSM gardés ; ê / ç / emoji -> 70 ; 162 -> 2 parties (306) ; extension = 2', () => {
  assert.deepEqual([smsSegments('Merci Marie, à jeudi !').length, smsSegments('Merci Marie, à jeudi !').max, smsSegments('Merci Marie, à jeudi !').parts], [22, 160, 1]);
  assert.equal(smsSegments('été à Noël').encoding, 'UCS-2', 'ë hors GSM');
  assert.equal(smsSegments('été à côté').encoding, 'UCS-2', 'ô hors GSM');
  assert.equal(smsSegments('Ça va').encoding, 'GSM-7', 'Ç majuscule est GSM');
  assert.equal(smsSegments('ça va').encoding, 'UCS-2', 'ç minuscule ne l’est pas');
  assert.equal(smsSegments('ok 👍').max, 70);
  const long = 'a'.repeat(162);
  assert.deepEqual([smsSegments(long).parts, smsSegments(long).max], [2, 306]);
  assert.equal(smsSegments('€').length, 2);
  assert.equal(smsSegments('a'.repeat(160)).parts, 1);
  assert.equal(smsSegments('ê'.repeat(71)).parts, 2);
});

test('packs : 30 SMS = 5 (€ $ £), 8 $ CA ; 60/150/300 = 10/25/50 ; CAD au prorata ; autre quantité refusée', () => {
  assert.equal(smsBlockPriceCents(30, 'EUR'), 500);
  assert.equal(smsBlockPriceCents(30, 'GBP'), 500);
  assert.equal(smsBlockPriceCents(30, 'CAD'), 800);
  assert.deepEqual(smsPacksFor('USD').map((p) => [p.sms, p.priceCents]), [[60, 1000], [150, 2500], [300, 5000]]);
  assert.deepEqual(smsPacksFor('CAD').map((p) => p.priceCents), [1600, 4000, 8000]);
  for (const bad of [0, 45, -30, 3030, 'x']) assert.equal(smsBlockPriceCents(bad, 'EUR'), null);
});

// ---------- envoi ----------
test('envoi, solde 0 : bloqué (402), premier envoi signalé, rien envoyé ni débité', async () => {
  const db = fakeDb({ lines: [smsLine()], balance: null });
  const sent = [];
  await assert.rejects(S.sendSms({ companyId: C1, to: '+33612345678', body: 'Bonjour' }, depsOf(db, { twilioClient: twilioOk(sent) })), (e) => e.status === 402 && e.code === 'SMS_BALANCE_EMPTY' && e.extra.firstSend === true);
  assert.equal(sent.length, 0);
  assert.equal(db.messages.length, 0);
});

test('envoi : chaque partie décompte 1 SMS, from = ligne, statusCallback posé, solde jamais négatif', async () => {
  const db = fakeDb({ lines: [smsLine()], balance: 3 });
  const sent = [];
  const out = await S.sendSms({ companyId: C1, to: '06 12 34 56 78'.replace(/^0/, '+33'), body: 'a'.repeat(200) }, depsOf(db, { twilioClient: twilioOk(sent) }));
  assert.equal(out.balance, 1);
  assert.equal(sent[0].from, '+33939000001');
  assert.equal(sent[0].to, '+33612345678');
  assert.ok(sent[0].statusCallback.endsWith('/api/sms/webhooks/twilio/status'));
  assert.equal(out.message.parts, 2);
  await assert.rejects(S.sendSms({ companyId: C1, to: '+33612345678', body: 'b'.repeat(200) }, depsOf(db)), (e) => e.code === 'SMS_BALANCE_EMPTY' && e.extra.firstSend === false);
  assert.equal(db.wallets[0].sms, 1, 'solde inchangé après un refus');
});

test('envoi : numéro court, surtaxé refusés (règle des appels sortants) ; ligne sans SMS : 409', async () => {
  const db = fakeDb({ lines: [smsLine()], balance: 10 });
  await assert.rejects(S.sendSms({ companyId: C1, to: '36111', body: 'x' }, depsOf(db)), (e) => e.status === 422 && e.code === 'invalid_number');
  await assert.rejects(S.sendSms({ companyId: C1, to: '+33899123456', body: 'x' }, depsOf(db)), (e) => e.status === 422 && e.extra.reason === 'premium_rate');
  await assert.rejects(S.sendSms({ companyId: C1, to: '+33612345678', body: '   ' }, depsOf(db)), (e) => e.code === 'SMS_EMPTY');
  assert.equal(db.wallets[0].sms, 10);
  const noSms = fakeDb({ lines: [smsLine({ phoneNumber: '+33142000001', features: { sms: false } })], balance: 10 });
  await assert.rejects(S.sendSms({ companyId: C1, to: '+33612345678', body: 'x' }, depsOf(noSms)), (e) => e.status === 409 && e.code === 'SMS_NOT_AVAILABLE');
});

// ---------- SMS même pays uniquement (décision du fondateur du 29/11/2026, remplace l'option B « autre pays dans la limite du crédit ») ----------
const US_LINE = () => smsLine({ phoneNumber: '+16283385151' });
const noPrices = (asked = []) => ({ pricesOf: async (iso) => { asked.push(iso); return { min: 0.01, max: 0.01, unit: 'USD' }; } });

test('même pays : ligne US -> Tunisie, France, Allemagne refusés 422 SMS_COUNTRY_MISMATCH, avant Twilio, sans débit ni message', async () => {
  const db = fakeDb({ lines: [US_LINE()], balance: 30 });
  const sent = [];
  for (const to of ['+21620123456', '+33623984708', '+4915112345678']) {
    await assert.rejects(S.sendSms({ companyId: C1, to, body: 'a'.repeat(200) }, depsOf(db, { twilioClient: twilioOk(sent), priceCache: noPrices() })),
      (e) => e.status === 422 && e.code === 'SMS_COUNTRY_MISMATCH' && e.extra.lineIso === 'US' && /même pays : États-Unis/.test(e.message)
        && /same country: United States/.test(e.extra.messageEn) && /mismo país/.test(e.extra.messageEs) && /البلد نفسه/.test(e.extra.messageAr));
  }
  assert.equal(sent.length, 0);
  assert.equal(db.wallets[0].sms, 30);
  assert.equal(db.messages.length, 0);
});

test('même pays : US -> CA refusé (pays exact, +1 partagé) ; US -> US accepté, 1 SMS par partie, prix jamais lus', async () => {
  const db = fakeDb({ lines: [US_LINE()], balance: 10 });
  const sent = []; const asked = [];
  await assert.rejects(S.sendSms({ companyId: C1, to: '+14165550123', body: 'x' }, depsOf(db, { twilioClient: twilioOk(sent), priceCache: noPrices(asked) })),
    (e) => e.status === 422 && e.code === 'SMS_COUNTRY_MISMATCH' && e.extra.lineIso === 'US' && e.extra.destinationIso === 'CA');
  const out = await S.sendSms({ companyId: C1, to: '+14155550123', body: 'a'.repeat(200) }, depsOf(db, { twilioClient: twilioOk(sent), priceCache: noPrices(asked) }));
  assert.equal(sent.length, 1);
  assert.deepEqual([out.message.parts, out.message.charged, out.message.ratePerPart, out.balance], [2, 2, 1, 8]);
  assert.deepEqual(asked, []);
  const ca = fakeDb({ lines: [smsLine({ phoneNumber: '+14165550100' })], balance: 5 });
  await assert.rejects(S.sendSms({ companyId: C1, to: '+14155550123', body: 'x' }, depsOf(ca)), (e) => e.code === 'SMS_COUNTRY_MISMATCH' && e.extra.lineIso === 'CA' && /Canada/.test(e.message));
  await S.sendSms({ companyId: C1, to: '+15145550199', body: 'x' }, depsOf(ca));
  assert.equal(ca.wallets[0].sms, 4, 'CA -> CA : 1');
});

test('même pays : +1 dont le pays est indéterminé (indicatif régional 200) -> refusé, jamais deviné US', async () => {
  assert.equal(S.smsCountryOf('+12005550123'), null);
  const db = fakeDb({ lines: [US_LINE()], balance: 10 });
  const sent = [];
  await assert.rejects(S.sendSms({ companyId: C1, to: '+12005550123', body: 'x' }, depsOf(db, { twilioClient: twilioOk(sent) })),
    (e) => e.status === 422 && e.code === 'SMS_COUNTRY_MISMATCH' && e.extra.lineIso === 'US' && e.extra.destinationIso === null);
  assert.equal(sent.length, 0);
  assert.equal(db.wallets[0].sms, 10);
});

test('même pays : ligne française -> GB refusé ; FR -> FR 1 SMS ; surtaxé / invalide toujours refusés avec leur propre code', async () => {
  const db = fakeDb({ lines: [smsLine()], balance: 10 });
  await assert.rejects(S.sendSms({ companyId: C1, to: '+447700900123', body: 'x' }, depsOf(db)), (e) => e.code === 'SMS_COUNTRY_MISMATCH' && e.extra.lineIso === 'FR' && /France/.test(e.message));
  await S.sendSms({ companyId: C1, to: '+33623984708', body: 'x' }, depsOf(db));
  assert.equal(db.wallets[0].sms, 9);
  await assert.rejects(S.sendSms({ companyId: C1, to: '+33899123456', body: 'x' }, depsOf(db)), (e) => e.status === 422 && e.extra.reason === 'premium_rate');
  await assert.rejects(S.sendSms({ companyId: C1, to: '+882123456789', body: 'x' }, depsOf(db)), (e) => e.status === 422 && e.extra.reason === 'premium_rate');
  await assert.rejects(S.sendSms({ companyId: C1, to: '+0612', body: 'x' }, depsOf(db)), (e) => e.status === 422 && e.code === 'invalid_number');
  assert.equal(db.wallets[0].sms, 9);
});

test('même pays : pays exact (smsCountryOf / sameSmsCountry)', () => {
  assert.equal(S.smsCountryOf('+16283383880'), 'US');
  assert.equal(S.smsCountryOf('+14165550123'), 'CA');
  assert.equal(S.smsCountryOf('+447700900123'), 'GB', 'plage fictive Ofcom : repli sur la table des indicatifs');
  assert.equal(S.sameSmsCountry('+16283383880', '+12125550123').same, true);
  assert.equal(S.sameSmsCountry('+16283383880', '+14165550123').same, false);
  assert.equal(S.sameSmsCountry('+33612345678', '+33142000001').same, true);
  assert.equal(S.sameSmsCountry('+262692123456', '+33612345678').same, false, 'La Réunion ≠ France métropolitaine');
});

test('devis : même pays 1 SMS par partie ; autre pays allowed:false + SMS_COUNTRY_MISMATCH (200) ; segments bornés ; rien débité', async () => {
  const db = fakeDb({ lines: [US_LINE()], balance: 30 });
  const q = await S.quoteSms({ companyId: C1, to: '+21620123456', segments: 5 }, depsOf(db));
  assert.equal(q.allowed, false);
  assert.equal(q.code, 'SMS_COUNTRY_MISMATCH');
  assert.deepEqual([q.to, q.sameCountry, q.lineIso, q.destinationIso, q.balance], ['+21620123456', false, 'US', 'TN', 30]);
  assert.match(q.message, /même pays : États-Unis/);
  const ca = await S.quoteSms({ companyId: C1, to: '+14165550123' }, depsOf(db));
  assert.deepEqual([ca.allowed, ca.destinationIso], [false, 'CA']);
  const same = await S.quoteSms({ companyId: C1, to: '+14155550123', segments: 3 }, depsOf(db));
  assert.deepEqual([same.allowed, same.sameCountry, same.ratePerPart, same.parts, same.total, same.enough], [true, true, 1, 3, 3, true]);
  await assert.rejects(S.quoteSms({ companyId: C1, to: '+14155550123', segments: 11 }, depsOf(db)), (e) => e.status === 400);
  await assert.rejects(S.quoteSms({ companyId: C1, to: '+33899123456' }, depsOf(db)), (e) => e.status === 422 && e.extra.reason === 'premium_rate');
  assert.equal(db.wallets[0].sms, 30, 'un devis ne débite rien');
});

test('route POST /send : autre pays -> 422 SMS_COUNTRY_MISMATCH avec pays et textes', async () => {
  const db = fakeDb({ lines: [US_LINE()], balance: 30 });
  const c = createSmsController({ guard: async () => ({ userId: 'u1' }), service: { sendSms: (a) => S.sendSms(a, depsOf(db)) } });
  const res = { code: 200, body: null, status(n) { this.code = n; return this; }, json(b) { this.body = b; return this; } };
  await c.send({ body: { companyId: C1, to: '+33623984708', body: 'x' }, user: { userId: 'u1' } }, res);
  assert.equal(res.code, 422);
  assert.deepEqual([res.body.code, res.body.lineIso, res.body.destinationIso], ['SMS_COUNTRY_MISMATCH', 'US', 'FR']);
  assert.match(res.body.messageEn, /same country/);
  assert.equal(db.wallets[0].sms, 30);
});

test('route GET /quote : société vérifiée, paramètres transmis', async () => {
  const calls = [];
  const c = createSmsController({ guard: async () => ({ userId: 'u1' }), service: { quoteSms: async (a) => { calls.push(a); return { total: 11 }; } } });
  const out = {}; const r = { status(n) { out.status = n; return r; }, json(b) { out.body = b; return r; } };
  await c.quote({ query: { companyId: C1, to: '+33623984708', segments: '2' } }, r);
  assert.deepEqual(calls[0], { companyId: C1, to: '+33623984708', segments: '2' });
  assert.deepEqual(out.body, { success: true, data: { total: 11 } });
});

test('envoi refusé par Twilio : 502, SMS rendus une fois, message en échec', async () => {
  const db = fakeDb({ lines: [smsLine()], balance: 5 });
  const twilioClient = { messages: { create: async () => { const e = new Error('blocked'); e.code = 30034; throw e; } } };
  await assert.rejects(S.sendSms({ companyId: C1, to: '+33612345678', body: 'x' }, depsOf(db, { twilioClient })), (e) => e.status === 502 && e.code === 'SMS_SEND_FAILED');
  assert.equal(db.wallets[0].sms, 5);
  assert.equal(db.messages[0].status, 'failed');
  assert.ok(db.messages[0].refundedAt);
  await S.refundMessage(db.messages[0]._id, depsOf(db));
  assert.equal(db.wallets[0].sms, 5, 'pas de second remboursement');
});

test('statuts : distribué conservé (pas de retour à « sent »), « failed » rend les SMS une seule fois', async () => {
  const db = fakeDb({ lines: [smsLine()], balance: 4 });
  const sent = [];
  await S.sendSms({ companyId: C1, to: '+33612345678', body: 'x' }, depsOf(db, { twilioClient: twilioOk(sent) }));
  await S.applyStatusCallback({ MessageSid: 'SM1', MessageStatus: 'delivered' }, depsOf(db));
  await S.applyStatusCallback({ MessageSid: 'SM1', MessageStatus: 'sent' }, depsOf(db));
  assert.equal(db.messages[0].status, 'delivered');
  await S.sendSms({ companyId: C1, to: '+33612345678', body: 'y' }, depsOf(db, { twilioClient: twilioOk(sent) }));
  assert.equal(db.wallets[0].sms, 2);
  await S.applyStatusCallback({ MessageSid: 'SM2', MessageStatus: 'failed', ErrorCode: '30005' }, depsOf(db));
  await S.applyStatusCallback({ MessageSid: 'SM2', MessageStatus: 'failed' }, depsOf(db));
  assert.equal(db.wallets[0].sms, 3);
  assert.equal(db.messages[1].errorCode, '30005');
});

// ---------- réception ----------
test('SMS entrant : enregistré une fois, gratuit, nom du contact HARX, notification une fois ; ligne inconnue ignorée', async () => {
  const contacts = [{ _id: 'k1', companyId: C1, firstName: 'Marie', lastName: 'Dupont', phones: [{ number: '+33623984708' }] }];
  const db = fakeDb({ lines: [smsLine()], balance: 0, contacts });
  const notified = [];
  const deps = depsOf(db, { notify: async (p) => notified.push(p) });
  const body = { To: '+33939000001', From: '+33623984708', Body: 'Parfait, à jeudi 10 h alors.', MessageSid: 'SMin1', NumSegments: '1' };
  assert.equal((await S.recordInbound(body, deps)).inserted, true);
  assert.equal((await S.recordInbound(body, deps)).inserted, false);
  assert.equal(db.messages.length, 1);
  assert.equal(db.wallets[0].sms, 0, 'reçus gratuits');
  assert.deepEqual(notified.map((n) => n.name), ['Marie Dupont']);
  assert.equal((await S.recordInbound({ ...body, To: '+33939999999', MessageSid: 'SMin2' }, deps)).reason, 'unknown_line');
  const status = await S.smsStatus(C1, deps);
  assert.deepEqual([status.available, status.unread, status.balance, status.countryPrefix], [true, 1, 0, '+33']);
  const convs = await S.listConversations(C1, deps);
  assert.equal(convs[0].name, 'Marie Dupont');
  assert.equal(convs[0].unread, 1);
  await S.markConversationRead(C1, '+33623984708', deps);
  assert.equal((await S.smsStatus(C1, deps)).unread, 0);
  const thread = await S.listMessages(C1, '+33623984708', deps);
  assert.equal(thread.messages[0].body, 'Parfait, à jeudi 10 h alors.');
});

test('push SMS : le titre dit qui écrit, jamais le texte du SMS', () => {
  const p = smsPayload({ from: '+33623984708', name: 'Marie Dupont', messageId: 'm1', language: 'fr' });
  assert.equal(p.title, 'Nouveau SMS de Marie Dupont');
  assert.equal(p.url, '/app/sms');
  assert.equal(smsPayload({ from: '+15551234567', language: 'en' }).title, 'New text from +15551234567');
});

// ---------- webhooks et routes ----------
test('webhooks : sans signature Twilio valide, 403 et rien d’enregistré ; signés : TwiML vide / 204', async () => {
  const calls = [];
  const c = createSmsController({ signatureValid: (req) => req.headers['x-twilio-signature'] === 'ok', service: { recordInbound: async (b) => calls.push(['in', b]), applyStatusCallback: async (b) => calls.push(['st', b]) } });
  const res = () => ({ code: 200, body: null, status(x) { this.code = x; return this; }, type() { return this; }, send(x) { this.body = x; return this; }, end() { return this; } });
  const r1 = res(); await c.inboundWebhook({ headers: {}, body: { MessageSid: 'x' } }, r1);
  assert.equal(r1.code, 403);
  const r2 = res(); await c.inboundWebhook({ headers: { 'x-twilio-signature': 'ok' }, body: { MessageSid: 'x' } }, r2);
  assert.match(r2.body, /<Response><\/Response>/);
  const r3 = res(); await c.statusWebhook({ headers: { 'x-twilio-signature': 'ok' }, body: {} }, r3);
  assert.equal(r3.code, 204);
  assert.equal(calls.length, 2);
});

test('routes : société d’un autre compte refusée par la garde avant toute lecture', async () => {
  let read = false;
  const c = createSmsController({ guard: async (req, res) => { res.status(403).json({ code: 'forbidden' }); return null; }, service: { smsStatus: async () => { read = true; } } });
  const r = { status(x) { this.code = x; return this; }, json(x) { this.body = x; return this; } };
  await c.status({ query: { companyId: 'autre' } }, r);
  assert.equal(r.code, 403);
  assert.equal(read, false);
});

// ---------- branchement smsUrl (compte Twilio partagé avec la production) ----------
test('smsUrl : posée seulement sur un numéro dont la voix pointe vers CET environnement ; production, essai, voix vide : jamais', async () => {
  const own = 'https://v25comporchestratorback-recette.up.railway.app/api/phone-numbers/webhooks/twilio/inbound-call';
  const prod = 'https://v25comporchestratorback-production.up.railway.app/api/phone-numbers/webhooks/twilio/inbound-call';
  assert.equal(smsWebhookRefusal({ voiceUrl: prod }, { env: RECETTE }), 'foreign_env');
  assert.equal(smsWebhookRefusal({ voiceUrl: '' }, { env: RECETTE }), 'not_ours');
  assert.equal(smsWebhookRefusal({ voiceUrl: 'https://v25comporchestratorback-recette.up.railway.app/api/trial-call/voice' }, { env: RECETTE }), 'trial');
  assert.equal(smsWebhookRefusal({ voiceUrl: own, phoneNumber: '+13503536867' }, { env: RECETTE, trialNumbers: ['+13503536867'] }), 'trial');
  for (const [voiceUrl, expectUpdate] of [[prod, false], [own, true], ['', false]]) {
    const updates = [];
    const client = { incomingPhoneNumbers: () => ({ fetch: async () => ({ phoneNumber: '+33939000001', capabilities: { sms: true }, voiceUrl, smsUrl: '' }), update: async (u) => updates.push(u) }) };
    const db = fakeDb({ lines: [smsLine({ metadata: {} })] });
    const out = await syncLineSms({ twilioClient: client, PhoneNumber: db.models.PhoneNumber, line: db.lines[0], env: RECETTE, log: { log() {}, warn() {} } });
    assert.equal(out.sms, true);
    assert.equal(updates.length, expectUpdate ? 1 : 0, voiceUrl || '(vide)');
    if (expectUpdate) assert.deepEqual(updates[0], { smsUrl: 'https://v25comporchestratorback-recette.up.railway.app/api/sms/webhooks/twilio/inbound', smsMethod: 'POST' });
    assert.ok(db.lines[0].metadata.smsCheckedAt);
  }
});

test('capacité relue chez Twilio pour une ligne ancienne marquée « sms: true » d’office : +331 -> sans SMS', async () => {
  const client = { incomingPhoneNumbers: () => ({ fetch: async () => ({ capabilities: { sms: false, voice: true }, voiceUrl: '' }), update: async () => { throw new Error('jamais'); } }) };
  const db = fakeDb({ lines: [smsLine({ phoneNumber: '+33142000001', features: { sms: true }, metadata: {} })], balance: 0 });
  const st = await S.smsStatus(C1, { ...depsOf(db), twilioClient: client });
  assert.equal(st.available, false);
  assert.equal(db.lines[0].features.sms, false);
});

// ---------- recherche ----------
test('recherche France : +339 avec SMS ajoutés aux géographiques, même avec une ville ; les deux options alternées', async () => {
  const saved = phoneNumberService.twilioClient;
  const cap = (sms) => ({ voice: true, SMS: sms, MMS: false });
  phoneNumberService.twilioClient = {
    availablePhoneNumbers: () => ({
      local: { list: async (o) => (o.contains === '+339' ? (assert.equal(o.smsEnabled, true), [{ phoneNumber: '+33939000001', capabilities: cap(true) }, { phoneNumber: '+33939000002', capabilities: cap(true) }]) : o.contains ? [] : [{ phoneNumber: '+33142000001', locality: 'Paris', capabilities: cap(false) }, { phoneNumber: '+33142000002', locality: 'Paris', capabilities: cap(false) }, { phoneNumber: '+33939000099', capabilities: cap(false) }]) },
      national: { list: async () => { throw Object.assign(new Error('not found'), { status: 404 }); } },
    }),
  };
  try {
    const out = await phoneNumberService.searchTwilioNumbers({ countryCode: 'FR', locality: 'Paris' });
    assert.deepEqual(out.map((n) => [n.phoneNumber, n.sms]), [['+33939000001', true], ['+33142000001', false], ['+33939000002', true], ['+33142000002', false]]);
    assert.equal(out[0].capabilities.sms, true);
  } finally { phoneNumberService.twilioClient = saved; }
});

test('recherche Royaume-Uni : mobiles +447 avec SMS en plus des géographiques, jamais +4470', async () => {
  const saved = phoneNumberService.twilioClient;
  phoneNumberService.twilioClient = {
    availablePhoneNumbers: () => ({
      local: { list: async () => [{ phoneNumber: '+442079460001', capabilities: { voice: true, SMS: false } }] },
      mobile: { list: async () => [{ phoneNumber: '+447700900101', capabilities: { voice: true, SMS: true } }, { phoneNumber: '+447012345678', capabilities: { voice: true, SMS: true } }] },
    }),
  };
  try {
    const out = await phoneNumberService.searchTwilioNumbers({ countryCode: 'GB' });
    assert.deepEqual(out.map((n) => [n.phoneNumber, n.sms, n.type]), [['+447700900101', true, 'mobile'], ['+442079460001', false, 'local']]);
  } finally { phoneNumberService.twilioClient = saved; }
});

test('stock : les 09 restent en tête avec une ville ; Traveler France accepte +339 ; alternance', () => {
  const merged = mergeSearchResults({ inventory: [{ phoneNumber: '+33939242640' }, { phoneNumber: '+33412345678' }], numbers: [], countryCode: 'FR', locality: 'Paris' });
  assert.deepEqual(merged.map((n) => n.phoneNumber), ['+33939242640']);
  assert.equal(travelerNumberCountry('+33939000001'), 'FR');
  assert.equal(travelerNumberCountry('+33612345678'), null);
  assert.deepEqual(interleaveBySms([{ sms: false, i: 1 }, { sms: false, i: 2 }, { sms: true, i: 3 }]).map((x) => x.i), [3, 1, 2]);
});

// ---------- journal ----------
test('journal SMS : pack = recharge, envoi = -parties, refusé rendu absent, reçu absent', () => {
  const { rows } = buildSmsRows({
    payments: [{ _id: 'p1', status: 'succeeded', purpose: 'sms_purchase', quantity: 150, fulfilledAt: new Date('2026-11-28T10:00:00Z'), amount: 2500, currency: 'EUR', provider: 'stripe' }],
    messages: [
      { _id: 'm1', direction: 'outbound', charged: 2, createdAt: new Date('2026-11-28T11:00:00Z'), counterpart: '+33612345678', status: 'delivered' },
      { _id: 'm2', direction: 'outbound', charged: 1, refundedAt: new Date(), createdAt: new Date('2026-11-28T11:05:00Z') },
      { _id: 'm3', direction: 'inbound', charged: 0, createdAt: new Date('2026-11-28T11:06:00Z') },
    ],
  });
  assert.deepEqual(rows.map((r) => [r.nature, r.quantity]), [['recharge', 150], ['consommation', -2]]);
  assert.match(rows[1].reference.counterpart, /^•+78$/);
  assert.deepEqual([rows[1].reference.parts, rows[1].reference.charged, rows[1].reference.ratePerPart], [2, 2, 1]);
});

test('journal SMS : envoi vers un autre pays = -SMS débités (parties × SMS par partie), pays visible', () => {
  const { rows } = buildSmsRows({ payments: [], messages: [{ _id: 'm9', direction: 'outbound', parts: 2, charged: 22, ratePerPart: 11, destinationIso: 'FR', createdAt: new Date('2026-11-29T11:00:00Z'), counterpart: '+33623984708', status: 'delivered' }] });
  assert.equal(rows[0].quantity, -22);
  assert.deepEqual([rows[0].reference.parts, rows[0].reference.charged, rows[0].reference.ratePerPart, rows[0].reference.destinationIso], [2, 22, 11, 'FR']);
});
