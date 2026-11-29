// Run: JWT_SECRET=t node --test src/tests/lineNumberCurrency.test.js
// Devise des achats de la fenêtre « Recharger » (pack de SMS, minutes, jetons, pack minutes + jetons) : PAYS DU NUMÉRO de la ligne
// active (US -> USD, GB -> GBP, FR/UE -> EUR), même règle que NOMAD Traveler. Constat du 29/11/2026 : société inscrite au Royaume-Uni,
// Traveler payé en £ pour un +447 refusé par Twilio, ligne active +1 628… : packs affichés en £ au lieu de $.
// Canada (décision du fondateur du 29/11) : dollars canadiens, aux montants CAD existants (30 min = 8 $ CA, 30 SMS = 8 $ CA).
// Lignes de plusieurs pays : devise de la LIGNE ACHETÉE (phoneNumberId envoyé par le portail, vérifié sur la société).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = process.env.JWT_SECRET || 't';
const { offerPurchaseCurrency, lineNumberCurrency, currencyOfLineNumbers } = await import('../services/purchaseCurrency.js');

const req = () => ({ headers: { authorization: `Bearer ${jwt.sign({ userId: 'u1' }, process.env.JWT_SECRET)}` } });
const deps = (over = {}) => ({ lookup: async () => 'GB', customerCurrency: async () => 'gbp', travelerCurrency: async () => 'GBP', dbReady: () => true, ...over });

test('pays du numéro -> devise : US -> USD, GB -> GBP, FR / UE -> EUR, Canada -> CAD ; numéro illisible -> null (chaîne existante)', () => {
  assert.equal(currencyOfLineNumbers(['+16283385151']), 'USD');
  assert.equal(currencyOfLineNumbers(['+442046522552']), 'GBP');
  assert.equal(currencyOfLineNumbers(['+447911123456']), 'GBP');
  assert.equal(currencyOfLineNumbers(['+447624123456']), 'GBP', '+44 rattaché à l\'île de Man : livre sterling');
  assert.equal(currencyOfLineNumbers(['+33939000000']), 'EUR');
  assert.equal(currencyOfLineNumbers(['+18095551234']), null, 'autre pays du +1 : chaîne existante');
  assert.equal(currencyOfLineNumbers(['+4930123456']), 'EUR');
  assert.equal(currencyOfLineNumbers(['+14314507791']), 'CAD', 'Canada (Manitoba) : dollars canadiens (décision du 29/11)');
  assert.equal(currencyOfLineNumbers([]), null);
  assert.equal(currencyOfLineNumbers(['n/a']), null);
});

test('plusieurs lignes : une seule devise commune, sinon null (centre multi-pays : chaîne existante)', () => {
  assert.equal(currencyOfLineNumbers(['+16283385151', '+13503536867']), 'USD');
  assert.equal(currencyOfLineNumbers(['+16283385151', '+442046522552']), null);
});

test('constat du 29/11 : société UK, Traveler payé en £, ligne active US -> USD (packs SMS, minutes, jetons)', async () => {
  assert.equal(await offerPurchaseCurrency(req(), 'c1', deps({ lineCurrency: async () => 'USD' })), 'USD');
});

test('la devise de la ligne passe avant Traveler, client Stripe et pays de la société', async () => {
  assert.equal(await offerPurchaseCurrency(req(), 'c1', deps({ lookup: async () => 'US', customerCurrency: async () => 'usd', travelerCurrency: async () => 'USD', lineCurrency: async () => 'GBP' })), 'GBP');
  assert.equal(await offerPurchaseCurrency(req(), 'c1', deps({ lineCurrency: async () => 'EUR' })), 'EUR');
});

test('pas de devise de ligne (aucune ligne, lecture impossible) : chaîne existante inchangée', async () => {
  assert.equal(await offerPurchaseCurrency(req(), 'c1', deps({ lineCurrency: async () => null, travelerCurrency: async () => 'GBP' })), 'GBP');
  assert.equal(await offerPurchaseCurrency(req(), 'c1', deps({ lineCurrency: async () => { throw new Error('db'); }, travelerCurrency: async () => null, customerCurrency: async () => 'cad' })), 'CAD');
});

test('appelant non identifié ou d\'une autre société : EUR, la ligne n\'est jamais lue', async () => {
  let read = false;
  const lineCurrency = async () => { read = true; return 'USD'; };
  assert.equal(await offerPurchaseCurrency({ headers: {} }, 'c1', deps({ lineCurrency })), 'EUR');
  assert.equal(await offerPurchaseCurrency(req(), 'c1', deps({ lookup: async () => { throw new Error('forbidden'); }, lineCurrency })), 'EUR');
  assert.equal(read, false);
});

