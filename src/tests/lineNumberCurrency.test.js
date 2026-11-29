// Run: JWT_SECRET=t node --test src/tests/lineNumberCurrency.test.js
// Devise des achats de la fenêtre « Recharger » (pack de SMS, minutes, jetons, pack minutes + jetons) : PAYS DU NUMÉRO de la ligne
// active (US -> USD, GB -> GBP, FR/UE -> EUR), même règle que NOMAD Traveler. Constat du 29/11/2026 : société inscrite au Royaume-Uni,
// Traveler payé en £ pour un +447 refusé par Twilio, ligne active +1 628… : packs affichés en £ au lieu de $.
// Canada : pas de changement (chaîne existante : Traveler, client Stripe, pays de la société), règle à trancher par le fondateur.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';

process.env.JWT_SECRET = process.env.JWT_SECRET || 't';
const { offerPurchaseCurrency, lineNumberCurrency, currencyOfLineNumbers } = await import('../services/purchaseCurrency.js');

const req = () => ({ headers: { authorization: `Bearer ${jwt.sign({ userId: 'u1' }, process.env.JWT_SECRET)}` } });
const deps = (over = {}) => ({ lookup: async () => 'GB', customerCurrency: async () => 'gbp', travelerCurrency: async () => 'GBP', dbReady: () => true, ...over });

test('pays du numéro -> devise : US -> USD, GB -> GBP, FR / UE -> EUR ; Canada et numéro illisible -> null (chaîne existante)', () => {
  assert.equal(currencyOfLineNumbers(['+16283385151']), 'USD');
  assert.equal(currencyOfLineNumbers(['+442046522552']), 'GBP');
  assert.equal(currencyOfLineNumbers(['+447911123456']), 'GBP');
  assert.equal(currencyOfLineNumbers(['+447624123456']), 'GBP', '+44 rattaché à l\'île de Man : livre sterling');
  assert.equal(currencyOfLineNumbers(['+33939000000']), 'EUR');
  assert.equal(currencyOfLineNumbers(['+18095551234']), null, 'autre pays du +1 : chaîne existante');
  assert.equal(currencyOfLineNumbers(['+4930123456']), 'EUR');
  assert.equal(currencyOfLineNumbers(['+14314507791']), null, 'Canada (Manitoba) : non tranché');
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

test('pas de devise de ligne (aucune ligne, Canada, lecture impossible) : chaîne existante inchangée', async () => {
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
