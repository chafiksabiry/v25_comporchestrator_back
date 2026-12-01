import { foreignHarxHost, hostOf, maskNumber, ownApiHost, publicApiOrigin } from './inboundWebhook.js';

/**
 * Capacité SMS d'une ligne et branchement de ses SMS entrants (maquette SMS validée le 28/11/2026).
 *
 * Capacité : lue chez Twilio (`capabilities.sms` d'un IncomingPhoneNumber, `capabilities.SMS` d'un AvailablePhoneNumber) à la recherche
 * et à l'achat, stockée sur la fiche PhoneNumber (`features.sms`, `metadata.smsCheckedAt`). Les lignes achetées avant les SMS portaient
 * `features.sms: true` d'office : tant que `metadata.smsCheckedAt` est absent, la capacité est relue chez Twilio (lecture seule).
 *
 * Branchement : la recherche et la production partagent le compte Twilio. La `smsUrl` d'un numéro n'est posée QUE si sa `voiceUrl`
 * pointe déjà vers l'API de CET environnement (le numéro lui appartient) ; jamais sur un numéro branché ailleurs (autre environnement,
 * numéro d'essai gratuit, voix vide). Aucune autre propriété du numéro n'est modifiée.
 */
export const SMS_INBOUND_PATH = '/api/sms/webhooks/twilio/inbound';
export const SMS_STATUS_PATH = '/api/sms/webhooks/twilio/status';

/** Capacité SMS d'un objet `capabilities` Twilio (clés en minuscules ou en majuscules selon la ressource). */
export const smsCapable = (capabilities) => Boolean(capabilities && (capabilities.sms === true || capabilities.SMS === true));

/** URL des SMS entrants de cet environnement ; null sans URL publique connue. */
export function smsWebhookUrls(opts = {}) {
  const origin = publicApiOrigin(opts);
  if (!origin) return null;
  return { smsUrl: `${origin}${SMS_INBOUND_PATH}`, smsMethod: 'POST' };
}

/** URL du suivi d'envoi (statusCallback de messages.create) ; null sans URL publique connue. */
export function smsStatusCallbackUrl(opts = {}) {
  const origin = publicApiOrigin(opts);
  return origin ? `${origin}${SMS_STATUS_PATH}` : null;
}

/**
 * Le numéro appartient-il à CET environnement (voiceUrl vers notre API) et n'est-il pas un numéro d'essai ? Sinon, motif du refus.
 * @returns {'' | 'foreign_env' | 'trial' | 'not_ours'}
 */
export function smsWebhookRefusal(number, { env = process.env, trialNumbers = [] } = {}) {
  const voiceUrl = String(number?.voiceUrl || '');
  if (trialNumbers.includes(String(number?.phoneNumber || '')) || voiceUrl.includes('/api/trial-call/')) return 'trial';
  if (foreignHarxHost(voiceUrl, { env })) return 'foreign_env';
  const own = ownApiHost({ env });
  if (!own || hostOf(voiceUrl) !== own) return 'not_ours';
  return '';
}

/**
 * Relit la capacité SMS d'une ligne Twilio et, si elle a les SMS et appartient à cet environnement, branche ses SMS entrants.
 * Écrit `features.sms`, `metadata.smsCheckedAt` et `metadata.smsWebhook` sur la fiche. Ne lève pas pour un numéro refusé.
 * @returns {Promise<{ sms: boolean, changed: boolean, refused?: string, skipped?: boolean }>}
 */
export async function syncLineSms({ twilioClient, PhoneNumber, line, env = process.env, trialNumbers = [], force = false, log = console } = {}) {
  if (!line || line.provider !== 'twilio' || !line.twilioId) return { sms: Boolean(line?.features?.sms && line?.metadata?.smsCheckedAt), changed: false, skipped: true };
  const wanted = smsWebhookUrls({ env });
  const checked = Boolean(line.metadata?.smsCheckedAt);
  if (!force && checked && (!line.features?.sms || (wanted && line.metadata?.smsWebhook === wanted.smsUrl))) {
    return { sms: Boolean(line.features?.sms), changed: false, skipped: true };
  }
  const number = await twilioClient.incomingPhoneNumbers(String(line.twilioId)).fetch();
  const sms = smsCapable(number?.capabilities);
  const set = { 'features.sms': sms, 'metadata.smsCheckedAt': new Date() };
  let changed = false;
  let refused = '';
  if (sms && wanted) {
    refused = smsWebhookRefusal(number, { env, trialNumbers });
    if (!refused) {
      if (number.smsUrl !== wanted.smsUrl || String(number.smsMethod || 'POST').toUpperCase() !== 'POST') {
        await twilioClient.incomingPhoneNumbers(String(line.twilioId)).update(wanted);
        changed = true;
        log.log?.(`[sms] ${maskNumber(line.phoneNumber)} : SMS entrants branchés sur ${hostOf(wanted.smsUrl)}`);
      }
      set['metadata.smsWebhook'] = wanted.smsUrl;
    } else {
      log.warn?.(`[sms] ${maskNumber(line.phoneNumber)} : SMS entrants non branchés (${refused})`);
    }
  }
  if (PhoneNumber && line._id) await PhoneNumber.updateOne({ _id: line._id }, { $set: set });
  return { sms, changed, ...(refused ? { refused } : {}) };
}

/**
 * Au démarrage, avec SMS_WEBHOOK_SETUP=1 seulement : chaque ligne Twilio ACTIVE de la base de CET environnement est relue (capacité SMS)
 * et, si elle a les SMS et lui appartient, ses SMS entrants sont branchés. Part de la base, jamais du compte Twilio : un numéro absent de
 * la base ou branché ailleurs n'est jamais touché.
 */
export async function setupSmsWebhooks({ env = process.env, PhoneNumber, twilioClient, trialNumbers = [], log = console } = {}) {
  const result = { enabled: false, sms: 0, changed: 0, refused: 0, failed: 0 };
  if (String(env.SMS_WEBHOOK_SETUP || '').trim() !== '1') return result;
  result.enabled = true;
  if (!smsWebhookUrls({ env })) { log.warn('[sms-setup] annulé : URL publique de l’API inconnue.'); return result; }
  const lines = await PhoneNumber.find({ status: 'active', provider: 'twilio', twilioId: { $exists: true, $nin: [null, ''] } }).lean();
  for (const line of lines) {
    try {
      const out = await syncLineSms({ twilioClient, PhoneNumber, line, env, trialNumbers, force: true, log });
      if (out.sms) result.sms += 1;
      if (out.changed) result.changed += 1;
      if (out.refused) result.refused += 1;
    } catch (e) {
      result.failed += 1;
      log.warn(`[sms-setup] ${maskNumber(line.phoneNumber)} : échec (${e?.message || e}).`);
    }
  }
  log.log(`[sms-setup] terminé : ${lines.length} ligne(s), ${result.sms} avec SMS, ${result.changed} branchée(s), ${result.refused} refusée(s), ${result.failed} échec(s).`);
  return result;
}
