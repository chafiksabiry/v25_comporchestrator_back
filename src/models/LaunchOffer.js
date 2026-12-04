import mongoose from 'mongoose';

/**
 * Opération « 1 mois offert » (services/launchOffer). Collections propres à l'opération, écrites uniquement par ce service.
 *  - launch_codes : codes de canal (NOMADFB/US/UK/CA) et codes parrains (NOMAD+prénom), jamais supprimés ni réutilisés ;
 *  - launch_pools : réserves de places (fr_facebook 25, fr_referral 35, US 20, GB 15, CA 5), `used` incrémenté atomiquement ;
 *  - launch_redemptions : un mois offert activé (UNE fois par identité vérifiée, une fois par société) ;
 *  - referral_credits : mois gagné par un parrain (un par filleul, 3 au plus par code) ;
 *  - launch_saved_codes : code saisi à l'inscription (ne prend aucune place) ;
 *  - launch_number_reserves : numéro d'un mois offert arrêté sans carte, gardé 30 jours et jamais redonné à la même personne.
 */
const opts = { timestamps: true };
const Mixed = mongoose.Schema.Types.Mixed;

const codeSchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true },
  kind: { type: String, enum: ['channel', 'referral'], required: true },
  country: { type: String, default: null },
  channel: { type: String, default: null },
  pool: { type: String, default: null },
  cap: { type: Number, default: null },
  used: { type: Number, default: 0 },
  active: { type: Boolean, default: true },
  referrerUserId: { type: String, default: null },
  referrerCompanyId: { type: String, default: null, index: true },
  referrerFirstName: { type: String, default: null },
  referrerIdentityKey: { type: String, default: null },
  referrerIpHash: { type: String, default: null },
  creditsGranted: { type: Number, default: 0 },
}, { ...opts, collection: 'launch_codes' });
codeSchema.index({ referrerCompanyId: 1 }, { unique: true, partialFilterExpression: { kind: 'referral' } });

const poolSchema = new mongoose.Schema({
  _id: { type: String },
  // Valeur par défaut de LAUNCH_POOLS (config.js) posée à la création seulement ; réglable ensuite dans l'admin (03/12/2026),
  // jamais réécrite au démarrage. null = réserve sans plafond.
  cap: { type: Number, default: null },
  used: { type: Number, default: 0 },
}, { ...opts, collection: 'launch_pools' });

const redemptionSchema = new mongoose.Schema({
  offer: { type: String, default: '2026-12' },
  code: { type: String, required: true, index: true },
  kind: String,
  channel: { type: String, index: true },
  country: String,
  pool: String,
  companyId: { type: String, required: true, unique: true },
  userId: String,
  firstName: String,
  identityKey: { type: String, required: true, unique: true },
  referrerCode: { type: String, default: null, index: true },
  referrerCompanyId: { type: String, default: null },
  phoneNumber: String,
  ipHash: String,
  deviceHash: String,
  cardFingerprint: { type: String, default: null },
  stripeCustomerId: { type: String, index: true },
  subscriptionId: { type: String, index: true, sparse: true },
  currency: String,
  priceCents: Number,
  activatedAt: Date,
  trialEndsAt: Date,
  cardAddedAt: { type: Date, default: null },
  reminderSentAt: { type: Date, default: null },
  welcomeSentAt: { type: Date, default: null },
  status: { type: String, enum: ['activating', 'trialing', 'paid', 'stopped'], default: 'activating', index: true },
  stoppedAt: Date,
  firstPaidInvoiceId: { type: String, default: null },
  firstPaidAt: { type: Date, default: null },
  refundedAt: { type: Date, default: null },
  flags: { type: [String], default: [] },
  numberPurchase: { type: Mixed, default: null },
}, { ...opts, collection: 'launch_redemptions' });

const creditSchema = new mongoose.Schema({
  redemptionId: { type: String, required: true, unique: true },
  referrerCode: { type: String, index: true },
  referrerCompanyId: { type: String, index: true },
  refereeCompanyId: String,
  amount: Number,
  currency: String,
  stripeCustomerId: String,
  balanceTransactionId: String,
  revertTransactionId: String,
  status: { type: String, enum: ['pending', 'granted', 'suspended', 'skipped', 'reverted'], default: 'pending', index: true },
  reason: String,
  counted: { type: Boolean, default: false },
  lastError: String,
  grantedAt: Date,
  revertedAt: Date,
}, { ...opts, collection: 'referral_credits' });

const savedSchema = new mongoose.Schema({
  _id: { type: String },
  userId: String,
  code: String,
}, { ...opts, collection: 'launch_saved_codes' });

const reserveSchema = new mongoose.Schema({
  phoneNumber: { type: String, required: true, unique: true },
  until: { type: Date, required: true },
  identityKeys: { type: [String], default: [] },
  companyId: String,
}, { ...opts, collection: 'launch_number_reserves' });

const model = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);
export const LaunchCode = model('LaunchCode', codeSchema);
export const LaunchPool = model('LaunchPool', poolSchema);
export const LaunchRedemption = model('LaunchRedemption', redemptionSchema);
export const ReferralCredit = model('ReferralCredit', creditSchema);
export const LaunchSavedCode = model('LaunchSavedCode', savedSchema);
export const LaunchNumberReserve = model('LaunchNumberReserve', reserveSchema);
