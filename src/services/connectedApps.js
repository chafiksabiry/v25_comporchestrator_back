import mongoose from 'mongoose';
import twilio from 'twilio';
import { config } from '../config/env.js';
import { TWILIO_READ_CONCURRENCY, debitMinutesClamped } from './minutesGrace.js';
import {
  CAP_ALERT_RATIO, INVOICE_REFRESH_MS, MAX_SEEN_SIDS, PRICING_VERSION, UNPRICED_FALLBACK_MS, addToPeriod, billingOf, billingView, checkBillingInput,
  costMicro, eurCents, invoiceFields, isPostpaid, monthLabel, monthsToInvoice, overdueInvoice, periodOf, stripeBillingOps, POSTPAID_DEFAULTS,
} from './connectedAppsPostpaid.js';
import { ecbFx } from './ecbRates.js';
import { stripeClient } from './stripeService.js';

/**
 * Applications connectées (décision du fondateur du 04/12/2026, revue le 05/12/2026 : maquette maquette-dojoo/solde.html).
 *
 * Une application externe qui utilisait Twilio en direct (ex. Dojoo) passe par HARX en remplaçant seulement ses identifiants Twilio.
 * HARX lui donne :
 *  - son propre SOUS-COMPTE Twilio, créé sous le compte principal HARX, nommé « <Entreprise> – <Application> » ;
 *  - un ou plusieurs numéros de l'entreprise (Twilio uniquement, achetés par HARX), déplacés dans ce sous-compte (dossier réglementaire
 *    cloné avec l'API Bundle Clone, ou adresse recréée pour un numéro sans dossier, puis IncomingPhoneNumber mis à jour) ;
 *  - le SID et l'AUTH TOKEN du sous-compte (le token sert aussi à l'application à vérifier la signature des webhooks Twilio).
 * Le token n'est rendu qu'à la création et au « Nouveau token », jamais enregistré ni journalisé.
 *
 * Consommation : les appels (entrants et sortants) du sous-compte sont décomptés du solde de minutes HARX de l'entreprise, comme tout
 * HARX : 1 minute entamée = 1 minute. Solde à 0 : le sous-compte est suspendu (appels sortants refusés, entrants « occupé ») ; il reprend
 * dès que le solde redevient positif. Un appel en cours quand le solde atteint 0 va au bout : les minutes non couvertes deviennent une
 * dette (`owedMinutes`), prise en premier à la recharge suivante ; l'application reste en pause tant qu'elle n'est pas payée.
 * Alerte par e-mail à 30 minutes disponibles (une fois, réarmée au-dessus) et à la mise en pause. Pas de SMS.
 * Numéros : seul HARX achète. Un numéro acheté par l'application dans son sous-compte est retiré aussitôt, journalisé, le titulaire prévenu.
 *
 * Tous les appels à Twilio, au solde et aux e-mails passent par l'objet `deps` (injectable) : les tests les simulent entièrement.
 */

// ---------------------------------------------------------------------------------------------------------------------------------
// Constantes
// ---------------------------------------------------------------------------------------------------------------------------------

/** Seuil de l'alerte « solde bas » (minutes disponibles). */
export const LOW_BALANCE_MINUTES = 30;

/** Les appels terminés sont relus avec ce recouvrement avant le curseur (appel publié en retard chez Twilio) ; le débit est idempotent. */
export const CALLS_OVERLAP_MS = 15 * 60 * 1000;

/** Réglages voix / SMS HARX relevés sur le numéro avant son départ, rétablis à son retour dans le compte principal. */
const VOICE_FIELDS = ['voiceUrl', 'voiceMethod', 'voiceFallbackUrl', 'voiceApplicationSid', 'statusCallback', 'smsUrl', 'smsMethod', 'smsApplicationSid'];
const CLEARED_VOICE = { voiceUrl: '', voiceFallbackUrl: '', voiceApplicationSid: '', statusCallback: '', smsUrl: '', smsApplicationSid: '' };
const NUMBER_FIELDS = ['phoneNumberId', 'phoneNumber', 'twilioNumberSid', 'mainAddressSid', 'mainBundleSid', 'subAddressSid', 'subBundleSid', 'harxVoiceSnapshot', 'pending'];

// ---------------------------------------------------------------------------------------------------------------------------------
// Erreurs
// ---------------------------------------------------------------------------------------------------------------------------------

export class ConnectedAppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
const fail = (status, code, message, extra) => { throw new ConnectedAppError(status, code, message, extra); };

// ---------------------------------------------------------------------------------------------------------------------------------
// Logique pure (aucun accès base ni réseau)
// ---------------------------------------------------------------------------------------------------------------------------------

