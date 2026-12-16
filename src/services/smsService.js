import mongoose from 'mongoose';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { smsSegments, MAX_SMS_PARTS } from './smsSegments.js';
import { COUNTRY_CATALOG, callingInfoOf, checkDestination, countryPrefixOf, toStrictE164 } from './outboundDestinations.js';
import { smsStatusCallbackUrl, syncLineSms } from './smsLine.js';
import { maskNumber } from './inboundWebhook.js';
import { NOMAD_CREDIT_TIER, creditTierOfCompany, smsAllowedForTier } from './nomadCredit.js';

/**
 * SMS d'une ligne HARX (maquette SMS validée par le fondateur le 28/11/2026) : règles de gestion en un seul endroit.
 *  - Ligne : la première ligne Twilio active de l'entreprise (NOMAD et NOMAD Traveler n'en ont qu'une). Les SMS ne sont possibles que si
 *    Twilio annonce `capabilities.sms` pour ce numéro (« SMS offerts ») ; sinon « Sans SMS » : appels seulement.
 *  - Solde de SMS SÉPARÉ des minutes, 0 SMS inclus ; chaque partie envoyée décompte 1 SMS par une écriture conditionnelle atomique
 *    (jamais de solde négatif) ; les SMS reçus sont gratuits ; solde insuffisant : envoi bloqué (402 SMS_BALANCE_EMPTY).
 *  - Destinataire : MÊME PAYS que la ligne uniquement (décision du fondateur du 29/11/2026, soir : « un numéro n'envoie de SMS que vers
 *    les numéros du même pays » ; remplace l'option B « autre pays dans la limite du crédit » de la PR #317). Autre pays : refus 422
 *    SMS_COUNTRY_MISMATCH avant tout appel Twilio et sans débit. Pays EXACT (libphonenumber-js, repli sur la table des indicatifs) :
 *    +1 États-Unis et +1 Canada sont deux pays différents (US ≠ CA). Numéros courts, surtaxés, invalides toujours bloqués
 *    (checkDestination). 1 SMS du solde par partie.
 *  - Un envoi refusé par Twilio (erreur à l'envoi ou statut `failed`) rend ses SMS une seule fois (`refundedAt`).
 *  - Conversations conservées par entreprise et par ligne ; le nom du contact HARX remplace le numéro.
 *  - NOMAD (10/12/2026, « coût SMS = coût minute ») : le solde est le crédit d'appels (minutes) ; chaque partie envoyée OU reçue décompte
 *    1 minute ; un SMS reçu n'est jamais refusé (débit borné par le solde, jamais négatif).
 *  - Offres (16/12/2026) : NOMAD (`nomad_solo`) est « sans SMS » : envoi refusé (403 SMS_NOT_IN_OFFER, avant tout appel Twilio et sans
 *    débit) et SMS reçus ignorés (ni enregistrés, ni décomptés, ni notifiés ; seulement journalisés). EXPAT (`nomad_expat`) : SMS envoyés
 *    et reçus, 1 partie = 1 minute EXPAT (0,15) du crédit. NOMAD Traveler : inchangé (1 partie = 1 minute Traveler).
 * Dépendances injectables (`deps`) pour les tests : modèles, client Twilio, notifications, `creditMode`.
 */
export const SMS_TAG = '[sms]';
export const SMS_NO_LINE = 'SMS_NO_LINE';
export const SMS_NOT_AVAILABLE = 'SMS_NOT_AVAILABLE';
export const SMS_BALANCE_EMPTY = 'SMS_BALANCE_EMPTY';
export const SMS_EMPTY = 'SMS_EMPTY';
export const SMS_TOO_LONG = 'SMS_TOO_LONG';
export const SMS_SEND_FAILED = 'SMS_SEND_FAILED';
export const SMS_DESTINATION_UNAVAILABLE = 'SMS_DESTINATION_UNAVAILABLE';
export const SMS_COUNTRY_MISMATCH = 'SMS_COUNTRY_MISMATCH';
export const SMS_NOT_IN_OFFER = 'SMS_NOT_IN_OFFER';
export const MAX_SMS_CHARS = 1600;

