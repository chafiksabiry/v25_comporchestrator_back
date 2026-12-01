import { maskSid } from './twilioCapabilitiesReport.js';

/**
 * Diagnostic en LECTURE SEULE (01/12/2026, appels entrants qui ne sonnent pas dans l'app HARX Nomad), activé au démarrage avec
 * LOG_TWILIO_VOICE_ALERTS=1 seulement :
 *  - alertes Twilio (Monitor) des 48 dernières heures : code, date, texte court (erreurs de notification push 52xxx, TwiML, etc.) ;
 *  - appels des 6 dernières heures vers une identité « client: » (sonnerie navigateur / app) : statut, durée, date.
 * Seulement des GET : rien n'est créé, modifié ni envoyé ; aucun frais. Les SID sont masqués (4 derniers caractères).
 */
export const VOICE_ALERTS_PREFIX = '[twilio-voix]';

const clip = (s, n = 220) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n);

/** Résume le texte d'une alerte Twilio (paramètres encodés en URL) sans les numéros complets. */
export function summarizeAlertText(text) {
  const raw = String(text ?? '');
  let out = raw;
  try { out = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { /* texte brut */ }
  return clip(out.replace(/\+?\d{6,}(\d{2})/g, '••$1'));
}

export async function logTwilioVoiceAlerts({ twilioClient, now = new Date(), log = console.log } = {}) {
  if (!twilioClient) { log(`${VOICE_ALERTS_PREFIX} client Twilio absent`); return; }
  log(`${VOICE_ALERTS_PREFIX} lecture seule (aucune création, aucun envoi, aucun frais)`);
  try {
    const since = new Date(now.getTime() - 48 * 3600 * 1000);
    const alerts = await twilioClient.monitor.v1.alerts.list({ startDate: since, limit: 100 });
    const byCode = {};
    for (const a of alerts) byCode[a.errorCode] = (byCode[a.errorCode] || 0) + 1;
    log(`${VOICE_ALERTS_PREFIX} alertes 48 h : ${alerts.length} ${JSON.stringify(byCode)}`);
    for (const a of alerts.slice(0, 40)) {
      log(`${VOICE_ALERTS_PREFIX} alerte ${a.errorCode} ${a.logLevel || ''} ${new Date(a.dateCreated).toISOString()} ressource=${maskSid(a.resourceSid)} : ${summarizeAlertText(a.alertText)}`);
    }
  } catch (e) { log(`${VOICE_ALERTS_PREFIX} alertes illisibles : ${e?.status || ''} ${clip(e?.message || e, 160)}`); }
  try {
    const since = new Date(now.getTime() - 6 * 3600 * 1000);
    const calls = await twilioClient.calls.list({ startTimeAfter: since, limit: 200 });
    const toClient = calls.filter((c) => String(c.to || '').startsWith('client:'));
    log(`${VOICE_ALERTS_PREFIX} appels vers une identité client (6 h) : ${toClient.length}`);
    for (const c of toClient.slice(0, 40)) {
      log(`${VOICE_ALERTS_PREFIX} ${c.startTime ? new Date(c.startTime).toISOString() : '?'} ${maskSid(c.sid)} parent=${maskSid(c.parentCallSid)} vers=client:…${String(c.to).slice(-4)} statut=${c.status} durée=${c.duration ?? 0}s`);
    }
  } catch (e) { log(`${VOICE_ALERTS_PREFIX} appels illisibles : ${e?.status || ''} ${clip(e?.message || e, 160)}`); }
  log(`${VOICE_ALERTS_PREFIX} fin`);
}
