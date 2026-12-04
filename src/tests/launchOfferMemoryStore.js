import { CHANNEL_CODES, LAUNCH_POOLS, REMINDER_BEFORE_MS } from '../services/launchOffer/config.js';
import { savedKeys } from '../services/launchOffer/store.js';

/**
 * Double en mémoire du store « 1 mois offert » (même contrat que services/launchOffer/store.js). Chaque méthode conditionnelle
 * vérifie puis écrit SANS await intermédiaire : elle est atomique comme un findOneAndUpdate MongoDB.
 */
const tick = () => new Promise((r) => setImmediate(r));
const match = (doc, filter) => Object.entries(filter).every(([k, v]) => (v === null ? doc[k] == null : String(doc[k]) === String(v)));

export function createMemoryStore() {
  let seq = 0;
  const codes = new Map();
  const pools = new Map();
  const redemptions = new Map();
  const credits = new Map();
  const saved = new Map();
  const reserves = new Map();
  const nextId = () => `id${String(++seq).padStart(6, '0')}`;
  const copy = (d) => (d ? JSON.parse(JSON.stringify(d)) : null);
  const s = {
    codes, pools, redemptions, credits, reserves,
    async ensureSeed() {
      for (const [id, p] of Object.entries(LAUNCH_POOLS)) if (!pools.has(id)) pools.set(id, { pool: id, cap: p.cap, used: 0 });
      for (const [code, c] of Object.entries(CHANNEL_CODES)) if (!codes.has(code)) codes.set(code, { code, kind: 'channel', country: c.country, channel: c.channel, pool: c.pool, used: 0, active: true, creditsGranted: 0 });
    },
    async findCode(code) { await tick(); return copy(codes.get(code)); },
    async listCodes() { return [...codes.values()].map(copy); },
    async insertCode(doc) {
      await tick();
      if (codes.has(doc.code)) return false;
      if (doc.kind === 'referral' && [...codes.values()].some((c) => c.kind === 'referral' && c.referrerCompanyId === doc.referrerCompanyId)) return false;
      codes.set(doc.code, { ...doc }); return true;
    },
    async findReferralCodeOfCompany(companyId) { return copy([...codes.values()].find((c) => c.kind === 'referral' && c.referrerCompanyId === String(companyId))); },
    async updateCode(code, set) { Object.assign(codes.get(code), set); },
    async takeCodeSlot(code, cap = null) { await tick(); const c = codes.get(code); if (!c || c.active === false || (cap != null && c.used >= cap)) return false; c.used += 1; return true; },
    async releaseCodeSlot(code) { const c = codes.get(code); if (c && c.used > 0) c.used -= 1; },
    async takeCreditSlot(code, max) { await tick(); const c = codes.get(code); if (!c || (c.creditsGranted || 0) >= max) return false; c.creditsGranted = (c.creditsGranted || 0) + 1; return true; },
    async releaseCreditSlot(code) { const c = codes.get(code); if (c && c.creditsGranted > 0) c.creditsGranted -= 1; },
    async takePool(pool) { await tick(); const p = pools.get(pool); if (!p || (p.cap != null && p.used >= p.cap)) return false; p.used += 1; return true; },
    async setPoolCap(pool, cap) {
      await tick();
      const p = pools.get(pool);
      if (!p) return { ok: false, reason: 'not_found', used: 0 };
      if (cap != null && p.used > cap) return { ok: false, reason: 'below_used', used: p.used };
      const previous = p.cap ?? null; p.cap = cap; return { ok: true, previous, used: p.used };
    },
    async releasePool(pool) { const p = pools.get(pool); if (p && p.used > 0) p.used -= 1; },
    async listPools() { return [...pools.values()].map(copy); },
    async insertRedemption(doc) {
      await tick();
      if ([...redemptions.values()].some((r) => r.identityKey === doc.identityKey || r.companyId === doc.companyId)) return { ok: false };
      const id = nextId();
      redemptions.set(id, { flags: [], cardAddedAt: null, reminderSentAt: null, welcomeSentAt: null, firstPaidAt: null, cardFingerprint: null, ...doc, id, createdAt: new Date().toISOString() });
      return { ok: true, id };
    },
    async deleteRedemption(id) { redemptions.delete(id); },
    async updateRedemption(id, set, cond = {}) { await tick(); const r = redemptions.get(id); if (!r || !match(r, cond)) return false; Object.assign(r, copy(set)); return true; },
    async addRedemptionFlags(id, flags) { const r = redemptions.get(id); if (r) r.flags = [...new Set([...(r.flags || []), ...flags])]; },
    async findRedemptionById(id) { return copy(redemptions.get(id)); },
    async findRedemption(filter) { return copy([...redemptions.values()].reverse().find((r) => match(r, filter))); },
    async listRedemptions(filter = {}) { return [...redemptions.values()].filter((r) => match(r, filter)).map(copy); },
    async dueReminders(now) {
      return [...redemptions.values()].filter((r) => r.status === 'trialing' && !r.cardAddedAt && !r.reminderSentAt && new Date(r.trialEndsAt).getTime() <= now + REMINDER_BEFORE_MS && new Date(r.trialEndsAt).getTime() > now).map(copy);
    },
    async claimReminder(id, now) { const r = redemptions.get(id); if (!r || r.reminderSentAt) return false; r.reminderSentAt = new Date(now).toISOString(); return true; },
    async claimWelcome(id, now) { const r = redemptions.get(id); if (!r || r.welcomeSentAt) return false; r.welcomeSentAt = new Date(now).toISOString(); return true; },
    async insertCredit(doc) {
      await tick();
      if ([...credits.values()].some((c) => c.redemptionId === doc.redemptionId)) return { ok: false };
      const id = nextId(); credits.set(id, { counted: false, ...doc, id }); return { ok: true, id };
    },
    async findCredit(filter) { return copy([...credits.values()].find((c) => match(c, filter))); },
    async updateCredit(id, set, cond = {}) { await tick(); const c = credits.get(id); if (!c || !match(c, cond)) return false; Object.assign(c, copy(set)); return true; },
    async listCredits(filter = {}) { return [...credits.values()].filter((c) => match(c, filter)).map(copy); },
    async deleteCredit(id) { credits.delete(id); },
    async getSavedCode(companyId, userId = null) {
      for (const k of savedKeys(companyId, userId)) if (saved.get(k)) return saved.get(k);
      return null;
    },
    async setSavedCode(companyId, userId, code) {
      const keys = savedKeys(companyId, userId);
      if (!code) { keys.forEach((k) => saved.delete(k)); return; }
      if (!keys.length) return;
      saved.set(keys[0], code);
      keys.slice(1).forEach((k) => saved.delete(k));
    },
    async addReserve({ phoneNumber, until, identityKey, companyId }) {
      const r = reserves.get(phoneNumber) || { phoneNumber, until: new Date(0), identityKeys: [], companyId };
      r.until = new Date(Math.max(new Date(r.until).getTime(), new Date(until).getTime()));
      if (!r.identityKeys.includes(identityKey)) r.identityKeys.push(identityKey);
      reserves.set(phoneNumber, r);
    },
    async findReserve(phoneNumber) { return reserves.get(phoneNumber) || null; },
    async removeReserves({ phoneNumber, companyId, identityKey }) {
      let n = 0;
      for (const [k, r] of [...reserves.entries()]) {
        if ((phoneNumber && k === phoneNumber) || (companyId && identityKey && r.companyId === String(companyId) && r.identityKeys.includes(identityKey))) { reserves.delete(k); n += 1; }
      }
      return n;
    },
    async reservedAmong(numbers, now) { return new Set(numbers.filter((n) => reserves.has(n) && new Date(reserves.get(n).until).getTime() > now)); },
  };
  return s;
}
