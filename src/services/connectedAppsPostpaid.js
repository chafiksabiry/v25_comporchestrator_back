/**
 * Facturation POSTPAYÉE d'une application connectée (maquette maquette-postpaid validée par le fondateur le 07/12/2026).
 *
 * En postpayé, l'application ne puise plus dans le solde de minutes de l'entreprise et ne se met plus en pause quand ce solde est épuisé.
 * Ses minutes (même décompte qu'en prépayé : 1 minute entamée = 1 minute) sont additionnées par mois (UTC, mois de FIN de l'appel) et
 * facturées au CLIENT de l'application le 1er du mois suivant, par une facture Stripe (envoi Stripe, payable à 30 jours, carte, SEPA
 * ou virement selon les moyens actifs du compte Stripe ; taxe calculée par Stripe Tax).
 *  - Prix : tarif HARX de la tranche de 30 minutes (5 € HT), soit 0,1667 € HT la minute.
 *  - Plafond mensuel HT (défaut 300 €) : au plafond, l'application est mise en pause (ou le titulaire seulement prévenu, au choix).
 *    Alerte par e-mail à 80 % du plafond, au titulaire et au client (une fois par mois).
 *  - Facture impayée 15 jours après l'échéance : application en pause, titulaire prévenu ; reprise dès que la facture est payée.
 *
 * Ce module ne contient que la logique pure et les opérations Stripe (injectables) ; l'enchaînement est dans connectedApps.js.
 */

export const POSTPAID_DEFAULTS = Object.freeze({ pricePer30Cents: 500, currency: 'EUR', monthlyCapCents: 30000, atCap: 'pause', graceDays: 15, daysUntilDue: 30 });
/** Alerte à 80 % du plafond. */
export const CAP_ALERT_RATIO = 0.8;
/** Facture du mois M émise à partir du 1er du mois M+1, 02:00 UTC (appels de fin de mois publiés en retard chez Twilio). */
export const INVOICE_DELAY_MS = 2 * 60 * 60 * 1000;
/** Mois gardés (consommation) et appels déjà comptés gardés (relecture avec recouvrement). */
export const MAX_PERIODS = 13;
export const MAX_SEEN_SIDS = 5000;
/** État d'une facture relu chez Stripe au plus toutes les heures. */
export const INVOICE_REFRESH_MS = 60 * 60 * 1000;

const MONTHS_FR = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
/** 'AAAA-MM' → « décembre 2026 ». */
export const monthLabel = (month) => { const [y, m] = String(month).split('-').map(Number); return `${MONTHS_FR[(m || 1) - 1]} ${y}`; };
/** Début (UTC) du mois suivant 'AAAA-MM'. */
export const nextMonthStart = (month) => { const [y, m] = String(month).split('-').map(Number); return new Date(Date.UTC(y, m, 1)); };

/** Montant HT (centimes) de `minutes` au prix de la tranche de 30 minutes. */
export const amountCents = (minutes, pricePer30Cents = POSTPAID_DEFAULTS.pricePer30Cents) => Math.round((Number(minutes) || 0) * (Number(pricePer30Cents) || 0) / 30);
/** Prix unitaire par minute (centimes, décimal, pour Stripe `unit_amount_decimal`). */
export const unitAmountDecimal = (pricePer30Cents = POSTPAID_DEFAULTS.pricePer30Cents) => (Number(pricePer30Cents) / 30).toFixed(10).replace(/0+$/, '').replace(/\.$/, '');

export const isPostpaid = (app) => app?.billing?.mode === 'postpaid';

/** Réglages normalisés (valeurs par défaut pour une application qui n'en a jamais eu). */
export function billingOf(app) {
  const b = app?.billing || {};
  return {
    mode: b.mode === 'postpaid' ? 'postpaid' : 'prepaid',
    customer: { name: b.customer?.name || '', email: b.customer?.email || '', country: b.customer?.country || '', vatNumber: b.customer?.vatNumber || '' },
    pricePer30Cents: Number(b.pricePer30Cents) > 0 ? Number(b.pricePer30Cents) : POSTPAID_DEFAULTS.pricePer30Cents,
    currency: b.currency || POSTPAID_DEFAULTS.currency,
    monthlyCapCents: Number.isFinite(Number(b.monthlyCapCents)) && b.monthlyCapCents !== null ? Number(b.monthlyCapCents) : POSTPAID_DEFAULTS.monthlyCapCents,
    atCap: b.atCap === 'notify' ? 'notify' : 'pause',
    graceDays: Number(b.graceDays) > 0 ? Number(b.graceDays) : POSTPAID_DEFAULTS.graceDays,
  };
}

