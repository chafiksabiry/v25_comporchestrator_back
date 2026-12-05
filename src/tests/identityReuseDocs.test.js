// Run: node --test src/tests/identityReuseDocs.test.js
// Constat du fondateur en recette : dossier en revue (NAME_MISMATCH, PROOF_HOLDER_OTHER puis DOCUMENT_REUSED), « Modifier » pour
// corriger son nom -> il fallait renvoyer passeport ET justificatif. Attendu :
//  - dossier en revue : `canReanalyze` vrai, `submit` sans fichier relance l'analyse sur les images conservées ; le dossier en revue
//    est remplacé (plus dans la file de l'équipe, demande Inbox close), un seul dossier ouvert ;
//  - remplacer UN seul document (après refus ou pendant une revue) : l'autre est repris du dossier précédent ;
//  - inchangé : images supprimées dès la validation, durée de conservation, aucune reprise d'un autre type de pièce.
// IA simulée (faux SDK), base en mémoire ; spécimens fictifs uniquement.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const { createIdentityService } = await import('../services/identity/service.js');
const { createMemoryStore } = await import('../services/identity/store.js');
const { getIdentityConfig } = await import('../services/identity/config.js');
const { createClaudeClient } = await import('../salesiq/claudeClient.js');
const { IDENTITY_DOCUMENT_SCHEMA } = await import('../services/identity/schemas.js');
const { DECLARED, fakeJpeg, fakePdf, idExtraction, proofExtraction, TEST_KEY } = await import('./identityFixtures.js');

const A = '64b0000000000000000000a1';
const HOUR = 3600 * 1000;
let clock; let store; let idData; let proofData; let declared; let queue; let svc; let inbox; let sdkCalls;
const cfg = () => ({ ...getIdentityConfig({ IDENTITY_FILES_ENC_KEY: TEST_KEY, ANTHROPIC_API_KEY: '' }), enabled: true });
const sdk = {
  messages: {
    async create(params) {
      sdkCalls += 1;
      const d = params.output_config.format.schema === IDENTITY_DOCUMENT_SCHEMA ? idData : proofData;
      return { id: `msg_${sdkCalls}`, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(d) }], usage: { input_tokens: 4000, output_tokens: 300 } };
    },
  },
};

beforeEach(() => {
  clock = new Date('2026-11-22T10:00:00Z'); store = createMemoryStore({ now: () => clock }); queue = []; sdkCalls = 0;
  idData = idExtraction(); proofData = proofExtraction(); declared = { ...DECLARED };
  inbox = { opened: [], decided: [] };
  svc = createIdentityService({
    store, config: cfg, now: () => clock, sharp: null, logger: { log() {}, warn() {}, error() {} },
    claudeClient: createClaudeClient({ cfg: { ...cfg(), anthropicApiKey: 'unused' }, client: sdk }),
    loadDeclaration: async () => ({ ...declared }), schedule: (fn) => queue.push(fn),
    inbox: { opened: async (v) => { inbox.opened.push(String(v._id)); }, decided: async (v, outcome) => { inbox.decided.push([String(v._id), outcome]); return true; } },
    notify: async () => {}, journey: () => {},
  });
});

const runQueue = async () => { while (queue.length) await queue.shift()(); await new Promise((r) => setImmediate(r)); };
const up = (kind, docType = 'passport') => svc.upload(A, 'u1', { kind, docType, buffer: kind === 'address_proof' ? fakePdf() : fakeJpeg() });
async function sendAll(docType = 'passport') {
  if (docType === 'passport') await up('passport');
  else { await up('id_front', docType); await up('id_back', docType); }
  await up('address_proof', docType);
  const r = await svc.submit({}, A, 'u1');
  await runQueue();
  return r;
}
const open = () => [...store._verifications.values()].filter((v) => v.companyId === A && v.status !== 'superseded');
const filesOf = (vid) => [...store._files.values()].filter((f) => f.verificationId === String(vid));

/** Dossier en revue « nom différent » (constat du fondateur) : déclaration « Paul Martin », pièce « ERIKSSON Anna ». */
async function inReviewNameMismatch() {
  declared = { ...DECLARED, fullName: 'Paul Martin' };
  await sendAll();
  const s = await svc.status(A);
  assert.equal(s.status, 'review');
  assert.ok(s.reasons.includes('NAME_MISMATCH'));
  return s;
}

test('revue « nom différent » : canReanalyze vrai, nom corrigé -> nouvelle analyse sans renvoyer les documents', async () => {
  const before = await inReviewNameMismatch();
  assert.equal(before.canReanalyze, true, 'images conservées pour la revue : réutilisables');
  const reviewId = before.verificationId;
  const keptIds = filesOf(reviewId).map((f) => f._id).sort();
  assert.equal(keptIds.length, 2);

  declared = { ...DECLARED };
  const r = await svc.submit({}, A, 'u1');
  assert.equal(r.status, 'processing');
  // Mêmes fichiers (mêmes identifiants, donc même chiffrement), déplacés vers le nouveau dossier, rien de copié en double.
  assert.deepEqual(filesOf(r.verificationId).map((f) => f._id).sort(), keptIds);
  assert.equal(filesOf(reviewId).length, 0);
  // Le dossier en revue est remplacé : un seul dossier ouvert, plus rien dans la file de l'équipe, demande Inbox close.
  assert.equal(store._verifications.get(reviewId).status, 'superseded');
  assert.deepEqual(open().map((v) => String(v._id)), [r.verificationId]);
  assert.equal((await svc.adminList('review')).length, 0);
  await runQueue();
  assert.ok(inbox.decided.some(([id]) => id === reviewId), 'demande Inbox du dossier remplacé close');
  assert.equal(store._verifications.get(r.verificationId).reusedFrom, reviewId);

  const after = await svc.status(A);
  assert.equal(after.status, 'approved');
  // Inchangé : validé -> images supprimées tout de suite.
  assert.equal(store._files.size, 0);
  assert.equal(after.canReanalyze, false);
});

