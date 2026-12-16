/**
 * NOMAD Traveler (décisions du fondateur du 26/11/2026) : /api/nomad/traveler/*
 *  - GET  /offer                    public : prix (centimes, même chiffre en €, $, £), durée, minutes incluses, pays du numéro ;
 *  - GET  /status                   titulaire : identité vérifiée, visa exigé, pièces, abonnement Traveler, dernier achat de numéro ;
 *  (pièces Traveler : passeport, billet, visa, déposés et lus dans la vérification d'identité, /api/identity-verification, 27/11/2026) ;
 *  - GET  /numbers?country=US|CA|GB|FR  titulaire : numéros proposés ;
 *  - POST /checkout/init            titulaire : paiement unique Stripe (confirmation : /api/payments/checkout/confirm) ;
 *  - POST /data/checkout/init       titulaire : data seule (pack + eSIM), paiement unique Stripe ;
 *  - GET  /data                     titulaire : eSIM achetées (statut, code d’installation) ;
 *  - POST /admin/:companyId/review  admin HARX (JWT `typeUser === 'admin'`) : approved / rejected.
 */
import express from 'express';
import { authenticate } from '../middleware/auth.js';
import { guardCompanyAccess } from '../middleware/companyGuard.js';
import { adminFromToken } from './identityVerification.js';
import { paymentCheckoutController } from '../controllers/paymentCheckoutController.js';
import {
  TravelerError, reviewTravelerDocuments, searchTravelerNumbers, travelerStatus, TRAVELER_PURPOSE,
} from '../services/nomadTraveler.js';
import { TRAVELER_DAYS, TRAVELER_INCLUDED_MINUTES, TRAVELER_NUMBER_COUNTRIES, TRAVELER_PRICE_CENTS, TRAVELER_PRICES, OFFER_CURRENCIES } from '../services/nomadOffers.js';
import CompanyPayment from '../models/CompanyPayment.js';
import { DATA_PRICES } from '../services/travelerDataPrices.js';
import { DATA_PACKS, ESIM_FEE_CENTS, ESIM_FEE_BY_CURRENCY, NUMBER_PART_CENTS, publicEsimView } from '../services/travelerPlus.js';

const router = express.Router();

const sendError = (res, e) => {
  if (e instanceof TravelerError) return res.status(e.status).json({ error: e.code, code: e.code, ...e.extra });
  if (e?.code === 'IDENTITY_FILES_KEY_MISSING' || e?.name === 'IdentityDisabledError') return res.status(503).json({ error: 'DOCUMENTS_UNAVAILABLE', code: 'DOCUMENTS_UNAVAILABLE' });
  console.error('[nomad-traveler]', e?.message || e);
  return res.status(500).json({ error: 'TRAVELER_ERROR', code: 'TRAVELER_ERROR' });
};

const owner = async (req, res, next) => {
  const access = await guardCompanyAccess(req, res, undefined, { ownCompany: true, ownerOnly: true });
  if (!access) return undefined;
  req.travelerCompanyId = String(access.companyId);
  req.travelerUserId = String(access.userId || req.user?.userId || req.user?.id || '');
  return next();
};

router.get('/offer', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.json({ priceCents: TRAVELER_PRICE_CENTS, prices: TRAVELER_PRICES, currencies: OFFER_CURRENCIES, days: TRAVELER_DAYS, includedMinutes: TRAVELER_INCLUDED_MINUTES, numberCountries: TRAVELER_NUMBER_COUNTRIES, oneTime: true,
    plus: { packs: DATA_PACKS, esimFeeCents: ESIM_FEE_CENTS, esimFeeByCurrency: ESIM_FEE_BY_CURRENCY, numberPartCents: NUMBER_PART_CENTS, dataPricesByDestination: DATA_PRICES } });
});

router.get('/status', authenticate, owner, async (req, res) => {
  try {
    const status = await travelerStatus(req.travelerCompanyId);
    const last = await CompanyPayment.findOne({ companyId: req.travelerCompanyId, purpose: TRAVELER_PURPOSE }).sort({ createdAt: -1 }).select('status meta.numberPurchase meta.chosenNumber meta.dataPlan meta.esim currency').lean();
    res.set('Cache-Control', 'no-store');
    // Traveler+ : eSIM (statut, code d'installation quand elle est prête), jamais le coût d'achat ni les références eSIM Access.
    const dataEsim = last?.meta?.dataPlan ? (publicEsimView(last.meta.esim, last.meta.dataPlan) || { status: 'preparing', destination: last.meta.dataPlan.destination, gb: last.meta.dataPlan.gb, days: last.meta.dataPlan.days }) : null;
    return res.json({ ...status, lastPayment: last ? { status: last.status, currency: last.currency, numberPurchase: last.meta?.numberPurchase || null, chosenNumber: last.meta?.chosenNumber || null, ...(dataEsim ? { dataEsim } : {}) } : null });
  } catch (e) { return sendError(res, e); }
});

router.get('/numbers', authenticate, owner, async (req, res) => {
  try {
    return res.json({ numbers: await searchTravelerNumbers(req.query.country, { limit: req.query.limit, locality: req.query.locality }) });
  } catch (e) {
    if (e instanceof TravelerError) return sendError(res, e);
    console.error('[nomad-traveler] recherche de numéros :', e?.message || e);
    return res.status(503).json({ error: 'NUMBER_SEARCH_UNAVAILABLE', code: 'NUMBER_SEARCH_UNAVAILABLE', retryable: true });
  }
});

router.post('/checkout/init', authenticate, (req, res) => paymentCheckoutController.initTravelerCheckout(req, res));

// Traveler data seule (16/12/2026) : paiement du pack data + eSIM, et liste des eSIM du titulaire (statut, code d'installation).
router.post('/data/checkout/init', authenticate, (req, res) => paymentCheckoutController.initTravelerDataCheckout(req, res));
router.get('/data', authenticate, owner, async (req, res) => {
  try {
    const rows = await CompanyPayment.find({ companyId: req.travelerCompanyId, purpose: { $in: ['traveler_data', TRAVELER_PURPOSE] }, status: 'succeeded', 'meta.dataPlan': { $exists: true } })
      .sort({ createdAt: -1 }).limit(10).select('createdAt meta.dataPlan meta.esim').lean();
    res.set('Cache-Control', 'no-store');
    return res.json({ esims: rows.map((r) => ({ id: String(r._id), boughtAt: r.createdAt, ...(publicEsimView(r.meta.esim, r.meta.dataPlan) || { status: 'preparing', destination: r.meta.dataPlan.destination, gb: r.meta.dataPlan.gb, days: r.meta.dataPlan.days }) })) });
  } catch (e) { return sendError(res, e); }
});

router.post('/admin/:companyId/review', express.json({ limit: '10kb' }), async (req, res) => {
  const admin = adminFromToken(req);
  if (!admin) return res.status(401).json({ error: 'ADMIN_REQUIRED', code: 'ADMIN_REQUIRED' });
  try {
    return res.json(await reviewTravelerDocuments(req.params.companyId, { decision: req.body?.decision, reason: req.body?.reason, reviewer: admin }));
  } catch (e) { return sendError(res, e); }
});

export const nomadTravelerRoutes = router;
