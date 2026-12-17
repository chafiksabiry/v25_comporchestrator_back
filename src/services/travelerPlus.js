/**
 * NOMAD Traveler+ (16/12/2026) : data (eSIM eSIM Access) dans le pays de destination + numéro du pays choisi par le client.
 * Prix : data du pack (formule 1,3 × (achat + Stripe) + TVA, arrondi .99) + part numéro + eSIM 2,50. Prix NON validés par le fondateur.
 * La commande d'eSIM ne part que si ESIM_ORDERS_ENABLED=true (chaque commande est débitée sur le solde eSIM Access).
 */
import { travelerPriceFor } from './nomadOffers.js';
import { createEsimAccessClient, EsimAccessError } from './esimAccess.js';
import { DATA_PRICES, COST_USD, DATA_CURRENCIES } from './travelerDataPrices.js';

const TAG = '[traveler-plus]';
/** Packs data (16/12/2026) : 1 Go 7 jours, 3 Go 15 jours, 10 Go 30 jours. */
export const DATA_PACKS = Object.freeze([{ gb: 1, days: 7 }, { gb: 3, days: 15 }, { gb: 10, days: 30 }]);
export const ESIM_FEE_CENTS = 299;
/** Prix de l’eSIM au premier achat par devise (identique au portail, consigne du 16/12/2026) : 2,50 $ convertis dans chaque devise (taux BCE du 15/12/2026 ; AED, SAR, QAR : parité au dollar), arrondis au ,99 supérieur. */
export const ESIM_FEE_BY_CURRENCY = Object.freeze({ EUR: 299, USD: 299, GBP: 199, CAD: 399, CHF: 299, AUD: 399, NZD: 499, SEK: 2699, NOK: 2599, DKK: 1799, PLN: 1099, CZK: 5799, SGD: 399, HKD: 1999, AED: 999, SAR: 999, QAR: 999 });
export const esimFeeCents = (currency) => ESIM_FEE_BY_CURRENCY[String(currency || '').toUpperCase()] ?? ESIM_FEE_CENTS;
/** Part numéro de Traveler+ (numéro, 10 minutes, IA), par devise du numéro. */
export const NUMBER_PART_CENTS = Object.freeze({ EUR: 500, USD: 500, GBP: 700, CAD: 700 });
/** Achat accepté jusqu'à + 10 % du prix d'achat de la grille : au-delà, pas de commande (marge protégée). */
const COST_TOLERANCE = 1.1;

const norm = (cc) => String(cc || '').trim().toUpperCase();
const packIndexOf = (i) => (Number.isInteger(Number(i)) && Number(i) >= 0 && Number(i) < DATA_PACKS.length ? Number(i) : null);

export function dataPriceCents(currency, destination, packIndex) {
  const i = packIndexOf(packIndex);
  const v = DATA_PRICES[norm(destination)]?.[norm(currency)]?.[i ?? -1];
  return i === null || v == null ? null : v;
}

/** Traveler+ : data du pack choisi + part numéro + eSIM, dans la devise du pays du numéro. */
export function travelerPlusPriceFor(numberCountry, destination, packIndex = 1) {
  const base = travelerPriceFor(numberCountry);
  const i = packIndexOf(packIndex);
  if (!base || i === null) return null;
  const data = dataPriceCents(base.currency, destination, i);
  const part = NUMBER_PART_CENTS[base.currency];
  if (data == null || part == null) return null;
  return { cents: data + part + esimFeeCents(base.currency), currency: base.currency, destination: norm(destination), pack: i, gb: DATA_PACKS[i].gb, days: DATA_PACKS[i].days, dataCents: data, esimCents: esimFeeCents(base.currency) };
}

export const DATA_ONLY_CURRENCIES = DATA_CURRENCIES;
/** Traveler data seule : data du pack + eSIM 2,50, dans la devise du client (convertible : €, $, £, $ CA, CHF, AED…). */
export function travelerDataPriceFor(currency, destination, packIndex = 1) {
  const cur = norm(currency);
  const i = packIndexOf(packIndex);
  if (!DATA_ONLY_CURRENCIES.includes(cur) || i === null) return null;
  const data = dataPriceCents(cur, destination, i);
  if (data == null) return null;
  return { cents: data + esimFeeCents(cur), currency: cur, destination: norm(destination), pack: i, gb: DATA_PACKS[i].gb, days: DATA_PACKS[i].days, dataCents: data, esimCents: esimFeeCents(cur) };
}

/** Forfait eSIM Access du pack choisi pour la destination (ex. MA_3_15). */
export async function resolveDataPackage(destination, packIndex = 1, { client = createEsimAccessClient() } = {}) {
  const cc = norm(destination);
  const i = packIndexOf(packIndex);
  if (i === null) return null;
  const list = await client.packages(cc);
  const slug = `${cc}_${DATA_PACKS[i].gb}_${DATA_PACKS[i].days}`;
  const pkg = list.find((p) => String(p.slug || '') === slug);
  if (!pkg) return null;
  return { packageCode: String(pkg.packageCode), slug, priceUnits: Number(pkg.price), priceUsd: Number(pkg.price) / 10000, durationDays: Number(pkg.duration || 0) };
}

export const maxDataCostUsd = (destination, packIndex) => {
  const c = COST_USD[norm(destination)]?.[packIndexOf(packIndex) ?? -1];
  return c == null ? null : Math.round(c * COST_TOLERANCE * 100) / 100;
};

