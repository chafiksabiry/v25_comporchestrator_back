import mongoose from 'mongoose';
import { guardCompanyAccess } from '../middleware/companyGuard.js';
import { ConnectedAppError, connectedAppsService } from '../services/connectedApps.js';

/**
 * Routes /api/connected-apps (applications connectées, 04/12/2026) : session HARX exigée ET titulaire de l'entreprise demandée
 * (guardCompanyAccess avec ownerOnly, comme le paiement). `companyId` en requête (lecture) ou dans le corps (écritures).
 * Le secret de la clé n'apparaît que dans la réponse de création et de « Nouveau secret ».
 * Dépendances injectables (tests) : `guard`, `service`.
 */
const validId = (v) => typeof v === 'string' && /^[0-9a-fA-F]{24}$/.test(v) && mongoose.Types.ObjectId.isValid(v);
const OWNER_ONLY = { ownerOnly: true };

export function createConnectedAppsController(deps = {}) {
  const guard = deps.guard || guardCompanyAccess;
  const svc = () => deps.service || connectedAppsService();

  const failWith = (res, e) => {
    if (e instanceof ConnectedAppError) return res.status(e.status).json({ success: false, code: e.code, error: e.code, message: e.message, ...e.extra });
    console.error('[applications] erreur :', String(e?.message || e).slice(0, 200));
    return res.status(500).json({ success: false, code: 'APP_SERVER_ERROR', error: 'APP_SERVER_ERROR', message: 'Service indisponible pour le moment. Réessayez dans quelques minutes.' });
  };
  const companyOf = (req) => req.query?.companyId || req.body?.companyId;

  /** Garde commune : companyId valide, appelant titulaire de CETTE entreprise. Renvoie l'accès, ou null (réponse déjà envoyée). */
  async function owner(req, res) {
    const companyId = companyOf(req);
    if (!validId(String(companyId || ''))) {
      res.status(400).json({ success: false, code: 'INVALID_COMPANY', error: 'INVALID_COMPANY', message: 'companyId invalide.' });
      return null;
    }
    const access = await guard(req, res, String(companyId), OWNER_ONLY);
    return access ? { companyId: String(companyId), access } : null;
  }

  const run = (handler) => async (req, res) => {
    const ctx = await owner(req, res);
    if (!ctx) return undefined;
    try { return await handler(req, res, ctx); } catch (e) { return failWith(res, e); }
  };

  return {
    list: run(async (req, res, { companyId }) => res.json({ success: true, data: await svc().list(companyId) })),
    create: run(async (req, res, { companyId, access }) => {
      const out = await svc().create({ companyId, name: req.body?.name, phoneNumberId: req.body?.phoneNumberId, createdBy: access.userId || req.user?.userId });
      // Le secret n'est jamais journalisé ni enregistré : il n'existe que dans cette réponse.
      res.set('Cache-Control', 'no-store');
      return res.status(201).json({ success: true, data: { ...out.app, apiKeySecret: out.apiKeySecret } });
    }),
    rotateSecret: run(async (req, res, { companyId }) => {
      const out = await svc().rotateSecret(companyId, req.params.id);
      res.set('Cache-Control', 'no-store');
      return res.json({ success: true, data: { ...out.app, apiKeySecret: out.apiKeySecret } });
    }),
    suspend: run(async (req, res, { companyId }) => res.json({ success: true, data: (await svc().suspend(companyId, req.params.id)).app })),
    resume: run(async (req, res, { companyId }) => res.json({ success: true, data: (await svc().resume(companyId, req.params.id)).app })),
    setCap: run(async (req, res, { companyId }) => {
      if (!req.body || !('monthlyCapCents' in req.body)) {
        return res.status(400).json({ success: false, code: 'APP_CAP_INVALID', error: 'APP_CAP_INVALID', message: 'Indiquez le plafond (monthlyCapCents), ou null pour « sans plafond ».' });
      }
      return res.json({ success: true, data: (await svc().setCap(companyId, req.params.id, req.body.monthlyCapCents)).app });
    }),
    remove: run(async (req, res, { companyId }) => res.json({ success: true, data: (await svc().remove(companyId, req.params.id)).app })),
  };
}

export const connectedAppsController = createConnectedAppsController();
