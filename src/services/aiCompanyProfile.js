import mongoose from 'mongoose';

/**
 * Profil de l'entreprise donné à l'agent IA (17/12/2026) : sans lui, l'agent ne sait même pas ce que fait l'entreprise
 * et ne peut pas tenir une conversation de base. Lu dans la fiche société (assistant de création de société), jamais
 * inventé : un champ vide reste absent.
 */
const clip = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);

function localized(doc, key, lang) {
  if (!doc) return '';
  const i18n = doc[`${key}_i18n`];
  const tr = i18n && typeof i18n === 'object' ? i18n : {};
  return tr[lang] || doc[key] || tr.fr || tr.en || '';
}

function textList(v) {
  if (!Array.isArray(v)) return typeof v === 'string' ? [v] : [];
  return v.map((x) => (typeof x === 'string' ? x : x && (x.title || x.name || x.text || x.description) ? [x.title || x.name, x.description || x.text].filter(Boolean).join(' : ') : ''))
    .filter(Boolean);
}

/** @returns {{ industry?: string, overview?: string, mission?: string, differentiators?: string[], website?: string } | null} */
export function profileFromCompany(doc, lang = 'fr') {
  if (!doc) return null;
  const industry = clip(localized(doc, 'industry', lang), 120);
  const overview = clip(localized(doc, 'overview', lang) || localized(doc, 'companyIntro', lang), 1200);
  const mission = clip(localized(doc, 'mission', lang), 600);
  const differentiators = textList(doc.differentiators).map((d) => clip(d, 200)).slice(0, 6);
  const website = clip(doc.contact && (doc.contact.website || doc.contact.site), 200);
  const out = {};
  if (industry) out.industry = industry;
  if (overview) out.overview = overview;
  if (mission) out.mission = mission;
  if (differentiators.length) out.differentiators = differentiators;
  if (website) out.website = website;
  return Object.keys(out).length ? out : null;
}

/** Un appel en direct ne peut pas attendre : au-delà de `timeoutMs`, l'agent démarre sans profil (base non joignable). */
export async function loadCompanyProfile(companyId, lang = 'fr', { timeoutMs = 1500 } = {}) {
  if (mongoose.connection.readyState !== 1) return null;
  let timer;
  try {
    const read = mongoose.connection.collection('companies').findOne(
      { _id: new mongoose.Types.ObjectId(String(companyId)) },
      { projection: { industry: 1, industry_i18n: 1, overview: 1, overview_i18n: 1, companyIntro_i18n: 1, mission: 1, mission_i18n: 1, differentiators: 1, contact: 1 }, maxTimeMS: timeoutMs },
    );
    const doc = await Promise.race([read, new Promise((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); })]);
    return profileFromCompany(doc, lang);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
