import mongoose from 'mongoose';

/**
 * Application connectée (décision du fondateur du 04/12/2026, revue le 05/12/2026 : maquette maquette-dojoo/solde.html).
 * Une application externe qui utilisait Twilio en direct (ex. Dojoo) passe par HARX. Chaque application a son SOUS-COMPTE Twilio
 * (créé sous le compte principal HARX) et un ou plusieurs numéros de l'entreprise, achetés par HARX et déplacés dans ce sous-compte.
 * L'application utilise le SID et l'Auth Token du sous-compte : le token n'est JAMAIS enregistré (rendu à la création et au
 * « Nouveau token » seulement). Ses appels sont décomptés du solde de minutes HARX de l'entreprise (1 minute entamée = 1 minute).
 */
const numberSchema = new mongoose.Schema({
  phoneNumberId: { type: mongoose.Schema.Types.ObjectId, ref: 'PhoneNumber', required: true },
  phoneNumber: { type: String, required: true },
  // Rétablissement du numéro dans le compte principal (adresse et dossier d'origine, réglages voix HARX).
  twilioNumberSid: { type: String, required: true },
  mainAddressSid: { type: String, default: null },
  mainBundleSid: { type: String, default: null },
  subAddressSid: { type: String, default: null },
  subBundleSid: { type: String, default: null },
  harxVoiceSnapshot: { type: mongoose.Schema.Types.Mixed, default: undefined },
  // Ajout en cours (numéro peut-être déjà dans le sous-compte) : la garde des numéros ne le retire pas.
  pending: { type: Boolean, default: false },
}, { _id: false });

// Journal de l'application (maquette validée le 07/12/2026) : événements (création, numéro ajouté ou retiré, nouveau token, pause, reprise,
// alerte solde bas), les 200 plus récents. `minutes` : solde à l'alerte, ou dette à la pause.
const eventSchema = new mongoose.Schema({
  at: { type: Date, required: true },
  type: { type: String, required: true },
  phoneNumber: { type: String, default: undefined },
  minutes: { type: Number, default: undefined },
}, { _id: false });

const connectedAppSchema = new mongoose.Schema({
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 60 },
  subaccountSid: { type: String, default: null },
  numbers: { type: [numberSchema], default: [] },
  // 'pending' : création en cours (étapes Twilio pas toutes faites) ; jamais montrée comme active.
  status: { type: String, enum: ['pending', 'active', 'suspended', 'closed'], default: 'pending' },
  // 'balance' : solde de minutes épuisé ou dette (reprise automatique dès que le solde redevient positif et la dette payée) ;
  // 'manual' : suspendue par le titulaire (jamais levée automatiquement) ; 'cap' : ancien plafond mensuel (abandonné le 05/12/2026).
  suspendedReason: { type: String, enum: ['balance', 'manual', 'cap', null], default: null },
  // Minutes consommées au-delà du solde (appel en cours quand le solde atteint 0) : prises en premier à la recharge suivante.
  owedMinutes: { type: Number, min: 0, default: 0 },
  // Fin (EndTime) du dernier appel du sous-compte décompté. null : jamais lu (premier passage = point de départ, rien de rétroactif).
  usageCursor: { type: Date, default: null },
  // Compteurs du mois (UTC), remis à zéro au changement de mois.
  usage: {
    month: { type: String, default: null },
    minutes: { type: Number, default: 0 },
    calls: { type: Number, default: 0 },
  },
  // Alerte « 30 minutes » envoyée (une fois) ; remise à null quand le solde repasse au-dessus.
  lowBalanceAlertAt: { type: Date, default: null },
  events: { type: [eventSchema], default: [] },
  createdBy: { type: String, default: null },
  // Anciens champs (application à UN numéro, clé restreinte, plafond mensuel) : gardés pour les applications existantes.
  // `phoneNumberId` / `phoneNumber` : premier numéro (compatibilité) ; lus comme numbers[0] quand `numbers` est vide.
  phoneNumberId: { type: mongoose.Schema.Types.ObjectId, ref: 'PhoneNumber', default: null },
  phoneNumber: { type: String, default: null },
  apiKeySid: { type: String, default: null },
  monthlyCapCents: { type: Number, min: 0, default: null },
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
const OPEN = { status: { $in: ['pending', 'active', 'suspended'] } };
connectedAppSchema.index({ phoneNumberId: 1 }, { unique: true, partialFilterExpression: OPEN });
// Applications sans `numbers` (avant le 05/12/2026) hors de cet index : sans quoi elles entreraient en conflit sur la valeur absente.
connectedAppSchema.index({ 'numbers.phoneNumberId': 1 }, { unique: true, partialFilterExpression: { ...OPEN, 'numbers.phoneNumberId': { $exists: true } } });

export const ConnectedApp = mongoose.model('ConnectedApp', connectedAppSchema);
