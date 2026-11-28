import express from 'express';
import { authenticate } from '../middleware/auth.js';
import { smsController as c } from '../controllers/smsController.js';

/**
 * /api/sms — SMS de la ligne (maquette validée le 28/11/2026), pour le portail et l'app HARX Nomad.
 *  GET  /status?companyId=                              ligne, capacité « SMS offerts », solde de SMS, non-lus, indicatif
 *  GET  /conversations?companyId=                       conversations (nom du contact HARX, dernier message, non-lus)
 *  GET  /conversations/:counterpart/messages?companyId= messages d'une conversation
 *  POST /conversations/:counterpart/read { companyId }  marque la conversation lue
 *  POST /send { companyId, to, body }                   envoi (décompte atomique, même indicatif pays, courts / surtaxés bloqués)
 *  POST /webhooks/twilio/inbound | /webhooks/twilio/status : webhooks Twilio signés
 */
const router = express.Router();
const form = express.urlencoded({ extended: false });

router.post('/webhooks/twilio/inbound', form, c.inboundWebhook);
router.post('/webhooks/twilio/status', form, c.statusWebhook);
router.get('/status', authenticate, c.status);
router.get('/conversations', authenticate, c.conversations);
router.get('/conversations/:counterpart/messages', authenticate, c.messages);
router.post('/conversations/:counterpart/read', authenticate, c.read);
router.post('/send', authenticate, c.send);

export const smsRoutes = router;
