import CompanyPayment from '../models/CompanyPayment.js';
import MinutesCompany from '../models/MinutesCompany.js';
import TokensCompany from '../models/TokensCompany.js';
import PhoneNumberPayment from '../models/PhoneNumberPayment.js';
import WalletCompany from '../models/WalletCompany.js';
import WalletCompanyEntry from '../models/WalletCompanyEntry.js';
import { notifyCompany } from './companyNotificationService.js';
import { creditBundle } from './bundlePurchase.js';
import { stripeSessionMismatch } from './paymentVerification.js';
import { formatAmountLabel } from './purchaseCurrency.js';
import { creditCentsOf } from './nomadCredit.js';

export async function fulfillWalletDeposit(payment) {
  const euros = Number((payment.amount / 100).toFixed(2));

  let wallet = await WalletCompany.findOne({ companyId: payment.companyId });
  if (!wallet) {
    wallet = new WalletCompany({ companyId: payment.companyId, balance: 0 });
  }
  wallet.balance = Number((wallet.balance + euros).toFixed(2));
  await wallet.save();

  try {
    await WalletCompanyEntry.create({
      companyId: payment.companyId,
      type: 'deposit',
      direction: 'credit',
      amount: euros,
      balanceAfter: wallet.balance,
      status: 'completed',
      description: `Dépôt de ${euros.toFixed(2)} € via ${payment.provider}`,
      meta: {
        method: payment.provider,
        providerRef: payment.providerRef || null,
        paymentId: payment._id
      }
    });
  } catch (logErr) {
    console.warn('WalletCompanyEntry log failed (PayPal deposit):', logErr.message);
  }

  await notifyCompany({
    companyId: payment.companyId,
    key: `payment-${payment._id}`,
    kind: 'wallet',
    title: 'Dépôt crédité',
    message: `${euros.toFixed(2)} € ont été ajoutés à votre portefeuille. Nouveau solde : ${Number(wallet.balance).toFixed(2)} €.`,
    actionPath: '/dashboard/wallet',
  });

  return { balance: wallet.balance, credited: euros };
}

export async function fulfillMinutesPurchase(payment) {
  const minutes = Number(payment.quantity || 0);
  if (minutes <= 0) {
    throw new Error('Invalid minutes quantity on payment');
  }

  let wallet = await MinutesCompany.findOne({ companyId: payment.companyId });
  if (!wallet) {
    wallet = new MinutesCompany({ companyId: payment.companyId, minutes: 0 });
  }
  wallet.minutes = Number((wallet.minutes + minutes).toFixed(4));
  wallet.purchasedMinutes = Number(((wallet.purchasedMinutes || 0) + minutes).toFixed(4));
  await wallet.save();

  await notifyCompany({
    companyId: payment.companyId,
    key: `payment-${payment._id}`,
    kind: 'minutes',
    ...(payment.meta?.creditCents
      // Crédit d'appels NOMAD (10/12/2026) : montants en argent (0,11 la minute), jamais de minutes affichées.
      ? { title: 'Crédit d’appels ajouté', message: `${formatAmountLabel(Number(payment.meta.creditCents), payment.currency)} ajoutés à votre crédit d’appels. Total : ${formatAmountLabel(creditCentsOf(wallet.minutes, Number(payment.meta.minuteRateCents) || undefined), payment.currency)}.` }
      : { title: 'Minutes ajoutées', message: `${minutes.toLocaleString('fr-FR')} minutes d'appel ont été ajoutées. Total : ${wallet.minutes.toLocaleString('fr-FR')} min.` }),
    actionPath: '/dashboard/minutes',
  });

  return {
    minutes: wallet.minutes,
    purchasedMinutes: wallet.purchasedMinutes,
    credited: minutes
  };
}

