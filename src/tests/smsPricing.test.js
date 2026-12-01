// Run: node --test src/tests/smsPricing.test.js
// Prix Twilio des SMS sortants (29/11/2026) : résumé hors numéros courts, règle ceil(destination / ligne), cache, diagnostic en lecture
// seule (prix + géopermissions). Twilio SIMULÉ (aucun réseau, aucun envoi).
import { test } from 'node:test';
import assert from 'node:assert/strict';

const P = await import('../services/smsPricing.js');
const R = await import('../services/twilioSmsReport.js');

const country = (iso, prices, unit = 'USD') => ({
  isoCountry: iso, priceUnit: unit,
  outboundSmsPrices: prices.map(([carrier, rows]) => ({ carrier, prices: rows.map(([numberType, currentPrice]) => ({ numberType, basePrice: currentPrice, currentPrice })) })),
});
const US = country('US', [['AT&T', [['local', 0.0083], ['toll free', 0.0083], ['shortcode', 0.0035]]], ['Verizon', [['local', 0.0079], ['shortcode', 0.002]]]]);
const FR = country('FR', [['Orange', [['local', 0.0798], ['mobile', 0.0798]]], ['Free', [['local', 0.0812]]]]);

test('résumé des prix : hors numéros courts, min / max sur les opérateurs, par type', () => {
  const s = P.outboundSmsPrices(US);
  assert.equal(s.iso, 'US');
  assert.equal(s.min, 0.0079);
  assert.equal(s.max, 0.0083);
  assert.deepEqual(s.byType, { local: { min: 0.0079, max: 0.0083 }, 'toll free': { min: 0.0083, max: 0.0083 } });
  assert.equal(P.outboundSmsPrices({}).min, null);
  assert.equal(P.outboundSmsPrices(country('XX', [['a', [['shortcode', 0.1]]]])).max, null, 'numéros courts seuls : aucun prix');
});

test('règle option B (29/11) : max(1, ceil(prix USD destination / (0,1667 × 0,5))) ; valeurs relevées le 29/11', () => {
  assert.equal(P.SMS_REFERENCE_PRICE_USD, 0.1667);
  assert.equal(P.MAX_TWILIO_SHARE, 0.5);
  const expected = { US: [0.0083, 1], CA: [0.0083, 1], PT: [0.0501, 1], GB: [0.056, 1], CH: [0.0769, 1], FR: [0.0798, 1], ES: [0.0875, 2], IT: [0.0927, 2], BE: [0.1113, 2], DE: [0.112, 2], MA: [0.2244, 3], DZ: [0.273, 4], CI: [0.4925, 6], TN: [0.5379, 7], SN: [0.5506, 7] };
  for (const [iso, [price, n]] of Object.entries(expected)) assert.equal(P.smsRatePerPart(price), n, iso);
  assert.equal(P.smsRatePerPart(0.16670), 2);
  assert.equal(P.smsRatePerPart(0.08335), 1, 'pile 50 % : 1 (flottants arrondis)');
  assert.equal(P.smsRatePerPart(0.0798, 'EUR'), null, 'prix hors USD : illisible');
  assert.equal(P.smsRatePerPart(null), null);
  assert.equal(P.smsRatePerPart(0), null);
});

test('cache : un appel Twilio par pays pendant la durée de vie ; échec non mis en cache ; ISO invalide refusé', async () => {
  let t = 0; const calls = [];
  let fail = true;
  const cache = P.createPriceCache({ now: () => t, ttlMs: 1000, fetchCountry: async (iso) => { calls.push(iso); if (iso === 'FR' && fail) throw new Error('down'); return iso === 'US' ? US : FR; } });
  assert.deepEqual(await cache.pricesOf('us'), { min: 0.0079, max: 0.0083, unit: 'USD' });
  await cache.pricesOf('US');
  assert.deepEqual(calls, ['US']);
  assert.equal(await cache.pricesOf('FR'), null);
  fail = false;
  assert.equal((await cache.pricesOf('FR')).max, 0.0812, 'relu après un échec');
  t = 2000; await cache.pricesOf('US');
  assert.deepEqual(calls, ['US', 'FR', 'FR', 'US'], 'relu après expiration');
  assert.equal(await cache.pricesOf('France'), null);
});

test('diagnostic : prix des pays relevés (lecture seule) et SMS décomptés depuis une ligne US', async () => {
  const lines = [];
  const c = { pricing: { v1: { messaging: { countries: (iso) => ({ fetch: async () => { if (iso === 'MA') throw Object.assign(new Error('nope'), { status: 404 }); return iso === 'US' ? US : FR; } }) } } } };
  await R.logSmsPrices({ c, log: (l) => lines.push(l), countries: ['US', 'FR', 'MA'] });
  assert.match(lines.find((l) => l.includes('sortant US')), /min=0.0079 max=0.0083 USD .*-> 1 SMS par partie/);
  assert.match(lines.find((l) => l.includes('sortant FR')), /max=0.0812 .*-> 1 SMS par partie/);
  assert.ok(lines.some((l) => /prix SMS MA illisible : 404/.test(l)));
});

test('diagnostic : géopermissions SMS lues pays par pays ; API absente signalée', async () => {
  const lines = [];
  const asked = [];
  const c = { accounts: { v1: { messagingGeopermissions: { fetch: async ({ countryCode }) => { asked.push(countryCode); return { permissions: [{ country_code: countryCode, type: 'country', enabled: countryCode !== 'DZ' }] }; }, update: async () => { throw new Error('jamais appelé'); } } } } };
  const out = await R.logSmsGeoPermissions({ c, log: (l) => lines.push(l), countries: ['US', 'FR', 'DZ'] });
  assert.deepEqual(out, { US: true, FR: true, DZ: false });
  assert.deepEqual(asked, ['US', 'FR', 'DZ']);
  assert.match(lines[0], /géopermissions SMS : US=oui FR=oui DZ=non/);
  const l2 = [];
  assert.equal(await R.logSmsGeoPermissions({ c: {}, log: (l) => l2.push(l) }), null);
  assert.match(l2[0], /API absente/);
});
