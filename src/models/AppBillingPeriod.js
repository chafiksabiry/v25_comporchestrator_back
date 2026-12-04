import mongoose from 'mongoose';

/**
 * Facturation mensuelle d'une application connectée (coût opérateur + 30 %) : UNE ligne par application et par mois (index unique),
 * ce qui rend l'ajout de la ligne de facture Stripe idempotent même après un redémarrage.
 * `costMicros` / `currency` : coût et devise de Twilio. Facturé en euros : coût converti au taux des minutes HARX (`usdEurRate` = 1, USD seulement),
 * `costEurMicros`, puis + 30 % (`billedCents`, devise `billedCurrency` = 'eur').
 */
const appBillingPeriodSchema = new mongoose.Schema({
  appId: { type: mongoose.Schema.Types.ObjectId, ref: 'ConnectedApp', required: true },
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true },
  month: { type: String, required: true }, // 'AAAA-MM' (UTC)
  costMicros: { type: Number, default: 0 },
  billedCents: { type: Number, default: 0 },
  currency: { type: String, default: null },
  usdEurRate: { type: Number, default: null },
  costEurMicros: { type: Number, default: null },
  billedCurrency: { type: String, default: 'eur' },
  outboundMinutes: { type: Number, default: 0 },
  inboundMinutes: { type: Number, default: 0 },
  // 'pending' : réservé, ligne Stripe pas encore créée ; 'invoiced' : ligne créée ; 'nothing_to_bill' : 0 ;
  // 'currency_mismatch' : devise Twilio ni USD ni EUR, ou client Stripe dans une autre devise que l'euro (rien n'est facturé) ; 'no_customer' ; 'failed'.
  status: { type: String, enum: ['pending', 'invoiced', 'nothing_to_bill', 'currency_mismatch', 'no_customer', 'failed'], default: 'pending' },
  description: { type: String, default: '' },
  stripeInvoiceItemId: { type: String, default: null },
  error: { type: String, default: null },
}, { timestamps: true });

appBillingPeriodSchema.index({ appId: 1, month: 1 }, { unique: true });

export const AppBillingPeriod = mongoose.model('AppBillingPeriod', appBillingPeriodSchema);
