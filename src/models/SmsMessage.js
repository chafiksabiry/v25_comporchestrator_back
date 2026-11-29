import mongoose from 'mongoose';

/**
 * SMS d'une ligne (maquette SMS validée le 28/11/2026) : conservés par entreprise et par ligne, comme le journal d'appels.
 * Une conversation = (entreprise, numéro de la ligne, numéro du correspondant). Les SMS reçus sont gratuits ; un SMS envoyé a décompté
 * `parts` SMS du solde (rendus une seule fois si Twilio l'a refusé : `refundedAt`).
 */
const smsMessageSchema = new mongoose.Schema({
  companyId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
  lineId: { type: mongoose.Schema.Types.ObjectId, default: null },
  /** Numéro de la ligne HARX (E.164). */
  lineNumber: { type: String, required: true },
  /** Numéro du correspondant (E.164). */
  counterpart: { type: String, required: true },
  direction: { type: String, enum: ['inbound', 'outbound'], required: true },
  body: { type: String, default: '', maxlength: 1600 },
  encoding: { type: String, enum: ['GSM-7', 'UCS-2'], default: 'GSM-7' },
  parts: { type: Number, default: 1, min: 0 },
  /** received (reçu) ; queued / sending / sent / delivered / undelivered / failed (envoyé, statut Twilio). */
  status: { type: String, default: 'queued' },
  twilioSid: { type: String, default: undefined },
  errorCode: { type: String, default: null },
  /** SMS reçu lu dans le portail ou l'app (null = non lu, pastille). */
  readAt: { type: Date, default: null },
  sentBy: { type: String, default: null },
  /** SMS décomptés pour cet envoi (0 pour un reçu). */
  charged: { type: Number, default: 0 },
  /** SMS du solde par partie (1 même pays ; autre pays : ceil(prix destination / prix pays de la ligne), décision du 29/11/2026). */
  ratePerPart: { type: Number, default: 1, min: 1 },
  /** Pays (ISO) du destinataire d'un envoi. */
  destinationIso: { type: String, default: null },
  refundedAt: { type: Date, default: null },
}, { timestamps: true });

smsMessageSchema.index({ twilioSid: 1 }, { unique: true, partialFilterExpression: { twilioSid: { $type: 'string' } } });
smsMessageSchema.index({ companyId: 1, lineNumber: 1, counterpart: 1, createdAt: -1 });
smsMessageSchema.index({ companyId: 1, direction: 1, readAt: 1 });

export default mongoose.model('SmsMessage', smsMessageSchema);
