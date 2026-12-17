import mongoose from 'mongoose';
import CompanyPayment from '../models/CompanyPayment.js';
import { buildPayload, isEmailConfigured, sendMail, senderEmail } from './emailService.js';
import { esimMessage } from './travelerEsimSend.js';
import { createEsimAccessClient } from './esimAccess.js';
import { publicEsimView } from './travelerPlus.js';

/**
 * Traveler data sans compte (maquette validée le 17/12/2026) : la page publique ne demande aucune donnée personnelle ;
 * l'e-mail est saisi chez Stripe. Après paiement :
 *  - l'eSIM est commandée comme pour un titulaire (fulfillTravelerData) ;
 *  - l'e-mail de l'acheteur est lu sur la session Stripe et enregistré sur le paiement (meta.buyerEmail) ;
 *  - l'eSIM (lien iPhone, QR code, code) est envoyée à cette adresse, une seule fois, avec le lien du compte HARX
 *    (connexion si un compte existe, sinon création du compte avec cette adresse) ;
 *  - quand un compte à l'adresse VÉRIFIÉE consulte ses eSIM, les achats sans compte de cette adresse lui sont rattachés.
 */
const TAG = '[traveler-guest]';
const norm = (e) => String(e || '').trim().toLowerCase();
const publicBase = (env = process.env) => String(env.NOMAD_PUBLIC_BASE_URL || 'https://harx.ai').trim().replace(/\/+$/, '');

export const signinUrl = (env = process.env) => `${publicBase(env)}/nomad/connexion`;
export const signupUrl = (email, lang = 'fr', env = process.env) => `${publicBase(env)}/nomad/inscription?${new URLSearchParams({ email, lang: String(lang).slice(0, 2) === 'en' ? 'en' : 'fr' }).toString()}`;

/** a***@gmail.com : l'adresse n'est jamais renvoyée en clair par la route publique. */
export function maskEmail(email) {
  const e = norm(email);
  const at = e.indexOf('@');
  if (at < 1) return '';
  return `${e[0]}***${e.slice(at)}`;
}

const users = () => mongoose.connection.db.collection('users');
const defaultDeps = () => ({
  Payment: CompanyPayment,
  findUserByEmail: (email) => users().findOne({ email: norm(email) }, { projection: { _id: 1, isVerified: 1, email: 1 } }),
  findUserById: (id) => (mongoose.Types.ObjectId.isValid(String(id)) ? users().findOne({ _id: new mongoose.Types.ObjectId(String(id)) }, { projection: { email: 1, isVerified: 1 } }) : null),
  // stripeService n'a pas d'export par défaut : la session se lit avec le client Stripe partagé.
  retrieveSession: async (id) => (await import('./stripeService.js')).stripeClient().checkout.sessions.retrieve(String(id)),
  sendMail,
  env: process.env,
  client: null,
});

/** eSIM commandée mais pas encore prête : une lecture chez eSIM Access, mise à jour si le profil est arrivé. */
export async function refreshOrderedEsim(row, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  const esim = row?.meta?.esim;
  if (esim?.status !== 'ordered' || !esim.orderNo) return esim || null;
  try {
    const client = d.client || createEsimAccessClient();
    const rows = await client.query({ orderNo: esim.orderNo });
    const p = (rows || []).find((r) => r.ac || r.iccid);
    if (!p) return esim;
    const full = { ...esim, status: 'ready', iccid: String(p.iccid || ''), esimTranNo: String(p.esimTranNo || ''), ac: String(p.ac || ''), qrCodeUrl: String(p.qrCodeUrl || ''), expiresAt: p.expiredTime || null, at: new Date() };
    await d.Payment.updateOne({ _id: row._id, 'meta.esim.status': 'ordered' }, { $set: { 'meta.esim': full } });
    return full;
  } catch (e) {
    console.warn(`${TAG} paiement ${row._id} : lecture de l'eSIM impossible (${e?.code || e?.message || e})`);
    return esim;
  }
}