export const SMS_MESSAGES = Object.freeze({
  [SMS_NOT_AVAILABLE]: 'Les SMS ne sont pas disponibles sur ce numéro. Vos appels, le journal et le répondeur fonctionnent comme d’habitude.',
  [SMS_BALANCE_EMPTY]: 'Vous n’avez plus de SMS. L’envoi est bloqué. Les SMS reçus continuent d’arriver, gratuitement.',
  [SMS_EMPTY]: 'Écrivez votre message.',
  [SMS_TOO_LONG]: 'Message trop long.',
  [SMS_SEND_FAILED]: 'Le SMS n’a pas pu être envoyé. Vos SMS ne sont pas décomptés.',
  [SMS_NO_LINE]: 'Aucune ligne active.',
  [SMS_DESTINATION_UNAVAILABLE]: 'Les SMS vers ce pays ne sont pas disponibles pour le moment. Aucun SMS n’a été décompté.',
  [SMS_NOT_IN_OFFER]: 'Les SMS ne sont pas inclus dans l’offre NOMAD. Passez à EXPAT pour envoyer et recevoir des SMS. Vos appels fonctionnent comme d’habitude.',
});

/** Refus « SMS hors offre » (NOMAD sans SMS, 16/12/2026) dans les 4 langues du portail (le français reste dans `message`). */
export const NOT_IN_OFFER_TEXTS = Object.freeze({
  messageEn: 'Texts are not included in the NOMAD plan. Switch to EXPAT to send and receive texts. Your calls work as usual.',
  messageEs: 'Los SMS no están incluidos en la oferta NOMAD. Cambie a EXPAT para enviar y recibir SMS. Sus llamadas funcionan como siempre.',
  messageAr: 'الرسائل القصيرة غير مشمولة في باقة NOMAD. انتقل إلى EXPAT لإرسال الرسائل القصيرة واستقبالها. تعمل مكالماتك كالمعتاد.',
});

/** Refus « destination non disponible » dans les 4 langues du portail (le français reste dans `message`). */
export const DESTINATION_UNAVAILABLE_TEXTS = Object.freeze({
  messageEn: 'Texts to this country are not available right now. No SMS was deducted from your balance.',
  messageEs: 'Los SMS a este país no están disponibles por ahora. No se ha descontado ningún SMS.',
  messageAr: 'الرسائل القصيرة إلى هذا البلد غير متاحة حاليًا. لم يُخصم أي رسالة من رصيدك.',
});
/** Solde non nul mais insuffisant pour le coût total (SMS vers un autre pays, 29/11/2026) : textes dans les 4 langues. */
export function insufficientTexts(needed, balance) {
  return {
    message: `Solde insuffisant : cet envoi coûte ${needed} SMS, il vous en reste ${balance}. Rien n’a été décompté.`,
    messageEn: `Not enough SMS: this text costs ${needed} SMS and you have ${balance} left. Nothing was deducted.`,
    messageEs: `Saldo insuficiente: este envío cuesta ${needed} SMS y le quedan ${balance}. No se ha descontado nada.`,
    messageAr: `الرصيد غير كافٍ: تكلفة هذه الرسالة ${needed} رسالة ويتبقى لديك ${balance}. لم يُخصم أي شيء.`,
  };
}
const ALL_PREFIXES = COUNTRY_CATALOG.map((c) => c.prefix);

/**
 * Pays exact (ISO 3166-1 alpha-2) d'un numéro E.164 : libphonenumber-js (distingue US / CA / Caraïbes sous +1), sinon la table des
 * indicatifs (callingInfoOf) ; null si indéterminé. +1 (US et CA distincts, décision du fondateur du 29/11/2026) : seulement
 * libphonenumber-js, jamais deviné : pays indéterminé -> null -> envoi refusé.
 */
export function smsCountryOf(e164) {
  try {
    const c = parsePhoneNumberFromString(String(e164 || ''))?.country;
    if (c) return c;
  } catch { /* repli ci-dessous */ }
  if (String(e164 || '').startsWith('+1')) return null;
  return callingInfoOf(e164).countryIso || null;
}

