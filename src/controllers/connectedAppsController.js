import mongoose from 'mongoose';
import { guardCompanyAccess } from '../middleware/companyGuard.js';
import { ConnectedAppError, connectedAppsService } from '../services/connectedApps.js';

/**
 * Routes /api/connected-apps (applications connectées, 04/12/2026) : session HARX exigée ET titulaire de l'entreprise demandée
 * (guardCompanyAccess avec ownerOnly, comme le paiement). `companyId` en requête (lecture) ou dans le corps (écritures).
 * L'Auth Token du sous-compte n'apparaît que dans la réponse de création et de « Nouveau token » (jamais journalisé ni enregistré).
 * Réponses : `{ success, data }` comme les autres routes ; le contenu de `data` est aussi à la racine (`{ apps, balanceMinutes }`,
 * `{ app, authToken }`, `{ app }`) pour suivre le contrat du portail.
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

  const send = (res, payload, status = 200) => res.status(status).json({ success: true, ...payload, data: payload });
  const noStore = (res) => res.set('Cache-Control', 'no-store');

  return {
    list: run(async (req, res, { companyId }) => send(res, await svc().list(companyId))),
    create: run(async (req, res, { companyId, access }) => {
      const out = await svc().create({ companyId, name: req.body?.name, phoneNumberId: req.body?.phoneNumberId, createdBy: access.userId || req.user?.userId });
      // Le token n'est jamais journalisé ni enregistré : il n'existe que dans cette réponse.
      noStore(res);
      return send(res, { app: out.app, authToken: out.authToken }, 201);
    }),
    rotateSecret: run(async (req, res, { companyId }) => {
      const out = await svc().rotateSecret(companyId, req.params.id);
      noStore(res);
      return send(res, { app: out.app, authToken: out.authToken });
    }),
    addNumber: run(async (req, res, { companyId }) => send(res, { app: (await svc().addNumber(companyId, req.params.id, req.body?.phoneNumberId)).app })),
    suspend: run(async (req, res, { companyId }) => send(res, { app: (await svc().suspend(companyId, req.params.id)).app })),
    resume: run(async (req, res, { companyId }) => send(res, { app: (await svc().resume(companyId, req.params.id)).app })),
    // Journal (07/12/2026) : période (from, to), filtre, page suivante (cursor) ; export CSV avec les numéros complets.
    journal: run(async (req, res, { companyId }) => {
      const q = req.query || {};
      noStore(res);
      return send(res, await svc().journal(companyId, req.params.id, { from: q.from, to: q.to, filter: q.filter, cursor: q.cursor }));
    }),
    journalExport: run(async (req, res, { companyId }) => {
      const q = req.query || {};
      const out = await svc().journalExport(companyId, req.params.id, { from: q.from, to: q.to, filter: q.filter, tz: q.tz });
      noStore(res);
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', `attachment; filename="${out.filename}"`);
      res.set('X-Journal-Truncated', out.truncated ? '1' : '0');
      return res.status(200).send(out.csv);
    }),
    // Facturation (07/12/2026) : prépayé, ou postpayé (client facturé, plafond mensuel, choix au plafond).
    setBilling: run(async (req, res, { companyId }) => send(res, { app: (await svc().setBilling(companyId, req.params.id, req.body?.billing || {})).app })),
    remove: run(async (req, res, { companyId }) => send(res, { app: (await svc().remove(companyId, req.params.id)).app })),
  };
}

export const connectedAppsController = createConnectedAppsController();
