/**
 * NOMAD Traveler+ (15/12/2026) : Traveler + 3 Go de data (eSIM eSIM Access) dans le pays de destination du voyage.
 * Prix par zone de destination et par devise du numéro (grille du 15/12, prix NON validés par le fondateur).
 * La commande d'eSIM ne part que si ESIM_ORDERS_ENABLED=true (chaque commande est débitée sur le solde eSIM Access).
 */
import { DATA_ZONE_OF } from './travelerPlusZones.js';
import { travelerPriceFor } from './nomadOffers.js';
import { createEsimAccessClient, EsimAccessError } from './esimAccess.js';

export const TRAVELER_PLUS_DATA_GB = 3;
export const TRAVELER_PLUS_DATA_DAYS = 30;
const TAG = '[traveler-plus]';

/** Prix TTC (centimes) par devise du numéro, zones 1 à 4. */
export const TRAVELER_PLUS_PRICES = Object.freeze({
  EUR: [1499, 1999, 2999, 4999],
  GBP: [1699, 2199, 3199, 4999],
  USD: [1499, 1999, 2999, 4999],
  CAD: [1999, 2799, 4199, 6999],
});
/** Achat maximal accepté pour le 3 Go par zone (USD) : pire cas de la grille + 10 %. Au-delà, pas de commande (marge protégée). */
export const MAX_DATA_COST_USD = Object.freeze([4.55, 7.02, 12.62, 22.0]);

export const dataZoneOf = (destination) => DATA_ZONE_OF[String(destination || '').trim().toUpperCase()] || null;

export function travelerPlusPriceFor(numberCountry, destination) {
  const base = travelerPriceFor(numberCountry);
  const zone = dataZoneOf(destination);
  const row = base ? TRAVELER_PLUS_PRICES[base.currency] : null;
  if (!base || !zone || !row) return null;
  return { cents: row[zone - 1], currency: base.currency, zone, destination: String(destination).trim().toUpperCase() };
}

/** Forfait 3 Go de la destination : 30 jours, sinon 15 jours. */
export async function resolveDataPackage(destination, { client = createEsimAccessClient() } = {}) {
  const cc = String(destination || '').trim().toUpperCase();
  const list = await client.packages(cc);
  const bySlug = (s) => list.find((p) => String(p.slug || '') === s);
  const pkg = bySlug(`${cc}_${TRAVELER_PLUS_DATA_GB}_30`) || bySlug(`${cc}_${TRAVELER_PLUS_DATA_GB}_15`);
  if (!pkg) return null;
  return { packageCode: String(pkg.packageCode), slug: String(pkg.slug), priceUnits: Number(pkg.price), priceUsd: Number(pkg.price) / 10000, durationDays: Number(pkg.duration || 0) };
}

const ordersEnabled = (env = process.env) => String(env.ESIM_ORDERS_ENABLED || '').toLowerCase() === 'true';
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
    const pkg = await resolveDataPackage(plan.destination, { client });
    if (!pkg) return save({ status: 'failed', code: 'DATA_PACKAGE_NOT_FOUND' });
    const zone = dataZoneOf(plan.destination);
    if (!zone || pkg.priceUsd > MAX_DATA_COST_USD[zone - 1]) {
      console.warn(`${TAG} paiement ${payment._id} : coût ${pkg.priceUsd} $ au-dessus du plafond de la zone ${zone}`);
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
export function publicEsimView(esim) {
  if (!esim?.status) return null;
  const ready = esim.status === 'ready';
  return {
    status: esim.status === 'ordering' || esim.status === 'ordered' || esim.status === 'waiting_activation' ? 'preparing' : esim.status,
    destination: esim.destination || null,
    gb: TRAVELER_PLUS_DATA_GB,
    days: TRAVELER_PLUS_DATA_DAYS,
    ...(ready ? { activationCode: esim.ac || null, qrCodeUrl: esim.qrCodeUrl || null, iosInstallUrl: esim.ac ? `https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=${encodeURIComponent(esim.ac)}` : null } : {}),
  };
}
