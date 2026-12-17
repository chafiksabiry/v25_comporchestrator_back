import twilio from 'twilio';
import CompanyPayment from '../models/CompanyPayment.js';
import { buildPayload, isEmailConfigured, isValidEmail, sendMail, senderEmail } from './emailService.js';
import { sendOtpSms } from './trialCall/providers.js';
import { isSmsSender } from './trialCall/config.js';
import { appLinkSmsConfig } from '../controllers/nomadAppLinkController.js';
import { mobileOf } from './nomadAppLink/appLinkSms.js';

/**
 * Traveler data (maquette validée le 16/12/2026) : le titulaire envoie une eSIM payée à un proche, depuis son espace connecté.
 * Le proche (nom + e-mail OU numéro mobile) reçoit le lien d'installation iPhone, le QR code et le code d'activation ; il n'a pas de
 * compte. Rien de personnel n'est demandé sur la page publique. 5 envois au plus par eSIM. Expéditeurs de la plateforme : e-mail
 * Brevo/SMTP, SMS même expéditeur que les codes d'inscription (aucun paramètre Twilio modifié).
 */
export const MAX_SENDS_PER_ESIM = 5;
export class EsimSendError extends Error {
  constructor(code, status) { super(code); this.code = code; this.status = status; }
}

const iosUrl = (ac) => `https://esimsetup.apple.com/esim_qrcode_provisioning?carddata=${encodeURIComponent(ac)}`;
const place = (code, lang) => { try { return new Intl.DisplayNames([lang], { type: 'region' }).of(code) || code; } catch { return code; } };

const TEXT = {
  fr: {
    subject: 'Votre eSIM HARX NOMAD Traveler',
    body: (n, p, e) => `Bonjour${n ? ` ${n}` : ''},\n\nVoici votre eSIM HARX NOMAD Traveler : ${p.gb} Go de data mobile pendant ${p.days} jours${e.where ? `, ${e.where}` : ''}.\n\nSur iPhone, ouvrez ce lien sur le téléphone qui part en voyage :\n${e.ios}\n\nSur un autre téléphone, scannez le QR code :\n${e.qr || '-'}\n\nCode d'activation, à saisir à la main si besoin :\n${e.ac}\n\nArrivé à destination : choisissez cette eSIM pour les données mobiles et activez l'itinérance des données pour elle.`,
    sms: (n, p, e) => `${n}, votre eSIM HARX (${p.gb} Go, ${p.days} j${e.where ? `, ${e.where}` : ''}). iPhone : ${e.ios} Autre telephone, code : ${e.ac}`,
  },
  en: {
    subject: 'Your HARX NOMAD Traveler eSIM',
    body: (n, p, e) => `Hi${n ? ` ${n}` : ''},\n\nHere is your HARX NOMAD Traveler eSIM: ${p.gb} GB of mobile data for ${p.days} days${e.where ? `, ${e.where}` : ''}.\n\nOn an iPhone, open this link on the phone you're travelling with:\n${e.ios}\n\nOn another phone, scan the QR code:\n${e.qr || '-'}\n\nActivation code, to type in if needed:\n${e.ac}\n\nWhen you arrive: pick this eSIM for mobile data and turn on data roaming for it.`,
    sms: (n, p, e) => `${n}, your HARX eSIM (${p.gb} GB, ${p.days} days${e.where ? `, ${e.where}` : ''}). iPhone: ${e.ios} Other phone, code: ${e.ac}`,
  },
};

/** Texte de l'e-mail d'une eSIM prête (proche ou acheteur sans compte) : objet et corps, en français ou en anglais. */
export function esimMessage({ name = null, plan, esim, lang = 'fr' }) {
  const L = TEXT[String(lang).slice(0, 2)] || TEXT.fr;
  const extra = { ios: iosUrl(esim.ac), qr: esim.qrCodeUrl || '', ac: esim.ac, where: esim.destination || plan?.destination ? place(esim.destination || plan.destination, String(lang).slice(0, 2) === 'en' ? 'en' : 'fr') : '' };
  return { subject: L.subject, text: L.body(name, plan, extra) };
}