export async function fulfillTokensPurchase(payment) {
  const tokens = Math.round(Number(payment.quantity || 0));
  if (tokens <= 0) {
    throw new Error('Invalid tokens quantity on payment');
  }

  let wallet = await TokensCompany.findOne({ companyId: payment.companyId });
  if (!wallet) {
    wallet = new TokensCompany({ companyId: payment.companyId, tokens: 0 });
  }
  wallet.tokens = (wallet.tokens || 0) + tokens;
  wallet.purchasedTokens = (wallet.purchasedTokens || 0) + tokens;
  wallet.lastPurchasedAt = new Date();
  await wallet.save();

  await notifyCompany({
    companyId: payment.companyId,
    key: `payment-${payment._id}`,
    kind: 'tokens',
    title: 'Tokens AI ajoutés',
    message: `${tokens.toLocaleString('fr-FR')} tokens AI ont été ajoutés. Solde : ${wallet.tokens.toLocaleString('fr-FR')}.`,
    actionPath: '/dashboard/tokens',
  });

  return {
    tokens: wallet.tokens,
    purchasedTokens: wallet.purchasedTokens,
    lastPurchasedAt: wallet.lastPurchasedAt,
    credited: tokens
  };
}

/** Pack de SMS (28/11/2026) : crédite le solde de SMS (séparé des minutes) ; appelé une seule fois par fulfillCompanyPaymentOnce. */
export async function fulfillSmsPurchase(payment) {
  const sms = Math.round(Number(payment.quantity || 0));
  if (sms <= 0) throw new Error('Invalid SMS quantity on payment');
  const { creditSms } = await import('./smsService.js');
  const wallet = await creditSms(payment.companyId, sms, { purchased: true });
  await notifyCompany({
    companyId: payment.companyId,
    key: `payment-${payment._id}`,
    kind: 'sms',
    title: 'SMS ajoutés',
    message: `${sms.toLocaleString('fr-FR')} SMS ont été ajoutés. Solde : ${Number(wallet?.sms || 0).toLocaleString('fr-FR')} SMS.`,
    actionPath: '/app/sms',
  });
  return { sms: wallet?.sms ?? null, purchasedSms: wallet?.purchasedSms ?? null, credited: sms };
}

/** Pack minutes + jetons : crédite chaque solde une seule fois (voir bundlePurchase.js). */
export async function fulfillBundlePurchase(payment) {
  const flag = (name) => `meta.${name}`;
  const result = await creditBundle(payment, {
    claim: async (name) => (await CompanyPayment.updateOne({ _id: payment._id, [flag(name)]: { $ne: true } }, { $set: { [flag(name)]: true } })).modifiedCount === 1,
    release: (name) => CompanyPayment.updateOne({ _id: payment._id }, { $set: { [flag(name)]: false } }),
    creditMinutes: fulfillMinutesPurchase,
    creditTokens: fulfillTokensPurchase,
  });
  return { ...result, ...(await bundleBalances(payment.companyId)) };
}

export async function bundleBalances(companyId) {
  const [mins, toks] = await Promise.all([MinutesCompany.findOne({ companyId }), TokensCompany.findOne({ companyId })]);
  return { balances: { minutes: mins?.minutes ?? 0, tokens: toks?.tokens ?? 0 } };
}

/** Durée pendant laquelle un crédit réservé par un traitement reste son bien ; au-delà (processus mort), un autre peut reprendre. */
export const FULFILL_LEASE_MS = 2 * 60 * 1000;

/**
 * Crédite un paiement UNE SEULE FOIS, même si plusieurs traitements arrivent en même temps (retour de paiement + fenêtre d'ouverture +
 * webhook Stripe) : le crédit est réservé par une écriture conditionnelle atomique (`fulfilledAt` absent ET aucun bail récent) avant
 * d'être appliqué ; le bail est rendu si le crédit échoue (reprise possible), `fulfilledAt` est posé à la fin.
 * @returns {Promise<{fulfilled: boolean, skipped?: boolean, reason?: string, result?: object}>}
 */
