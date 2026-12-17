import test from 'node:test';
import assert from 'node:assert/strict';
import { profileFromCompany } from '../services/aiCompanyProfile.js';

test("profil de l'entreprise : reprend la fiche société, dans la langue de l'appel", () => {
  const p = profileFromCompany({
    industry: 'Courtier en Assurance', industry_i18n: { en: 'Insurance broker' },
    overview: 'Courtier immatriculé ORIAS.', mission: 'Des solutions simples.',
    differentiators: [{ title: 'Conseil', description: 'un conseiller dédié' }, 'Réponse sous 24 h'],
    contact: { website: 'https://exemple.fr' },
  }, 'fr');
  assert.deepEqual(p, {
    industry: 'Courtier en Assurance', overview: 'Courtier immatriculé ORIAS.', mission: 'Des solutions simples.',
    differentiators: ['Conseil : un conseiller dédié', 'Réponse sous 24 h'], website: 'https://exemple.fr',
  });
  assert.equal(profileFromCompany({ industry: 'Courtier', industry_i18n: { en: 'Insurance broker' } }, 'en').industry, 'Insurance broker');
});

test("profil de l'entreprise : rien d'inventé, fiche vide ou absente → pas de profil", () => {
  assert.equal(profileFromCompany(null), null);
  assert.equal(profileFromCompany({ name: 'X' }), null);
});