/** Envoi de l'eSIM à l'acheteur, une seule fois (réservation atomique), quand elle est prête. */
export async function sendBuyerEsim(paymentId, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  const row = await d.Payment.findOne({ _id: paymentId, 'meta.guest': true, status: 'succeeded' }).select('meta').lean();
  const email = norm(row?.meta?.buyerEmail);
  if (!row || !email || row.meta.buyerMail?.sentAt) return false;
  const esim = (await refreshOrderedEsim(row, d)) || row.meta.esim;
  if (esim?.status !== 'ready' || !esim.ac) return false;
  if (!isEmailConfigured(d.env)) { console.warn(`${TAG} paiement ${row._id} : e-mail non configuré, eSIM non envoyée`); return false; }
  const claimed = await d.Payment.findOneAndUpdate({ _id: row._id, 'meta.buyerMail.sentAt': null, 'meta.buyerMail.claimedAt': null }, { $set: { 'meta.buyerMail.claimedAt': new Date() } });
  if (!claimed) return false;
  const lang = row.meta.lang === 'en' ? 'en' : 'fr';
  try {
    const account = await d.findUserByEmail(email);
    const msg = esimMessage({ name: null, plan: row.meta.dataPlan, esim, lang });
    const tail = lang === 'en'
      ? (account ? `\n\nFind this eSIM in your HARX account: ${signinUrl(d.env)}` : `\n\nCreate your HARX account with this e-mail address to find your eSIMs at any time: ${signupUrl(email, lang, d.env)}`)
      : (account ? `\n\nRetrouvez cette eSIM dans votre compte HARX : ${signinUrl(d.env)}` : `\n\nCréez votre compte HARX avec cette adresse e-mail pour retrouver vos eSIM à tout moment : ${signupUrl(email, lang, d.env)}`);
    const from = senderEmail(d.env);
    await d.sendMail(buildPayload({ senderEmail: from, centerName: 'HARX NOMAD', replyTo: { email: from, name: 'HARX NOMAD' }, to: [email], subject: msg.subject, text: msg.text + tail, harxFooter: false }));
    await d.Payment.updateOne({ _id: row._id }, { $set: { 'meta.buyerMail.sentAt': new Date() } });
    console.log(`${TAG} paiement ${row._id} : eSIM envoyée à l'acheteur`);
    return true;
  } catch (e) {
    await d.Payment.updateOne({ _id: row._id }, { $unset: { 'meta.buyerMail.claimedAt': 1 } }).catch(() => null);
    console.error(`${TAG} paiement ${row._id} : envoi de l'eSIM à l'acheteur en échec (${e?.message || e})`);
    return false;
  }
}

/** E-mail de l'acheteur : celui du paiement, sinon lu sur la session Stripe et enregistré. */
async function buyerEmailOf(payment, d) {
  let email = norm(payment?.meta?.buyerEmail);
  if (!email && payment?.providerRef) {
    const session = await d.retrieveSession(payment.providerRef);
    email = norm(session?.customer_details?.email || session?.customer_email);
    if (email) await d.Payment.updateOne({ _id: payment._id }, { $set: { 'meta.buyerEmail': email } });
  }
  return email;
}

/** Après la commande de l'eSIM d'un achat sans compte : e-mail de l'acheteur lu chez Stripe, puis envoi de l'eSIM (ou nouvel essai plus tard). */
export async function finalizeGuestPayment(payment, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  if (payment?.meta?.guest !== true) return null;
  const email = await buyerEmailOf(payment, d);
  if (!email) { console.warn(`${TAG} paiement ${payment._id} : aucune adresse e-mail sur la session Stripe`); return null; }
  const sent = await sendBuyerEsim(payment._id, d);
  // eSIM pas encore prête : nouveaux essais pendant 10 minutes (la page de l'acheteur relance aussi l'envoi à chaque lecture).
  if (!sent && !deps.noRetry) {
    let tries = 0;
    const again = () => setTimeout(async () => {
      tries += 1;
      if (!(await sendBuyerEsim(payment._id, d).catch(() => false)) && tries < 10) again();
    }, 60_000).unref?.();
    again();
  }
  return email;
}

/** Vue publique d'un achat sans compte, lue avec l'identifiant (secret) de la session de paiement Stripe. */
export async function guestSessionView(row, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  // Adresse absente (lecture Stripe en échec au paiement) : nouvelle lecture ici, puis envoi.
  const email = await buyerEmailOf(row, d).catch((e) => { console.warn(`${TAG} paiement ${row?._id} : e-mail Stripe illisible (${e?.message || e})`); return ''; });
  const esim = (await refreshOrderedEsim(row, d)) || row.meta?.esim;
  if (email && esim?.status === 'ready' && !row.meta?.buyerMail?.sentAt) await sendBuyerEsim(row._id, d).catch(() => false);
  const plan = row.meta?.dataPlan || {};
  const view = publicEsimView(esim, plan) || { status: 'preparing', destination: plan.destination || null, gb: plan.gb, days: plan.days };
  const last = (row.meta?.esimSends || []).at(-1);
  return { emailMasked: maskEmail(email), sentTo: last ? { name: last.name, to: last.channel === 'email' ? maskEmail(last.to) : last.to.replace(/\d(?=\d{2})/g, '•') } : null, hasAccount: email ? Boolean(await d.findUserByEmail(email)) : false, esim: { id: String(row._id), boughtAt: row.createdAt, ...view } };
}

/** Achats sans compte de l'adresse VÉRIFIÉE du compte : rattachés à sa société (une fois), pour les retrouver et les envoyer à un proche. */
export async function claimGuestEsims({ companyId, userId }, deps = {}) {
  const d = { ...defaultDeps(), ...deps };
  if (!companyId || !userId) return 0;
  const user = await d.findUserById(userId);
  if (!user?.email || user.isVerified !== true) return 0;
  const r = await d.Payment.updateMany(
    { 'meta.guest': true, 'meta.buyerEmail': norm(user.email), status: 'succeeded', $or: [{ companyId: null }, { companyId: { $exists: false } }] },
    { $set: { companyId: new mongoose.Types.ObjectId(String(companyId)), 'meta.claimedAt': new Date(), 'meta.claimedBy': String(userId) } },
  );
  return r?.modifiedCount ?? 0;
}
