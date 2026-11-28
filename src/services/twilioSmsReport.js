import { hostOf, isHarxApiHost, ownApiHost, PRODUCTION_API_HOST } from './inboundWebhook.js';
import { maskSid } from './twilioCapabilitiesReport.js';

/**
 * Diagnostic SMS en LECTURE SEULE du compte Twilio (maquette SMS du 28/11/2026), activé au démarrage avec LOG_TWILIO_SMS=1 seulement :
 *  - A2P 10DLC (États-Unis) : enregistrements de marque (brand registrations), services de messagerie, campagnes (usAppToPerson) et
 *    numéros rattachés à chaque service ;
 *  - numéros du compte qui ont les SMS : environnement de leur voix (recette / production / autre / vide) et de leur smsUrl ;
 *  - catalogue : nombre de numéros proposés avec SMS (France +339, Royaume-Uni mobile +447), sans rien réserver.
 * Seulement des GET : rien n'est créé, acheté, modifié ni envoyé ; aucun frais. Les SID sont masqués (4 derniers caractères).
 */
export const SMS_LOG_PREFIX = '[twilio-sms]';

/** Environnement désigné par l'hôte d'une URL de webhook. */
export function envOfUrl(url, { own = ownApiHost() } = {}) {
  const host = hostOf(url);
  if (!host) return 'vide';
  if (host === PRODUCTION_API_HOST) return own === PRODUCTION_API_HOST ? 'ici (production)' : 'production';
  if (own && host === own) return 'ici';
  if (isHarxApiHost(host)) return `autre HARX (${host})`;
  return `hors HARX (${host})`;
}

const safe = async (label, fn, log) => {
  try { return await fn(); } catch (e) { log(`${SMS_LOG_PREFIX} ${label} illisible : ${e?.status || ''} ${String(e?.message || e).slice(0, 160)}`); return null; }
};

export async function logTwilioSmsReport({ twilioClient: c, log = console.log } = {}) {
  try {
    const own = ownApiHost();
    log(`${SMS_LOG_PREFIX} lecture seule (aucune création, aucun envoi, aucun frais) ; cet environnement : ${own || '(inconnu)'}`);
    const brands = await safe('brand registrations', () => c.messaging.v1.brandRegistrations.list({ limit: 50 }), log);
    if (brands) {
      log(`${SMS_LOG_PREFIX} A2P 10DLC : ${brands.length} enregistrement(s) de marque`);
      for (const b of brands) log(`${SMS_LOG_PREFIX} marque ${maskSid(b.sid)} statut=${b.status} type=${b.brandType || '?'} identité=${b.identityStatus || '?'} créée=${b.dateCreated ? new Date(b.dateCreated).toISOString().slice(0, 10) : '?'}${b.failureReason ? ` motif=${String(b.failureReason).slice(0, 120)}` : ''}`);
    }
    const services = await safe('services de messagerie', () => c.messaging.v1.services.list({ limit: 50 }), log);
    if (services) {
      log(`${SMS_LOG_PREFIX} services de messagerie : ${services.length}`);
      for (const s of services) {
        const campaigns = await safe(`campagnes du service ${maskSid(s.sid)}`, () => c.messaging.v1.services(s.sid).usAppToPerson.list({ limit: 20 }), log);
        const numbers = await safe(`numéros du service ${maskSid(s.sid)}`, () => c.messaging.v1.services(s.sid).phoneNumbers.list({ limit: 100 }), log);
        log(`${SMS_LOG_PREFIX} service ${maskSid(s.sid)} « ${String(s.friendlyName || '').slice(0, 60)} » a2p=${s.usAppToPersonRegistered === true ? 'oui' : 'non'} campagnes=${campaigns ? campaigns.length : '?'} numéros=${numbers ? numbers.map((n) => n.phoneNumber).join(',') || '(aucun)' : '?'}`);
        for (const k of campaigns || []) log(`${SMS_LOG_PREFIX}   campagne ${maskSid(k.sid)} statut=${k.campaignStatus || '?'} usage=${k.usAppToPersonUsecase || '?'} marque=${maskSid(k.brandRegistrationSid)}`);
      }
    }
    const owned = await safe('numéros du compte', () => c.incomingPhoneNumbers.list({ limit: 1000 }), log);
    if (owned) {
      const sms = owned.filter((n) => n?.capabilities?.sms === true);
      log(`${SMS_LOG_PREFIX} numéros avec SMS : ${sms.length} sur ${owned.length}`);
      for (const n of sms) log(`${SMS_LOG_PREFIX} ${n.phoneNumber} voix=${envOfUrl(n.voiceUrl, { own })} sms=${envOfUrl(n.smsUrl, { own })}`);
    }
    const sample = async (label, fn) => {
      const rows = await safe(`catalogue ${label}`, fn, log);
      if (rows) log(`${SMS_LOG_PREFIX} catalogue ${label} : ${rows.length} numéro(s) proposé(s) avec SMS${rows[0] ? ` (ex. ${rows[0].phoneNumber})` : ''}`);
    };
    await sample('France national +339', () => c.availablePhoneNumbers('FR').national.list({ smsEnabled: true, voiceEnabled: true, contains: '+339', limit: 20 }));
    await sample('France local +339', () => c.availablePhoneNumbers('FR').local.list({ smsEnabled: true, voiceEnabled: true, contains: '+339', limit: 20 }));
    await sample('Royaume-Uni mobile +447', () => c.availablePhoneNumbers('GB').mobile.list({ smsEnabled: true, voiceEnabled: true, limit: 20 }));
    log(`${SMS_LOG_PREFIX} fin`);
  } catch (e) {
    log(`${SMS_LOG_PREFIX} échec : ${String(e?.message || e).slice(0, 200)}`);
  }
}
