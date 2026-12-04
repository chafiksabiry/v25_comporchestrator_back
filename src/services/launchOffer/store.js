import mongoose from 'mongoose';
import { CHANNEL_CODES, LAUNCH_POOLS, REMINDER_BEFORE_MS } from './config.js';

/**
 * Accès MongoDB de l'opération « 1 mois offert ». Toutes les prises de place sont des mises à jour CONDITIONNELLES atomiques
 * (findOneAndUpdate avec la condition `used < cap`), jamais une lecture suivie d'une écriture. Les tests utilisent un double en
 * mémoire avec le même contrat (src/tests/launchOfferMemoryStore.js).
 */
const isDup = (e) => e?.code === 11000;
const oid = (id) => (mongoose.Types.ObjectId.isValid(String(id)) ? new mongoose.Types.ObjectId(String(id)) : null);
/** Clés du code enregistré : la société d'abord, puis l'utilisateur (`user:<id>`, inscription avant la création de la société). */
export const savedKeys = (companyId, userId) => [companyId ? String(companyId) : null, userId ? `user:${userId}` : null].filter(Boolean);
const plain = (d) => (d && typeof d.toObject === 'function' ? d.toObject() : d);

/** `models` : réservé aux tests (modèles factices au même contrat que mongoose). */
export async function createMongoStore({ models = null } = {}) {
  const M = models || await import('../../models/LaunchOffer.js');
  const { LaunchCode, LaunchPool, LaunchRedemption, ReferralCredit, LaunchSavedCode, LaunchNumberReserve } = M;
  const withId = (d) => (d ? { ...plain(d), id: String(d._id) } : null);
  return {
    /**
     * Graine au démarrage : crée seulement les réserves ABSENTES avec le plafond par défaut de LAUNCH_POOLS. Un plafond déjà en base
     * (modifié par l'admin, décision du fondateur du 03/12/2026 « Réglables dans l'admin ») n'est jamais réécrit.
     */
    async ensureSeed() {
      for (const [id, p] of Object.entries(LAUNCH_POOLS)) {
        await LaunchPool.updateOne({ _id: id }, { $setOnInsert: { used: 0, cap: p.cap } }, { upsert: true });
      }
      for (const [code, c] of Object.entries(CHANNEL_CODES)) {
        await LaunchCode.updateOne({ code }, { $setOnInsert: { code, kind: 'channel', country: c.country, channel: c.channel, pool: c.pool, used: 0, active: true } }, { upsert: true });
      }
    },
    findCode: async (code) => withId(await LaunchCode.findOne({ code }).lean()),
    listCodes: async () => (await LaunchCode.find({}).lean()).map(withId),
    async insertCode(doc) {
      try { await LaunchCode.create(doc); return true; } catch (e) { if (isDup(e)) return false; throw e; }
    },
    findReferralCodeOfCompany: async (companyId) => withId(await LaunchCode.findOne({ kind: 'referral', referrerCompanyId: String(companyId) }).lean()),
    updateCode: async (code, set) => { await LaunchCode.updateOne({ code }, { $set: set }); },
    /** `cap` null : compteur sans plafond (codes parrains depuis le 03/12/2026), refusé seulement si le code est désactivé. */
    takeCodeSlot: async (code, cap = null) => Boolean(await LaunchCode.findOneAndUpdate({ code, active: true, ...(cap == null ? {} : { used: { $lt: cap } }) }, { $inc: { used: 1 } })),
    releaseCodeSlot: async (code) => { await LaunchCode.updateOne({ code, used: { $gt: 0 } }, { $inc: { used: -1 } }); },
    takeCreditSlot: async (code, max) => Boolean(await LaunchCode.findOneAndUpdate({ code, creditsGranted: { $lt: max } }, { $inc: { creditsGranted: 1 } })),
    releaseCreditSlot: async (code) => { await LaunchCode.updateOne({ code, creditsGranted: { $gt: 0 } }, { $inc: { creditsGranted: -1 } }); },
    /**
     * Prise d'une place au plafond COURANT (null = sans plafond). La mise à jour est conditionnée au plafond lu : si l'admin le change
     * entre la lecture et l'écriture, la condition échoue et on relit (jamais de place prise au-delà du plafond en vigueur).
     */
    async takePool(pool) {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const p = await LaunchPool.findById(pool).lean();
        if (!p) return false;
        const cap = p.cap ?? null;
        const cond = cap == null ? { cap: null } : { cap, used: { $lt: cap } };
        if (await LaunchPool.findOneAndUpdate({ _id: pool, ...cond }, { $inc: { used: 1 } })) return true;
        const again = await LaunchPool.findById(pool).lean();
        if (!again || (again.cap ?? null) === cap) return false;
      }
      return false;
    },
    /**
     * Plafond réglé par l'admin, atomique face aux prises de place : refusé si des places déjà utilisées le dépassent.
     * Retour : { ok: true, previous, used } ou { ok: false, reason: 'not_found' | 'below_used', used }.
     */
    async setPoolCap(pool, cap) {
      const cond = cap == null ? { _id: pool } : { _id: pool, used: { $lte: cap } };
      const before = await LaunchPool.findOneAndUpdate(cond, { $set: { cap } });
      if (before) return { ok: true, previous: plain(before).cap ?? null, used: plain(before).used || 0 };
      const p = await LaunchPool.findById(pool).lean();
      return p ? { ok: false, reason: 'below_used', used: p.used || 0 } : { ok: false, reason: 'not_found', used: 0 };
    },
    releasePool: async (pool) => { await LaunchPool.updateOne({ _id: pool, used: { $gt: 0 } }, { $inc: { used: -1 } }); },
    listPools: async () => (await LaunchPool.find({}).lean()).map((p) => ({ pool: p._id, cap: p.cap, used: p.used })),
    async insertRedemption(doc) {
      try { const d = await LaunchRedemption.create(doc); return { ok: true, id: String(d._id) }; } catch (e) { if (isDup(e)) return { ok: false }; throw e; }
    },
    deleteRedemption: async (id) => { await LaunchRedemption.deleteOne({ _id: oid(id) }); },
    async updateRedemption(id, set, cond = {}) {
      const r = await LaunchRedemption.updateOne({ _id: oid(id), ...cond }, { $set: set });
      return r.modifiedCount > 0;
    },
    addRedemptionFlags: async (id, flags) => { await LaunchRedemption.updateOne({ _id: oid(id) }, { $addToSet: { flags: { $each: flags } } }); },
    findRedemptionById: async (id) => (oid(id) ? withId(await LaunchRedemption.findById(oid(id)).lean()) : null),
    findRedemption: async (filter) => withId(await LaunchRedemption.findOne(filter).sort({ createdAt: -1 }).lean()),
    listRedemptions: async (filter = {}) => (await LaunchRedemption.find(filter).sort({ createdAt: 1 }).lean()).map(withId),
    dueReminders: async (now) => (await LaunchRedemption.find({
      status: 'trialing', cardAddedAt: null, reminderSentAt: null, trialEndsAt: { $lte: new Date(now + REMINDER_BEFORE_MS), $gt: new Date(now) },
    }).lean()).map(withId),
    claimReminder: async (id, now) => (await LaunchRedemption.updateOne({ _id: oid(id), reminderSentAt: null }, { $set: { reminderSentAt: new Date(now) } })).modifiedCount > 0,
    claimWelcome: async (id, now) => (await LaunchRedemption.updateOne({ _id: oid(id), welcomeSentAt: null }, { $set: { welcomeSentAt: new Date(now) } })).modifiedCount > 0,
    async insertCredit(doc) {
      try { const d = await ReferralCredit.create(doc); return { ok: true, id: String(d._id) }; } catch (e) { if (isDup(e)) return { ok: false }; throw e; }
    },
    findCredit: async (filter) => withId(await ReferralCredit.findOne(filter).lean()),
    async updateCredit(id, set, cond = {}) {
      const r = await ReferralCredit.updateOne({ _id: oid(id), ...cond }, { $set: set });
      return r.modifiedCount > 0;
    },
    listCredits: async (filter = {}) => (await ReferralCredit.find(filter).sort({ createdAt: 1 }).lean()).map(withId),
    /** Recette (annulation de test) uniquement. */
    deleteCredit: async (id) => { await ReferralCredit.deleteOne({ _id: oid(id) }); },
    /** Code de la société, sinon celui que l'utilisateur a saisi à l'inscription avant que sa société existe (`user:<id>`). */
    async getSavedCode(companyId, userId = null) {
      for (const id of savedKeys(companyId, userId)) {
        const code = (await LaunchSavedCode.findById(id).lean())?.code;
        if (code) return code;
      }
      return null;
    },
    /** companyId null : enregistré pour l'utilisateur. Effacer (code null) efface les deux ; enregistrer pour la société remplace celui de l'inscription. */
    async setSavedCode(companyId, userId, code) {
      const keys = savedKeys(companyId, userId);
      if (!code) { if (keys.length) await LaunchSavedCode.deleteMany({ _id: { $in: keys } }); return; }
      if (!keys.length) return;
      await LaunchSavedCode.updateOne({ _id: keys[0] }, { $set: { code, userId: String(userId || '') } }, { upsert: true });
      if (keys.length > 1) await LaunchSavedCode.deleteMany({ _id: { $in: keys.slice(1) } });
    },
    async addReserve({ phoneNumber, until, identityKey, companyId }) {
      await LaunchNumberReserve.updateOne(
        { phoneNumber },
        { $max: { until: new Date(until) }, $addToSet: { identityKeys: identityKey }, $set: { companyId: String(companyId || '') } },
        { upsert: true },
      );
    },
    findReserve: async (phoneNumber) => LaunchNumberReserve.findOne({ phoneNumber }).lean(),
    /** Recette (annulation de test) : réserve du numéro du mois offert, et celles posées pour cette société et cette personne. */
    async removeReserves({ phoneNumber, companyId, identityKey }) {
      const or = [];
      if (phoneNumber) or.push({ phoneNumber });
      if (companyId && identityKey) or.push({ companyId: String(companyId), identityKeys: identityKey });
      if (!or.length) return 0;
      return (await LaunchNumberReserve.deleteMany({ $or: or })).deletedCount || 0;
    },
    async reservedAmong(numbers, now) {
      if (!numbers?.length) return new Set();
      const rows = await LaunchNumberReserve.find({ phoneNumber: { $in: numbers }, until: { $gt: new Date(now) } }).select('phoneNumber').lean();
      return new Set(rows.map((r) => r.phoneNumber));
    },
  };
}