/** Vérifie et normalise la demande : { name, channel: 'email'|'sms', to }. */
export function parseSendRequest(body = {}) {
  const name = String(body.name || '').replace(/[\r\n<>]/g, ' ').trim().slice(0, 60);
  if (!name) throw new EsimSendError('NAME_REQUIRED', 422);
  if (body.email) {
    const to = String(body.email).trim().toLowerCase();
    if (!isValidEmail(to)) throw new EsimSendError('EMAIL_INVALID', 422);
    return { name, channel: 'email', to };
  }
  const to = mobileOf(body.phone);
  if (!to) throw new EsimSendError('PHONE_INVALID', 422);
  return { name, channel: 'sms', to };
}

/**
 * Envoi à un proche : depuis le compte (companyId + esimId), ou depuis la page d'un achat sans compte (sessionId : identifiant secret de
 * la session de paiement Stripe, le même qui donne accès au QR code ; maquette validée le 17/12/2026).
 */
export async function sendTravelerEsim({ companyId, esimId, sessionId = null, body, lang = 'fr', replyTo = null }, deps = {}) {
  const Payment = deps.Payment || CompanyPayment;
  const req = parseSendRequest(body);
  const filter = sessionId
    ? { providerRef: String(sessionId), purpose: 'traveler_data', 'meta.guest': true, status: 'succeeded', 'meta.dataPlan': { $exists: true } }
    : { _id: esimId, companyId, status: 'succeeded', 'meta.dataPlan': { $exists: true } };
  const row = await Payment.findOne(filter).select('meta.dataPlan meta.esim meta.esimSends meta.buyerEmail').lean();
  if (!row) throw new EsimSendError('ESIM_NOT_FOUND', 404);
  const esim = row.meta?.esim;
  if (esim?.status !== 'ready' || !esim.ac) throw new EsimSendError('ESIM_NOT_READY', 409);
  if ((row.meta.esimSends || []).length >= MAX_SENDS_PER_ESIM) throw new EsimSendError('SEND_LIMIT', 429);

  const L = TEXT[String(lang).slice(0, 2)] || TEXT.fr;
  const plan = row.meta.dataPlan;
  const extra = { ios: iosUrl(esim.ac), qr: esim.qrCodeUrl || '', ac: esim.ac, where: esim.destination || plan.destination ? place(esim.destination || plan.destination, String(lang).slice(0, 2) === 'en' ? 'en' : 'fr') : '' };

  if (req.channel === 'email') {
    const env = deps.env || process.env;
    if (!isEmailConfigured(env)) throw new EsimSendError('EMAIL_UNAVAILABLE', 503);
    const from = senderEmail(env);
    await (deps.sendMail || sendMail)(buildPayload({ senderEmail: from, centerName: 'HARX NOMAD', replyTo: { email: replyTo || row.meta?.buyerEmail || from, name: 'HARX NOMAD' }, to: [req.to], subject: L.subject, text: L.body(req.name, plan, extra), harxFooter: false }));
  } else {
    const cfg = appLinkSmsConfig(deps.env || process.env);
    const ok = (/^MG[0-9a-f]{32}$/i.test(cfg.messagingServiceSid) || isSmsSender(cfg.smsFrom)) && /^AC[0-9a-f]{32}$/i.test(cfg.accountSid) && Boolean(cfg.authToken);
    if (!cfg.dryRun && !ok) throw new EsimSendError('SMS_UNAVAILABLE', 503);
    if (!cfg.dryRun) {
      const send = deps.sendSms || ((m) => sendOtpSms(twilio(cfg.accountSid, cfg.authToken), { ...m, messagingServiceSid: cfg.messagingServiceSid, from: cfg.smsFrom }));
      try { await send({ to: req.to, body: L.sms(req.name, plan, extra) }); } catch { throw new EsimSendError('SEND_FAILED', 502); }
    }
  }
  const sentTo = { name: req.name, to: req.to };
  await Payment.updateOne({ _id: row._id }, { $push: { 'meta.esimSends': { ...sentTo, channel: req.channel, at: new Date() } } });
  return sentTo;
}
