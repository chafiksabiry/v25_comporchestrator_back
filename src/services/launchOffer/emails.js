/**
 * E-mails de l'opération « 1 mois offert » : e-mail 1 « Votre mois offert commence » (T15, à l'activation) et e-mail 2
 * « Votre mois offert se termine le … » (T16, J-3, seulement aux comptes sans carte). Textes validés le 01/12/2026, FR et EN
 * (FR pour un numéro français, EN sinon). En EN, jamais **21*. Texte à 14 px minimum (pied de page compris).
 *
 * Les autres e-mails NOMAD (bienvenue, relances de l'app) partent de v25_registration_backend (src/utils/nomadAppMessages.js,
 * images intégrées). Ici, même fournisseur (Brevo puis SMTP, services/emailService.js) ; le bandeau HARX est chargé depuis
 * LAUNCH_EMAIL_LOGO_URL s'il est renseigné (sinon le mot « HARX » en texte).
 */

const TZ = { FR: 'Europe/Paris', GB: 'Europe/London', US: 'America/New_York', CA: 'America/Toronto' };

export function formatDate(date, country) {
  const d = new Date(date);
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ[country] || 'Europe/Paris', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(d);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return country === 'US' ? `${get('month')}/${get('day')}/${get('year')}` : `${get('day')}/${get('month')}/${get('year')}`;
}