test('lineNumberCurrency lit les lignes ACTIVES de la société demandée', async () => {
  let filter;
  const PhoneNumber = { find: (f) => { filter = f; return { select: () => ({ lean: async () => [{ phoneNumber: '+16283385151' }] }) }; } };
  assert.equal(await lineNumberCurrency('6b0b661804be802031a73e80', { PhoneNumber }), 'USD');
  assert.equal(String(filter.companyId), '6b0b661804be802031a73e80');
  assert.equal(filter.status, 'active');
  assert.equal(await lineNumberCurrency('pas-un-id', { PhoneNumber }), null);
});

const { smsBlockPriceCents, smsPacksFor } = await import('../services/smsOffers.js');
const { computeMinutesPurchaseCents } = await import('../services/platformPricingService.js');

test('ligne canadienne : CAD aux montants CAD existants (30 min = 8 $ CA ; SMS 30 / 60 / 150 / 300 = 8 / 16 / 40 / 80 $ CA)', async () => {
  const c = await offerPurchaseCurrency(req(), 'c1', deps({ lookup: async () => 'GB', lineCurrency: async () => currencyOfLineNumbers(['+14314507791']) }));
  assert.equal(c, 'CAD');
  assert.equal(await computeMinutesPurchaseCents(30, c), 800);
  assert.equal(smsBlockPriceCents(30, c), 800);
  assert.deepEqual(smsPacksFor(c).map((p) => p.priceCents), [1600, 4000, 8000]);
});

const PN_US = '64b0000000000000000000d1';
const PN_GB = '64b0000000000000000000d2';
const COMPANY = '6b0b661804be802031a73e80';
function fakePhoneNumber(rows) {
  const calls = [];
  return {
    calls,
    find: (f) => { calls.push(['find', f]); return { select: () => ({ lean: async () => rows.filter((r) => r.status === 'active') }) }; },
    findOne: (f) => { calls.push(['findOne', f]); return { select: () => ({ lean: async () => rows.find((r) => String(r._id) === String(f._id) && String(r.companyId) === String(f.companyId) && r.status === f.status) || null }) }; },
  };
}

test('lignes de plusieurs pays : devise de la LIGNE ACHETÉE (phoneNumberId de la société, active)', async () => {
  const PhoneNumber = fakePhoneNumber([
    { _id: PN_US, companyId: COMPANY, status: 'active', phoneNumber: '+16283385151' },
    { _id: PN_GB, companyId: COMPANY, status: 'active', phoneNumber: '+442046522552' },
  ]);
  assert.equal(await lineNumberCurrency(COMPANY, { PhoneNumber }), null, 'sans ligne précisée : devises différentes -> chaîne existante');
  assert.equal(await lineNumberCurrency(COMPANY, { PhoneNumber }, { phoneNumberId: PN_US }), 'USD');
  assert.equal(await lineNumberCurrency(COMPANY, { PhoneNumber }, { phoneNumberId: PN_GB }), 'GBP');
  const one = PhoneNumber.calls.find(([k]) => k === 'findOne')[1];
  assert.equal(String(one.companyId), COMPANY, 'la ligne doit appartenir à la société');
  assert.equal(one.status, 'active');
});

test('ligne précisée inconnue, d\'une autre société ou identifiant invalide : règle actuelle (toutes les lignes actives)', async () => {
  const PhoneNumber = fakePhoneNumber([
    { _id: PN_US, companyId: '64b0000000000000000000ff', status: 'active', phoneNumber: '+16283385151' },
    { _id: PN_GB, companyId: COMPANY, status: 'active', phoneNumber: '+442046522552' },
  ]);
  // find() renvoie ici toutes les lignes actives simulées ; on vérifie seulement que la ligne étrangère n'est pas retenue seule.
  const onlyGb = fakePhoneNumber([{ _id: PN_GB, companyId: COMPANY, status: 'active', phoneNumber: '+442046522552' }]);
  assert.equal(await lineNumberCurrency(COMPANY, { PhoneNumber: onlyGb }, { phoneNumberId: PN_US }), 'GBP', 'ligne d\'une autre société ignorée');
  assert.equal(await lineNumberCurrency(COMPANY, { PhoneNumber: onlyGb }, { phoneNumberId: 'pas-un-id' }), 'GBP');
  assert.equal(await lineNumberCurrency(COMPANY, { PhoneNumber }, { phoneNumberId: PN_US }), null, 'jamais la devise de la ligne d\'autrui');
});

test('offerPurchaseCurrency transmet la ligne achetée (phoneNumberId) à la lecture de la devise de ligne', async () => {
  let seen;
  const c = await offerPurchaseCurrency(req(), 'c1', deps({ phoneNumberId: PN_US, lineCurrency: async (_id, _deps, opts) => { seen = opts?.phoneNumberId; return 'USD'; } }));
  assert.equal(c, 'USD');
  assert.equal(seen, PN_US);
});