/** Consommation postpayée d'un mois (zéro s'il n'y en a pas). */
export function periodOf(app, month) {
  const p = (app?.billing?.periods || []).find((x) => x.month === month);
  return { month, minutes: Number(p?.minutes) || 0, calls: Number(p?.calls) || 0 };
}

/** Ajoute un appel au mois `month` (crée le mois au besoin ; garde les MAX_PERIODS plus récents). */
export function addToPeriod(app, month, minutes) {
  const periods = [...(app.billing.periods || [])].map((p) => ({ month: p.month, minutes: Number(p.minutes) || 0, calls: Number(p.calls) || 0 }));
  const p = periods.find((x) => x.month === month);
  if (p) { p.minutes += minutes; p.calls += 1; } else periods.push({ month, minutes, calls: 1 });
  periods.sort((a, b) => (a.month < b.month ? -1 : 1));
  app.billing.periods = periods.slice(-MAX_PERIODS);
}

/** Mois terminés, avec des minutes, sans facture encore émise, dont la facture peut partir à `now`. */
export function monthsToInvoice(app, now) {
  const done = new Set((app?.billing?.invoices || []).filter((i) => i.stripeInvoiceId && i.status !== 'draft').map((i) => i.month));
  return (app?.billing?.periods || [])
    .filter((p) => Number(p.minutes) > 0 && !done.has(p.month) && now.getTime() >= nextMonthStart(p.month).getTime() + INVOICE_DELAY_MS)
    .map((p) => p.month);
}

/** Facture en retard de plus de `graceDays` jours après l'échéance (non payée). */
export function overdueInvoice(app, now, graceDays = billingOf(app).graceDays) {
  return (app?.billing?.invoices || []).find((i) => i.status === 'open' && i.dueAt && now.getTime() > new Date(i.dueAt).getTime() + graceDays * 86400000) || null;
}

/** Validation des réglages envoyés par le portail. Renvoie { value } ou { error: message }. */
export function checkBillingInput(input = {}) {
  const mode = input.mode === 'postpaid' ? 'postpaid' : input.mode === 'prepaid' ? 'prepaid' : null;
  if (!mode) return { error: 'Mode de facturation invalide.' };
  if (mode === 'prepaid') return { value: { mode } };
  const c = input.customer || {};
  const name = String(c.name || '').trim();
  const email = String(c.email || '').trim().toLowerCase();
  const country = String(c.country || '').trim().toUpperCase();
  const vatNumber = String(c.vatNumber || '').replace(/\s+/g, '').toUpperCase();
  if (!name || name.length > 120) return { error: 'Indiquez le nom du client facturé.' };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return { error: 'Indiquez une adresse e-mail de facturation valide.' };
  if (!/^[A-Z]{2}$/.test(country)) return { error: 'Choisissez le pays du client.' };
  if (vatNumber && !/^[A-Z0-9]{4,20}$/.test(vatNumber)) return { error: 'Numéro de TVA invalide.' };
  const cap = Number(input.monthlyCapCents);
  if (!Number.isInteger(cap) || cap < 0 || cap > 100000000) return { error: 'Plafond mensuel invalide.' };
  const atCap = input.atCap === 'notify' ? 'notify' : 'pause';
  return { value: { mode, customer: { name, email, country, vatNumber }, monthlyCapCents: cap, atCap } };
}

/** Vue « facturation » renvoyée au portail. */
export function billingView(app, now) {
  const b = billingOf(app);
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const cur = periodOf(app, month);
  return {
    ...b,
    unitPriceCents: Number(unitAmountDecimal(b.pricePer30Cents)),
    current: { ...cur, amountCents: amountCents(cur.minutes, b.pricePer30Cents) },
    nextInvoiceAt: b.mode === 'postpaid' ? nextMonthStart(month).toISOString() : null,
    since: app?.billing?.since || null,
    invoices: (app?.billing?.invoices || []).filter((i) => i.stripeInvoiceId).slice().reverse().map((i) => ({
      month: i.month, number: i.number || null, status: i.status, minutes: Number(i.minutes) || 0,
      totalCents: Number.isFinite(i.totalCents) ? i.totalCents : null, currency: i.currency || b.currency,
      hostedUrl: i.hostedUrl || null, pdfUrl: i.pdfUrl || null, dueAt: i.dueAt || null,
    })),
  };
}