export function formatPrice(cents, currency, lang) {
  if (!Number.isFinite(cents) || !currency) return '';
  const locale = lang === 'fr' ? 'fr-FR' : currency === 'CAD' ? 'en-CA' : currency === 'GBP' ? 'en-GB' : 'en-US';
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(cents / 100);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const TEXTS = {
  fr: {
    welcome: (v) => ({
      subject: 'Votre mois offert HARX Nomad commence',
      hello: `Bonjour ${v.prenom},`,
      paras: [`Votre mois offert est activé jusqu'au ${v.date_fin}. Votre numéro HARX Nomad et ses 120 minutes sont prêts.`, 'Pour bien démarrer :'],
      list: [
        'Passez un appel de test depuis l\'app.',
        'Avant de partir en voyage, renvoyez votre portable vers votre numéro HARX : tapez **21* suivi de votre numéro HARX, puis #. Pour annuler : ##21#.',
        'Absent ? Le répondeur prend le message et l\'IA le résume.',
      ],
      note: 'Aucune carte n\'est demandée pendant ce mois. 3 jours avant la fin, nous vous écrirons.',
      box: v.code ? `Offrez 1 mois à vos proches avec votre code ${v.code}. Vous gagnez 1 mois chaque fois que l'un d'eux s'abonne, jusqu'à 3 mois.` : '',
      cta: null,
      sign: 'L\'équipe HARX',
    }),
    reminder: (v) => ({
      subject: `Votre mois offert se termine le ${v.date_fin}`,
      hello: `Bonjour ${v.prenom},`,
      paras: [
        `Votre mois offert HARX Nomad se termine dans 3 jours, le ${v.date_fin}.`,
        `Pour garder votre abonnement, ajoutez une carte : ${v.prix} par mois TTC, 120 minutes incluses, sans engagement.`,
        `Sans carte, votre abonnement s'arrête le ${v.date_fin}. Pensez à désactiver le renvoi de votre portable (##21#) si vous n'utilisez plus HARX Nomad.`,
      ],
      list: [],
      note: '',
      box: '',
      cta: 'Ajouter une carte',
      sign: 'L\'équipe HARX',
    }),
  },
  en: {
    welcome: (v) => ({
      subject: 'Your free HARX Nomad month starts now',
      hello: `Hi ${v.prenom},`,
      paras: [`Your free month is active until ${v.date_fin}. Your HARX Nomad number and its 120 minutes are ready.`, 'Get started:'],
      list: [
        'Make a test call from the app.',
        'Before you travel, forward your cell phone to your HARX number using your carrier\'s call forwarding.',
        'Missed a call? Voicemail takes the message and AI sums it up.',
      ],
      note: 'No card is needed during this month. We\'ll email you 3 days before it ends.',
      box: v.code ? `Give your friends 1 free month with your code ${v.code}. You earn 1 month each time one of them subscribes, up to 3 months.` : '',
      cta: null,
      sign: 'The HARX team',
    }),
    reminder: (v) => ({
      subject: `Your free month ends on ${v.date_fin}`,
      hello: `Hi ${v.prenom},`,
      paras: [
        `Your free HARX Nomad month ends in 3 days, on ${v.date_fin}.`,
        `To keep your plan, add a card: ${v.prix}/month, taxes included, 120 minutes included, cancel anytime.`,
        `Without a card, your plan ends on ${v.date_fin}. If you stop using HARX Nomad, remember to turn off call forwarding on your cell phone.`,
      ],
      list: [],
      note: '',
      box: '',
      cta: 'Add a card',
      sign: 'The HARX team',
    }),
  },
};

/**
 * @param {'welcome'|'reminder'} kind
 * @param {{ firstName?: string, country: string, trialEndsAt: Date|string, priceCents?: number, currency?: string, referralCode?: string }} r
 * @returns {{ subject: string, html: string, text: string, lang: 'fr'|'en' }}
 */
export function launchEmail(kind, r, { env = process.env } = {}) {
  const lang = r.country === 'FR' ? 'fr' : 'en';
  const v = {
    prenom: r.firstName || (lang === 'fr' ? 'et bienvenue' : 'there'),
    date_fin: formatDate(r.trialEndsAt, r.country),
    prix: formatPrice(r.priceCents, r.currency, lang),
    code: r.referralCode || '',
  };
  const t = TEXTS[lang][kind](v);
  const portal = String(env.LAUNCH_OFFER_PORTAL_URL || 'https://harxv25callcenterfront.netlify.app').replace(/\/$/, '');
  const ctaUrl = `${portal}${env.LAUNCH_OFFER_CARD_PATH || '/?launch=add-card'}`;
  const logo = env.LAUNCH_EMAIL_LOGO_URL
    ? `<img src="${esc(env.LAUNCH_EMAIL_LOGO_URL)}" alt="HARX" width="560" style="display:block;width:100%;max-width:560px;height:auto;border:0;border-radius:16px 16px 0 0;" />`
    : '<div style="padding:22px 28px 0;font-size:22px;font-weight:700;color:#be123c;">HARX</div>';
  const p = (s) => `<p style="margin:0 0 14px;font-size:16px;line-height:1.5;color:#1e293b;">${esc(s)}</p>`;
  const html = `<!DOCTYPE html><html lang="${lang}"><body style="margin:0;padding:0;background:#fff1f2;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fff1f2;padding:28px 12px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;font-family:Arial,Helvetica,sans-serif;">
<tr><td>${logo}</td></tr>
<tr><td style="padding:24px 28px;">
${p(t.hello)}${t.paras.map(p).join('')}
${t.list.length ? `<ol style="margin:0 0 14px;padding-left:22px;font-size:16px;line-height:1.5;color:#1e293b;">${t.list.map((x) => `<li style="margin:0 0 8px;">${esc(x)}</li>`).join('')}</ol>` : ''}
${t.note ? p(t.note) : ''}
${t.cta ? `<p style="margin:8px 0 18px;"><a href="${esc(ctaUrl)}" style="display:inline-block;padding:14px 26px;border-radius:999px;background:linear-gradient(90deg,#e11d48,#db2777);color:#ffffff;font-size:16px;font-weight:700;text-decoration:none;">${esc(t.cta)}</a></p>` : ''}
${t.box ? `<div style="margin:6px 0 18px;padding:16px 18px;border:1px solid #fecdd3;border-radius:14px;background:#fff1f2;font-size:15px;line-height:1.5;color:#1e293b;">${esc(t.box)}</div>` : ''}
<p style="margin:0;font-size:15px;color:#1e293b;">${esc(t.sign)}</p>
</td></tr></table></td></tr></table></body></html>`;
  const text = [t.hello, '', ...t.paras, ...t.list.map((x, i) => `${i + 1}. ${x}`), t.note, t.cta ? `${t.cta} : ${ctaUrl}` : '', t.box, '', t.sign].filter((x) => x !== '').join('\n');
  return { subject: t.subject, html, text, lang };
}