const regionName = (iso, lang) => { try { return new Intl.DisplayNames([lang], { type: 'region' }).of(iso) || iso; } catch { return iso; } };
/** Refus « autre pays » (SMS même pays uniquement) dans les 4 langues du portail, avec le pays de la ligne. */
export function countryMismatchTexts(lineIso) {
  const n = (lang) => (lineIso ? regionName(lineIso, lang) : '');
  return {
    message: lineIso ? `Ce numéro ne peut envoyer des SMS que vers des numéros du même pays : ${n('fr')}. Aucun SMS n’a été décompté.` : 'Ce numéro ne peut envoyer des SMS que vers des numéros du même pays. Aucun SMS n’a été décompté.',
    messageEn: lineIso ? `This number can only text numbers in the same country: ${n('en')}. No SMS was deducted.` : 'This number can only text numbers in the same country. No SMS was deducted.',
    messageEs: lineIso ? `Este número solo puede enviar SMS a números del mismo país: ${n('es')}. No se ha descontado ningún SMS.` : 'Este número solo puede enviar SMS a números del mismo país. No se ha descontado ningún SMS.',
    messageAr: lineIso ? `يمكن لهذا الرقم إرسال الرسائل القصيرة إلى أرقام من البلد نفسه فقط: ${n('ar')}. لم يُخصم أي رسالة.` : 'يمكن لهذا الرقم إرسال الرسائل القصيرة إلى أرقام من البلد نفسه فقط. لم يُخصم أي رسالة.',
  };
}

