import mongoose from 'mongoose';

const minutesCompanySchema = new mongoose.Schema({
  companyId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Company',
    required: true,
    unique: true,
    index: true
  },
  // Remaining minutes balance.
  // Auto-decreases when calls are made (AI validation NOT required).
  // B.1 : never goes below zero any more (debits are clamped, the 5-minute grace is free). A balance already negative before B.1 is
  // left as is (never dug deeper).
  minutes: {
    type: Number,
    required: true,
    default: 0
  },
  // Lifetime totals for auditing / display
  purchasedMinutes: {
    type: Number,
    required: true,
    default: 0
  },
  /** Lifetime minutes credited from subscription plans (not paid packs). */
  planMinutesGranted: {
    type: Number,
    required: true,
    default: 0
  },
  /**
   * Idempotency keys for plan grants — typically
   * `${stripeSubscriptionId}:${periodStartRoundedToTheMinute}`.
   */
  planGrantKeys: {
    type: [String],
    default: []
  },
  /** NOMAD (10/12/2026) : minutes incluses du mois pour les appels REÇUS seulement (15, remises à 15 à chaque période, jamais reportées). */
  includedInboundMinutes: {
    type: Number,
    default: 0
  },
  /** B.1 : crédits réservés par les appels en cours (réservation atomique au démarrage, rendue à la fin / au débit). Disponible = minutes − réserve. */
  reservedCredits: {
    type: Number,
    default: 0
  },
  /** B.1 : crédits NON facturés (grâce de 5 minutes, ou appels simultanés au-delà du solde) : trace seulement, jamais débitée. */
  graceWaivedMinutes: {
    type: Number,
    default: 0
  },
  consumedSeconds: {
    type: Number,
    required: true,
    default: 0
  },
  // Track which call SIDs have already been deducted to guarantee idempotency
  chargedCallSids: {
    type: [String],
    default: []
  },
  /**
   * Dated credits: plan inclusion (subscription + renewal) and paid top-ups.
   * Plan rows carry planName so they stay distinct from recharges.
   */
  credits: {
    type: [{
      at: { type: Date, required: true },
      minutes: { type: Number, required: true },
      planName: { type: String, default: '' },
      kind: { type: String, enum: ['plan', 'plan_inbound', 'recharge'], required: true },
      grantKey: { type: String, default: '' },
    }],
    default: [],
  },
}, {
  timestamps: true
});

// Guard against duplicate plan-credit ledger rows (e.g. the Stripe webhook
// and the frontend's post-checkout confirm call both firing for the same
// billing period) even if an application-level race slips through.
minutesCompanySchema.index(
  { 'credits.grantKey': 1 },
  { unique: true, partialFilterExpression: { 'credits.grantKey': { $type: 'string', $ne: '' } } }
);

const MinutesCompany = mongoose.model('MinutesCompany', minutesCompanySchema);
export default MinutesCompany;