/** Mois 'AAAA-MM' (UTC) d'une date. */
export const monthKey = (date) => `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;

/** Minutes décomptées d'un appel : 1 minute entamée = 1 minute ; 0 seconde = rien. */
export const billedMinutes = (seconds) => { const s = Number(seconds) || 0; return s > 0 ? Math.ceil(s / 60) : 0; };

/** Journal de l'application (maquette validée le 07/12/2026) : événements gardés (les plus récents). */
export const MAX_EVENTS = 200;
/** Types d'événements du journal. */
export const EVENT_TYPES = ['created', 'number_added', 'token', 'paused_manual', 'paused_balance', 'resumed_manual', 'resumed_balance', 'low_balance', 'number_removed',
  // Facturation postpayée (07/12/2026)
  'billing_postpaid', 'billing_prepaid', 'paused_cap', 'paused_unpaid', 'resumed_billing', 'cap_alert', 'invoice_sent'];
/** Appels lus par page du journal ; export CSV : au plus JOURNAL_EXPORT_MAX appels. */
export const JOURNAL_PAGE_SIZE = 50;
export const JOURNAL_EXPORT_MAX = 10000;
/** Filtres du journal : tous, aboutis, sans réponse et échecs, sortants, entrants. */
export const JOURNAL_FILTERS = ['all', 'completed', 'missed', 'outbound', 'inbound'];
const MISSED = new Set(['no-answer', 'busy', 'failed', 'canceled']);

/** Sens lisible d'un appel Twilio : 'inbound' (entrant) ou 'outbound' (sortant : outbound-api, outbound-dial). */
export const callDirection = (d) => (String(d || '').startsWith('outbound') ? 'outbound' : 'inbound');

/** Numéro d'un correspondant masqué en partie dans la liste : +33763123412 → +33763••••12. Rien à masquer sous 8 caractères. */
export function maskNumber(value) {
  const v = String(value || '');
  if (v.length < 8) return v;
  return `${v.slice(0, v.length - 6)}••••${v.slice(-2)}`;
}

/** L'appel correspond-il au filtre du journal ? */
export function journalKeeps(call, filter) {
  if (filter === 'completed') return call.status === 'completed';
  if (filter === 'missed') return MISSED.has(call.status);
  if (filter === 'outbound' || filter === 'inbound') return callDirection(call.direction) === filter;
  return true;
}

/**
 * Décompte d'un appel pour le journal : 'debited' (minutes prises sur le solde), 'pending' (terminé après le dernier passage :
 * décompté au passage suivant, ≈ 1 minute), 'not_billed' (antérieur à la mise en service du décompte), 'none' (pas abouti, 0 s).
 */
export function callBilling(call, { charged, usageCursor }) {
  const minutes = call.status === 'completed' ? billedMinutes(call.duration) : 0;
  if (minutes <= 0) return { billing: 'none', minutes: 0 };
  if (charged) return { billing: 'debited', minutes };
  const end = call.endTime ? new Date(call.endTime) : null;
  if (!usageCursor || !end || end > new Date(usageCursor)) return { billing: 'pending', minutes };
  return { billing: 'not_billed', minutes: 0 };
}

/** Ligne du journal renvoyée au portail. `own` : numéros de l'application (jamais masqués) ; `mask` : masque le correspondant. */
export function journalRow(call, { own, charged, usageCursor, mask = true }) {
  const direction = callDirection(call.direction);
  const hide = (n) => (mask && !own.has(String(n || '')) ? maskNumber(n) : String(n || ''));
  return {
    sid: call.sid,
    startTime: call.startTime || null,
    endTime: call.endTime || null,
    direction,
    from: hide(call.from),
    to: hide(call.to),
    status: call.status,
    duration: Number(call.duration) || 0,
    ...callBilling(call, { charged, usageCursor }),
  };
}

/** Événements du journal, du plus récent au plus ancien ; création reconstituée pour une application d'avant le journal. */
export function journalEvents(app, limit = 50) {
  const list = (app.events || []).map((e) => ({ at: e.at, type: e.type, phoneNumber: e.phoneNumber || null, minutes: e.minutes ?? null }));
  if (!list.some((e) => e.type === 'created') && app.createdAt) {
    list.push({ at: app.createdAt, type: 'created', phoneNumber: numbersOf(app)[0]?.phoneNumber || null, minutes: null });
  }
  // Du plus récent au plus ancien ; à la même seconde, l'ordre d'enregistrement (le dernier d'abord).
  return list.map((e, i) => ({ e, i })).sort((a, b) => (new Date(b.e.at) - new Date(a.e.at)) || (b.i - a.i)).map((x) => x.e).slice(0, limit);
}

const CSV_HEAD = ['Date et heure', 'Sens', 'De', 'Vers', 'État', 'Durée (s)', 'Minutes décomptées', 'Décompte'];
const CSV_STATUS = { completed: 'Abouti', 'no-answer': 'Sans réponse', busy: 'Occupé', failed: 'Échec', canceled: 'Annulé', 'in-progress': 'En cours', ringing: 'Sonne', queued: 'En attente' };
const CSV_BILLING = { debited: 'Décompté', pending: 'En cours de décompte', not_billed: 'Non décompté', none: '' };
const FORMULA = /^[=+\-@\t\r]/;
/** Cellule CSV : guillemets si besoin ; une formule (=, -, @…) neutralisée par une apostrophe, sauf un numéro « +33… ». */
const csvCell = (v) => {
  let t = String(v ?? '');
  if (FORMULA.test(t) && !/^\+\d+$/.test(t)) t = `'${t}`;
  return /[";\n\r]/.test(t) || t.startsWith('+') ? `"${t.replace(/"/g, '""')}"` : t;
};
/** Date et heure locales (fuseau du titulaire, Europe/Paris par défaut) : « 07/12/2026 14:13:05 ». */
export function localTime(date, timeZone = 'Europe/Paris') {
  if (!date) return '';
  try { return new Intl.DateTimeFormat('fr-FR', { timeZone, dateStyle: 'short', timeStyle: 'medium' }).format(new Date(date)).replace(',', ''); } catch { return new Date(date).toISOString(); }
}
/** Export CSV du journal (séparateur « ; », numéros complets, BOM pour Excel). */
export function journalCsv(rows, timeZone) {
  const lines = [CSV_HEAD, ...rows.map((r) => [localTime(r.startTime, timeZone), r.direction === 'outbound' ? 'Sortant' : 'Entrant', r.from, r.to,
    CSV_STATUS[r.status] || r.status, r.duration, r.minutes, CSV_BILLING[r.billing] ?? ''])];
  return `\uFEFF${lines.map((l) => l.map(csvCell).join(';')).join('\r\n')}\r\n`;
}

/** Nom saisi : 1 à 60 caractères visibles. */
export function validateName(value) {
  const name = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!name) return { ok: false, message: "Indiquez le nom de l'application." };
  if (name.length > 60) return { ok: false, message: "Le nom de l'application ne doit pas dépasser 60 caractères." };
  return { ok: true, value: name };
}

/** Nom du sous-compte Twilio : « <Entreprise> – <Application> » (64 caractères au plus). */
export const subaccountName = (companyName, appName) => `${String(companyName || 'Entreprise').trim()} – ${appName}`.slice(0, 64);

const plain = (n) => {
  const o = n && typeof n.toObject === 'function' ? n.toObject() : { ...n };
  return Object.fromEntries(NUMBER_FIELDS.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
};

/**
 * Numéros de l'application, avec leurs champs de rétablissement. Application d'avant le 05/12/2026 (un seul numéro, champs à la racine) :
 * lue comme numbers[0].
 */
export function numbersOf(app) {
  if (app?.numbers?.length) return app.numbers.map(plain);
  if (app?.twilioNumberSid && app?.phoneNumberId) {
    return [{
      phoneNumberId: app.phoneNumberId, phoneNumber: app.phoneNumber, twilioNumberSid: app.twilioNumberSid,
      mainAddressSid: app.mainAddressSid || null, mainBundleSid: app.mainBundleSid || null,
      subAddressSid: app.subAddressSid || null, subBundleSid: app.subBundleSid || null, harxVoiceSnapshot: app.harxVoiceSnapshot,
    }];
  }
  return [];
}

/** Vue renvoyée au portail : jamais de token (il n'est pas enregistré), jamais les SID internes de rétablissement, aucun montant. */
export function appView(app, now = new Date()) {
  const numbers = numbersOf(app).filter((n) => !n.pending)
    .map((n) => ({ phoneNumberId: n.phoneNumberId ? String(n.phoneNumberId) : null, phoneNumber: n.phoneNumber, sms: false }));
  const month = monthKey(now);
  const u = app.usage && app.usage.month === month ? app.usage : null;
  const reason = app.status === 'suspended' ? (app.suspendedReason === 'manual' ? 'manual' : 'balance') : null;
  return {
    id: String(app._id),
    name: app.name,
    status: app.status,
    suspendedReason: reason,
    accountSid: app.subaccountSid || null,
    numbers,
    phoneNumber: numbers[0]?.phoneNumber || null,
    owedMinutes: Number(app.owedMinutes) || 0,
    usage: { month, minutes: Number(u?.minutes) || 0, calls: Number(u?.calls) || 0 },
    createdAt: app.createdAt || null,
    billing: billingView(app, now),
  };
}

/**
 * E-mails au titulaire, aux couleurs HARX (maquette maquette-mail/mails-apps validée par le fondateur le 07/12/2026) :
 * logo sur bandeau dégradé, étiquette, titre, texte, encadré, bouton vers le portail, pied de page. Texte ≥ 14 px.
 * Le texte brut (textContent) reste envoyé avec le HTML.
 */
const plural = (n, one, many) => (n > 1 ? many : one);
const euros = (cents) => `${(Number(cents) / 100).toFixed(2).replace('.', ',')} €`;
export function appEmail(kind, v) {
  const sign = "L'équipe HARX";
  if (kind === 'low_balance') {
    const para = `Il reste **${v.available} minutes** sur le solde HARX de votre entreprise. L'application « ${v.name} » se mettra en pause quand le solde sera épuisé.`;
    return {
      subject: `HARX – plus que ${v.available} minutes pour l'application ${v.name}`,
      text: `Bonjour,\n\n${para.replace(/\*\*/g, '')}\n\nRechargez votre solde depuis votre espace HARX.\n\n${sign}`,
      parts: { badge: 'Solde bas', tone: 'warn', title: `Plus que ${v.available} minutes pour ${v.name}`, paras: [para],
        box: `Solde actuel : **${v.available} min**\nApplication concernée : **${v.name}**`, cta: 'Recharger mon solde', to: 'billing' },
    };
  }
  if (kind === 'paused') {
    const owed = Number(v.owed) || 0;
    const debt = owed > 0 ? `${owed} minute${plural(owed, '', 's')} consommée${plural(owed, '', 's')} au-delà du solde ser${plural(owed, 'a prise', 'ont prises')} en premier sur la prochaine recharge.` : '';
    const p1 = `Le solde de minutes HARX de votre entreprise est épuisé : l'application « ${v.name} » est en pause. Ses appels entrants et sortants sont refusés.`;
    return {
      subject: `HARX – l'application ${v.name} est en pause`,
      text: `Bonjour,\n\n${p1}${debt ? `\n\n${debt}` : ''}\n\nElle reprendra d'elle-même dès que vous aurez rechargé votre solde depuis votre espace HARX.\n\n${sign}`,
      parts: { badge: 'En pause', tone: 'bad', title: `L'application ${v.name} est en pause`,
        paras: [p1, "Elle reprendra d'elle-même dès que vous aurez rechargé votre solde."], box: debt, cta: 'Recharger mon solde', to: 'billing' },
    };
  }
  if (kind === 'number_removed') {
    const p1 = `Le numéro **${v.phoneNumber}** a été acheté directement par l'application « ${v.name} ». Seul HARX achète les numéros : celui-ci a été retiré aussitôt.`;
    const p2 = "Pour ajouter un numéro à l'application, achetez-le dans HARX puis attribuez-le à l'application.";
    return {
      subject: `HARX – numéro retiré de l'application ${v.name}`,
      text: `Bonjour,\n\n${p1.replace(/\*\*/g, '')}\n\n${p2}\n\n${sign}`,
      parts: { badge: 'Numéro retiré', tone: 'info', title: `Un numéro a été retiré de ${v.name}`, paras: [p1, p2], box: '', cta: 'Ouvrir mes applications', to: 'apps' },
    };
  }
  // Facturation postpayée (07/12/2026). `client` : e-mail au contact de facturation du client (pas de bouton vers le portail HARX).
  if (kind === 'cap_alert') {
    const p1 = `La consommation de l'application « ${v.name} » atteint **${euros(v.amountCents)}** ce mois-ci, soit ${v.percent} % du plafond mensuel de ${euros(v.capCents)}.`;
    const p2 = v.atCap === 'pause' ? "Au plafond, l'application sera mise en pause jusqu'au 1er du mois suivant." : "Au plafond, l'application continuera de fonctionner ; la consommation sera facturée en fin de mois.";
    return {
      subject: `HARX – ${v.percent} % du plafond mensuel de l'application ${v.name}`,
      text: `Bonjour,\n\n${p1.replace(/\*\*/g, '')}\n\n${p2}\n\n${sign}`,
      parts: { badge: 'Plafond bientôt atteint', tone: 'warn', title: `${v.percent} % du plafond pour ${v.name}`, paras: [p1, p2],
        box: `Consommation du mois : **${euros(v.amountCents)}**\nPlafond mensuel : **${euros(v.capCents)}**`, cta: v.client ? '' : 'Ouvrir mes applications', to: 'apps',
        footer: v.client ? `Vous recevez cet e-mail en tant que contact de facturation de **${v.customerName}**.` : '' },
    };
  }
  if (kind === 'cap_paused') {
    const p1 = `La consommation de l'application « ${v.name} » a atteint le plafond mensuel de **${euros(v.capCents)}** : l'application est en pause. Ses appels entrants et sortants sont refusés.`;
    const p2 = "Elle reprendra d'elle-même le 1er du mois suivant, ou dès que le plafond sera relevé.";
    return {
      subject: `HARX – l'application ${v.name} a atteint son plafond mensuel`,
      text: `Bonjour,\n\n${p1.replace(/\*\*/g, '')}\n\n${p2}\n\n${sign}`,
      parts: { badge: 'Plafond atteint', tone: 'bad', title: `L'application ${v.name} est en pause`, paras: [p1, p2], box: '', cta: 'Ouvrir mes applications', to: 'apps' },
    };
  }
  if (kind === 'unpaid_paused') {
    const p1 = `La facture **${v.invoiceNumber || monthLabel(v.month)}** de l'application « ${v.name} » n'est pas payée ${v.graceDays} jours après son échéance : l'application est en pause. Ses appels entrants et sortants sont refusés.`;
    const p2 = "Elle reprendra d'elle-même dès que la facture sera payée.";
    return {
      subject: `HARX – l'application ${v.name} est en pause : facture impayée`,
      text: `Bonjour,\n\n${p1.replace(/\*\*/g, '')}\n\n${p2}\n\n${sign}`,
      parts: { badge: 'Facture impayée', tone: 'bad', title: `L'application ${v.name} est en pause`, paras: [p1, p2], box: '', cta: 'Ouvrir mes applications', to: 'apps' },
    };
  }
  throw new Error(`e-mail inconnu : ${kind}`);
}

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Texte échappé ; **gras** et retours à la ligne mis en forme. */
const rich = (s) => escapeHtml(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>');
const TONES = { warn: ['#fef3c7', '#92400e'], bad: ['#ffe4e6', '#9f1239'], info: ['#e0e7ff', '#3730a3'] };
export const EMAIL_LOGO_URL = 'https://harx.ai/logo_harx.png';
export const EMAIL_PORTAL_PATHS = { billing: '/cloud/receptionist/facturation', apps: '/cloud/receptionist/applications' };

/** Adresse du bouton : APP_EMAIL_PORTAL_URL, à défaut FRONTEND_BASE_URL (+ l'écran) ; sans base valide, pas de bouton. */
export function emailCtaUrl(to, env = process.env) {
  const base = String(env.APP_EMAIL_PORTAL_URL || env.FRONTEND_BASE_URL || '').trim().replace(/\/+$/, '');
  return /^https:\/\/[^\s"<>]+$/i.test(base) ? `${base}${EMAIL_PORTAL_PATHS[to] || EMAIL_PORTAL_PATHS.apps}` : null;
}

/** HTML de l'e-mail aux couleurs HARX ; sans `parts` (ancien appel), simple mise en page du texte. */
export function emailHtml(mail, { company, env = process.env } = {}) {
  const m = typeof mail === 'string' ? { text: mail } : mail;
  const p = (s) => `<p style="margin:0 0 14px;font-size:16px;line-height:1.55;color:#1e293b;">${rich(s)}</p>`;
  if (!m.parts) {
    return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;color:#1e293b;">${
      String(m.text).split(/\n{2,}/).map((x) => `<p style="margin:0 0 14px;font-size:16px;">${escapeHtml(x).replace(/\n/g, '<br>')}</p>`).join('')}</div>`;
  }
  const t = m.parts;
  const [bg, fg] = TONES[t.tone] || TONES.info;
  const logo = String(env.APP_EMAIL_LOGO_URL || EMAIL_LOGO_URL);
  const cta = t.cta ? emailCtaUrl(t.to, env) : null;
  const who = company ? `<b>${escapeHtml(company)}</b>` : 'votre entreprise';
  return `<!DOCTYPE html><html lang="fr"><body style="margin:0;padding:0;background:#f4f1f6;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f1f6;padding:24px 12px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;">
<tr><td style="background-color:#e11d48;background:linear-gradient(90deg,#f59e0b,#ef1c24 45%,#c2189b);padding:18px 24px;">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td><img src="${escapeHtml(logo)}" width="48" height="48" alt="HARX" style="display:block;border:2px solid #ffffff;border-radius:10px;"></td>
<td style="padding-left:14px;color:#ffffff;font-size:14px;font-weight:700;letter-spacing:1px;">APPLICATIONS CONNECTÉES</td>
</tr></table></td></tr>
<tr><td style="padding:26px 28px 8px;">
<span style="display:inline-block;padding:5px 12px;border-radius:999px;background:${bg};color:${fg};font-size:14px;font-weight:700;">${escapeHtml(t.badge)}</span>
<h1 style="margin:14px 0 16px;font-size:22px;line-height:1.3;color:#0f172a;">${escapeHtml(t.title)}</h1>
${p('Bonjour,')}${t.paras.map(p).join('')}
${t.box ? `<div style="margin:4px 0 18px;padding:16px 18px;border:1px solid #fecdd3;border-radius:14px;background:#fff1f2;font-size:15px;line-height:1.5;color:#1e293b;">${rich(t.box)}</div>` : ''}
${cta ? `<p style="margin:6px 0 22px;"><a href="${escapeHtml(cta)}" style="display:inline-block;padding:14px 26px;border-radius:999px;background-color:#e11d48;background:linear-gradient(90deg,#e11d48,#db2777);color:#ffffff;font-size:16px;font-weight:700;text-decoration:none;">${escapeHtml(t.cta)}</a></p>` : ''}
<p style="margin:0 0 22px;font-size:16px;color:#1e293b;">L'équipe HARX</p>
</td></tr>
<tr><td style="padding:16px 28px 20px;border-top:1px solid #f1e4ea;background:#fcf7f9;font-size:14px;line-height:1.5;color:#64748b;">
${t.footer ? rich(t.footer) : `Vous recevez cet e-mail en tant que titulaire du compte HARX de ${who}.<br>HARX · Paramétrage › Applications connectées`}
</td></tr></table></td></tr></table></body></html>`;
}

/** Exécute `fn` sur chaque élément, au plus `limit` à la fois. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next; next += 1; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Opérations Twilio (compte principal HARX ; les ressources du sous-compte sont atteintes avec les identifiants du compte principal,
// sauf la rotation du token, faite AU NOM du sous-compte)
// ---------------------------------------------------------------------------------------------------------------------------------

/**
 * @param {object} client client Twilio du compte principal (phoneNumberService.twilioClient)
 * @param {string} mainAccountSid
 * @param {{ clientFor?: (sid: string, token: string) => object }} [opts] client Twilio authentifié comme un compte (rotation du token)
 */
export function twilioOpsFrom(client, mainAccountSid, { clientFor = (sid, token) => twilio(sid, token) } = {}) {
  const acct = (sid) => client.api.v2010.accounts(sid);
  return {
    mainAccountSid,
    // POST /2010-04-01/Accounts (FriendlyName) : sous-compte du compte principal.
    createSubaccount: async (friendlyName) => { const a = await client.api.v2010.accounts.create({ friendlyName }); return { sid: a.sid }; },
    // status : 'active' | 'suspended' | 'closed' (fermeture définitive).
    setAccountStatus: async (accountSid, status) => { await acct(accountSid).update({ status }); },
    // GET /2010-04-01/Accounts/{sub} avec les identifiants du compte principal : la réponse porte l'Auth Token du sous-compte.
    fetchAuthToken: async (accountSid) => (await acct(accountSid).fetch()).authToken,
    // Rotation (API Accounts v1, AU NOM du sous-compte) : POST /v1/AuthTokens/Secondary puis POST /v1/AuthTokens/Promote (le token
    // secondaire devient le principal, l'ancien cesse aussitôt de fonctionner).
    rotateAuthToken: async (accountSid, currentToken) => {
      const sub = clientFor(accountSid, currentToken);
      await sub.accounts.v1.secondaryAuthToken().create();
      await sub.accounts.v1.authTokenPromotion().update();
    },
    fetchNumber: async (accountSid, pnSid) => acct(accountSid).incomingPhoneNumbers(pnSid).fetch(),
    fetchAddress: async (accountSid, addressSid) => acct(accountSid).addresses(addressSid).fetch(),
    createAddress: async (accountSid, fields) => { const a = await acct(accountSid).addresses.create(fields); return { sid: a.sid }; },
    // GET /2010-04-01/Accounts/{sub}/Addresses : adresses du sous-compte (celle créée par le clone du dossier réglementaire).
    listAddresses: async (accountSid) => (await acct(accountSid).addresses.list({ limit: 50 })).map((a) => ({ sid: a.sid })),
    // POST https://numbers.twilio.com/v2/RegulatoryCompliance/Bundles/{BundleSid}/Clones (TargetAccountSid).
    cloneBundle: async (bundleSid, targetAccountSid, friendlyName) => {
      const c = await client.numbers.v2.bundleClone(bundleSid).create({ targetAccountSid, moveToDraft: false, ...(friendlyName ? { friendlyName: friendlyName.slice(0, 64) } : {}) });
      return { sid: c.bundleSid, status: c.status };
    },
    // Transfert entre compte et sous-compte : POST sur l'IncomingPhoneNumber du compte QUI CÈDE le numéro, AccountSid = compte qui le
    // reçoit, avec AddressSid / BundleSid DU COMPTE QUI LE REÇOIT (aide Twilio 360038163473), identifiants du compte principal.
    moveNumber: async ({ fromAccountSid, pnSid, toAccountSid, addressSid, bundleSid }) => {
      await acct(fromAccountSid).incomingPhoneNumbers(pnSid).update({ accountSid: toAccountSid, ...(addressSid ? { addressSid } : {}), ...(bundleSid ? { bundleSid } : {}) });
    },
    updateNumber: async (accountSid, pnSid, fields) => { await acct(accountSid).incomingPhoneNumbers(pnSid).update(fields); },
    // Numéros présents dans le sous-compte (garde : seul HARX achète).
    listNumbers: async (accountSid) => (await acct(accountSid).incomingPhoneNumbers.list({ limit: 200 })).map((n) => ({ sid: n.sid, phoneNumber: n.phoneNumber })),
    // DELETE /2010-04-01/Accounts/{sub}/IncomingPhoneNumbers/{sid} : numéro libéré (plus facturé).
    releaseNumber: async (accountSid, pnSid) => { await acct(accountSid).incomingPhoneNumbers(pnSid).remove(); },
    // Appels terminés du sous-compte depuis `endTimeAfter` (GET /2010-04-01/Accounts/{sub}/Calls?Status=completed&EndTime>=…).
    listCalls: async (accountSid, { endTimeAfter }) => (await acct(accountSid).calls.list({ status: 'completed', endTimeAfter, limit: 1000 }))
      .map((c) => ({ sid: c.sid, status: c.status, duration: c.duration, endTime: c.endTime, direction: c.direction, price: c.price, priceUnit: c.priceUnit })),
    // Journal (07/12/2026) : une page d'appels du sous-compte, tous états, du plus récent au plus ancien
    // (GET /2010-04-01/Accounts/{sub}/Calls?StartTime>=…&StartTime<=…). `nextUrl` : page suivante rendue par Twilio, vérifiée par l'appelant.
    pageCalls: async (accountSid, { startTimeAfter, startTimeBefore, status, pageSize }, nextUrl) => {
      const calls = acct(accountSid).calls;
      const page = nextUrl ? await calls.getPage(nextUrl) : await calls.page({ startTimeAfter, startTimeBefore, ...(status ? { status } : {}), pageSize });
      return {
        calls: (page.instances || []).map((c) => ({ sid: c.sid, status: c.status, duration: c.duration, startTime: c.startTime, endTime: c.endTime, direction: c.direction, from: c.from, to: c.to })),
        nextUrl: page.nextPageUrl || null,
      };
    },
    // Anciennes clés restreintes (applications créées avant le 05/12/2026) : supprimées au « Nouveau token » et à la suppression.
    deleteKey: async (accountSid, keySid) => {
      try { await client.iam.v1.apiKey(keySid).remove(); } catch (e) {
        if (e?.status === 404 || e?.status === 403 || e?.status === 401) await acct(accountSid).keys(keySid).remove();
        else throw e;
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Dépendances par défaut (base MongoDB, Twilio, solde de minutes, e-mails)
// ---------------------------------------------------------------------------------------------------------------------------------

export function defaultDeps() {
  const userEmail = async (userId) => {
    if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) return null;
    const u = await mongoose.connection.db.collection('users').findOne({ _id: new mongoose.Types.ObjectId(String(userId)) }, { projection: { email: 1 } });
    return u?.email || null;
  };
  return {
    // Factures postpayées (Stripe) : client Stripe chargé à la demande.
    billing: stripeBillingOps(() => stripeClient()),
    // Taux BCE du jour (1 € = x $) pour le prix postpayé (coût Twilio × 1,3).
    fx: ecbFx(),
    twilio: async () => {
      const { phoneNumberService } = await import('./phoneNumberService.js');
      return twilioOpsFrom(phoneNumberService.twilioClient, config.twilioAccountSid);
    },
    models: async () => {
      const [{ ConnectedApp }, { PhoneNumber }] = await Promise.all([import('../models/ConnectedApp.js'), import('../models/PhoneNumber.js')]);
      return { ConnectedApp, PhoneNumber };
    },
    companyName: async (companyId) => {
      try {
        const c = await mongoose.connection.db.collection('companies').findOne({ _id: new mongoose.Types.ObjectId(String(companyId)) }, { projection: { name: 1 } });
        return c?.name || '';
      } catch { return ''; }
    },
    // Solde de minutes HARX de l'entreprise : disponible = minutes − réserve des appels en cours, jamais < 0.
    wallet: {
      available: async (companyId) => {
        const { default: MinutesCompany } = await import('../models/MinutesCompany.js');
        const w = await MinutesCompany.findOne({ companyId: new mongoose.Types.ObjectId(String(companyId)) }).lean();
        return Math.max(0, (Number(w?.minutes) || 0) - (Number(w?.reservedCredits) || 0));
      },
      debit: (args) => debitMinutesClamped({ ...args, companyId: new mongoose.Types.ObjectId(String(args.companyId)) }),
      // Journal : parmi `keys`, celles déjà débitées (chargedCallSids du solde).
      charged: async (companyId, keys) => {
        if (!keys.length) return new Set();
        const { default: MinutesCompany } = await import('../models/MinutesCompany.js');
        const [r] = await MinutesCompany.aggregate([
          { $match: { companyId: new mongoose.Types.ObjectId(String(companyId)) } },
          { $project: { hit: { $setIntersection: [{ $ifNull: ['$chargedCallSids', []] }, keys] } } },
        ]);
        return new Set((r?.hit || []).map(String));
      },
    },
    // Titulaire prévenu : celui qui a créé l'application, sinon le titulaire de l'entreprise.
    ownerEmail: async (app) => {
      try {
        const byCreator = await userEmail(app.createdBy);
        if (byCreator) return byCreator;
        const c = await mongoose.connection.db.collection('companies').findOne({ _id: new mongoose.Types.ObjectId(String(app.companyId)) }, { projection: { userId: 1 } });
        return await userEmail(c?.userId);
      } catch { return null; }
    },
    sendEmail: async ({ to, subject, text, html }) => {
      const { isEmailConfigured, sendMail, senderEmail } = await import('./emailService.js');
      if (!isEmailConfigured()) { console.warn('[applications] e-mail non envoyé : envoi d’e-mails non configuré'); return false; }
      await sendMail({ sender: { email: senderEmail(), name: 'HARX' }, to: [{ email: to }], subject, htmlContent: html || emailHtml(text), textContent: text });
      return true;
    },
    concurrency: Number(process.env.TWILIO_READ_CONCURRENCY) || TWILIO_READ_CONCURRENCY,
    now: () => new Date(),
    log: console,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------------------------------------------

export function createConnectedAppsService(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const models = () => deps.models();
  const tw = () => deps.twilio();
  const log = deps.log || console;
  const oid = (v) => (mongoose.Types.ObjectId.isValid(String(v)) ? new mongoose.Types.ObjectId(String(v)) : null);
  let owedSeq = 0; // clés de paiement de la dette uniques même à la même milliseconde
  const available = async (companyId) => Math.max(0, Number(await deps.wallet.available(String(companyId))) || 0);

  async function loadApp(companyId, appId) {
    const { ConnectedApp } = await models();
    const id = oid(appId);
    const app = id ? await ConnectedApp.findOne({ _id: id, companyId: oid(companyId), status: { $in: ['active', 'suspended'] } }) : null;
    if (!app) fail(404, 'APP_NOT_FOUND', 'Application introuvable.');
    return app;
  }

  /** Écrit la liste des numéros (et le premier numéro dans les anciens champs, pour compatibilité). */
  function setNumbers(app, list) {
    app.numbers = list.map(plain);
    const first = list.find((n) => !n.pending) || list[0];
    if (first) { app.phoneNumberId = first.phoneNumberId; app.phoneNumber = first.phoneNumber; }
  }

  /** E-mail au titulaire : jamais bloquant. */
  async function notify(app, kind, vars, recipient = null) {
    try {
      const to = recipient || await deps.ownerEmail(app);
      if (!to) { log.warn?.(`[applications] e-mail « ${kind} » non envoyé (${app._id}) : adresse du titulaire introuvable`); return false; }
      const m = appEmail(kind, { name: app.name, ...vars });
      const company = await Promise.resolve(deps.companyName?.(app.companyId)).catch(() => null);
      const html = emailHtml(m, { company });
      return Boolean(await deps.sendEmail({ to, subject: m.subject, text: m.text, html, kind, appId: String(app._id) }));
    } catch (e) {
      log.warn?.(`[applications] e-mail « ${kind} » non envoyé (${app._id}) : ${e?.message || e}`);
      return false;
    }
  }

  /** Événement du journal : ajouté au document (enregistré par le prochain save), les MAX_EVENTS plus récents gardés. */
  function event(app, type, extra = {}) {
    const e = { at: deps.now(), type, ...(extra.phoneNumber ? { phoneNumber: extra.phoneNumber } : {}), ...(Number.isFinite(extra.minutes) ? { minutes: extra.minutes } : {}) };
    app.events = [...(app.events || []), e].slice(-MAX_EVENTS);
  }

  /** Liste des applications de l'entreprise et solde de minutes disponible. */
  async function list(companyId) {
    const { ConnectedApp } = await models();
    const apps = await ConnectedApp.find({ companyId: oid(companyId), status: { $in: ['active', 'suspended'] } }).sort({ createdAt: 1 });
    const now = deps.now();
    return { apps: apps.map((a) => appView(a, now)), balanceMinutes: await available(companyId) };
  }

  /** Ligne HARX attribuable : de l'entreprise, Twilio, libre, active. */
  async function checkLine(companyId, phoneNumberId) {
    const { PhoneNumber } = await models();
    const lineId = oid(phoneNumberId);
    const line = lineId ? await PhoneNumber.findOne({ _id: lineId, companyId: oid(companyId) }).lean() : null;
    if (!line) fail(404, 'NUMBER_NOT_FOUND', 'Numéro introuvable dans votre entreprise.');
    if (line.provider !== 'twilio' || !line.twilioId) {
      fail(409, 'NUMBER_PROVIDER_NOT_SUPPORTED', "Ce numéro n'est pas fourni par Twilio : il ne peut pas être attribué à une application connectée. Choisissez un autre numéro.");
    }
    if (line.connectedAppId) fail(409, 'NUMBER_ALREADY_CONNECTED', 'Ce numéro est déjà attribué à une application.');
    if (line.status !== 'active') fail(409, 'NUMBER_NOT_ACTIVE', "Ce numéro n'est pas actif : il ne peut pas être attribué à une application.");
    return line;
  }

  /** Prise atomique de la ligne : deux attributions simultanées ne peuvent pas prendre le même numéro. */
  async function claimLine(companyId, line, appId) {
    const { PhoneNumber } = await models();
    return PhoneNumber.findOneAndUpdate(
      { _id: line._id, companyId: oid(companyId), connectedAppId: null, status: 'active' },
      { $set: { connectedAppId: appId, connectedAppPreviousStatus: line.status, status: 'connected_app' } },
      { new: true },
    );
  }

  async function releaseLine(phoneNumberId, appId, fallbackStatus = 'active') {
    const { PhoneNumber } = await models();
    const row = await PhoneNumber.findOne({ _id: phoneNumberId, connectedAppId: appId }).lean();
    await PhoneNumber.updateOne(
      { _id: phoneNumberId, connectedAppId: appId },
      { $set: { connectedAppId: null, status: row?.connectedAppPreviousStatus || fallbackStatus }, $unset: { connectedAppPreviousStatus: 1 } },
    );
  }

  /**
   * Prépare le numéro pour le sous-compte (rien n'est déplacé ici) : réglages HARX relevés, dossier réglementaire cloné dans le
   * sous-compte (ou repris s'il l'a déjà été pour un autre numéro de l'application), ou adresse recréée pour un numéro sans dossier.
   */
  async function prepareNumber(t, sub, line, label, existing) {
    const number = await t.fetchNumber(t.mainAccountSid, line.twilioId);
    const entry = {
      phoneNumberId: line._id, phoneNumber: line.phoneNumber, twilioNumberSid: line.twilioId,
      mainAddressSid: number?.addressSid || null, mainBundleSid: number?.bundleSid || null, subAddressSid: null, subBundleSid: null,
      harxVoiceSnapshot: Object.fromEntries(VOICE_FIELDS.map((f) => [f, number?.[f] ?? ''])),
    };
    if (entry.mainBundleSid) {
      const same = existing.find((n) => n.mainBundleSid === entry.mainBundleSid && n.subBundleSid && (!entry.mainAddressSid || n.subAddressSid));
      if (same) {
        entry.subBundleSid = same.subBundleSid;
        entry.subAddressSid = entry.mainAddressSid ? same.subAddressSid : null;
        return entry;
      }
      // Le clone crée lui-même, dans le sous-compte, l'adresse rattachée au dossier : c'est elle qu'il faut donner au transfert (une
      // adresse recréée à côté est refusée : « Address not contained in bundle », recette 05/12/2026). Plusieurs dossiers dans le même
      // sous-compte : l'adresse retenue est celle apparue avec ce clone.
      const before = entry.mainAddressSid && existing.length ? new Set((await t.listAddresses(sub)).map((a) => a.sid)) : new Set();
      const clone = await t.cloneBundle(entry.mainBundleSid, sub, `${label} – ${line.phoneNumber}`);
      entry.subBundleSid = clone.sid;
      // Numéro sans adresse exigée (mobile UK : dossier sans adresse) : seul le dossier est transmis.
      if (entry.mainAddressSid) {
        const added = (await t.listAddresses(sub)).filter((a) => !before.has(a.sid));
        if (!added.length) throw new Error('adresse du dossier cloné introuvable dans le sous-compte');
        entry.subAddressSid = added[0].sid;
      }
    } else if (entry.mainAddressSid) {
      const same = existing.find((n) => !n.mainBundleSid && n.mainAddressSid === entry.mainAddressSid && n.subAddressSid);
      if (same) { entry.subAddressSid = same.subAddressSid; return entry; }
      // Sans dossier réglementaire (numéro US par exemple) : l'adresse du numéro est recréée dans le sous-compte.
      const a = await t.fetchAddress(t.mainAccountSid, entry.mainAddressSid);
      const created = await t.createAddress(sub, {
        customerName: a.customerName, street: a.street, ...(a.streetSecondary ? { streetSecondary: a.streetSecondary } : {}),
        city: a.city, region: a.region, postalCode: a.postalCode, isoCountry: a.isoCountry,
        friendlyName: (a.friendlyName || `Adresse ${label}`).slice(0, 64),
      });
      entry.subAddressSid = created.sid;
    }
    return entry;
  }

  /** Déplacement dans le sous-compte, puis retrait des réglages voix / SMS de HARX : l'application branche elle-même son webhook. */
  async function moveIn(t, sub, entry, appId) {
    await t.moveNumber({ fromAccountSid: t.mainAccountSid, pnSid: entry.twilioNumberSid, toAccountSid: sub, addressSid: entry.subAddressSid, bundleSid: entry.subBundleSid });
    try { await t.updateNumber(sub, entry.twilioNumberSid, CLEARED_VOICE); } catch (e) {
      log.warn?.(`[applications] réglages HARX non retirés du numéro déplacé (${appId}) : ${e?.message || e}`);
    }
  }

  /** Retour au compte principal (adresse et dossier d'origine), réglages HARX rétablis. Lève si le numéro n'a pas pu être rendu. */
  async function moveBack(t, sub, entry, appId) {
    await t.moveNumber({ fromAccountSid: sub, pnSid: entry.twilioNumberSid, toAccountSid: t.mainAccountSid, addressSid: entry.mainAddressSid, bundleSid: entry.mainBundleSid });
    if (entry.harxVoiceSnapshot) {
      try { await t.updateNumber(t.mainAccountSid, entry.twilioNumberSid, entry.harxVoiceSnapshot); } catch (e) {
        log.error?.(`[applications] réglages HARX non rétablis sur le numéro ${entry.phoneNumber} (${appId}) : ${e?.message || e}`);
      }
    }
  }

  /**
   * Création : sous-compte → dossier / adresse → déplacement du numéro → lecture de l'Auth Token du sous-compte (rendu ici, une fois).
   * Échec en cours de route : retour en arrière au mieux (numéro rendu au compte principal, sous-compte fermé, numéro libéré pour HARX).
   */
  async function create({ companyId, name, phoneNumberId, createdBy }) {
    const checkedName = validateName(name);
    if (!checkedName.ok) fail(400, 'APP_NAME_INVALID', checkedName.message);
    const { ConnectedApp } = await models();
    const line = await checkLine(companyId, phoneNumberId);
    const now = deps.now();
    const app = await ConnectedApp.create({
      companyId: oid(companyId), name: checkedName.value, phoneNumberId: line._id, phoneNumber: line.phoneNumber, numbers: [],
      status: 'pending', createdBy: createdBy ? String(createdBy) : null, owedMinutes: 0, usage: { month: monthKey(now), minutes: 0, calls: 0 },
    });
    if (!(await claimLine(companyId, line, app._id))) {
      await ConnectedApp.deleteOne({ _id: app._id });
      fail(409, 'NUMBER_ALREADY_CONNECTED', 'Ce numéro est déjà attribué à une application.');
    }

    const t = await tw();
    const done = { subaccount: null, moved: null };
    try {
      const companyName = await deps.companyName(companyId);
      const sub = await t.createSubaccount(subaccountName(companyName, checkedName.value));
      done.subaccount = sub.sid;
      app.subaccountSid = sub.sid;
      await app.save();
      const entry = await prepareNumber(t, sub.sid, line, checkedName.value, []);
      setNumbers(app, [{ ...entry, pending: true }]);
      await app.save();
      await moveIn(t, sub.sid, entry, app._id);
      done.moved = entry;
      const authToken = await t.fetchAuthToken(sub.sid);
      if (!authToken) throw new Error('Auth Token du sous-compte illisible');
      setNumbers(app, [{ ...entry, pending: false }]);
      app.status = 'active';
      app.usageCursor = deps.now();
      event(app, 'created', { phoneNumber: entry.phoneNumber });
      await app.save();
      log.log?.(`[applications] application créée (${app._id}) pour l'entreprise ${companyId}.`);
      return { app: appView(app, deps.now()), authToken };
    } catch (error) {
      log.error?.(`[applications] création échouée (${app._id}) : ${error?.message || error}`);
      await rollbackCreate({ t, app, line, done });
      if (error instanceof ConnectedAppError) throw error;
      fail(502, 'APP_CREATE_FAILED', "La création de l'application a échoué chez l'opérateur. Rien n'a été modifié : réessayez dans quelques minutes.", { twilioCode: error?.code || null });
    }
    return null;
  }

  async function rollbackCreate({ t, app, line, done }) {
    const { ConnectedApp } = await models();
    try {
      if (done.moved) await moveBack(t, done.subaccount, done.moved, app._id);
      if (done.subaccount) await t.setAccountStatus(done.subaccount, 'closed');
    } catch (e) {
      log.error?.(`[applications] retour en arrière incomplet (${app._id}) : ${e?.message || e}`);
    }
    await releaseLine(line._id, app._id, line.status);
    await ConnectedApp.updateOne({ _id: app._id }, { $set: { status: 'closed', closedAt: deps.now() } });
  }

  /** Ajout d'un numéro déjà acheté par l'entreprise : même logique que la création (dossier, déplacement), retour en arrière si échec. */
  async function addNumber(companyId, appId, phoneNumberId) {
    const app = await loadApp(companyId, appId);
    const line = await checkLine(companyId, phoneNumberId);
    if (!(await claimLine(companyId, line, app._id))) fail(409, 'NUMBER_ALREADY_CONNECTED', 'Ce numéro est déjà attribué à une application.');
    const t = await tw();
    const sub = app.subaccountSid;
    const existing = numbersOf(app);
    let entry = null;
    let moved = false;
    try {
      entry = await prepareNumber(t, sub, line, app.name, existing);
      // Enregistré AVANT le déplacement : la garde des numéros ne le prend jamais pour un numéro acheté par l'application.
      setNumbers(app, [...existing, { ...entry, pending: true }]);
      await app.save();
      await moveIn(t, sub, entry, app._id);
      moved = true;
      setNumbers(app, [...existing, { ...entry, pending: false }]);
      event(app, 'number_added', { phoneNumber: entry.phoneNumber });
      await app.save();
      log.log?.(`[applications] numéro ${line.phoneNumber} ajouté à l'application ${app._id}.`);
      return { app: appView(app, deps.now()) };
    } catch (error) {
      log.error?.(`[applications] ajout du numéro échoué (${app._id}) : ${error?.message || error}`);
      if (moved) {
        try { await moveBack(t, sub, entry, app._id); } catch (e) {
          log.error?.(`[applications] numéro ${line.phoneNumber} non rendu après l'échec (${app._id}) : ${e?.message || e}`);
          fail(502, 'APP_NUMBER_ADD_FAILED', "L'ajout du numéro a échoué chez l'opérateur. Réessayez dans quelques minutes.", { twilioCode: error?.code || null });
        }
      }
      setNumbers(app, existing);
      await app.save();
      await releaseLine(line._id, app._id, line.status);
      fail(502, 'APP_NUMBER_ADD_FAILED', "L'ajout du numéro a échoué chez l'opérateur. Rien n'a été modifié : réessayez dans quelques minutes.", { twilioCode: error?.code || null });
    }
    return null;
  }

  /**
   * « Nouveau token » : rotation de l'Auth Token du sous-compte (token secondaire créé puis promu, au nom du sous-compte), puis lecture
   * du nouveau token par le compte principal. L'ancien cesse aussitôt de fonctionner. Anciennes clés restreintes supprimées.
   */
  async function rotateSecret(companyId, appId) {
    const app = await loadApp(companyId, appId);
    const t = await tw();
    let authToken;
    try {
      const current = await t.fetchAuthToken(app.subaccountSid);
      await t.rotateAuthToken(app.subaccountSid, current);
      authToken = await t.fetchAuthToken(app.subaccountSid);
      if (!authToken || authToken === current) log.warn?.(`[applications] token relu inchangé après la rotation (${app._id})`);
    } catch (e) {
      log.error?.(`[applications] rotation du token échouée (${app._id}) : ${e?.message || e}`);
      fail(502, 'APP_TOKEN_ROTATE_FAILED', "Le nouveau token n'a pas pu être créé. L'ancien reste valable : réessayez dans quelques minutes.", { twilioCode: e?.code || null });
    }
    const stale = [];
    for (const sid of [app.apiKeySid, ...(app.staleKeySids || [])].filter(Boolean)) {
      try { await t.deleteKey(app.subaccountSid, sid); } catch (e) {
        stale.push(sid);
        log.error?.(`[applications] ancienne clé non supprimée (${app._id}, ${sid}) : ${e?.message || e}`);
      }
    }
    app.apiKeySid = null;
    app.staleKeySids = stale;
    event(app, 'token');
    await app.save();
    return { app: appView(app, deps.now()), authToken };
  }

  async function setStatus(app, status, reason) {
    const t = await tw();
    await t.setAccountStatus(app.subaccountSid, status);
    const paused = { manual: 'paused_manual', cap: 'paused_cap', unpaid: 'paused_unpaid' }[reason] || 'paused_balance';
    const resumed = { manual: 'resumed_manual', balance: 'resumed_balance' }[app.suspendedReason] || 'resumed_billing';
    event(app, status === 'suspended' ? paused : resumed,
      status === 'suspended' && reason !== 'manual' && Number(app.owedMinutes) > 0 ? { minutes: Number(app.owedMinutes) } : {});
    app.status = status;
    app.suspendedReason = status === 'suspended' ? reason : null;
    app.suspendedAt = status === 'suspended' ? deps.now() : null;
    await app.save();
  }

  async function suspend(companyId, appId) {
    const app = await loadApp(companyId, appId);
    if (app.status !== 'suspended') await setStatus(app, 'suspended', 'manual');
    else if (app.suspendedReason !== 'manual') { app.suspendedReason = 'manual'; event(app, 'paused_manual'); await app.save(); }
    return { app: appView(app, deps.now()) };
  }

  /** Reprise : refusée tant que le solde est à 0 ou qu'une dette reste à payer. */
  async function resume(companyId, appId) {
    const app = await loadApp(companyId, appId);
    if (app.status === 'active') return { app: appView(app, deps.now()) };
    if (isPostpaid(app)) {
      const block = postpaidBlock(app, deps.now());
      if (block === 'unpaid') fail(409, 'APP_UNPAID', "Une facture de l'application est impayée : elle reprendra dès son paiement.");
      if (block === 'cap') fail(409, 'APP_CAP_REACHED', "Le plafond mensuel est atteint : relevez-le pour reprendre l'application.");
      await setStatus(app, 'active', null);
      return { app: appView(app, deps.now()) };
    }
    const balance = await available(companyId);
    const owed = Number(app.owedMinutes) || 0;
    if (balance <= 0 || owed > 0) {
      fail(409, 'APP_NO_BALANCE', "Votre solde de minutes est épuisé : rechargez-le pour reprendre l'application.", { balanceMinutes: balance, owedMinutes: owed });
    }
    await setStatus(app, 'active', null);
    return { app: appView(app, deps.now()) };
  }

  // -------------------------------------------------------------------------------------------------------------------------------
  // Facturation postpayée (maquette maquette-postpaid validée le 07/12/2026)
  // -------------------------------------------------------------------------------------------------------------------------------

  /** Montant TTC (centimes d'euro) du mois, estimé au dernier taux BCE connu (0 sans taux). */
  const spentCents = (app, month) => eurCents(periodOf(app, month).costMicroUsd, app.billing?.fx?.usdPerEur) ?? 0;

  /** Pause due à la facturation postpayée : 'unpaid' (facture en retard), 'cap' (plafond atteint, option « pause »), ou null. */
  function postpaidBlock(app, now) {
    const b = billingOf(app);
    if (overdueInvoice(app, now, b.graceDays)) return 'unpaid';
    if (b.atCap === 'pause' && b.monthlyCapCents > 0 && spentCents(app, monthKey(now)) >= b.monthlyCapCents) return 'cap';
    return null;
  }

  /**
   * Réglages de facturation (titulaire) : prépayé, ou postpayé avec le client facturé, le plafond mensuel et le choix au plafond.
   * Prix : coût Twilio de chaque appel × 1,3, en euros au taux BCE. Le client Stripe est créé (ou mis à jour) aussitôt.
   */
  async function setBilling(companyId, appId, input) {
    const app = await loadApp(companyId, appId);
    const checked = checkBillingInput(input);
    if (checked.error) fail(400, 'APP_BILLING_INVALID', checked.error);
    const v = checked.value;
    const was = billingOf(app).mode;
    const b = app.billing || {};
    if (v.mode === 'postpaid') {
      let stripeCustomerId = b.stripeCustomerId || null;
      try {
        stripeCustomerId = await deps.billing.upsertCustomer({ customerId: stripeCustomerId, customer: v.customer, appId: app._id, companyId });
      } catch (e) {
        log.error?.(`[applications] client Stripe non enregistré (${app._id}) : ${e?.message || e}`);
        fail(502, 'APP_BILLING_STRIPE', "Le client n'a pas pu être enregistré chez Stripe. Vérifiez ses informations et réessayez.");
      }
      app.billing = {
        ...(b.toObject ? b.toObject() : b),
        mode: 'postpaid', customer: v.customer, stripeCustomerId, monthlyCapCents: v.monthlyCapCents, atCap: v.atCap,
        pricePer30Cents: Number(b.pricePer30Cents) > 0 ? b.pricePer30Cents : POSTPAID_DEFAULTS.pricePer30Cents,
        currency: b.currency || POSTPAID_DEFAULTS.currency, graceDays: Number(b.graceDays) > 0 ? b.graceDays : POSTPAID_DEFAULTS.graceDays,
        since: was === 'postpaid' && b.since ? b.since : deps.now(),
        // Nouveau passage en postpayé : rien à recompter, déjà au calcul « coût Twilio × 1,3 ».
        ...(was !== 'postpaid' ? { pricing: PRICING_VERSION } : {}),
      };
      if (was !== 'postpaid') event(app, 'billing_postpaid');
    } else {
      app.billing = { ...(b.toObject ? b.toObject() : b), mode: 'prepaid' };
      if (was !== 'prepaid') event(app, 'billing_prepaid');
    }
    await app.save();
    return { app: appView(app, deps.now()) };
  }

  /**
   * Mois non facturés comptés avec l'ancien calcul (tarif de 30 minutes) : recomptés au coût Twilio × 1,3 depuis le passage en
   * postpayé. Les appels déjà comptés restent dans `repriceSids` (le compteur d'usage général n'est pas augmenté une 2e fois).
   */
  function migratePricing(app) {
    if (app.billing.pricing === PRICING_VERSION) return;
    const invoiced = new Set((app.billing.invoices || []).filter((i) => i.stripeInvoiceId && i.status !== 'draft').map((i) => i.month));
    app.billing.periods = (app.billing.periods || []).filter((p) => invoiced.has(p.month));
    app.billing.repriceSids = [...new Set([...(app.billing.repriceSids || []), ...(app.billing.seenSids || [])])].slice(-MAX_SEEN_SIDS);
    app.billing.seenSids = [];
    if (app.billing.since) app.usageCursor = new Date(app.billing.since);
    app.billing.pricing = PRICING_VERSION;
    log.log?.(`[applications] postpayé : mois non facturés recomptés au coût Twilio × 1,3 (${app._id}).`);
  }

  /** Coût moyen (micro-dollars) d'une minute : celui du mois, sinon de tous les mois gardés ; 0 s'il n'y en a aucun. */
  function avgMinuteMicro(app, month) {
    const p = periodOf(app, month);
    if (p.minutes > 0 && p.costMicroUsd > 0) return p.costMicroUsd / p.minutes;
    const all = (app.billing.periods || []).reduce((a, x) => ({ m: a.m + (Number(x.minutes) || 0), c: a.c + (Number(x.costMicroUsd) || 0) }), { m: 0, c: 0 });
    return all.m > 0 ? all.c / all.m : 0;
  }

  /**
   * Passage postpayé : appels comptés par mois de fin (sans toucher au solde), au coût Twilio × 1,3, plafond, alerte 80 %,
   * factures impayées. Un appel est compté quand Twilio a donné son prix ; le curseur reste sur le premier appel sans prix
   * (relu au passage suivant). Sans prix après 24 h, l'appel est compté au coût moyen de la minute du mois.
   */
  async function postpaidPass(app, t, out, now, month) {
    const b = billingOf(app);
    migratePricing(app);
    try {
      app.billing.fx = await deps.fx.usdPerEur();
    } catch (e) {
      log.warn?.(`[applications] taux BCE indisponible (${app._id}), dernier taux connu gardé : ${e?.message || e}`);
    }
    if (!app.usageCursor) {
      app.usageCursor = now;
    } else {
      const since = new Date(app.usageCursor);
      const from = new Date(since.getTime() - CALLS_OVERLAP_MS);
      const calls = (await t.listCalls(app.subaccountSid, { endTimeAfter: from }))
        .filter((c) => c.status === 'completed' && c.endTime && new Date(c.endTime) >= from)
        .sort((x, y) => new Date(x.endTime) - new Date(y.endTime));
      const seen = new Set(app.billing.seenSids || []);
      const reprice = new Set(app.billing.repriceSids || []);
      let cursor = since;
      let firstUnpriced = null;
      let unpriced = 0;
      for (const c of calls) {
        const end = new Date(c.endTime);
        const minutes = billedMinutes(c.duration);
        if (minutes > 0 && !seen.has(c.sid)) {
          const m = monthKey(end);
          let cost = costMicro(c.price);
          if (cost === null && now.getTime() - end.getTime() >= UNPRICED_FALLBACK_MS) {
            cost = Math.round(avgMinuteMicro(app, m) * minutes);
            log.warn?.(`[applications] postpayé : appel ${c.sid} sans prix Twilio après 24 h, compté au coût moyen (${app._id}).`);
          }
          if (cost === null) {
            unpriced += 1;
            if (!firstUnpriced) firstUnpriced = end;
            continue;
          }
          addToPeriod(app, m, minutes, cost);
          seen.add(c.sid);
          if (reprice.has(c.sid)) reprice.delete(c.sid);
          else {
            if (m === month) app.usage = { month, minutes: (Number(app.usage.minutes) || 0) + minutes, calls: (Number(app.usage.calls) || 0) + 1 };
            out.postpaidMinutes = (out.postpaidMinutes || 0) + minutes;
          }
        }
        if (!firstUnpriced && end > cursor) cursor = end;
      }
      // Curseur gardé sur le premier appel sans prix (relu au passage suivant, recouvrement de 15 min).
      app.usageCursor = firstUnpriced ? (firstUnpriced > since ? firstUnpriced : since) : cursor;
      app.billing.seenSids = [...seen].slice(-MAX_SEEN_SIDS);
      app.billing.repriceSids = [...reprice].slice(-MAX_SEEN_SIDS);
      app.billing.unpricedCount = unpriced;
      app.billing.unpricedSince = firstUnpriced;
    }
    await refreshInvoices(app, now);
    await app.save();

    // Pause / reprise
    const block = postpaidBlock(app, now);
    const cur = periodOf(app, month);
    const spent = spentCents(app, month);
    if (app.status === 'active' && block) {
      await setStatus(app, 'suspended', block);
      out.suspended += 1;
      log.warn?.(`[applications] postpayé : application en pause (${app._id}) : ${block}.`);
      if (block === 'cap') await notify(app, 'cap_paused', { capCents: b.monthlyCapCents });
      else {
        const inv = overdueInvoice(app, now, b.graceDays);
        await notify(app, 'unpaid_paused', { invoiceNumber: inv?.number, month: inv?.month, graceDays: b.graceDays });
      }
    } else if (app.status === 'suspended' && app.suspendedReason !== 'manual' && !block) {
      await setStatus(app, 'active', null);
      out.resumed += 1;
      log.log?.(`[applications] postpayé : application reprise (${app._id}).`);
    } else if (app.status === 'suspended' && app.suspendedReason !== 'manual' && block && app.suspendedReason !== block) {
      app.suspendedReason = block;
      await app.save();
    }

    // Alerte 80 % du plafond (une fois par mois), au titulaire et au client.
    if (b.monthlyCapCents > 0 && spent >= CAP_ALERT_RATIO * b.monthlyCapCents && app.billing.capAlertMonth !== month) {
      app.billing.capAlertMonth = month;
      event(app, 'cap_alert', { minutes: cur.minutes });
      await app.save();
      const vars = { amountCents: spent, capCents: b.monthlyCapCents, percent: Math.min(100, Math.floor((spent / b.monthlyCapCents) * 100)), atCap: b.atCap };
      await notify(app, 'cap_alert', vars);
      if (b.customer.email) await notify(app, 'cap_alert', { ...vars, client: true, customerName: b.customer.name }, b.customer.email);
      out.alerts += 1;
    }
  }

  /** État des factures ouvertes relu chez Stripe (au plus toutes les heures). */
  async function refreshInvoices(app, now) {
    for (const inv of app.billing?.invoices || []) {
      if (!inv.stripeInvoiceId || inv.status !== 'open') continue;
      if (inv.checkedAt && now.getTime() - new Date(inv.checkedAt).getTime() < INVOICE_REFRESH_MS) continue;
      try {
        Object.assign(inv, invoiceFields(await deps.billing.fetchInvoice(inv.stripeInvoiceId)), { checkedAt: now });
      } catch (e) {
        log.error?.(`[applications] facture illisible chez Stripe (${app._id}, ${inv.month}) : ${e?.message || e}`);
      }
    }
  }

  /** Factures des mois terminés : brouillon → ligne → finalisée et envoyée ; chaque étape enregistrée, reprise au passage suivant. */
  async function invoicing(app, now, out) {
    const months = monthsToInvoice(app, now);
    if (!months.length) return;
    const b = billingOf(app);
    const customerId = app.billing?.stripeCustomerId;
    if (!customerId) { log.error?.(`[applications] facture non émise (${app._id}) : pas de client Stripe.`); return; }
    // Taux BCE du jour de la facture (1 € = x $) ; sans taux, la facture attend le passage suivant.
    let fx = null;
    try { fx = await deps.fx.usdPerEur(); } catch (e) { log.error?.(`[applications] facture postpayée reportée (${app._id}) : taux BCE indisponible : ${e?.message || e}`); }
    for (const month of months) {
      try {
        app.billing.invoices = app.billing.invoices || [];
        let inv = app.billing.invoices.find((i) => i.month === month);
        const { minutes, costMicroUsd } = periodOf(app, month);
        if (!inv) {
          if (!fx) continue;
          const created = await deps.billing.createInvoice({ customerId, month, appId: app._id, companyId: app.companyId, appName: app.name, currency: b.currency, daysUntilDue: POSTPAID_DEFAULTS.daysUntilDue });
          app.billing.invoices.push({ month, minutes, costMicroUsd, fxRate: fx.usdPerEur, fxDate: fx.date, amountCents: eurCents(costMicroUsd, fx.usdPerEur), ...invoiceFields(created), lineAdded: false });
          await app.save();
          inv = app.billing.invoices.find((i) => i.month === month);
        }
        if (!inv.lineAdded && !Number.isFinite(inv.amountCents)) {
          if (!fx) continue;
          Object.assign(inv, { minutes, costMicroUsd, fxRate: fx.usdPerEur, fxDate: fx.date, amountCents: eurCents(costMicroUsd, fx.usdPerEur) });
        }
        if (!inv.lineAdded) {
          await deps.billing.addLine({ customerId, invoiceId: inv.stripeInvoiceId, month, appId: app._id, appName: app.name, minutes: inv.minutes, amountCents: inv.amountCents, currency: b.currency });
          inv.lineAdded = true;
          await app.save();
        }
        const sent = await deps.billing.finalizeAndSend(inv.stripeInvoiceId);
        Object.assign(inv, invoiceFields(sent), { checkedAt: now });
        event(app, 'invoice_sent', { minutes });
        await app.save();
        out.invoices = (out.invoices || 0) + 1;
        log.log?.(`[applications] facture postpayée envoyée (${app._id}, ${month}) : ${minutes} min, ${inv.totalCents} ${inv.currency}.`);
      } catch (e) {
        log.error?.(`[applications] facture postpayée non émise (${app._id}, ${month}) : ${e?.message || e}`);
      }
    }
  }

  /** Suppression : TOUS les numéros rendus au compte principal (et à HARX), anciennes clés supprimées, sous-compte fermé. */
  async function remove(companyId, appId) {
    const app = await loadApp(companyId, appId);
    const t = await tw();
    const sub = app.subaccountSid;
    if (app.status === 'suspended') await t.setAccountStatus(sub, 'active').catch(() => {});
    const left = numbersOf(app);
    while (left.length) {
      const entry = left[0];
      try {
        await moveBack(t, sub, entry, app._id);
      } catch (e) {
        // Numéros déjà rendus retirés de l'application ; elle est gardée (et re-suspendue si elle l'était).
        setNumbers(app, left);
        await app.save();
        if (app.status === 'suspended') await t.setAccountStatus(sub, 'suspended').catch(() => {});
        fail(502, 'APP_NUMBER_RETURN_FAILED', `Le numéro ${entry.phoneNumber} n'a pas pu être rendu à votre compte HARX : l'application n'est pas supprimée. Réessayez dans quelques minutes.`, { twilioCode: e?.code || null });
      }
      await releaseLine(entry.phoneNumberId, app._id);
      left.shift();
    }
    for (const sid of [app.apiKeySid, ...(app.staleKeySids || [])].filter(Boolean)) {
      try { await t.deleteKey(sub, sid); } catch (e) { log.warn?.(`[applications] clé ${sid} non supprimée : ${e?.message || e}`); }
    }
    try { await t.setAccountStatus(sub, 'closed'); } catch (e) { log.error?.(`[applications] sous-compte non fermé (${app._id}) : ${e?.message || e}`); }
    app.status = 'closed';
    app.apiKeySid = null;
    app.staleKeySids = [];
    app.closedAt = deps.now();
    await app.save();
    return { app: appView(app, deps.now()) };
  }

  /** Bornes du journal : dates valides, `from` ≤ `to`, 93 jours au plus ; par défaut les dernières 24 h. */
  function journalRange(q) {
    const now = deps.now();
    const to = q.to ? new Date(q.to) : now;
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - 24 * 3600 * 1000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) fail(400, 'APP_JOURNAL_RANGE', 'Période invalide.');
    if (to - from > 93 * 24 * 3600 * 1000) fail(400, 'APP_JOURNAL_RANGE', 'Choisissez une période de 93 jours au plus.');
    const filter = JOURNAL_FILTERS.includes(q.filter) ? q.filter : 'all';
    return { from, to, filter };
  }

  /** Page suivante : seulement une adresse Twilio des appels de CE sous-compte (jamais une autre adresse fournie par le portail). */
  function checkedCursor(app, cursor) {
    if (!cursor) return null;
    const prefix = `https://api.twilio.com/2010-04-01/Accounts/${app.subaccountSid}/Calls.json?`;
    if (typeof cursor !== 'string' || !cursor.startsWith(prefix) || cursor.length > 2000) fail(400, 'APP_JOURNAL_CURSOR', 'Page invalide : rechargez le journal.');
    return cursor;
  }

  /** Une page d'appels (filtrés, bornés) et leur décompte. */
  async function journalPage(app, companyId, t, { from, to, filter }, cursor, pageSize, mask) {
    const status = filter === 'completed' ? 'completed' : undefined;
    const page = await t.pageCalls(app.subaccountSid, { startTimeAfter: from, startTimeBefore: to, status, pageSize }, cursor);
    const calls = page.calls.filter((c) => {
      const st = c.startTime ? new Date(c.startTime) : null;
      return (!st || (st >= from && st <= to)) && journalKeeps(c, filter);
    });
    const charged = await deps.wallet.charged(companyId, calls.map((c) => `app-call:${c.sid}`));
    const own = new Set(numbersOf(app).map((n) => String(n.phoneNumber)));
    const rows = calls.map((c) => journalRow(c, { own, charged: charged.has(`app-call:${c.sid}`), usageCursor: app.usageCursor, mask }));
    return { rows, nextUrl: page.nextUrl };
  }

  /**
   * Journal de l'application (maquette validée le 07/12/2026) : appels du sous-compte sur la période (une page, « Voir plus » avec
   * `cursor`), décompte de chacun, résumé du mois, solde disponible et événements. Numéros des correspondants masqués en partie.
   */
  async function journal(companyId, appId, q = {}) {
    const app = await loadApp(companyId, appId);
    const range = journalRange(q);
    const t = await tw();
    let page;
    try {
      page = await journalPage(app, companyId, t, range, checkedCursor(app, q.cursor), JOURNAL_PAGE_SIZE, true);
    } catch (e) {
      if (e instanceof ConnectedAppError) throw e;
      log.error?.(`[applications] journal illisible (${app._id}) : ${e?.message || e}`);
      fail(502, 'APP_JOURNAL_FAILED', 'Le journal est momentanément illisible. Réessayez dans quelques minutes.');
    }
    const view = appView(app, deps.now());
    return {
      calls: page.rows,
      cursor: page.nextUrl,
      usage: view.usage,
      balanceMinutes: await available(companyId),
      events: q.cursor ? [] : journalEvents(app),
    };
  }

  /** Export CSV du journal : toute la période et le filtre, numéros complets, JOURNAL_EXPORT_MAX appels au plus. */
  async function journalExport(companyId, appId, q = {}) {
    const app = await loadApp(companyId, appId);
    const range = journalRange(q);
    const t = await tw();
    const rows = [];
    let cursor = null;
    let truncated = false;
    try {
      do {
        const page = await journalPage(app, companyId, t, range, cursor, 1000, false);
        rows.push(...page.rows);
        cursor = page.nextUrl;
        if (rows.length >= JOURNAL_EXPORT_MAX) { truncated = Boolean(cursor) || rows.length > JOURNAL_EXPORT_MAX; break; }
      } while (cursor);
    } catch (e) {
      log.error?.(`[applications] export du journal illisible (${app._id}) : ${e?.message || e}`);
      fail(502, 'APP_JOURNAL_FAILED', 'Le journal est momentanément illisible. Réessayez dans quelques minutes.');
    }
    const kept = rows.slice(0, JOURNAL_EXPORT_MAX);
    const safe = String(app.name).normalize('NFD').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'application';
    return { csv: journalCsv(kept, q.tz || 'Europe/Paris'), filename: `journal-${safe}.csv`, count: kept.length, truncated };
  }

  /**
   * Passage périodique d'UNE application (active, ou suspendue pour le solde) :
   *  a. appels terminés du sous-compte depuis le curseur → débit idempotent (`app-call:<CallSid>`), part non couverte → dette ;
   *  b. dette payée sur le solde disponible ;
   *  c. pause si solde à 0 ou dette ; reprise si solde positif et dette payée (jamais une suspension manuelle) ;
   *  d. alerte « 30 minutes » (une fois, réarmée au-dessus) ;
   *  e. garde : un numéro du sous-compte qui n'est pas à l'application est retiré, journalisé, le titulaire prévenu.
   */
  async function syncOne(app, t, out) {
    const companyId = String(app.companyId);
    const now = deps.now();
    const month = monthKey(now);
    if (!app.usage || app.usage.month !== month) app.usage = { month, minutes: 0, calls: 0 };

    if (isPostpaid(app)) {
      await postpaidPass(app, t, out, now, month);
    } else {
      // a. Appels
      if (!app.usageCursor) {
        app.usageCursor = now; // premier passage (application d'avant le 05/12/2026) : point de départ, rien de rétroactif
      } else {
        const since = new Date(app.usageCursor);
        const from = new Date(since.getTime() - CALLS_OVERLAP_MS);
        const calls = (await t.listCalls(app.subaccountSid, { endTimeAfter: from }))
          .filter((c) => c.status === 'completed' && c.endTime && new Date(c.endTime) >= from)
          .sort((x, y) => new Date(x.endTime) - new Date(y.endTime));
        let cursor = since;
        for (const c of calls) {
          const minutes = billedMinutes(c.duration);
          if (minutes > 0) {
            const r = await deps.wallet.debit({ companyId, keys: [`app-call:${c.sid}`], cost: minutes, seconds: Number(c.duration) || 0 });
            if (r?.retryLater) break; // solde modifié par un autre débit : repris au passage suivant (curseur non avancé)
            if (r) {
              const waived = Number(r.waived) || 0;
              app.owedMinutes = (Number(app.owedMinutes) || 0) + waived;
              app.usage = { month, minutes: (Number(app.usage.minutes) || 0) + minutes, calls: (Number(app.usage.calls) || 0) + 1 };
              out.debitedMinutes += Number(r.debit) || 0;
              out.owedMinutes += waived;
            }
          }
          const end = new Date(c.endTime);
          if (end > cursor) cursor = end;
        }
        app.usageCursor = cursor;
      }

      // b. Dette
      let balance = await available(companyId);
      if (app.owedMinutes > 0 && balance > 0) {
        const pay = Math.min(app.owedMinutes, balance);
        const r = await deps.wallet.debit({ companyId, keys: [`app-owed:${app._id}:${Date.now()}-${(owedSeq += 1)}`], cost: pay, seconds: 0 });
        if (r && !r.retryLater) {
          app.owedMinutes = Math.max(0, app.owedMinutes - (Number(r.debit) || 0));
          balance = await available(companyId);
        }
      }
      await app.save();

      // c. Pause / reprise
      const blocked = balance <= 0 || app.owedMinutes > 0;
      if (app.status === 'active' && blocked) {
        await setStatus(app, 'suspended', 'balance');
        out.suspended += 1;
        log.warn?.(`[applications] solde épuisé, application en pause (${app._id}) ; dette : ${app.owedMinutes} min.`);
        await notify(app, 'paused', { owed: app.owedMinutes });
      } else if (app.status === 'suspended' && app.suspendedReason !== 'manual' && !blocked) {
        await setStatus(app, 'active', null);
        out.resumed += 1;
        log.log?.(`[applications] solde rechargé, application reprise (${app._id}).`);
      }

      // d. Alerte « 30 minutes »
      if (balance > LOW_BALANCE_MINUTES) {
        if (app.lowBalanceAlertAt) { app.lowBalanceAlertAt = null; await app.save(); }
      } else if (balance > 0 && app.status === 'active' && !app.lowBalanceAlertAt) {
        app.lowBalanceAlertAt = deps.now();
        event(app, 'low_balance', { minutes: balance });
        await app.save();
        await notify(app, 'low_balance', { available: balance });
        out.alerts += 1;
      }

    }
    await invoicing(app, now, out);

    // e. Garde des numéros
    // Numéros relus en base : un ajout en cours (enregistré avant le déplacement) depuis le début du passage n'est jamais retiré.
    const { ConnectedApp } = await models();
    const fresh = await ConnectedApp.findOne({ _id: app._id }).lean();
    const owned = new Set([...numbersOf(app), ...numbersOf(fresh || {})].map((n) => n.twilioNumberSid));
    for (const n of await t.listNumbers(app.subaccountSid)) {
      if (owned.has(n.sid)) continue;
      try {
        await t.releaseNumber(app.subaccountSid, n.sid);
        out.removedNumbers += 1;
        event(app, 'number_removed', { phoneNumber: n.phoneNumber });
        await app.save();
        log.error?.(`[applications] numéro acheté par l'application retiré (${app._id}) : ${n.phoneNumber} (${n.sid}).`);
        await notify(app, 'number_removed', { phoneNumber: n.phoneNumber });
      } catch (e) {
        log.error?.(`[applications] numéro acheté par l'application NON retiré (${app._id}, ${n.sid}) : ${e?.message || e}`);
      }
    }
  }

  let running = false;
  /** Passage périodique (≈ 60 s) de toutes les applications actives ou suspendues pour le solde. Un passage à la fois. */
  async function syncApps() {
    const out = { checked: 0, debitedMinutes: 0, owedMinutes: 0, suspended: 0, resumed: 0, alerts: 0, removedNumbers: 0, failed: 0 };
    if (running) return { ...out, skipped: true };
    running = true;
    try {
      const { ConnectedApp } = await models();
      const apps = await ConnectedApp.find({ subaccountSid: { $nin: [null, ''] }, $or: [{ status: 'active' }, { status: 'suspended', suspendedReason: { $in: ['balance', 'cap', 'unpaid'] } }] });
      if (!apps.length) return out;
      const t = await tw();
      // Une entreprise à la fois par file (même solde) ; plusieurs entreprises en parallèle, au plus `concurrency`.
      const byCompany = new Map();
      for (const a of apps) { const k = String(a.companyId); if (!byCompany.has(k)) byCompany.set(k, []); byCompany.get(k).push(a); }
      await mapLimit([...byCompany.values()], deps.concurrency || TWILIO_READ_CONCURRENCY, async (group) => {
        for (const app of group) {
          try { await syncOne(app, t, out); out.checked += 1; } catch (e) {
            out.failed += 1;
            log.error?.(`[applications] passage échoué (${app._id}) : ${e?.message || e}`);
          }
        }
      });
      return out;
    } finally {
      running = false;
    }
  }

  return { list, create, addNumber, rotateSecret, suspend, resume, remove, syncApps, journal, journalExport, setBilling };
}

let shared = null;
/** Service partagé (dépendances réelles). */
export const connectedAppsService = () => { shared = shared || createConnectedAppsService(); return shared; };