export async function fulfillCompanyPaymentOnce(payment) {
  const now = Date.now();
  const claimed = await CompanyPayment.findOneAndUpdate(
    { _id: payment._id, fulfilledAt: null, $or: [{ fulfillClaimedAt: null }, { fulfillClaimedAt: { $lt: new Date(now - FULFILL_LEASE_MS) } }] },
    { $set: { fulfillClaimedAt: new Date(now) } },
    { new: true }
  );
  if (!claimed) return { fulfilled: false, skipped: true, reason: 'already fulfilled or being fulfilled' };
  try {
    let result;
    if (payment.purpose === 'wallet_deposit') result = await fulfillWalletDeposit(payment);
    else if (payment.purpose === 'minutes_purchase') result = await fulfillMinutesPurchase(payment);
    else if (payment.purpose === 'tokens_purchase') result = await fulfillTokensPurchase(payment);
    else if (payment.purpose === 'bundle_purchase') result = await fulfillBundlePurchase(payment);
    else if (payment.purpose === 'sms_purchase') result = await fulfillSmsPurchase(payment);
    // NOMAD Traveler (paiement unique) : abonnement local de 21 jours, 30 minutes incluses, achat du numéro choisi.
    else if (payment.purpose === 'traveler_purchase') result = await (await import('./nomadTraveler.js')).fulfillTravelerPurchase(payment);
    // NOMAD Traveler data seule (16/12/2026) : commande de l'eSIM du pack payé (montant contrôlé), sans numéro.
    else if (payment.purpose === 'traveler_data') {
      result = await (await import('./travelerPlus.js')).fulfillTravelerData(payment);
      // Achat sans compte : e-mail de l'acheteur lu chez Stripe, eSIM envoyée à cette adresse (jamais bloquant pour le paiement).
      if (payment.meta?.guest === true) await (await import('./travelerGuest.js')).finalizeGuestPayment(payment).catch((e) => console.error('[traveler-guest]', e?.message || e));
    }
    else {
      await CompanyPayment.updateOne({ _id: payment._id }, { $unset: { fulfillClaimedAt: 1 } });
      return { fulfilled: false, skipped: true, reason: `unknown purpose ${payment.purpose}` };
    }
    await CompanyPayment.updateOne({ _id: payment._id }, { $set: { fulfilledAt: new Date() }, $unset: { fulfillClaimedAt: 1 } });
    return { fulfilled: true, result };
  } catch (error) {
    await CompanyPayment.updateOne({ _id: payment._id }, { $unset: { fulfillClaimedAt: 1 } }).catch(() => null);
    throw error;
  }
}

/**
 * Fulfill a one-shot Stripe Checkout Session (mode='payment') from a webhook.
 * Dispatches by `session.metadata.purpose`:
 *   - 'phone_line'                 → PhoneNumberPayment (status only; provisioning runs later)
 *   - 'wallet_deposit'             → CompanyPayment + fulfillWalletDeposit
 *   - 'minutes_purchase'           → CompanyPayment + fulfillMinutesPurchase
 *   - 'tokens_purchase'            → CompanyPayment + fulfillTokensPurchase
 *   - 'bundle_purchase'            → CompanyPayment + fulfillBundlePurchase
 *   - anything else                → CompanyPayment fallback (purpose read from the row)
 * All branches are idempotent.
 */
export async function fulfillStripeCheckoutSessionPayment(session) {
  if (!session || session.mode !== 'payment') {
    return { skipped: true, reason: `not a payment-mode session (mode=${session?.mode})` };
  }
  if (session.payment_status !== 'paid' && session.status !== 'complete') {
    return { skipped: true, reason: `session not paid yet (status=${session.payment_status || session.status})` };
  }

  const purpose = session.metadata?.purpose;
  if (purpose === 'phone_line') {
    return fulfillStripePhoneLineSession(session);
  }
  return fulfillStripeCompanyPaymentSession(session);
}

/**
 * Fulfill a one-shot Stripe Checkout Session for a wallet deposit / minutes pack.
 * Stored in the `CompanyPayment` model.
 */