test('revue : la durée de conservation des images n’est pas prolongée par la reprise', async () => {
  await inReviewNameMismatch();
  const expiries = [...store._files.values()].map((f) => f.expiresAt.getTime());
  clock = new Date(clock.getTime() + 2 * HOUR);
  declared = { ...DECLARED, nationality: 'FR' }; // refus (pays) : dossier de nouveau corrigeable
  const r = await svc.submit({}, A, 'u1');
  assert.deepEqual(filesOf(r.verificationId).map((f) => f.expiresAt.getTime()), expiries, 'échéance d’origine (envoi + 30 jours au plus) gardée');
});

test('revue demandée par l’abonné (après un refus) : reprise possible, la revue est close', async () => {
  proofData = proofExtraction({ issue_date: '2026-05-12' });
  await sendAll();
  await svc.requestReview(A);
  const s = await svc.status(A);
  assert.equal(s.status, 'review');
  assert.equal(s.canReanalyze, true);
  const r = await svc.submit({}, A, 'u1');
  assert.equal(r.status, 'processing');
  assert.equal(store._verifications.get(s.verificationId).status, 'superseded');
});

test('revue : un seul document remplacé (le justificatif) -> le passeport est repris du dossier en revue', async () => {
  const before = await inReviewNameMismatch();
  const passportId = filesOf(before.verificationId).find((f) => f.kind === 'passport')._id;
  const oldProofId = filesOf(before.verificationId).find((f) => f.kind === 'address_proof')._id;
  declared = { ...DECLARED };
  const proof = await up('address_proof');
  // Brouillon : le passeport conservé est annoncé comme repris.
  const st = await svc.status(A);
  assert.deepEqual(st.draft.files.map((f) => f.kind), ['address_proof']);
  assert.deepEqual(st.draft.keptKinds, ['passport']);
  const r = await svc.submit({}, A, 'u1');
  assert.equal(r.status, 'processing');
  const files = filesOf(r.verificationId);
  assert.deepEqual(files.map((f) => f.kind).sort(), ['address_proof', 'passport']);
  assert.equal(files.find((f) => f.kind === 'passport')._id, passportId, 'passeport repris');
  assert.equal(files.find((f) => f.kind === 'address_proof')._id, proof.fileId, 'seul le justificatif change');
  assert.ok(!files.some((f) => f._id === oldProofId));
  assert.equal(store._verifications.get(before.verificationId).status, 'superseded');
  assert.equal(open().length, 1);
  assert.equal((await svc.adminList('review')).length, 0);
  await runQueue();
  assert.equal((await svc.status(A)).status, 'approved');
  assert.equal(store._files.size, 0, 'validé : toutes les images supprimées, ancien justificatif compris');
});

test('refus : un seul document remplacé (le justificatif) -> le passeport est repris du dossier refusé', async () => {
  proofData = proofExtraction({ issue_date: '2026-05-12' });
  await sendAll();
  const before = await svc.status(A);
  assert.equal(before.status, 'rejected');
  const passportId = filesOf(before.verificationId).find((f) => f.kind === 'passport')._id;
  proofData = proofExtraction();
  await up('address_proof');
  const r = await svc.submit({}, A, 'u1');
  assert.equal(r.status, 'processing');
  assert.equal(filesOf(r.verificationId).find((f) => f.kind === 'passport')?._id, passportId);
  await runQueue();
  assert.equal((await svc.status(A)).status, 'approved');
});

test('autre type de pièce que le dossier précédent : rien n’est repris (FILES_MISSING)', async () => {
  await inReviewNameMismatch();
  declared = { ...DECLARED };
  await up('id_front', 'id_card');
  await assert.rejects(svc.submit({}, A, 'u1'), (e) => e.code === 'FILES_MISSING' && e.extra.missing.join(',') === 'id_back,address_proof');
  assert.equal(open().find((v) => v.status === 'review') ? 1 : 0, 1, 'dossier en revue intact');
});

test('déclaration incomplète : le dossier en revue garde ses images (rien n’est déplacé avant les contrôles)', async () => {
  const before = await inReviewNameMismatch();
  declared = { ...DECLARED, nationality: '' };
  await assert.rejects(svc.submit({}, A, 'u1'), (e) => e.code === 'DECLARATION_INCOMPLETE');
  assert.equal(filesOf(before.verificationId).length, 2);
  assert.equal(store._verifications.get(before.verificationId).status, 'review');
  assert.equal((await svc.status(A)).canReanalyze, true);
});

test('images expirées (revue au-delà de la conservation) : canReanalyze faux, nouvel envoi exigé', async () => {
  await inReviewNameMismatch();
  clock = new Date(clock.getTime() + 31 * 24 * HOUR);
  assert.equal((await svc.status(A)).canReanalyze, false);
  await assert.rejects(svc.submit({}, A, 'u1'), (e) => e.code === 'FILES_MISSING');
});