const ordersEnabled = (env = process.env) => String(env.ESIM_ORDERS_ENABLED || '').toLowerCase() === 'true';

/** Vente de data ouverte seulement si l'eSIM peut vraiment être commandée (clés eSIM Access + ESIM_ORDERS_ENABLED=true) : jamais de paiement sans eSIM. */
export const dataSalesOpen = (env = process.env) => ordersEnabled(env)
  && Boolean(String(env.ESIMACCESS_ACCESS_CODE || '').trim() && String(env.ESIMACCESS_SECRET_KEY || '').trim());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Après paiement Traveler+ confirmé : commande de l'eSIM, une seule fois (réservation atomique sur le paiement).
 * Résultat enregistré dans payment.meta.esim : waiting_activation (commandes coupées), ordered, ready, failed.
 */
export async function fulfillTravelerPlusData(payment, deps = {}) {
  const plan = payment?.meta?.dataPlan;
  if (!plan?.destination) return null;
  const CompanyPayment = deps.CompanyPayment || (await import('../models/CompanyPayment.js')).default;
  const claimed = await CompanyPayment.findOneAndUpdate(
    { _id: payment._id, 'meta.esim.status': { $nin: ['ordering', 'ordered', 'ready', 'waiting_activation', 'failed'] } },
    { $set: { 'meta.esim': { status: 'ordering', at: new Date() } } },
    { new: true },
  );
  if (!claimed) return (await CompanyPayment.findById(payment._id).lean())?.meta?.esim || null;
  const save = async (outcome) => {
    const full = { ...outcome, destination: plan.destination, at: new Date() };
    await CompanyPayment.updateOne({ _id: payment._id }, { $set: { 'meta.esim': full } });
    return full;
  };
  if (!(deps.ordersEnabled ?? ordersEnabled())) {
    console.warn(`${TAG} paiement ${payment._id} : commandes d'eSIM coupées (ESIM_ORDERS_ENABLED), eSIM à commander`);
    return save({ status: 'waiting_activation' });
  }
  const client = deps.client || createEsimAccessClient();
  try {
    const pack = plan.pack ?? 1;
    const pkg = await resolveDataPackage(plan.destination, pack, { client });
    if (!pkg) return save({ status: 'failed', code: 'DATA_PACKAGE_NOT_FOUND' });
    const max = maxDataCostUsd(plan.destination, pack);
    if (max == null || pkg.priceUsd > max) {
      console.warn(`${TAG} paiement ${payment._id} : coût ${pkg.priceUsd} $ au-dessus du plafond ${max} $`);
      return save({ status: 'failed', code: 'DATA_COST_ABOVE_LIMIT', packageCode: pkg.packageCode, costUsd: pkg.priceUsd });
    }
    const order = await client.order({ transactionId: `harx_tp_${payment._id}`, packageCode: pkg.packageCode, priceUnits: pkg.priceUnits });
    const orderNo = String(order.orderNo || '');
    let esim = null;
    for (let i = 0; i < (deps.pollTries ?? 5) && !esim; i += 1) {
      await (deps.sleep || sleep)(deps.pollMs ?? 3000);
      const rows = await client.query({ orderNo }).catch(() => []);
      esim = rows.find((r) => r.ac || r.iccid) || null;
    }
    if (!esim) return save({ status: 'ordered', orderNo, packageCode: pkg.packageCode, costUsd: pkg.priceUsd });
    return save({
      status: 'ready', orderNo, packageCode: pkg.packageCode, costUsd: pkg.priceUsd,
      iccid: String(esim.iccid || ''), esimTranNo: String(esim.esimTranNo || ''), ac: String(esim.ac || ''), qrCodeUrl: String(esim.qrCodeUrl || ''),
      expiresAt: esim.expiredTime || null,
    });
  } catch (e) {
    const code = e instanceof EsimAccessError ? e.code : 'ESIM_ORDER_FAILED';
    console.error(`${TAG} paiement ${payment._id} : commande d'eSIM en échec (${code})`);
    return save({ status: 'failed', code });
  }
}

/** Vue client de l'eSIM : jamais le coût d'achat ni les références internes. */
export function publicEsimView(esim, plan = null) {
  if (!esim?.status) return null;
  const pk = DATA_PACKS[plan?.pack ?? 1] || DATA_PACKS[1];
  const ready = esim.status === 'ready';
  return {
    status: esim.status === 'ordering' || esim.status === 'ordered' || esim.status === 'waiting_activation' ? 'preparing' : esim.status,
    destination: esim.destination || null,
    gb: plan?.gb ?? pk.gb,
    days: plan?.days ?? pk.days,
    ...(ready ? { activationCode: esim.ac || null, qrCodeUrl: esim.qrCodeUrl || null, iosInstallUrl: esim.ac ? `https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=${encodeURIComponent(esim.ac)}` : null } : {}),
  };
}

/** Paiement « data seule » confirmé : montant et devise contrôlés contre le prix du pack, puis commande de l'eSIM (une seule fois). */
export async function fulfillTravelerData(payment, deps = {}) {
  const plan = payment?.meta?.dataPlan;
  const expected = plan ? travelerDataPriceFor(payment.currency, plan.destination, plan.pack ?? 1) : null;
  if (!expected || Number(payment.amount) !== expected.cents || norm(payment.currency) !== expected.currency) throw new Error('TRAVELER_DATA_AMOUNT_MISMATCH');
  return { esim: await fulfillTravelerPlusData(payment, deps) };
}