export class SmsError extends Error {
  constructor(status, code, extra = {}) {
    super(extra.message || SMS_MESSAGES[code] || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

async function models(deps) {
  if (deps.models) return deps.models;
  const [{ default: SmsMessage }, { default: SmsCompany }, { PhoneNumber }, { default: Contact }] = await Promise.all([
    import('../models/SmsMessage.js'), import('../models/SmsCompany.js'), import('../models/PhoneNumber.js'), import('../models/Contact.js'),
  ]);
  return { SmsMessage, SmsCompany, PhoneNumber, Contact };
}

async function twilioOf(deps) {
  if (deps.twilioClient) return deps.twilioClient;
  const { phoneNumberService } = await import('./phoneNumberService.js');
  return phoneNumberService.twilioClient;
}

async function trialNumbersOf(deps) {
  if (deps.trialNumbers) return deps.trialNumbers;
  try { return (await import('./trialCall/config.js')).configuredTrialNumbers(); } catch { return []; }
}

const oid = (id) => (mongoose.Types.ObjectId.isValid(String(id)) ? new mongoose.Types.ObjectId(String(id)) : null);

/** Ligne de l'entreprise pour les SMS : la première ligne Twilio active (ordre d'achat). */
export async function smsLineOf(companyId, deps = {}) {
  const { PhoneNumber } = await models(deps);
  const id = oid(companyId);
  if (!id) return null;
  return PhoneNumber.findOne({ companyId: id, status: 'active', provider: 'twilio' }).sort({ createdAt: 1 }).lean();
}

/** Capacité SMS de la ligne (relue chez Twilio si elle n'a jamais été vérifiée ; branchement des SMS entrants si la ligne est à nous). */
export async function lineHasSms(line, deps = {}) {
  if (!line) return false;
  if (line.metadata?.smsCheckedAt && !deps.forceSync) {
    if (!line.features?.sms) return false;
  }
  try {
    const { PhoneNumber } = await models(deps);
    const out = await (deps.syncLineSms || syncLineSms)({ twilioClient: await twilioOf(deps), PhoneNumber, line, trialNumbers: await trialNumbersOf(deps), env: deps.env || process.env });
    return Boolean(out.sms);
  } catch (e) {
    console.warn(`${SMS_TAG} capacité SMS illisible pour ${maskNumber(line.phoneNumber)} :`, e?.message || e);
    return Boolean(line.metadata?.smsCheckedAt && line.features?.sms);
  }
}

/** Palier au crédit d'appels de la société (EXPAT, NOMAD, Traveler) ou null ; `deps.creditTier` injectable (tests). */
async function creditTierOf(companyId, deps) {
  if (deps.creditTier !== undefined) return deps.creditTier;
  return creditTierOfCompany(companyId, deps);
}

/** Société au crédit d'appels (EXPAT, NOMAD Traveler) : ses SMS sont décomptés de ses minutes (1 partie = 1 minute du crédit). */
async function creditModeOf(companyId, deps) {
  if (typeof deps.creditMode === 'boolean') return deps.creditMode;
  return (await creditTierOf(companyId, deps)) !== null;
}

/** SMS compris dans l'offre de la société ? NOMAD (`nomad_solo`) : non depuis le 16/12/2026 ; toutes les autres : oui. */
export async function smsInOffer(companyId, deps = {}) {
  return smsAllowedForTier(await creditTierOf(companyId, deps));
}

/** Refus 403 SMS_NOT_IN_OFFER (NOMAD sans SMS), avant tout appel Twilio et tout débit. */
async function requireSmsInOffer(companyId, deps) {
  if (!(await smsInOffer(companyId, deps))) throw new SmsError(403, SMS_NOT_IN_OFFER, { ...NOT_IN_OFFER_TEXTS, offer: NOMAD_CREDIT_TIER });
}

async function minutesWallet(deps) {
  if (deps.MinutesCompany) return deps.MinutesCompany;
  return (await import('../models/MinutesCompany.js')).default;
}

export async function smsBalance(companyId, deps = {}) {
  if (await creditModeOf(companyId, deps)) {
    const Wallet = await minutesWallet(deps);
    const w = await Wallet.findOne({ companyId: oid(companyId) }).lean();
    return { sms: Math.max(0, Math.floor(Number(w?.minutes) || 0)), purchasedSms: 1, credit: true };
  }
  const { SmsCompany } = await models(deps);
  const w = await SmsCompany.findOne({ companyId: oid(companyId) }).lean();
  return { sms: Math.max(0, Number(w?.sms) || 0), purchasedSms: Number(w?.purchasedSms) || 0 };
}

/** Débit atomique : `n` SMS si le solde le permet, sinon null (rien n'est débité). */
export async function debitSms(companyId, n, deps = {}) {
  if (await creditModeOf(companyId, deps)) {
    const Wallet = await minutesWallet(deps);
    const w = await Wallet.findOneAndUpdate({ companyId: oid(companyId), minutes: { $gte: n } }, { $inc: { minutes: -n } }, { new: true }).lean();
    return w ? { ...w, sms: Math.max(0, Math.floor(Number(w.minutes) || 0)) } : null;
  }
  const { SmsCompany } = await models(deps);
  return SmsCompany.findOneAndUpdate(
    { companyId: oid(companyId), sms: { $gte: n } },
    { $inc: { sms: -n, sentSms: n } },
    { new: true },
  ).lean();
}

/** Crédit (pack acheté, ou SMS rendus). */
export async function creditSms(companyId, n, { purchased = false } = {}, deps = {}) {
  if (!purchased && (await creditModeOf(companyId, deps))) {
    const Wallet = await minutesWallet(deps);
    return Wallet.findOneAndUpdate({ companyId: oid(companyId) }, { $inc: { minutes: n } }, { new: true }).lean();
  }
  const { SmsCompany } = await models(deps);
  return SmsCompany.findOneAndUpdate(
    { companyId: oid(companyId) },
    { $inc: { sms: n, ...(purchased ? { purchasedSms: n } : { sentSms: -n }) } },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  ).lean();
}

/** Rend les SMS d'un envoi refusé, une seule fois. */
export async function refundMessage(messageId, deps = {}) {
  const { SmsMessage } = await models(deps);
  const m = await SmsMessage.findOneAndUpdate({ _id: messageId, refundedAt: null, charged: { $gt: 0 } }, { $set: { refundedAt: new Date() } }, { new: true }).lean();
  if (!m) return null;
  await creditSms(m.companyId, m.charged, {}, deps);
  return m;
}

export const messageView = (m) => ({
  id: String(m._id),
  direction: m.direction,
  body: m.body,
  status: m.status,
  parts: m.parts,
  at: m.createdAt,
  counterpart: m.counterpart,
  ...(m.direction === 'outbound' ? { charged: Number(m.charged) || 0, ratePerPart: Number(m.ratePerPart) || 1 } : {}),
  ...(m.errorCode ? { errorCode: m.errorCode } : {}),
  ...(m.direction === 'inbound' ? { read: Boolean(m.readAt) } : {}),
});

/** Noms des contacts HARX de l'entreprise pour ces numéros : Map numéro → { name, contactId }. */
export async function contactNames(companyId, numbers, deps = {}) {
  const out = new Map();
  const list = [...new Set((numbers || []).filter(Boolean))];
  if (!list.length) return out;
  try {
    const { Contact } = await models(deps);
    const docs = await Contact.find({ companyId: oid(companyId), 'phones.number': { $in: list } }).select('firstName lastName company phones').lean();
    for (const c of docs) {
      const person = `${c.firstName || ''} ${c.lastName || ''}`.trim() || c.company || '';
      if (!person) continue;
      for (const p of c.phones || []) if (list.includes(p.number) && !out.has(p.number)) out.set(p.number, { name: person, contactId: String(c._id) });
    }
  } catch (e) {
    console.warn(`${SMS_TAG} contacts illisibles :`, e?.message || e);
  }
  return out;
}

/** État SMS de l'entreprise (portail, app) : ligne, capacité, solde, non-lus. */
export async function smsStatus(companyId, deps = {}) {
  const line = await smsLineOf(companyId, deps);
  if (!line) return { available: false, line: null, balance: 0, purchasedSms: 0, unread: 0, countryPrefix: null, countryIso: null };
  // NOMAD sans SMS (16/12/2026) : `available: false`, `inOffer: false` et le code du refus (le portail affiche « Sans SMS »).
  if (!(await smsInOffer(companyId, deps))) {
    return { available: false, inOffer: false, code: SMS_NOT_IN_OFFER, message: SMS_MESSAGES[SMS_NOT_IN_OFFER], ...NOT_IN_OFFER_TEXTS, line: { id: String(line._id), phoneNumber: line.phoneNumber, sms: false }, balance: 0, purchasedSms: 0, unread: 0, countryPrefix: countryPrefixOf(toStrictE164(line.phoneNumber)) || null, countryIso: smsCountryOf(toStrictE164(line.phoneNumber)) };
  }
  const sms = await lineHasSms(line, deps);
  const { sms: balance, purchasedSms, credit = false } = await smsBalance(companyId, deps);
  const { SmsMessage } = await models(deps);
  const unread = sms ? await SmsMessage.countDocuments({ companyId: oid(companyId), lineNumber: line.phoneNumber, direction: 'inbound', readAt: null }) : 0;
  return {
    available: sms,
    inOffer: true,
    line: { id: String(line._id), phoneNumber: line.phoneNumber, sms },
    balance,
    purchasedSms,
    /** NOMAD (10/12/2026) : SMS décomptés du crédit d'appels (1 minute par partie) ; `balance` = minutes entières du crédit. */
    credit,
    unread,
    countryPrefix: countryPrefixOf(toStrictE164(line.phoneNumber)) || null,
    // SMS même pays uniquement (29/11/2026) : pays exact de la ligne (US ≠ CA), pour griser « Envoyer » vers un autre pays.
    countryIso: smsCountryOf(toStrictE164(line.phoneNumber)),
  };
}

async function requireSmsLine(companyId, deps) {
  const line = await smsLineOf(companyId, deps);
  if (!line) throw new SmsError(409, SMS_NO_LINE);
  if (!(await lineHasSms(line, deps))) throw new SmsError(409, SMS_NOT_AVAILABLE);
  return line;
}

/** Conversations de la ligne, la plus récente d'abord. */
export async function listConversations(companyId, deps = {}) {
  const line = await requireSmsLine(companyId, deps);
  const { SmsMessage } = await models(deps);
  const rows = await SmsMessage.aggregate([
    { $match: { companyId: oid(companyId), lineNumber: line.phoneNumber } },
    { $sort: { createdAt: -1 } },
    { $group: {
      _id: '$counterpart',
      last: { $first: '$$ROOT' },
      unread: { $sum: { $cond: [{ $and: [{ $eq: ['$direction', 'inbound'] }, { $eq: ['$readAt', null] }] }, 1, 0] } },
    } },
    { $sort: { 'last.createdAt': -1 } },
    { $limit: 500 },
  ]);
  const names = await contactNames(companyId, rows.map((r) => r._id), deps);
  return rows.map((r) => ({
    counterpart: r._id,
    name: names.get(r._id)?.name || null,
    contactId: names.get(r._id)?.contactId || null,
    unread: r.unread,
    last: messageView(r.last),
  }));
}

/** Messages d'une conversation (les 300 plus récents, du plus ancien au plus récent). */
export async function listMessages(companyId, counterpartRaw, deps = {}) {
  const line = await requireSmsLine(companyId, deps);
  const counterpart = toStrictE164(counterpartRaw);
  if (!counterpart) throw new SmsError(400, 'invalid_number', { message: 'Numéro invalide.' });
  const { SmsMessage } = await models(deps);
  const docs = await SmsMessage.find({ companyId: oid(companyId), lineNumber: line.phoneNumber, counterpart }).sort({ createdAt: -1 }).limit(300).lean();
  const names = await contactNames(companyId, [counterpart], deps);
  return { counterpart, name: names.get(counterpart)?.name || null, contactId: names.get(counterpart)?.contactId || null, messages: docs.reverse().map(messageView) };
}

export async function markConversationRead(companyId, counterpartRaw, deps = {}) {
  const line = await smsLineOf(companyId, deps);
  const counterpart = toStrictE164(counterpartRaw);
  if (!line || !counterpart) return { updated: 0 };
  const { SmsMessage } = await models(deps);
  const r = await SmsMessage.updateMany({ companyId: oid(companyId), lineNumber: line.phoneNumber, counterpart, direction: 'inbound', readAt: null }, { $set: { readAt: new Date() } });
  return { updated: r.modifiedCount ?? r.nModified ?? 0 };
}

/** Même pays que la ligne : pays exact si les deux sont connus, sinon même indicatif (jamais « +1 » seul : US ≠ CA). */
export function sameSmsCountry(lineE164, toE164) {
  const lineIso = smsCountryOf(lineE164);
  const destinationIso = smsCountryOf(toE164);
  if (lineIso && destinationIso) return { same: lineIso === destinationIso, lineIso, destinationIso };
  const lp = countryPrefixOf(lineE164);
  return { same: Boolean(lp) && lp !== '+1' && countryPrefixOf(toE164) === lp, lineIso, destinationIso };
}

/**
 * Coût d'un envoi en SMS du solde (SMS même pays uniquement, 29/11/2026) : destination contrôlée (invalide, surtaxée, inconnue : refus
 * 422), autre pays que la ligne : refus 422 SMS_COUNTRY_MISMATCH ; sinon 1 SMS par partie. Aucun appel Twilio, aucun débit.
 */
export async function smsCostFor(line, rawTo, parts) {
  const lineE164 = toStrictE164(line.phoneNumber);
  const dest = checkDestination(rawTo, ALL_PREFIXES);
  if (!dest.ok) throw new SmsError(422, dest.code, { reason: dest.reason, message: dest.message, messageEn: dest.messageEn, messageEs: dest.messageEs, messageAr: dest.messageAr });
  const { same, lineIso, destinationIso } = sameSmsCountry(lineE164, dest.to);
  if (!same) throw new SmsError(422, SMS_COUNTRY_MISMATCH, { ...countryMismatchTexts(lineIso), lineIso, destinationIso, to: dest.to });
  return { to: dest.to, sameCountry: true, lineIso, destinationIso, ratePerPart: 1, parts, total: parts };
}

/**
 * Devis avant envoi (portail) : coût d'un message de `segments` parties vers `to`, et solde. Ne débite rien. Autre pays : réponse
 * `allowed: false, code: SMS_COUNTRY_MISMATCH` (pays de la ligne et de la destination, textes 4 langues) pour griser « Envoyer ».
 */
export async function quoteSms({ companyId, to, segments = 1 }, deps = {}) {
  const parts = Number(segments);
  if (!Number.isInteger(parts) || parts < 1 || parts > MAX_SMS_PARTS) throw new SmsError(400, 'invalid_segments', { message: 'Nombre de parties invalide.', maxParts: MAX_SMS_PARTS });
  await requireSmsInOffer(companyId, deps);
  const line = await requireSmsLine(companyId, deps);
  const { sms } = await smsBalance(companyId, deps);
  try {
    const cost = await smsCostFor(line, to, parts);
    return { ...cost, allowed: true, balance: sms, enough: sms >= cost.total };
  } catch (e) {
    if (!(e instanceof SmsError) || e.code !== SMS_COUNTRY_MISMATCH) throw e;
    const { to: dest, lineIso, destinationIso, ...texts } = e.extra;
    return { to: dest, sameCountry: false, allowed: false, code: SMS_COUNTRY_MISMATCH, lineIso, destinationIso, ...texts, balance: sms };
  }
}

/**
 * Envoi d'un SMS depuis la ligne de l'entreprise.
 * @returns {Promise<{ message: object, balance: number }>}
 */
export async function sendSms({ companyId, userId = null, to, body }, deps = {}) {
  await requireSmsInOffer(companyId, deps);
  const line = await requireSmsLine(companyId, deps);
  const text = String(body ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) throw new SmsError(400, SMS_EMPTY);
  const seg = smsSegments(text);
  if (text.length > MAX_SMS_CHARS || seg.parts > MAX_SMS_PARTS) throw new SmsError(400, SMS_TOO_LONG, { maxParts: MAX_SMS_PARTS });
  const parts = seg.parts;
  const cost = await smsCostFor(line, to, parts);
  const dest = { to: cost.to };
  const wallet = await debitSms(companyId, cost.total, deps);
  if (!wallet) {
    const { sms, purchasedSms } = await smsBalance(companyId, deps);
    throw new SmsError(402, SMS_BALANCE_EMPTY, { balance: sms, needed: cost.total, ratePerPart: cost.ratePerPart, firstSend: purchasedSms === 0, ...(sms > 0 ? insufficientTexts(cost.total, sms) : {}) });
  }
  const { SmsMessage } = await models(deps);
  const msg = await SmsMessage.create({
    companyId: oid(companyId), lineId: line._id, lineNumber: line.phoneNumber, counterpart: dest.to, direction: 'outbound',
    body: text, encoding: seg.encoding, parts, status: 'queued', sentBy: userId ? String(userId) : null, charged: cost.total,
    ratePerPart: cost.ratePerPart, destinationIso: cost.destinationIso,
  });
  if (dest.to.startsWith('+1')) console.warn(`${SMS_TAG} envoi vers +1 depuis ${maskNumber(line.phoneNumber)} : enregistrement A2P 10DLC non confirmé, l'opérateur peut filtrer le message.`);
  try {
    const client = await twilioOf(deps);
    const statusCallback = (deps.statusCallbackUrl || smsStatusCallbackUrl)({ env: deps.env || process.env });
    const sent = await client.messages.create({ from: line.phoneNumber, to: dest.to, body: text, ...(statusCallback ? { statusCallback } : {}) });
    const status = String(sent?.status || 'queued');
    await SmsMessage.updateOne({ _id: msg._id }, { $set: { twilioSid: sent?.sid || undefined, status } });
    const saved = await SmsMessage.findById(msg._id).lean();
    return { message: messageView(saved), balance: Math.max(0, Number(wallet.sms) || 0) };
  } catch (e) {
    console.error(`${SMS_TAG} envoi refusé par Twilio depuis ${maskNumber(line.phoneNumber)} :`, e?.code || '', String(e?.message || e).slice(0, 200));
    await SmsMessage.updateOne({ _id: msg._id }, { $set: { status: 'failed', errorCode: e?.code ? String(e.code) : 'send_error' } });
    await refundMessage(msg._id, deps);
    const { sms } = await smsBalance(companyId, deps);
    throw new SmsError(502, SMS_SEND_FAILED, { balance: sms, twilioCode: e?.code ? String(e.code) : null });
  }
}

const STATUS_RANK = { accepted: 0, queued: 0, scheduled: 0, sending: 1, sent: 2, delivered: 3, undelivered: 3, failed: 3, read: 4 };

/** Rappel de statut Twilio (signé) : met à jour l'envoi, sans jamais revenir en arrière ; `failed` rend les SMS une fois. */
export async function applyStatusCallback({ MessageSid, MessageStatus, ErrorCode } = {}, deps = {}) {
  const sid = String(MessageSid || '');
  const status = String(MessageStatus || '').toLowerCase();
  if (!sid || !(status in STATUS_RANK)) return { updated: false };
  const { SmsMessage } = await models(deps);
  const m = await SmsMessage.findOne({ twilioSid: sid }).lean();
  if (!m || m.direction !== 'outbound') return { updated: false };
  if ((STATUS_RANK[m.status] ?? 0) > STATUS_RANK[status]) return { updated: false };
  await SmsMessage.updateOne({ _id: m._id }, { $set: { status, ...(ErrorCode ? { errorCode: String(ErrorCode) } : {}) } });
  if (status === 'failed') await refundMessage(m._id, deps);
  return { updated: true, status };
}

/**
 * SMS entrant (webhook Twilio signé) : enregistré une seule fois (MessageSid), gratuit ; notification (cloche + push) comme un appel.
 * Numéro inconnu de cette base : ignoré (il appartient à un autre environnement).
 */
export async function recordInbound({ To, From, Body, MessageSid, NumSegments } = {}, deps = {}) {
  const to = toStrictE164(To);
  const from = toStrictE164(From) || String(From || '').slice(0, 32);
  const sid = String(MessageSid || '');
  if (!to || !sid) return { stored: false, reason: 'invalid' };
  const { SmsMessage, PhoneNumber } = await models(deps);
  const line = await PhoneNumber.findOne({ phoneNumber: to, status: 'active' }).lean();
  if (!line?.companyId) return { stored: false, reason: 'unknown_line' };
  // NOMAD sans SMS (16/12/2026) : SMS reçu ignoré (ni enregistré, ni décompté, ni notifié), seulement journalisé.
  if (!(await smsInOffer(line.companyId, deps))) {
    console.info(`${SMS_TAG} SMS reçu sur ${maskNumber(to)} ignoré : SMS non inclus dans l'offre NOMAD.`);
    return { stored: false, reason: 'not_in_offer', companyId: String(line.companyId) };
  }
  const text = String(Body ?? '').slice(0, MAX_SMS_CHARS);
  const seg = smsSegments(text);
  const r = await SmsMessage.updateOne(
    { twilioSid: sid },
    { $setOnInsert: { companyId: line.companyId, lineId: line._id, lineNumber: to, counterpart: from, direction: 'inbound', body: text, encoding: seg.encoding, parts: Number(NumSegments) || seg.parts || 1, status: 'received', twilioSid: sid, charged: 0 } },
    { upsert: true },
  );
  const inserted = Boolean(r.upsertedCount);
  if (inserted) {
    // Crédit d'appels (EXPAT, Traveler ; 10/12/2026) : 1 minute du crédit par partie reçue, bornée par le solde (le SMS est toujours reçu).
    if (await creditModeOf(line.companyId, deps)) {
      try {
        const Wallet = await minutesWallet(deps);
        const parts = Number(NumSegments) || seg.parts || 1;
        for (let i = 0; i < 3; i += 1) {
          const w = await Wallet.findOne({ companyId: line.companyId }).lean();
          const debit = Math.min(parts, Math.max(0, Math.floor(Number(w?.minutes) || 0)));
          if (!w || debit <= 0) break;
          const done = await Wallet.findOneAndUpdate({ companyId: line.companyId, minutes: w.minutes }, { $inc: { minutes: -debit } }, { new: true }).lean();
          if (done) { await SmsMessage.updateOne({ twilioSid: sid }, { $set: { charged: debit } }); break; }
        }
      } catch (e) {
        console.warn(`${SMS_TAG} SMS reçu non décompté :`, e?.message || e);
      }
    }
    const created = await SmsMessage.findOne({ twilioSid: sid }).lean();
    const names = await contactNames(line.companyId, [from], deps);
    const name = names.get(from)?.name || '';
    try {
      const notify = deps.notify || (async (payload) => {
        const [{ notifyCompany }, { notifyOwners, smsPayload }, { languageForPhone }, { staffTexts }] = await Promise.all([
          import('./companyNotificationService.js'), import('./webPush.js'), import('./companyLanguage.js'), import('./staffTexts.js'),
        ]);
        const language = languageForPhone(to);
        await notifyCompany({ companyId: line.companyId, key: `sms-${sid}`, kind: 'sms', title: staffTexts(language).pushSmsTitle(payload.name || payload.from), message: '', actionPath: '/app/sms' });
        void notifyOwners({ companyId: line.companyId }, smsPayload({ from: payload.from, name: payload.name, messageId: payload.id, language }));
      });
      await notify({ companyId: String(line.companyId), from, name, id: String(created?._id || '') });
    } catch (e) {
      console.warn(`${SMS_TAG} notification non envoyée :`, e?.message || e);
    }
  }
  return { stored: true, inserted, companyId: String(line.companyId) };
}
