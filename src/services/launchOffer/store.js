import mongoose from 'mongoose';
import { CHANNEL_CODES, LAUNCH_POOLS, REMINDER_BEFORE_MS } from './config.js';

/**
 * Accès MongoDB de l'opération « 1 mois offert ». Toutes les prises de place sont des mises à jour CONDITIONNELLES atomiques
 * (findOneAndUpdate avec la condition `used < cap`), jamais une lecture suivie d'une écriture. Les tests utilisent un double en
 * mémoire avec le même contrat (src/tests/launchOfferMemoryStore.js).
 */
const isDup = (e) => e?.code === 11000;
const oid = (id) => (mongoose.Types.ObjectId.isValid(String(id)) ? new mongoose.Types.ObjectId(String(id)) : null);
const plain = (d) => (d && typeof d.toObject === 'function' ? d.toObject() : d);

export async function createMongoStore() {
  const M = await import('../../models/LaunchOffer.js');
  const { LaunchCode, LaunchPool, LaunchRedemption, ReferralCredit, LaunchSavedCode, LaunchNumberReserve } = M;
  const withId = (d) => (d ? { ...plain(d), id: String(d._id) } : null);
  return {
    async ensureSeed() {
      for (const [id, p] of Object.entries(LAUNCH_POOLS)) {
        await LaunchPool.updateOne({ _id: id }, { $setOnInsert: { used: 0 }, $set: { cap: p.cap } }, { upsert: true });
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
    takeCodeSlot: async (code, cap) => Boolean(await LaunchCode.findOneAndUpdate({ code, active: true, used: { $lt: cap } }, { $inc: { used: 1 } })),
    releaseCodeSlot: async (code) => { await LaunchCode.updateOne({ code, used: { $gt: 0 } }, { $inc: { used: -1 } }); },
    takeCreditSlot: async (code, max) => Boolean(await LaunchCode.findOneAndUpdate({ code, creditsGranted: { $lt: max } }, { $inc: { creditsGranted: 1 } })),
    releaseCreditSlot: async (code) => { await LaunchCode.updateOne({ code, creditsGranted: { $gt: 0 } }, { $inc: { creditsGranted: -1 } }); },
    async takePool(pool) {
      const p = await LaunchPool.findById(pool).lean();
      if (!p) return false;
      return Boolean(await LaunchPool.findOneAndUpdate({ _id: pool, used: { $lt: p.cap } }, { $inc: { used: 1 } }));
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
    getSavedCode: async (companyId) => (await LaunchSavedCode.findById(String(companyId)).lean())?.code || null,
    async setSavedCode(companyId, userId, code) {
      if (!code) { await LaunchSavedCode.deleteOne({ _id: String(companyId) }); return; }
      await LaunchSavedCode.updateOne({ _id: String(companyId) }, { $set: { code, userId: String(userId || '') } }, { upsert: true });
    },
    async addReserve({ phoneNumber, until, identityKey, companyId }) {
      await LaunchNumberReserve.updateOne(
        { phoneNumber },
        { $max: { until: new Date(until) }, $addToSet: { identityKeys: identityKey }, $set: { companyId: String(companyId || '') } },
        { upsert: true },
      );
    },
    findReserve: async (phoneNumber) => LaunchNumberReserve.findOne({ phoneNumber }).lean(),
    async reservedAmong(numbers, now) {
      if (!numbers?.length) return new Set();
      const rows = await LaunchNumberReserve.find({ phoneNumber: { $in: numbers }, until: { $gt: new Date(now) } }).select('phoneNumber').lean();
      return new Set(rows.map((r) => r.phoneNumber));
    },
  };
}
