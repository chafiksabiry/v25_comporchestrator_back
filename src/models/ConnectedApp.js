import mongoose from 'mongoose';

/**
 * Application connectée (décision du fondateur du 04/12/2026) : une application externe qui utilisait Twilio en direct (ex. Dojoo)
 * passe par HARX. Chaque application a son SOUS-COMPTE Twilio (créé sous le compte principal HARX), UN numéro de l'entreprise déplacé
 * dans ce sous-compte et une clé API RESTREINTE de ce sous-compte.
 * Le secret de la clé n'est JAMAIS enregistré : il n'est rendu qu'une fois (création, nouveau secret). Seul le SID de la clé est gardé.
 */
const connectedAppSchema = new mongoose.Schema({
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 60 },
  subaccountSid: { type: String, default: null },
  apiKeySid: { type: String, default: null },
  phoneNumberId: { type: mongoose.Schema.Types.ObjectId, ref: 'PhoneNumber', required: true },
  phoneNumber: { type: String, required: true },
  // 'pending' : création en cours (étapes Twilio pas toutes faites) ; jamais montrée comme active.
  status: { type: String, enum: ['pending', 'active', 'suspended', 'closed'], default: 'pending' },
  // 'cap' : plafond mensuel atteint (reprise automatique dès que la consommation repasse sous le plafond) ; 'manual' : suspendue par le titulaire.
  suspendedReason: { type: String, enum: ['cap', 'manual', null], default: null },
  // Plafond mensuel en centimes (montant facturé, coût opérateur + 30 %), dans la devise de Twilio. null = sans plafond.
  monthlyCapCents: { type: Number, min: 0, default: null },
  createdBy: { type: String, default: null },
  // Rétablissement du numéro dans le compte principal à la suppression de l'application (adresse et dossier d'origine, réglages voix HARX).
  twilioNumberSid: { type: String, default: null },
  mainAddressSid: { type: String, default: null },
  mainBundleSid: { type: String, default: null },
  subAddressSid: { type: String, default: null },
  subBundleSid: { type: String, default: null },
  harxVoiceSnapshot: { type: mongoose.Schema.Types.Mixed, default: undefined },
  // Clés dont la suppression chez Twilio a échoué (à reprendre) : SID seulement, jamais de secret.
  staleKeySids: { type: [String], default: [] },
  lastUsage: { type: mongoose.Schema.Types.Mixed, default: undefined },
  suspendedAt: { type: Date, default: null },
  closedAt: { type: Date, default: null },
}, { timestamps: true });

// Un numéro n'appartient qu'à UNE application non fermée (garde-fou en base, en plus de la prise atomique sur PhoneNumber.connectedAppId).
connectedAppSchema.index({ phoneNumberId: 1 }, { unique: true, partialFilterExpression: { status: { $in: ['pending', 'active', 'suspended'] } } });

export const ConnectedApp = mongoose.model('ConnectedApp', connectedAppSchema);
