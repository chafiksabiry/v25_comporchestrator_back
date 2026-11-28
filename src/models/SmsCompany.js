import mongoose from 'mongoose';

/**
 * Solde de SMS d'une entreprise (maquette SMS validée le 28/11/2026) : SÉPARÉ des minutes, 0 SMS inclus, rechargé par packs.
 * Jamais négatif : chaque débit est une écriture conditionnelle atomique (`sms >= n`), voir services/smsService.js.
 */
const smsCompanySchema = new mongoose.Schema({
  companyId: { type: mongoose.Schema.Types.ObjectId, ref: 'Company', required: true, unique: true, index: true },
  sms: { type: Number, required: true, default: 0, min: 0 },
  purchasedSms: { type: Number, required: true, default: 0 },
  sentSms: { type: Number, required: true, default: 0 },
}, { timestamps: true });

export default mongoose.model('SmsCompany', smsCompanySchema);
