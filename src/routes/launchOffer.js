/**
 * Opération « 1 mois offert » + parrainage (01/12/2026) : /api/nomad/launch-offer/*. Contrat : aso/maquette-mois-offert/API.md.
 *  - public  : GET /status, GET /codes/:code (10 essais / heure / IP) ;
 *  - titulaire (JWT, même garde que checkout/init) : PUT /saved-code, GET /me, POST /activate, GET /referral, POST /card/setup,
 *    POST /card/confirm ;
 *  - admin HARX (JWT `typeUser === 'admin'`, comme /admin/identity) : GET /admin/summary, /admin/referrers, /admin/to-review,
 *    POST /admin/credits/:id/decision.
 * Aucune route de paiement : checkout/init et son refus de tout `promotionCode` ne changent pas.
 */
import express from 'express';
import { authenticate } from '../middleware/auth.js';
import { guardCompanyAccess } from '../middleware/companyGuard.js';
import { adminFromToken } from './identityVerification.js';
import { createRateLimiter } from '../integrations/rateLimit.js';
import { clientIp } from '../integrations/clientIp.js';
import { CHECK_RATE, errorBody, offerStatus } from '../services/launchOffer/config.js';
import { LaunchError, PassThrough } from '../services/launchOffer/service.js';
import { stripeLocaleFromRequest } from '../services/stripeLocale.js';

export function createLaunchOfferRoutes({ service, limiter = createRateLimiter(CHECK_RATE), auth = authenticate, isAdmin = adminFromToken } = {}) {
  const router = express.Router();
  const svc = async () => (typeof service === 'function' ? service() : service);

  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  const send = (res, e) => {
    if (e instanceof PassThrough) return res.status(e.status).json(e.body);
    if (e instanceof LaunchError) {
      const known = e.code.startsWith('LAUNCH_CODE_') || e.code === 'LAUNCH_OFFER_CLOSED';
      return res.status(e.status).json(known ? errorBody(e.code, e.extra) : { error: e.code, code: e.code, ...e.extra });
    }
    console.error('[mois-offert]', e?.message || e);
    return res.status(500).json({ error: 'LAUNCH_ERROR', code: 'LAUNCH_ERROR' });
  };
  const owner = async (req, res, next) => {
    const access = await guardCompanyAccess(req, res, undefined, { ownCompany: true, ownerOnly: true });
    if (!access) return undefined;
    req.launchAccess = { companyId: String(access.companyId), userId: String(access.userId || req.user?.userId || req.user?.id || '') };
    return next();
  };
  const admin = (req, res, next) => (isAdmin(req) ? next() : res.status(401).json({ error: 'Unauthorized' }));

  router.get('/status', (_req, res) => res.json(offerStatus()));

  router.get('/codes/:code', async (req, res) => {
    const r = limiter.check(`launch-code:${clientIp(req)}`);
    if (!r.ok) { res.set('Retry-After', String(r.retryAfterSeconds)); return res.status(429).json({ error: 'TOO_MANY_REQUESTS', code: 'TOO_MANY_REQUESTS' }); }
    try { return res.json(await (await svc()).checkCode(req.params.code)); } catch (e) { return send(res, e); }
  });

  router.put('/saved-code', auth, owner, async (req, res) => {
    try { return res.json(await (await svc()).saveCode({ ...req.launchAccess, code: req.body?.code })); } catch (e) { return send(res, e); }
  });

  router.get('/me', auth, owner, async (req, res) => {
    try { return res.json(await (await svc()).me({ ...req.launchAccess, req })); } catch (e) { return send(res, e); }
  });

  router.post('/activate', auth, owner, async (req, res) => {
    try { return res.status(201).json(await (await svc()).activate({ req, access: req.launchAccess, body: req.body || {} })); } catch (e) { return send(res, e); }
  });

  router.get('/referral', auth, owner, async (req, res) => {
    try {
      const view = await (await svc()).myReferral({ ...req.launchAccess, req });
      if (!view) return res.status(404).json({ error: 'REFERRAL_NOT_AVAILABLE', code: 'REFERRAL_NOT_AVAILABLE' });
      return res.json(view);
    } catch (e) { return send(res, e); }
  });

  router.post('/card/setup', auth, owner, async (req, res) => {
    try { return res.status(201).json(await (await svc()).cardSetup({ companyId: req.launchAccess.companyId, locale: stripeLocaleFromRequest(req) })); } catch (e) { return send(res, e); }
  });

  router.post('/card/confirm', auth, owner, async (req, res) => {
    try { return res.json(await (await svc()).cardConfirm({ companyId: req.launchAccess.companyId, sessionId: req.body?.sessionId })); } catch (e) { return send(res, e); }
  });

  router.get('/admin/summary', admin, async (req, res) => {
    try { return res.json(await (await svc()).adminSummary({ filter: String(req.query.filter || 'all') })); } catch (e) { return send(res, e); }
  });
  router.get('/admin/referrers', admin, async (_req, res) => {
    try { return res.json(await (await svc()).adminReferrers()); } catch (e) { return send(res, e); }
  });
  router.get('/admin/to-review', admin, async (_req, res) => {
    try { return res.json(await (await svc()).adminToReview()); } catch (e) { return send(res, e); }
  });
  router.post('/admin/credits/:id/decision', admin, async (req, res) => {
    try { return res.json(await (await svc()).adminDecideCredit(req.params.id, String(req.body?.decision || ''))); } catch (e) { return send(res, e); }
  });

  return router;
}
