import mongoose from 'mongoose';

/**
 * CompanyPayment — Stripe / PayPal checkouts for wallet top-ups and minute packs.
 * Separate from PhoneNumberPayment (telephony lines) and WalletCompany (balance).
 */
const companyPaymentSchema = new mongoose.Schema({
  companyId: {
    type: mongoose.Schema.Types.ObjectId,
    // Achat de data sans compte (17/12/2026) : pas de société au paiement ; rattachée quand le compte de l'acheteur consulte ses eSIM.
    required: function companyRequired() { return !(this.meta && this.meta.guest === true); },
    index: true
  },
  purpose: {
    type: String,
    required: true,
    enum: ['wallet_deposit', 'minutes_purchase', 'tokens_purchase', 'bundle_purchase', 'subscription_upgrade', 'traveler_purchase', 'sms_purchase', 'traveler_data'],
    index: true
  },
  provider: {
    type: String,
    required: true,
    enum: ['stripe', 'paypal']
  },
  /** Charge amount in cents, in `currency` (devise du pays de l'entreprise : EUR, USD, GBP ou CAD ; montant propre à la devise pour un abonnement ou une ligne en CAD). */
  amount: {
    type: Number,
    required: true,
    min: 0
  },
  currency: {
    type: String,
    required: true,
    default: 'EUR',
    uppercase: true
  },
  /** Minutes, tokens or SMS purchased when purpose is minutes_purchase / tokens_purchase / sms_purchase. */
  quantity: {
    type: Number,
    required: false,
    min: 0
  },
  providerRef: {
    type: String,
    sparse: true,
    index: true
  },
  checkoutUrl: { type: String },
  status: {
    type: String,
    enum: ['pending', 'succeeded', 'failed', 'refunded', 'review'],
    default: 'pending',
    index: true
  },
  failureReason: { type: String },
  fulfilledAt: { type: Date },
  /** Verrou de crédit (bail) : posé atomiquement avant de créditer, rendu en cas d'échec, périmé après un délai (voir fulfillCompanyPaymentOnce). */
  fulfillClaimedAt: { type: Date },
  /** planId, userId, stripePriceId, planName for subscription_upgrade ; { minutes, tokens, minutesCredited, tokensCredited } for bundle_purchase */
  meta: { type: mongoose.Schema.Types.Mixed }
}, { timestamps: true });

companyPaymentSchema.index({ companyId: 1, purpose: 1, status: 1, createdAt: -1 });

export default mongoose.model('CompanyPayment', companyPaymentSchema);
