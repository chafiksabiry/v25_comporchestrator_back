import { guardCompanyAccess } from '../middleware/companyGuard.js';
import { twilioRequestValid } from '../services/twilioSignature.js';
import {
  SmsError, applyStatusCallback, listConversations, listMessages, markConversationRead, quoteSms, recordInbound, sendSms, smsStatus,
} from '../services/smsService.js';

/**
 * Routes SMS (/api/sms, maquette SMS validée le 28/11/2026). Toutes exigent une session HARX et l'appartenance à la société demandée
 * (`companyId` en requête ou dans le corps), sauf les deux webhooks Twilio, refusés sans signature Twilio valide (403).
 * Dépendances injectables pour les tests.
 */
const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';

export function createSmsController(deps = {}) {
  const guard = deps.guard || guardCompanyAccess;
  const signed = deps.signatureValid || ((req) => twilioRequestValid(req, { requestHost: true }));
  const svc = deps.service || { smsStatus, listConversations, listMessages, markConversationRead, sendSms, quoteSms, recordInbound, applyStatusCallback };

  const fail = (res, e) => {
    if (e instanceof SmsError) return res.status(e.status).json({ success: false, code: e.code, message: e.message, ...e.extra });
    console.error('[sms] erreur :', String(e?.message || e).slice(0, 200));
    return res.status(500).json({ success: false, code: 'server_error', message: 'Service SMS indisponible pour le moment.' });
  };
  const companyOf = (req) => req.query?.companyId || req.body?.companyId;

  return {
    status: async (req, res) => {
      const companyId = companyOf(req);
      if (!(await guard(req, res, companyId))) return undefined;
      try { return res.json({ success: true, data: await svc.smsStatus(companyId) }); } catch (e) { return fail(res, e); }
    },
    conversations: async (req, res) => {
      const companyId = companyOf(req);
      if (!(await guard(req, res, companyId))) return undefined;
      try { return res.json({ success: true, data: await svc.listConversations(companyId) }); } catch (e) { return fail(res, e); }
    },
    messages: async (req, res) => {
      const companyId = companyOf(req);
      if (!(await guard(req, res, companyId))) return undefined;
      try { return res.json({ success: true, data: await svc.listMessages(companyId, req.params.counterpart) }); } catch (e) { return fail(res, e); }
    },
    read: async (req, res) => {
      const companyId = companyOf(req);
      if (!(await guard(req, res, companyId))) return undefined;
      try { return res.json({ success: true, data: await svc.markConversationRead(companyId, req.params.counterpart) }); } catch (e) { return fail(res, e); }
    },
    quote: async (req, res) => {
      const companyId = companyOf(req);
      if (!(await guard(req, res, companyId))) return undefined;
      try { return res.json({ success: true, data: await svc.quoteSms({ companyId, to: req.query?.to, segments: req.query?.segments ?? 1 }) }); } catch (e) { return fail(res, e); }
    },
    send: async (req, res) => {
      const companyId = companyOf(req);
      const access = await guard(req, res, companyId);
      if (!access) return undefined;
      try {
        const out = await svc.sendSms({ companyId, userId: access.userId || req.user?.userId || null, to: req.body?.to, body: req.body?.body });
        return res.status(201).json({ success: true, data: out });
      } catch (e) { return fail(res, e); }
    },
    inboundWebhook: async (req, res) => {
      if (!signed(req)) return res.status(403).type('text/plain').send('Forbidden');
      try { await svc.recordInbound(req.body || {}); } catch (e) { console.error('[sms] SMS entrant non enregistré :', String(e?.message || e).slice(0, 200)); }
      return res.status(200).type('text/xml').send(EMPTY_TWIML);
    },
    statusWebhook: async (req, res) => {
      if (!signed(req)) return res.status(403).type('text/plain').send('Forbidden');
      try { await svc.applyStatusCallback(req.body || {}); } catch (e) { console.error('[sms] statut non enregistré :', String(e?.message || e).slice(0, 200)); }
      return res.status(204).end();
    },
  };
}

export const smsController = createSmsController();