/** Facture Stripe → champs enregistrés. */
export const invoiceFields = (inv) => ({
  stripeInvoiceId: inv.id,
  number: inv.number || null,
  status: inv.status,
  totalCents: Number.isFinite(inv.total) ? inv.total : null,
  currency: inv.currency ? String(inv.currency).toUpperCase() : null,
  hostedUrl: inv.hosted_invoice_url || null,
  pdfUrl: inv.invoice_pdf || null,
  dueAt: inv.due_date ? new Date(inv.due_date * 1000) : null,
});

/**
 * Opérations Stripe (client Stripe officiel). Clés d'idempotence par application et par mois : une relance ne crée jamais deux factures.
 * @param {() => object} getStripe
 */
export function stripeBillingOps(getStripe) {
  return {
    /** Client Stripe du client facturé (créé une fois, mis à jour ensuite). Numéro de TVA ajouté si Stripe l'accepte. */
    async upsertCustomer({ customerId, customer, appId, companyId }) {
      const stripe = getStripe();
      const fields = { name: customer.name, email: customer.email, address: { country: customer.country }, preferred_locales: ['fr'], metadata: { connectedAppId: String(appId), companyId: String(companyId), purpose: 'connected_app_postpaid' } };
      const out = customerId ? await stripe.customers.update(customerId, fields) : await stripe.customers.create(fields);
      if (customer.vatNumber) {
        try {
          const ids = await stripe.customers.listTaxIds(out.id, { limit: 10 });
          if (!ids.data.some((t) => String(t.value).replace(/\s+/g, '').toUpperCase() === customer.vatNumber)) {
            await stripe.customers.createTaxId(out.id, { type: customer.vatNumber.startsWith('GB') ? 'gb_vat' : 'eu_vat', value: customer.vatNumber });
          }
        } catch (e) {
          console.warn(`[applications] numéro de TVA non enregistré chez Stripe (${appId}) : ${e?.message || e}`);
        }
      }
      return out.id;
    },
    /** Facture brouillon du mois (taxe Stripe Tax si possible, sinon sans taxe automatique). */
    async createInvoice({ customerId, month, appId, companyId, appName, currency, daysUntilDue }) {
      const stripe = getStripe();
      const base = {
        customer: customerId, collection_method: 'send_invoice', days_until_due: daysUntilDue, currency: String(currency).toLowerCase(),
        auto_advance: false, description: `Minutes d'appel ${appName} — ${monthLabel(month)}`,
        metadata: { purpose: 'connected_app_postpaid', connectedAppId: String(appId), companyId: String(companyId), month },
      };
      try {
        return await stripe.invoices.create({ ...base, automatic_tax: { enabled: true } }, { idempotencyKey: `harx-app-invoice-${appId}-${month}-tax` });
      } catch (e) {
        console.warn(`[applications] facture sans taxe automatique (${appId}, ${month}) : ${e?.message || e}`);
        return stripe.invoices.create(base, { idempotencyKey: `harx-app-invoice-${appId}-${month}` });
      }
    },
    async addLine({ customerId, invoiceId, month, appId, appName, minutes, pricePer30Cents, currency }) {
      await getStripe().invoiceItems.create({
        customer: customerId, invoice: invoiceId, quantity: minutes, unit_amount_decimal: unitAmountDecimal(pricePer30Cents), currency: String(currency).toLowerCase(),
        description: `Minutes d'appel ${appName} — ${monthLabel(month)}`,
      }, { idempotencyKey: `harx-app-invoice-line-${appId}-${month}` });
    },
    /** Finalise puis envoie la facture au client (e-mail Stripe). */
    async finalizeAndSend(invoiceId) {
      const stripe = getStripe();
      let inv = await stripe.invoices.retrieve(invoiceId);
      if (inv.status === 'draft') inv = await stripe.invoices.finalizeInvoice(invoiceId, { auto_advance: true });
      if (inv.status === 'open') inv = await stripe.invoices.sendInvoice(invoiceId);
      return inv;
    },
    fetchInvoice: async (invoiceId) => getStripe().invoices.retrieve(invoiceId),
  };
}