async function fulfillStripeCompanyPaymentSession(session) {
  const paymentIdMeta = session.metadata?.paymentId || session.client_reference_id;
  let payment = null;
  if (session.id) {
    payment = await CompanyPayment.findOne({ providerRef: session.id });
  }
  if (!payment && paymentIdMeta) {
    try {
      payment = await CompanyPayment.findById(paymentIdMeta);
    } catch {
      payment = null;
    }
  }
  if (!payment) {
    console.warn(`[payments] No CompanyPayment found for Stripe session ${session.id}`);
    return { skipped: true, reason: 'payment record not found' };
  }
  if (payment.fulfilledAt) {
    return { skipped: true, reason: 'already fulfilled', paymentId: String(payment._id) };
  }
  // Mêmes contrôles que POST /payments/checkout/confirm (29/11/2026) : session de CE paiement, payment_status « paid »
  // (« complete » ne suffit pas), même montant et même devise. Sinon rien n'est crédité et le paiement reste tel quel.
  const mismatch = stripeSessionMismatch(session, payment);
  if (mismatch) {
    console.warn(`[payments] webhook Stripe refusé pour le paiement ${payment._id} (session ${session.id}) : ${mismatch}`);
    return { skipped: true, reason: mismatch, paymentId: String(payment._id) };
  }

  if (payment.status !== 'succeeded') {
    payment.status = 'succeeded';
  }
  payment.providerRef = session.id || payment.providerRef;
  await payment.save();

  const outcome = await fulfillCompanyPaymentOnce(payment);
  if (!outcome.fulfilled) {
    if (/unknown purpose/.test(outcome.reason || '')) console.warn(`[payments] Unknown CompanyPayment purpose '${payment.purpose}' for payment ${payment._id}`);
    return { skipped: true, reason: outcome.reason, paymentId: String(payment._id) };
  }

  console.log(
    `✅ One-time Stripe payment fulfilled: payment=${payment._id} purpose=${payment.purpose} session=${session.id}`
  );
  return { fulfilled: true, paymentId: String(payment._id), purpose: payment.purpose, result: outcome.result };
}

/**
 * Fulfill a one-shot Stripe Checkout Session for a phone-line setup fee.
 * Stored in the `PhoneNumberPayment` model. Marks the payment as succeeded;
 * the actual line provisioning is performed later by `purchaseTwilioNumber`,
 * which checks that a succeeded PhoneNumberPayment exists.
 */
export async function fulfillStripePhoneLineSession(session) {
  const paymentIdMeta = session.metadata?.paymentId || session.client_reference_id;
  let payment = null;
  if (session.id) {
    payment = await PhoneNumberPayment.findOne({ providerRef: session.id });
  }
  if (!payment && paymentIdMeta) {
    try {
      payment = await PhoneNumberPayment.findById(paymentIdMeta);
    } catch {
      payment = null;
    }
  }
  if (!payment) {
    console.warn(`[payments] No PhoneNumberPayment found for Stripe session ${session.id}`);
    return { skipped: true, reason: 'phone-line payment record not found' };
  }
  if (payment.status === 'succeeded') {
    return { skipped: true, reason: 'already succeeded', paymentId: String(payment._id) };
  }
  if (payment.status === 'refunded' || payment.status === 'failed') {
    return { skipped: true, reason: `payment is ${payment.status}`, paymentId: String(payment._id) };
  }
  if (payment.status === 'authorized' && session.payment_status !== 'paid') {
    return { skipped: true, reason: 'already authorized', paymentId: String(payment._id) };
  }

  // Phone lines use manual capture: checkout completion only authorizes the
  // card. The charge is captured after the number order succeeds.
  payment.status = session.payment_status === 'paid' ? 'succeeded' : 'authorized';
  payment.providerRef = session.id || payment.providerRef;
  await payment.save();

  console.log(
    payment.status === 'succeeded'
      ? `✅ Phone-line Stripe payment fulfilled: payment=${payment._id} phone=${payment.phoneNumber} session=${session.id}`
      : `✅ Phone-line Stripe payment authorized (not captured yet): payment=${payment._id} phone=${payment.phoneNumber} session=${session.id}`
  );
  return { fulfilled: payment.status === 'succeeded', authorized: payment.status === 'authorized', paymentId: String(payment._id), purpose: 'phone_line' };
}
