import mongoose from 'mongoose';
import EscrowWallet from '../models/EscrowWallet.js';
import EscrowTransaction from '../models/EscrowTransaction.js';
import AgentWallet from '../models/AgentWallet.js';
import AgentWithdrawal from '../models/AgentWithdrawal.js';
import AgentWithdrawalOtp from '../models/AgentWithdrawalOtp.js';
import twilio from 'twilio';
import { config } from '../config/env.js';
import HarxWallet from '../models/HarxWallet.js';
import HarxCommission from '../models/HarxCommission.js';
import MinutesCompany from '../models/MinutesCompany.js';
import WalletCompany from '../models/WalletCompany.js';
import WalletCompanyEntry from '../models/WalletCompanyEntry.js';
import RepTransaction from '../models/RepTransaction.js';
import CompanyAiDelegation from '../models/CompanyAiDelegation.js';
import { broadcastUpdate } from '../websocket/escrowUpdates.js';
import { notifyCompany, notifyLowResource } from '../services/companyNotificationService.js';
import {
  RETRACTION_DAYS,
  computeRetractionEndsAt,
  resolveRetractionDays,
  isRepShareWithdrawable,
  isRepShareInRetraction,
} from '../utils/retraction.js';
import { clearExpiredRetractions, reverseSaleCommission } from '../services/retractionService.js';
import { planCreditCharging } from '../services/creditCoefficient.js';
import { guardCompanyAccess } from '../middleware/companyGuard.js';
import { guardAgentSelf } from '../middleware/agentGuard.js';
import { debitMinutesClamped, releaseForChargedKeys } from '../services/minutesGrace.js';
import { creditTierOfCompany, includedCoversCall } from '../services/nomadCredit.js';

const OWNER_ONLY = { ownerOnly: true };
const OWN_COMPANY_OWNER = { ownerOnly: true, ownCompany: true };

/** Identifiant fini et strictement positif, sinon null (un montant « abc » ou négatif ne passe plus). */
function positiveAmount(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// 70/30 split enforced server-side. Single source of truth.
const REP_SHARE = 0.7;
const HARX_SHARE = 0.3;
/** VAL-03/VAL-04/VAL-05: minimum AI-agreement rate to enable or keep AI-delegated validation. */
const AI_DELEGATION_THRESHOLD = 85;

/** First finite number among candidates (supports `{ amount: n }` and numeric strings). Explicit 0 is kept. */
function firstFiniteNumber(...candidates) {
  for (const c of candidates) {
    if (typeof c === 'number' && Number.isFinite(c)) return c;
    if (typeof c === 'string' && c.trim() !== '') {
      const n = Number(c);
      if (Number.isFinite(n)) return n;
    }
    if (c && typeof c === 'object') {
      if (typeof c.amount === 'number' && Number.isFinite(c.amount)) return c.amount;
      if (typeof c.toString === 'function' && c._bsontype === 'Decimal128') {
        const n = Number(c.toString());
        if (Number.isFinite(n)) return n;
      }
    }
  }
  return undefined;
}

// APL-09 / user's 13/10 correction: calls credit immediately EXCEPT a
// REP-declared callback request or appointment ("rdv pris pour rappel") —
// those two still need company validation before any money moves, same as
// a sale.
const CALL_OUTCOMES_REQUIRING_COMPANY_APPROVAL = new Set(['appointment', 'callback_requested']);

const PROSPECT_RUBRIC_KEYS = ['RDV', 'A plus tard', 'PAS INTÉRESSÉS', 'PAS AU COURANT', 'DÉJÀ ÉQUIPÉS'];
const NON_SALE_CALLOUTCOMES = new Set([
  'appointment', 'callback_requested', 'refusal', 'not_interested', 'already_equipped',
  'voicemail', 'no_answer', 'busy', 'wrong_number', 'fraud', 'too_short', 'connected_no_sale', 'argued_interested',
]);

function callIsProspectRubricOnly(call) {
  if (!call || call.callOutcome === 'transaction') return false;
  if (call.flags?.transactionDetected === true) return false;
  const txDet = call.ai_call_score?.transaction_detected;
  if (txDet === true || (txDet && typeof txDet === 'object' && txDet.passed === true)) return false;
  if (call.transactionOccurred === true) return false;

  if (call.callOutcome && NON_SALE_CALLOUTCOMES.has(call.callOutcome)) return true;

  const score = call.ai_call_score;
  if (!score || typeof score !== 'object') return false;

  for (const key of PROSPECT_RUBRIC_KEYS) {
    const metric = score[key];
    if (!metric) continue;
    const passed = typeof metric.passed === 'boolean' ? metric.passed : (metric.score ?? 0) >= 50;
    if (passed) return true;
  }
  return false;
}

/**
 * IA / signaux métier ont détecté une vente potentielle (en attente entreprise).
 * Un RDV ou une rubrique prospect seule ≠ vente.
 */
function callHasDetectedTransactionSale(call, transaction) {
  if (!call || call.validByAI !== true) return false;

  if (call.callOutcome === 'transaction') return true;
  if (call.flags?.transactionDetected === true) return true;
  const txDet = call.ai_call_score?.transaction_detected;
  if (txDet === true || (txDet && typeof txDet === 'object' && txDet.passed === true)) return true;
  if (call.transactionOccurred === true) return true;
  if (transaction?.validByAI === true) return true;

  if (callIsProspectRubricOnly(call)) return false;

  if (transaction?.validByReps === true) return true;
  return false;
}

/**
 * Vente confirmée — commission bookable après validation explicite entreprise.
 * La décision entreprise prime sur le refus IA.
 */
function callHasValidatedTransactionSale(call, transaction) {
  return !!transaction && transaction.validByCompany === true;
}

/** Prefer gig rates (including explicit 0€). Denormalized call fields are fallback only. */
function resolveCommissionAmounts(call, transaction, { callRate, txRate }) {
  const callFromDoc = firstFiniteNumber(call?.repCallCommission);
  const txFromDoc = firstFiniteNumber(
    transaction?.repTransactionCommission,
    call?.repTransactionCommission
  );

  const callGross =
    typeof callRate === 'number' && Number.isFinite(callRate)
      ? callRate
      : callFromDoc > 0
        ? callFromDoc / REP_SHARE
        : 4;
  const txGross =
    typeof txRate === 'number' && Number.isFinite(txRate)
      ? txRate
      : txFromDoc > 0
        ? txFromDoc / REP_SHARE
        : 30;

  return {
    callGross,
    txGross,
    callRepShare: callGross * REP_SHARE,
    txRepShare: txGross * REP_SHARE,
  };
}

/**
 * Idempotently book a rep transaction (validated call, sale or bonus).
 *
 * RepTransaction is the SINGLE ledger for commissions. Both wallets are
 * derived from it:
 *   - WalletCompany.balance is decremented here (gross debit).
 *   - AgentWallet (rep) is recomputed from RepTransaction.repShare in
 *     `reconcileAgentEarnings`.
 *
 * Side effects (all idempotent — the unique index on (type, sourceId)
 * guarantees each call/sale/bonus can only be booked once):
 *   1. Insert a RepTransaction row with amount + 70% rep + 30% HARX.
 *   2. Decrement WalletCompany.balance by the gross amount.
 *   3. Write a HarxCommission row for the 30% HARX cut (HARX-wallet input).
 *
 * Returns the persisted RepTransaction document, or `null` if the booking
 * was a no-op (duplicate / invalid input).
 */
async function bookRepTransaction({
  type,
  sourceId,
  repId,
  companyId,
  gigId,
  callId,
  transactionDocId,
  amount,
  description,
  meta,
  status = 'earned',
  withdrawableAt = null,
  aiVerdict = null,
  reviewDeadlineAt = null,
}) {
  if (!type || !sourceId || !repId || !companyId) return null;
  const grossAmount = Number(amount || 0);
  if (!(grossAmount > 0)) return null;

  const repShare = Number((grossAmount * REP_SHARE).toFixed(4));
  const harxShare = Number((grossAmount * HARX_SHARE).toFixed(4));

  // 1. Idempotent insert. Duplicate key on (type, sourceId) means already booked.
  let repTx;
  try {
    repTx = await RepTransaction.create({
      type,
      sourceId: String(sourceId),
      repId,
      companyId,
      gigId,
      callId,
      transactionDocId,
      amount: grossAmount,
      repShare,
      harxShare,
      status,
      withdrawableAt: withdrawableAt || undefined,
      aiVerdict: aiVerdict || undefined,
      reviewDeadlineAt: reviewDeadlineAt || undefined,
      description,
      meta
    });
  } catch (err) {
    if (err && err.code === 11000) {
      // Already booked — return the existing row so callers can stay idempotent.
      return await RepTransaction.findOne({ type, sourceId: String(sourceId) });
    }
    throw err;
  }

  // 2. Debit company wallet — WalletCompany is the SINGLE source of truth.
  // Happens regardless of status: a `pending_review` row already reserves
  // the money (cahier de recette PAY-08's "compte intermédiaire") even
  // though the rep/HARX split below hasn't happened yet.
  const debitedWallet = await WalletCompany.findOneAndUpdate(
    { companyId },
    { $inc: { balance: -grossAmount } },
    { new: true, upsert: true, setDefaultsOnInsert: true }
  );
  await notifyLowResource(companyId, 'wallet', debitedWallet?.balance);

  // A sale (or a REP-declared appointment/callback) waits for the company's decision: tell the company.
  if (status === 'pending_review') {
    const isSale = type === 'transaction';
    await notifyCompany({
      companyId,
      key: `validation-${repTx._id}`,
      kind: 'validation',
      title: isSale ? 'Vente à valider' : 'Rendez-vous ou rappel à valider',
      message: `${isSale ? 'Une vente a été détectée' : 'Un REP a déclaré un rendez-vous ou un rappel'} : ${grossAmount} € en attente de votre décision${
        reviewDeadlineAt ? ` avant le ${new Date(reviewDeadlineAt).toLocaleDateString('fr-FR')}` : ''
      }. Sans réponse, elle sera validée automatiquement.`,
      gigId: gigId ? String(gigId) : null,
      actionPath: '/dashboard/calls',
    });
  }

  // 3. HARX 30% commission row — NOT created yet for a `pending_review` hold;
  // it's created when resolvePendingReview() settles the row (approve,
  // refuse-is-a-no-op-here, or auto-timeout).
  if (status !== 'pending_review') {
    await createHarxCommissionRow({ type, amount: harxShare, repId, callId, transactionDocId, sourceId, companyId, description });
  }

  return repTx;
}

async function createHarxCommissionRow({ type, amount, repId, callId, transactionDocId, sourceId, companyId, description }) {
  const harxTypeByRep = {
    call_validated: 'call_commission',
    transaction: 'transaction_commission',
    bonus: 'bonus_commission'
  };
  try {
    await new HarxCommission({
      type: harxTypeByRep[type] || 'call_commission',
      amount,
      agentId: String(repId),
      callId: callId ? String(callId) : undefined,
      transactionId: transactionDocId ? String(transactionDocId) : undefined,
      bonusId: type === 'bonus' ? String(sourceId) : undefined,
      companyId: String(companyId),
      description: description || `30% HARX cut on ${type}`
    }).save();
  } catch (harxErr) {
    console.warn('[createHarxCommissionRow] HarxCommission write skipped:', harxErr.message);
  }
}

/**
 * Settle a `pending_review` hold (cahier de recette PAY-08/PAY-18/VAL-01):
 *  - 'approve' or 'timeout' -> same outcome as before (earned, or
 *    pending_retraction for a sale with its own withdrawableAt), HARX
 *    commission row created now.
 *  - 'refuse' -> credits the company wallet back, no HARX row ever created.
 * Idempotent: a row not in 'pending_review' is left untouched.
 */
async function resolvePendingReview(repTx, decision, { saleWithdrawableAt } = {}) {
  if (!repTx || repTx.status !== 'pending_review') return repTx;

  // VAL-03: delegation mode resolves on the AI's own verdict, with nobody
  // having decided yet — resolvedByAi marks it, companyDecision stays unset
  // until (if ever) a weekly audit asks the company about this exact row.
  const isAiDelegated = decision === 'ai_delegated';
  const effectiveDecision = isAiDelegated
    ? (repTx.aiVerdict === 'valid' ? 'approve' : 'refuse')
    : decision;
  if (isAiDelegated) repTx.resolvedByAi = true;

  if (effectiveDecision === 'refuse') {
    repTx.status = 'refused';
    if (!isAiDelegated) {
      repTx.companyDecision = repTx.aiVerdict === 'invalid' ? 'agreed' : 'contradicted';
    }
    await repTx.save();
    await WalletCompany.findOneAndUpdate(
      { companyId: repTx.companyId },
      { $inc: { balance: repTx.amount } },
      { upsert: true, setDefaultsOnInsert: true }
    );
    return repTx;
  }

  // approve, timeout, or ai_delegated-approve
  repTx.status = repTx.type === 'transaction' ? 'pending_retraction' : 'earned';
  if (repTx.type === 'transaction' && saleWithdrawableAt) {
    repTx.withdrawableAt = saleWithdrawableAt;
  }
  if (decision === 'approve') {
    repTx.companyDecision = repTx.aiVerdict === 'valid' ? 'agreed' : 'contradicted';
  }
  await repTx.save();
  await createHarxCommissionRow({
    type: repTx.type,
    amount: repTx.harxShare,
    repId: repTx.repId,
    callId: repTx.callId,
    transactionDocId: repTx.transactionDocId,
    sourceId: repTx.sourceId,
    companyId: repTx.companyId,
    description: repTx.description
  });
  if (decision === 'timeout' || isAiDelegated) {
    await notifyCompany({
      companyId: repTx.companyId,
      key: `auto-validated-${repTx._id}`,
      kind: 'transaction',
      title: decision === 'timeout' ? 'Validation automatique' : 'Transaction validée par l’IA',
      message:
        decision === 'timeout'
          ? `Le délai de validation est dépassé : ${repTx.amount} € ont été validés automatiquement.`
          : `Votre assistant IA a validé une transaction de ${repTx.amount} €. Une vérification aléatoire hebdomadaire vous sera proposée.`,
      gigId: repTx.gigId ? String(repTx.gigId) : null,
      actionPath: '/dashboard/calls',
    });
  }
  return repTx;
}

/**
 * VAL-02: share of company decisions that matched the AI's verdict, on the
 * full volume since the start. Rows the company never actually decided on
 * (timeout) are excluded, not counted against it.
 */
async function computeAiAgreementRate(companyId) {
  const companyObjectId = mongoose.Types.ObjectId.isValid(companyId)
    ? new mongoose.Types.ObjectId(companyId)
    : companyId;

  // Scoped to sale/transaction decisions only (VAL-02 to VAL-05, per the
  // user's correction: calls credit immediately and are only ever
  // cancelled, which is not an "AI agreement" decision the same way).
  const counts = await RepTransaction.aggregate([
    { $match: { companyId: companyObjectId, type: 'transaction', companyDecision: { $in: ['agreed', 'contradicted'] } } },
    { $group: { _id: '$companyDecision', count: { $sum: 1 } } }
  ]);

  const agreed = counts.find((c) => c._id === 'agreed')?.count || 0;
  const contradicted = counts.find((c) => c._id === 'contradicted')?.count || 0;
  const totalDecided = agreed + contradicted;
  const agreementRate = totalDecided > 0 ? Number(((agreed / totalDecided) * 100).toFixed(2)) : null;

  return { companyId: String(companyId), agreed, contradicted, totalDecided, agreementRate };
}

/**
 * Weekly scheduled job (cahier de recette VAL-03): for every company with
 * AI delegation enabled, flag one random AI-resolved row from the last 7
 * days as an audit for the company to confirm or contradict.
 */
export async function flagWeeklyAiAudits() {
  const enabledCompanies = await CompanyAiDelegation.find({ enabled: true }).lean();
  let flagged = 0;

  for (const delegation of enabledCompanies) {
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    // Already flagged (answered or not) one this week — wait for next week.
    const alreadyFlaggedThisWeek = await RepTransaction.exists({
      companyId: delegation.companyId,
      resolvedByAi: true,
      $or: [{ auditFlag: true }, { auditedAt: { $gte: weekAgo } }],
      createdAt: { $gte: weekAgo }
    });
    if (alreadyFlaggedThisWeek) continue;

    const candidates = await RepTransaction.aggregate([
      {
        $match: {
          companyId: delegation.companyId,
          resolvedByAi: true,
          auditFlag: false,
          companyDecision: { $exists: false },
          createdAt: { $gte: weekAgo }
        }
      },
      { $sample: { size: 1 } }
    ]);

    if (candidates.length) {
      await RepTransaction.updateOne({ _id: candidates[0]._id }, { $set: { auditFlag: true } });
      flagged += 1;
      await notifyCompany({
        companyId: delegation.companyId,
        key: `ai-audit-${candidates[0]._id}`,
        kind: 'validation',
        title: 'Audit IA : une décision à confirmer',
        message: 'Une décision prise par votre assistant IA cette semaine est à confirmer ou contredire.',
        actionPath: '/dashboard/calls',
      });
      try {
        broadcastUpdate({ type: 'ai_audit_flagged', companyId: String(delegation.companyId) });
      } catch (_) { /* noop */ }
    }
  }

  return { flagged };
}

/**
 * Scheduled job (cahier de recette VAL-01): auto-resolve every
 * `pending_review` hold whose `reviewDeadlineAt` has passed, exactly as if
 * the company had approved it — the rep and HARX are paid, the company is
 * notified. Mirrors `clearExpiredRetractions`' pattern.
 */
export async function resolveExpiredPendingReviews() {
  const now = new Date();
  const expired = await RepTransaction.find({
    status: 'pending_review',
    reviewDeadlineAt: { $lte: now },
  });

  if (!expired.length) return { resolved: 0 };

  for (const repTx of expired) {
    try {
      await resolvePendingReview(repTx, 'timeout');
      broadcastUpdate({ type: 'rep_wallet_update', repId: String(repTx.repId) });
      broadcastUpdate({ type: 'escrow_update', companyId: String(repTx.companyId) });
    } catch (err) {
      console.error('[resolveExpiredPendingReviews] failed for', String(repTx._id), err.message);
    }
  }

  return { resolved: expired.length };
}

/**
 * Resolve gig commission rates for a given call. Falls back to historical
 * defaults only when the gig has no numeric rate configured.
 * Explicit 0€ rates are preserved (do not use `||` — 0 is falsy).
 */
async function resolveGigRates(call, preferredGigId = null) {
  const db = mongoose.connection.db;
  let gigId = preferredGigId || call?.gigId || null;

  // lead may be a bare ObjectId — fetch it to reach gigId.
  if (!gigId && call?.lead) {
    if (call.lead.gigId) {
      gigId = call.lead.gigId;
    } else {
      const leadRef = call.lead._id || call.lead;
      const leadObjectId = mongoose.Types.ObjectId.isValid(leadRef)
        ? new mongoose.Types.ObjectId(leadRef)
        : leadRef;
      const leadDoc = await db.collection('leads').findOne({ _id: leadObjectId });
      if (leadDoc?.gigId) gigId = leadDoc.gigId;
    }
  }

  let callRate = 4.0;
  let txRate = 30.0;
  let gigDoc = null;
  let retractionDays = RETRACTION_DAYS;

  if (gigId) {
    const gigObjectId = mongoose.Types.ObjectId.isValid(gigId)
      ? new mongoose.Types.ObjectId(gigId)
      : gigId;
    gigDoc = await db.collection('gigs').findOne({ _id: gigObjectId });
    if (gigDoc) {
      const resolvedCall = firstFiniteNumber(
        gigDoc.commission?.commission_per_call,
        gigDoc.rewardPerCall
      );
      const resolvedTx = firstFiniteNumber(
        gigDoc.commission?.transactionCommission,
        gigDoc.rewardPerSale
      );
      if (resolvedCall !== undefined) callRate = resolvedCall;
      if (resolvedTx !== undefined) txRate = resolvedTx;
      retractionDays = await resolveRetractionDays(db, gigDoc);
    }
  }

  return { callRate, txRate, gig: gigDoc, gigId: gigId || null, retractionDays };
}

/**
 * Reverse a wrongly booked commission (e.g. default 4€/30€ on a 0€ gig).
 * Refunds the company wallet and excludes the row from rep earnings.
 * Does NOT flip transaction.validByCompany (sale signature stays).
 */
async function reverseWrongCommission(repTx, reason) {
  if (!repTx || repTx.status === 'reversed' || repTx.status === 'refused') return null;
  if (!(Number(repTx.amount) > 0)) return null;

  const now = new Date();
  repTx.status = 'reversed';
  repTx.meta = {
    ...(repTx.meta || {}),
    reversedAt: now,
    reverseReason: reason || 'Correction commission gig 0€',
  };
  await repTx.save();

  await WalletCompany.findOneAndUpdate(
    { companyId: repTx.companyId },
    { $inc: { balance: Number(repTx.amount) } },
    { upsert: true, setDefaultsOnInsert: true }
  );

  // Drop the matching HARX cut so lifetime HARX wallet no longer counts it.
  try {
    if (repTx.type === 'call_validated' && repTx.callId) {
      await HarxCommission.deleteMany({
        type: 'call_commission',
        callId: String(repTx.callId),
      });
    } else if (repTx.type === 'transaction') {
      const filter = { type: 'transaction_commission' };
      if (repTx.transactionDocId) filter.transactionId = String(repTx.transactionDocId);
      else if (repTx.callId) filter.callId = String(repTx.callId);
      await HarxCommission.deleteMany(filter);
    }
  } catch (harxErr) {
    console.warn('[reverseWrongCommission] HarxCommission cleanup skipped:', harxErr.message);
  }

  try {
    broadcastUpdate({
      type: 'rep_wallet_update',
      repId: String(repTx.repId),
      companyId: String(repTx.companyId),
    });
  } catch (_) { /* noop */ }

  return repTx;
}

/**
 * Refund company / reverse ledger rows booked at default 4€/30€ while the gig
 * is configured at 0€.
 */
async function correctZeroRateOvercharges(companyId) {
  if (!companyId) return { reversed: 0 };
  const db = mongoose.connection.db;
  const companyObjectId = mongoose.Types.ObjectId.isValid(companyId)
    ? new mongoose.Types.ObjectId(companyId)
    : companyId;

  const rows = await RepTransaction.find({
    $or: [{ companyId: companyObjectId }, { companyId: String(companyId) }],
    status: { $in: ['earned', 'pending_retraction', 'paid'] },
    amount: { $gt: 0 },
    type: { $in: ['call_validated', 'transaction'] },
  });

  let reversed = 0;
  const touchedRepIds = new Set();

  for (const row of rows) {
    let call = null;
    if (row.callId) {
      call = await db.collection('calls').findOne({ _id: row.callId });
    }
    // Sale rows use transactionId as sourceId — resolve call via transaction doc.
    if (!call && row.transactionDocId) {
      const txDoc = await db.collection('transactions').findOne({ _id: row.transactionDocId });
      if (txDoc?.call) {
        const callRef = mongoose.Types.ObjectId.isValid(txDoc.call)
          ? new mongoose.Types.ObjectId(txDoc.call)
          : txDoc.call;
        call = await db.collection('calls').findOne({ _id: callRef });
      }
    }
    if (!call && row.type === 'transaction' && row.sourceId && mongoose.Types.ObjectId.isValid(row.sourceId)) {
      const txDoc = await db.collection('transactions').findOne({
        _id: new mongoose.Types.ObjectId(row.sourceId),
      });
      if (txDoc?.call) {
        const callRef = mongoose.Types.ObjectId.isValid(txDoc.call)
          ? new mongoose.Types.ObjectId(txDoc.call)
          : txDoc.call;
        call = await db.collection('calls').findOne({ _id: callRef });
      }
    }
    if (!call && row.type === 'call_validated' && row.sourceId && mongoose.Types.ObjectId.isValid(row.sourceId)) {
      call = await db.collection('calls').findOne({
        _id: new mongoose.Types.ObjectId(row.sourceId),
      });
    }

    const { callRate, txRate } = await resolveGigRates(call, row.gigId || null);
    // If we still have no call/gig signal, skip — don't reverse blindly.
    if (!call && !row.gigId) {
      console.warn(
        '[correctZeroRateOvercharges] skip row without call/gig',
        String(row._id),
        row.type,
        row.sourceId
      );
      continue;
    }

    const booked = Number(row.amount);
    const expected = row.type === 'call_validated' ? callRate : txRate;

    // Only auto-correct when the gig rate is explicitly 0 but money was taken.
    if (!(expected === 0 && booked > 0)) {
      continue;
    }

    console.log(
      `[correctZeroRateOvercharges] reversing ${row.type} ${String(row._id)} booked=${booked} expected=${expected}`
    );

    const done = await reverseWrongCommission(
      row,
      `Correction auto: gig à 0€ mais commission ${booked}€ débitée`
    );
    if (!done) continue;
    reversed += 1;
    touchedRepIds.add(String(row.repId));

    if (call?._id) {
      const callUpdate = { updatedAt: new Date() };
      if (row.type === 'call_validated') {
        callUpdate.repCallCommission = 0;
        callUpdate.platformCallCommission = 0;
      } else {
        callUpdate.repTransactionCommission = 0;
        callUpdate.platformTransactionCommission = 0;
        callUpdate.transaction_price = 0;
      }
      await db.collection('calls').updateOne({ _id: call._id }, { $set: callUpdate });
    }

    if (row.type === 'transaction' && row.transactionDocId) {
      await db.collection('transactions').updateOne(
        { _id: row.transactionDocId },
        {
          $set: {
            repTransactionCommission: 0,
            platformTransactionCommission: 0,
            updatedAt: new Date(),
          },
        }
      );
    }
  }

  for (const repId of touchedRepIds) {
    try {
      await reconcileAgentEarnings(repId);
    } catch (err) {
      console.warn('[correctZeroRateOvercharges] agent reconcile skipped:', err.message);
    }
  }

  if (reversed > 0) {
    console.log(`[correctZeroRateOvercharges] company=${companyId} reversed=${reversed}`);
  }

  return { reversed };
}

/**
 * Once a call is validated (by the AI, the company button or any other path),
 * atomically book the rep earnings rows (one for the call, optionally one for
 * the sale) and debit the company wallet accordingly. Each booking is
 * idempotent on (type, sourceId), so callers don't have to worry about
 * double-billing.
 *
 * Trigger semantics:
 *   - Call commission (4€)  -> booked as soon as we reach this function. The
 *     authoritative validation flag is `validByAI === true` upstream, but any
 *     other "this call is valid" signal works too (manual company approve,
 *     reconcile backfill, etc.).
 *   - Sale commission (30€) -> booked only after company validates
 *     (`transaction.validByCompany === true`). Detection IA seule = en attente.
 */
/** Backfill `transactions` doc when sale commission is booked (IA/company path may skip approveOrRefuse). */
async function syncTransactionRetractionOnSaleBooked(transaction, { signedAt, retractionEndsAt, txRepShare, txGross }) {
  if (!transaction?._id) return;
  const db = mongoose.connection.db;
  const signed = signedAt instanceof Date ? signedAt : new Date(signedAt || Date.now());
  const ends =
    retractionEndsAt instanceof Date ? retractionEndsAt : computeRetractionEndsAt(signed);

  const update = {};
  if (!transaction.signedAt) update.signedAt = signed;
  if (!transaction.retractionEndsAt) update.retractionEndsAt = ends;
  if (!transaction.retractionStatus) update.retractionStatus = 'pending';
  const repShare = Number(txRepShare);
  const gross = Number(txGross);
  if (!(Number(transaction.repTransactionCommission) > 0) && repShare > 0) {
    update.repTransactionCommission = repShare;
  }
  if (!(Number(transaction.platformTransactionCommission) > 0) && gross > 0 && repShare > 0) {
    update.platformTransactionCommission = Number((gross - repShare).toFixed(4));
  }
  if (Object.keys(update).length === 0) return;

  update.updatedAt = new Date();
  await db.collection('transactions').updateOne({ _id: transaction._id }, { $set: update });
  Object.assign(transaction, update);
}

/**
 * Book whichever commission rows are still missing for this call. Call and
 * transaction bookings are independent so a backfill can add the 17.50€ sale
 * row even when the 2.10€ call row was booked before the sale rule was fixed.
 */
async function bookMissingEarningsForCall(call, transaction) {
  if (!call || !call.agent) return { call: null, transaction: null };

  const companyIdRaw = call.companyId;
  if (!companyIdRaw) return { call: null, transaction: null };

  const companyId = mongoose.Types.ObjectId.isValid(companyIdRaw)
    ? new mongoose.Types.ObjectId(companyIdRaw)
    : companyIdRaw;

  const repId = mongoose.Types.ObjectId.isValid(call.agent)
    ? new mongoose.Types.ObjectId(call.agent)
    : call.agent;

  const { callRate, txRate, gigId, retractionDays } = await resolveGigRates(call);
  const { callGross, txGross, txRepShare } = resolveCommissionAmounts(call, transaction, { callRate, txRate });
  const gigObjectId = gigId && mongoose.Types.ObjectId.isValid(gigId)
    ? new mongoose.Types.ObjectId(gigId)
    : gigId || undefined;

  const db = mongoose.connection.db;
  const callSourceId = String(call._id);

  // A sale the AI detects needs a stable `transactions` row from the start
  // (not only once the company decides) so the pending_review hold's
  // sourceId never changes — retractSale/the approve endpoint both key off
  // this doc's _id.
  if (!transaction && call.transactionDetected && call.validByAI) {
    const newTx = {
      call: call._id,
      agent: call.agent,
      lead: call.lead,
      gigId: call.gigId,
      companyId,
      validByReps: true,
      createdAt: new Date(),
      updatedAt: new Date()
    };
    const insertRes = await db.collection('transactions').insertOne(newTx);
    transaction = { _id: insertRes.insertedId, ...newTx };
  }

  const txSourceId = String(transaction?._id || call._id);

  let bookedSomething = false;

  let callRow = await RepTransaction.findOne({ type: 'call_validated', sourceId: callSourceId });
  if (!callRow) {
    // Calls credit immediately once the AI validates them (>30s, not
    // voicemail/fraud/callback-pending) — the company does NOT have to
    // approve a call first. It only gets a window to CANCEL the credit
    // afterwards (cancelCallCommission), unlike a transaction/sale, which
    // must be validated by the company BEFORE anything is credited.
    //
    // Exception: a REP-declared callback request or appointment holds
    // instead, exactly like a sale — the company must approve it.
    const needsCompanyApproval = CALL_OUTCOMES_REQUIRING_COMPANY_APPROVAL.has(call.callOutcome);
    callRow = await bookRepTransaction({
      type: 'call_validated',
      sourceId: callSourceId,
      repId,
      companyId,
      gigId: gigObjectId,
      callId: call._id,
      amount: callGross,
      status: needsCompanyApproval ? 'pending_review' : 'earned',
      aiVerdict: 'valid',
      reviewDeadlineAt: computeRetractionEndsAt(new Date(), retractionDays),
      description: needsCompanyApproval
        ? `Rendez-vous/rappel déclaré par le rep — commission ${callGross}€ en attente de validation`
        : `Appel validé par l'IA — commission ${callGross}€ (70% rep / 30% HARX)`
    });
    if (callRow) bookedSomething = true;
  }

  // Sales are the opposite of calls (cahier de recette VAL-01/VAL-03, as
  // scoped to the transaction per the user's 13/10 correction): the AI
  // detecting one does NOT credit anyone — it opens a `pending_review` hold
  // (the compte intermédiaire) that the company must explicitly approve or
  // refuse before any money moves to the rep/HARX, or that auto-resolves
  // after reviewDeadlineAt (VAL-01), or immediately under AI-delegated mode
  // (VAL-03).
  let txRow = await RepTransaction.findOne({ type: 'transaction', sourceId: txSourceId });

  if (!txRow && call.transactionDetected && call.validByAI) {
    txRow = await bookRepTransaction({
      type: 'transaction',
      sourceId: txSourceId,
      repId,
      companyId,
      gigId: gigObjectId,
      callId: call._id,
      transactionDocId: transaction?._id,
      amount: txGross,
      status: 'pending_review',
      aiVerdict: 'valid',
      reviewDeadlineAt: computeRetractionEndsAt(new Date(), retractionDays),
      description: `Vente détectée par l'IA — commission ${txGross}€ (en attente de validation)`
    });
    if (txRow) bookedSomething = true;

    if (txRow && txRow.status === 'pending_review') {
      const delegation = await CompanyAiDelegation.findOne({ companyId, enabled: true }).lean();
      if (delegation) {
        const retractionEndsAt = computeRetractionEndsAt(new Date(), retractionDays);
        await resolvePendingReview(txRow, 'ai_delegated', { saleWithdrawableAt: retractionEndsAt });
        if (transaction?._id) {
          await syncTransactionRetractionOnSaleBooked(transaction, { signedAt: new Date(), retractionEndsAt, txRepShare, txGross });
        }
      }
    }
  } else if (txRow && txRow.status === 'pending_review' && transaction?.validByCompany === true) {
    // The company approved via approveOrRefuseCallTransaction.
    const retractionEndsAt = computeRetractionEndsAt(new Date(), retractionDays);
    txRow = await resolvePendingReview(txRow, 'approve', { saleWithdrawableAt: retractionEndsAt });
    await syncTransactionRetractionOnSaleBooked(transaction, { signedAt: new Date(), retractionEndsAt, txRepShare, txGross });
  } else if (txRow && txRow.status === 'pending_review' && transaction?.validByCompany === false) {
    // The company refused.
    txRow = await resolvePendingReview(txRow, 'refuse');
  } else if (txRow && txRow.status === 'pending_retraction') {
    // Already resolved and in its retraction window — keep the `transactions` doc's
    // denormalised fields in sync (legacy path, pre-dates the pending_review hold).
    const signedAt = txRow.meta?.signedAt ? new Date(txRow.meta.signedAt) : new Date();
    const retractionEndsAt = txRow.withdrawableAt ? new Date(txRow.withdrawableAt) : computeRetractionEndsAt(signedAt, retractionDays);
    const ledgerRepShare = Number(txRow.repShare);
    const ledgerGross = Number(txRow.amount);
    await syncTransactionRetractionOnSaleBooked(transaction, {
      signedAt,
      retractionEndsAt,
      txRepShare: ledgerRepShare > 0 ? ledgerRepShare : txRepShare,
      txGross: ledgerGross > 0 ? ledgerGross : txGross,
    });
  }

  // Notify the rep (and company) in real time that new commissions were booked.
  if (bookedSomething) {
    try {
      broadcastUpdate({
        type: 'rep_wallet_update',
        repId: String(repId),
        companyId: String(companyId),
      });
    } catch (wsErr) {
      console.warn('[bookMissingEarningsForCall] broadcast skipped:', wsErr.message);
    }
  }

  return { call: callRow, transaction: txRow };
}

/** @deprecated alias — always books missing rows only. */
async function bookEarningsForApprovedCall(call, transaction) {
  return bookMissingEarningsForCall(call, transaction);
}

// Idempotently deduct a single call's duration from the company's minute
// balance. Runs regardless of AI validation status: as soon as a call is
// completed, the minutes are removed from MinutesCompany.minutes.
// Returns true when the call was newly charged, false when it was already counted.
export async function chargeCallMinutes(companyId, call) {
  if (!companyId || !call) return false;
  const durationSeconds = Number(call.duration || 0);
  if (durationSeconds <= 0) return false;

  const callKey = String(call.sid || call._id || '');
  if (!callKey) return false;

  // Billing rule: any started minute is billed in full (10s → 1 min, 1m02s → 2 min).
  // B.1 : débit atomique et idempotent (chargedCallSids), borné par le solde : jamais sous zéro, la grâce n'est pas facturée.
  const durationMinutes = Math.ceil(durationSeconds / 60);
  // NOMAD (10/12/2026) : un appel reçu est d'abord pris sur les minutes reçues incluses du mois.
  // EXPAT : les appels émis (1 crédit la minute) aussi.
  const tier = await creditTierOfCompany(companyId);
  const done = await debitMinutesClamped({ companyId, keys: [callKey], cost: durationMinutes, seconds: durationSeconds, included: includedCoversCall(tier, call, 1) ? durationMinutes : 0 });
  // B.1 : la réservation de l'appel est rendue au moment de son débit (idempotent).
  if (done?.wallet) await releaseForChargedKeys([callKey]);
  return Boolean(done?.wallet);
}

// Replay all completed calls for a company and ensure each one was deducted
// from MinutesCompany. No AI validation required. Uses a single read + single
// bulk update for performance (was O(N) write per call, now O(1) write).
export async function syncMinutesFromCalls(companyId) {
  if (!companyId) return;
  try {
    const db = mongoose.connection.db;
    const companyObjectId = mongoose.Types.ObjectId.isValid(companyId)
      ? new mongoose.Types.ObjectId(companyId)
      : companyId;

    let wallet = await MinutesCompany.findOne({ companyId });
    if (!wallet) {
      wallet = await MinutesCompany.create({ companyId, minutes: 0 });
    }

    const alreadyCharged = new Set(wallet.chargedCallSids || []);

    // Only project the fields we need to keep the query light
    const calls = await db.collection('calls').find(
      {
        $or: [
          { companyId: companyObjectId },
          { companyId: companyId }
        ],
        duration: { $gt: 0 },
        // Les appels de test du centre ne consomment pas de minutes.
        isTest: { $ne: true }
      },
      { projection: { sid: 1, duration: 1, direction: 1, to: 1, from: 1 } }
    ).toArray();

    // Crédits par minute selon la zone (1 minute internationale = N crédits ; N = 1 par défaut : comportement actuel, sans lecture du pays).
    // Trace du webhook d'abord (même zone que le plafond), sinon reclassement ; forfait ou lignes illisibles : 1 crédit la minute (comme avant, jamais de report).
    const pending = calls.filter((c) => !alreadyCharged.has(String(c.sid || c._id || '')));
    const charging = pending.length ? await planCreditCharging({ companyId, calls: pending }) : { factorOf: () => 1 };
    const tier = pending.length ? await creditTierOfCompany(companyId) : null;

    // Billing rule: each call is billed at the ceiling of its duration in
    // minutes (10s → 1 min, 1m02s → 2 min). We aggregate the per-call ceiling
    // here so the wallet stays in sync with the per-call invoicing.
    let addedSeconds = 0;
    let addedMinutes = 0;
    let inboundMinutes = 0;
    const newKeys = [];
    const seen = new Set();
    for (const c of calls) {
      const key = String(c.sid || c._id || '');
      // Un même sid inscrit deux fois (écritures concurrentes sans index unique) n'est débité qu'une fois.
      if (!key || alreadyCharged.has(key) || seen.has(key)) continue;
      seen.add(key);
      const secs = Number(c.duration || 0);
      if (secs <= 0) continue;
      addedSeconds += secs;
      // Minute entamée arrondie à la minute supérieure, PUIS multipliée par les crédits de la zone (1 ou N).
      const factor = charging.factorOf(c);
      const cost = Math.ceil(secs / 60) * factor;
      addedMinutes += cost;
      if (includedCoversCall(tier, c, factor)) inboundMinutes += cost;
      newKeys.push(key);
    }

    if (newKeys.length === 0) return;
    // Garde atomique : si une lecture concurrente a déjà inscrit l'un de ces appels, on ne débite pas deux fois
    // (les appels restants seront repris à la lecture suivante). B.1 : débit borné par le solde (jamais sous zéro, grâce gratuite).
    const done = await debitMinutesClamped({ companyId, keys: newKeys, cost: addedMinutes, seconds: addedSeconds, batch: true, included: inboundMinutes });
    // B.1 : les réservations des appels débités sont rendues au moment du débit (idempotent).
    if (done?.wallet) await releaseForChargedKeys(newKeys);
  } catch (err) {
    console.error('[syncMinutesFromCalls] error:', err.message);
  }
}

async function reconcilePendingTransactions(companyId) {
  try {
    const pendingCompletedTransactions = await EscrowTransaction.find({
      companyId,
      type: 'deposit',
      status: 'completed',
      credited: { $ne: true }
    });

    if (pendingCompletedTransactions.length > 0) {
      let wallet = await WalletCompany.findOne({ companyId });
      if (!wallet) {
        wallet = new WalletCompany({ companyId, balance: 0 });
      }

      for (const tx of pendingCompletedTransactions) {
        wallet.balance = Number((wallet.balance + tx.amount).toFixed(2));
        tx.credited = true;
        await tx.save();
      }

      await wallet.save();
    }
  } catch (err) {
    console.error('Error during transaction reconciliation:', err);
  }
}

/**
 * Lightweight reconciliation: only re-syncs minutes from completed calls.
 * Commissions are NEVER auto-debited here anymore — they are debited from
 * WalletCompany explicitly when the company approves a call (see
 * `bookEarningsForApprovedCall`). The legacy `EscrowWallet` collection is no
 * longer written to.
 */
async function reconcileCallCharges(companyId) {
  try {
    await syncMinutesFromCalls(companyId);
  } catch (err) {
    console.error('Error during call charges reconciliation:', err);
  }
}

async function reconcileAgentEarnings(agentId) {
  try {
    await clearExpiredRetractions().catch((err) => {
      console.warn('[reconcileAgentEarnings] clearExpiredRetractions:', err.message);
    });

    const db = mongoose.connection.db;
    const agentObjectId = mongoose.Types.ObjectId.isValid(agentId)
      ? new mongoose.Types.ObjectId(agentId)
      : agentId;

    let wallet = await AgentWallet.findOne({ agentId });
    if (!wallet) {
      wallet = new AgentWallet({
        agentId,
        availableBalance: 0,
        pendingWithdrawals: 0,
        lifetimeEarnings: 0,
        pendingRetraction: 0,
        pendingCommissions: 0,
        pendingCount: 0,
      });
    }

    const now = new Date();
    const activeRows = await RepTransaction.find({
      repId: agentObjectId,
      status: { $in: ['earned', 'pending_retraction', 'paid'] },
    }).lean();

    let totalEarned = 0;
    let withdrawableEarned = 0;
    let pendingRetractionAmount = 0;

    for (const row of activeRows) {
      const share = row.repShare || 0;
      totalEarned += share;
      if (isRepShareInRetraction(row, now)) {
        pendingRetractionAmount += share;
      } else if (isRepShareWithdrawable(row, now)) {
        withdrawableEarned += share;
      }
    }

    const bookedCallIds = new Set(
      activeRows
        .filter((r) => r.type === 'call_validated' && r.callId)
        .map((r) => r.callId.toString())
    );
    const bookedTxSourceIds = new Set(
      activeRows
        .filter((r) => r.type === 'transaction')
        .map((r) => r.sourceId)
    );

    const calls = await db.collection('calls').find({
      agent: agentObjectId
    }).toArray();

    let totalPending = 0;
    let pendingCount = 0;

    for (const call of calls) {
      const callIdStr = call._id.toString();
      const gigId = call.lead?.gigId || call.gigId;
      if (!gigId) continue;

      const gigObjectId = mongoose.Types.ObjectId.isValid(gigId) ? new mongoose.Types.ObjectId(gigId) : gigId;
      const gig = await db.collection('gigs').findOne({ _id: gigObjectId });
      if (!gig) continue;

      const callRate =
        firstFiniteNumber(gig.commission?.commission_per_call, gig.rewardPerCall) ?? 4.0;
      const txRate =
        firstFiniteNumber(gig.commission?.transactionCommission, gig.rewardPerSale) ?? 30.0;
      const transaction = await db.collection('transactions').findOne({
        $or: [{ call: call._id }, { call: callIdStr }]
      });
      const { callRepShare, txRepShare } = resolveCommissionAmounts(call, transaction, {
        callRate,
        txRate,
      });

      if (!bookedCallIds.has(callIdStr) && call.validByAI !== false) {
        totalPending += callRepShare;
        pendingCount++;
      }

      if (callHasDetectedTransactionSale(call, transaction)) {
        const txSourceId = String(transaction?._id || call._id);
        if (!bookedTxSourceIds.has(txSourceId) && transaction?.validByCompany !== false) {
          totalPending += txRepShare;
          pendingCount++;
        }
      }
    }

    const withdrawals = await AgentWithdrawal.find({
      agentId,
      status: { $in: ['completed', 'pending', 'processing'] }
    });
    const totalWithdrawnOrProcessing = withdrawals.reduce((sum, w) => sum + w.amount, 0);
    const pendingWithdrawalAmount = withdrawals
      .filter((w) => ['pending', 'processing'].includes(w.status))
      .reduce((sum, w) => sum + w.amount, 0);

    wallet.lifetimeEarnings = totalEarned;
    wallet.availableBalance = Math.max(0, withdrawableEarned - totalWithdrawnOrProcessing);
    wallet.pendingWithdrawals = pendingWithdrawalAmount;
    wallet.pendingCommissions = totalPending;
    wallet.pendingRetraction = pendingRetractionAmount;
    wallet.pendingCount = pendingCount;

    await wallet.save();
    return { ...wallet.toObject(), pendingCount };
  } catch (err) {
    console.error('Error reconciling agent earnings:', err);
    throw err;
  }
}

async function reconcileHarxEarnings() {
  try {
    const db = mongoose.connection.db;

    // Fetch all calls
    const calls = await db.collection('calls').find({}).toArray();

    for (const call of calls) {
      const gigId = call.lead?.gigId || call.gigId;
      if (gigId) {
        const gigObjectId = mongoose.Types.ObjectId.isValid(gigId) ? new mongoose.Types.ObjectId(gigId) : gigId;
        const gig = await db.collection('gigs').findOne({ _id: gigObjectId });

        if (gig) {
          const callRate =
            firstFiniteNumber(gig.commission?.commission_per_call, gig.rewardPerCall) ?? 4.0;
          const txRate =
            firstFiniteNumber(gig.commission?.transactionCommission, gig.rewardPerSale) ?? 30.0;

          const callIdStr = call._id.toString();

          // Call Commission logic (30% for HARX)
          if (call.companyValidation === 'approved' && call.agentValidation === 'approved') {
            const amount = callRate * 0.3;
            const existing = await HarxCommission.findOne({ callId: callIdStr, type: 'call_commission' });
            if (!existing) {
              await new HarxCommission({
                type: 'call_commission',
                amount,
                callId: callIdStr,
                agentId: call.agent?.toString(),
                companyId: call.companyId,
                description: `30% commission sur appel validé`
              }).save();
            }
          }

          // Transaction Commission logic (30% for HARX)
          const transaction = await db.collection('transactions').findOne({
            call: call._id
          });

          const hasSale = transaction?.validByReps === true || call.transactionOccurred === true;
          if (hasSale && transaction?.validByCompany === true) {
            const amount = txRate * 0.3;
            const existing = await HarxCommission.findOne({ transactionId: transaction._id.toString(), type: 'transaction_commission' });
            if (!existing) {
              await new HarxCommission({
                type: 'transaction_commission',
                amount,
                callId: callIdStr,
                transactionId: transaction._id.toString(),
                agentId: call.agent?.toString(),
                companyId: call.companyId,
                description: `30% commission sur transaction validée`
              }).save();
            }
          }
        }
      }
    }

    // Sum up ALL commissions
    const allCommissions = await HarxCommission.find({});
    const totalHarx = allCommissions.reduce((sum, c) => sum + c.amount, 0);

    let wallet = await HarxWallet.findOne();
    if (!wallet) {
      wallet = new HarxWallet({ balance: 0, lifetimeEarnings: 0 });
    }

    wallet.lifetimeEarnings = totalHarx;
    wallet.balance = totalHarx; // Assuming no withdrawals for now

    await wallet.save();
  } catch (err) {
    console.error('Error reconciling Harx earnings:', err);
  }
}

/**
 * Backfill rep earnings + WalletCompany debit for every call this company owns
 * that has been validated by the AI (`validByAI === true`) but for which no
 * RepTransaction row exists yet.
 *
 * AI validation is the single trigger: as soon as the AI marks a call as valid,
 * the company wallet is automatically debited and the rep earns the 70% cut.
 * No manual company action is required.
 *
 * Every booking is idempotent (unique index on RepTransaction.{type, sourceId}),
 * so this can safely run on every wallet fetch.
 */
/**
 * Book unbooked AI-validated calls for a single rep. Mirrors
 * `reconcileCompanyRewards` but scoped to `agentId` so the rep wallet fetch
 * actually materialises commissions instead of only summing stale ledger rows.
 */
async function reconcileAgentRewards(agentId) {
  if (!agentId) return;
  try {
    const db = mongoose.connection.db;
    const agentObjectId = mongoose.Types.ObjectId.isValid(agentId)
      ? new mongoose.Types.ObjectId(agentId)
      : agentId;

    const aiValidatedCalls = await db.collection('calls').find({
      $and: [
        {
          $or: [
            { agent: agentObjectId },
            { agent: String(agentId) }
          ]
        },
        { validByAI: true }
      ]
    }).toArray();

    // Correct 0€-gig overcharges for every company this agent worked for.
    const companyIds = [
      ...new Set(
        aiValidatedCalls
          .map((c) => (c.companyId ? String(c.companyId) : null))
          .filter(Boolean)
      ),
    ];
    for (const companyId of companyIds) {
      try {
        await correctZeroRateOvercharges(companyId);
      } catch (err) {
        console.warn('[reconcileAgentRewards] zero-rate correction skipped:', err.message);
      }
    }

    for (const call of aiValidatedCalls) {
      if (!call.agent || !call.companyId) continue;

      const transaction = await db.collection('transactions').findOne({
        $or: [{ call: call._id }, { call: String(call._id) }]
      });

      try {
        await bookMissingEarningsForCall(call, transaction);
      } catch (err) {
        console.error('[reconcileAgentRewards] booking failed for call', String(call._id), err.message);
      }
    }
  } catch (err) {
    console.error('Error during reconcileAgentRewards:', err);
  }
}

async function reconcileCompanyRewards(companyId) {
  if (!companyId) return;
  try {
    // Refund default 4€/30€ bookings when the gig is actually configured at 0€.
    await correctZeroRateOvercharges(companyId);

    const db = mongoose.connection.db;
    const companyObjectId = mongoose.Types.ObjectId.isValid(companyId)
      ? new mongoose.Types.ObjectId(companyId)
      : companyId;

    // Every call this company owns that the AI has marked as valid.
    const aiValidatedCalls = await db.collection('calls').find({
      $and: [
        {
          $or: [
            { companyId: companyObjectId },
            { companyId: String(companyId) }
          ]
        },
        { validByAI: true }
      ]
    }).toArray();

    for (const call of aiValidatedCalls) {
      if (!call.agent) continue;

      const transaction = await db.collection('transactions').findOne({
        $or: [
          { call: call._id },
          { call: String(call._id) }
        ]
      });

      try {
        await bookMissingEarningsForCall(call, transaction);
      } catch (err) {
        console.error('[reconcileCompanyRewards] booking failed for call', String(call._id), err.message);
      }
    }
  } catch (err) {
    console.error('Error during reconcileCompanyRewards:', err);
  }
}

/**
 * Rapprochement d'une société : au plus UN en cours et UN en attente par société. Une demande qui arrive pendant un rapprochement
 * attend le suivant (jamais perdue : les écritures arrivées entre-temps sont prises en compte), les demandes suivantes le partagent.
 * Borne la charge base quelle que soit la cadence des appels.
 */
const reconcileRuns = new Map();
export function runReconciliationCoalesced(companyId, run) {
  const state = reconcileRuns.get(companyId) || { running: null, queued: null };
  reconcileRuns.set(companyId, state);
  const start = () => {
    const p = Promise.resolve().then(run);
    state.running = p;
    const done = () => {
      if (state.running === p) state.running = null;
      if (!state.running && !state.queued) reconcileRuns.delete(companyId);
    };
    p.then(done, done);
    return p;
  };
  if (!state.running) return start();
  if (!state.queued) {
    const settle = () => { state.queued = null; return start(); };
    state.queued = state.running.then(settle, settle);
  }
  return state.queued;
}

/** Plafond des rapprochements demandés par des UTILISATEURS : RECONCILE_USER_LIMIT par minute et par société (le service n'est pas plafonné, il est coalescé). */
const RECONCILE_USER_LIMIT = 20;
const RECONCILE_WINDOW_MS = 60 * 1000;
const reconcileHits = new Map();
export function takeReconcileSlot(companyId, now = Date.now()) {
  for (const [id, hits] of reconcileHits) {
    // Purge : une société sans demande dans la fenêtre ne garde aucune entrée (la table ne grossit pas avec le nombre de sociétés).
    const kept = hits.filter((t) => now - t < RECONCILE_WINDOW_MS);
    if (kept.length) reconcileHits.set(id, kept); else reconcileHits.delete(id);
  }
  const recent = reconcileHits.get(companyId) || [];
  if (recent.length >= RECONCILE_USER_LIMIT) return false;
  recent.push(now);
  reconcileHits.set(companyId, recent);
  return true;
}
export function reconcileLimitSize() { return reconcileHits.size; }
export function resetReconcileLimits() { reconcileHits.clear(); reconcileRuns.clear(); }

export const escrowController = {
  // Get wallet status (creates default + demo data if not exists)
  /** PAY-17: lightweight, server-to-server balance read for the pre-call gate (no heavy reconciliation). */
  getWalletBalance: async (req, res) => {
    const { companyId } = req.params;
    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }
    try {
      const walletCompany = await WalletCompany.findOne({ companyId });
      res.status(200).json({ success: true, data: { balance: walletCompany?.balance ?? 0 } });
    } catch (err) {
      console.error('Error fetching wallet balance:', err);
      res.status(500).json({ error: 'Failed to fetch wallet balance' });
    }
  },

  getWallet: async (req, res) => {
    const { companyId } = req.params;
    if (!(await guardCompanyAccess(req, res, companyId))) return;
    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    try {
      await reconcilePendingTransactions(companyId);
      await reconcileCallCharges(companyId);
      await reconcileCompanyRewards(companyId);
      await reconcileHarxEarnings();

      // WalletCompany is now the single authoritative source for the euro balance.
      let walletCompany = await WalletCompany.findOne({ companyId });
      if (!walletCompany) {
        walletCompany = new WalletCompany({ companyId, balance: 0 });
        await walletCompany.save();
      }

      let minutesCompany = await MinutesCompany.findOne({ companyId });
      if (!minutesCompany) {
        minutesCompany = new MinutesCompany({ companyId, minutes: 0 });
        await minutesCompany.save();
      }
      const remainingMinutes = minutesCompany.minutes;

      const PhoneNumber = mongoose.model('PhoneNumber');
      const linesCount = await PhoneNumber.countDocuments({ companyId });

      res.status(200).json({
        success: true,
        data: {
          companyId,
          balance: walletCompany.balance,
          minutes: remainingMinutes,
          escrow: linesCount,
          contracts: []
        }
      });
    } catch (err) {
      console.error('Error fetching wallet:', err);
      res.status(500).json({ error: 'Failed to fetch wallet status' });
    }
  },

  // Get transaction history
  getTransactions: async (req, res) => {
    const { companyId } = req.params;
    if (!(await guardCompanyAccess(req, res, companyId))) return;
    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    try {
      await reconcileCallCharges(companyId);
      const transactions = await EscrowTransaction.find({ companyId }).sort({ createdAt: -1 });
      res.status(200).json({ success: true, data: transactions });
    } catch (err) {
      console.error('Error fetching transactions:', err);
      res.status(500).json({ error: 'Failed to fetch transaction history' });
    }
  },

  // Deposit money — WalletCompany is the authoritative balance.
  // FERMÉ : ce POST créditait n'importe quel portefeuille du montant demandé, sans aucune preuve de paiement (tout utilisateur connecté pouvait
  // s'attribuer de l'argent). Le seul crédit légitime passe par /api/payments/checkout (paiement Stripe/PayPal vérifié).
  deposit: async (req, res) => {
    return res.status(410).json({
      error: 'Direct deposits are disabled: use the payment checkout.',
      code: 'deposit_disabled',
    });
  },

  // Withdraw from WalletCompany.balance
  withdraw: async (req, res) => {
    const { companyId, amount } = req.body;
    const value = positiveAmount(amount);
    if (!companyId || value === null) {
      return res.status(400).json({ error: 'companyId and positive amount are required' });
    }
    if (!(await guardCompanyAccess(req, res, companyId, OWNER_ONLY))) return;

    try {
      await reconcilePendingTransactions(companyId);
      const rounded = Number(value.toFixed(2));
      // Atomique : la condition de solde et la décrémentation sont UNE opération (deux retraits simultanés ne dépassent pas le solde).
      const wallet = await WalletCompany.findOneAndUpdate(
        { companyId, balance: { $gte: rounded } },
        { $inc: { balance: -rounded } },
        { new: true }
      );
      if (!wallet) {
        return res.status(400).json({ error: 'Insufficient balance' });
      }

      const transaction = new EscrowTransaction({
        companyId,
        type: 'withdrawal',
        amount: rounded,
        status: 'completed'
      });
      await transaction.save();

      try {
        await WalletCompanyEntry.create({
          companyId,
          type: 'withdrawal',
          direction: 'debit',
          amount: rounded,
          balanceAfter: wallet.balance,
          status: 'completed',
          description: `Retrait de ${rounded.toFixed(2)} €`
        });
      } catch (logErr) {
        console.warn('WalletCompanyEntry log failed (escrow withdraw):', logErr.message);
      }

      res.status(200).json({ success: true, data: wallet, transaction });
    } catch (err) {
      console.error('Error during withdrawal:', err);
      res.status(500).json({ error: 'Failed to process withdrawal' });
    }
  },

  // Purchase calling minutes using Direct Stripe/PayPal Payment (1 EUR = 1 Minute)
  buyMinutes: async (req, res) => {
    const { companyId, amount } = req.body;
    if (!companyId || !amount || amount <= 0) {
      return res.status(400).json({ error: 'companyId and positive minutes volume are required' });
    }

    try {
      await reconcilePendingTransactions(companyId);

      const cost = parseFloat(amount); // 1 Euro per minute

      // Credit MinutesCompany (source of truth)
      let minutesWallet = await MinutesCompany.findOne({ companyId });
      if (!minutesWallet) {
        minutesWallet = new MinutesCompany({ companyId, minutes: 0 });
      }
      minutesWallet.minutes = Number((minutesWallet.minutes + cost).toFixed(2));
      minutesWallet.purchasedMinutes = Number(((minutesWallet.purchasedMinutes || 0) + cost).toFixed(2));
      await minutesWallet.save();

      const transaction = new EscrowTransaction({
        companyId,
        type: 'buy_minutes',
        amount: cost,
        status: 'completed',
        credited: true,
        description: `Recharge de ${cost} minutes (Paiement direct Stripe/PayPal)`
      });
      await transaction.save();

      const harxComm = new HarxCommission({
        type: 'minute_purchase',
        amount: cost,
        companyId,
        description: `Recharge directe de ${cost} minutes (Stripe/PayPal)`
      });
      await harxComm.save();

      res.status(200).json({ success: true, data: wallet, transaction });
    } catch (err) {
      console.error('Error during minutes purchase:', err);
      res.status(500).json({ error: 'Failed to process minutes purchase' });
    }
  },

  // Lock funds under a new escrow contract
  lockFunds: async (req, res) => {
    const { companyId, amount, gigId, gigTitle, agentId, agentName, purpose } = req.body;
    if (!companyId || positiveAmount(amount) === null) {
      return res.status(400).json({ error: 'companyId and positive amount are required' });
    }
    if (!(await guardCompanyAccess(req, res, companyId, OWNER_ONLY))) return;

    try {
      await reconcilePendingTransactions(companyId);
      await reconcileCallCharges(companyId);
      const wallet = await EscrowWallet.findOne({ companyId });
      if (!wallet || wallet.minutes < amount) {
        return res.status(400).json({ error: 'Nombre de minutes disponibles insuffisant pour établir ce séquestre. Veuillez d\'abord acheter des minutes.' });
      }

      wallet.minutes -= parseFloat(amount);
      wallet.escrow += parseFloat(amount);

      const castToObjectId = (idStr) => {
        if (!idStr || typeof idStr !== 'string' || idStr.trim() === '') return undefined;
        try {
          return mongoose.Types.ObjectId.isValid(idStr) ? new mongoose.Types.ObjectId(idStr) : undefined;
        } catch (err) {
          return undefined;
        }
      };

      const parsedGigId = castToObjectId(gigId);
      const parsedAgentId = castToObjectId(agentId);

      const contract = {
        gigId: parsedGigId,
        gigTitle,
        agentId: parsedAgentId,
        agentName,
        amount: parseFloat(amount),
        status: 'locked',
        purpose: purpose || 'Performance guarantee contract'
      };

      wallet.contracts.push(contract);
      await wallet.save();

      const savedContract = wallet.contracts[wallet.contracts.length - 1];

      const transaction = new EscrowTransaction({
        companyId,
        type: 'escrow_lock',
        amount: parseFloat(amount),
        status: 'completed'
      });
      await transaction.save();

      res.status(200).json({ success: true, data: wallet, contract: savedContract });
    } catch (err) {
      console.error('Error locking escrow funds:', err);
      res.status(500).json({ error: 'Failed to establish escrow lock' });
    }
  },

  // Release escrow funds to agent (disbursed/paid out)
  releaseFunds: async (req, res) => {
    const { contractId } = req.params;
    const { companyId } = req.body || {};

    if (!contractId || !companyId) {
      return res.status(400).json({ error: 'contractId and companyId are required' });
    }
    if (!(await guardCompanyAccess(req, res, companyId, OWNER_ONLY))) return;

    try {
      const wallet = await EscrowWallet.findOne({ companyId });
      if (!wallet) {
        return res.status(404).json({ error: 'Wallet not found' });
      }

      const contract = wallet.contracts.id(contractId);
      if (!contract) {
        return res.status(404).json({ error: 'Escrow contract not found' });
      }

      if (contract.status !== 'locked') {
        return res.status(400).json({ error: `Contract is already ${contract.status}` });
      }

      contract.status = 'released';
      wallet.escrow -= contract.amount;
      await wallet.save();

      const transaction = new EscrowTransaction({
        companyId,
        type: 'escrow_release',
        amount: contract.amount,
        status: 'completed'
      });
      await transaction.save();

      res.status(200).json({ success: true, data: wallet, contract });
    } catch (err) {
      console.error('Error releasing escrow funds:', err);
      res.status(500).json({ error: 'Failed to release escrow funds' });
    }
  },

  // Refund escrow funds back to company's available balance
  refundFunds: async (req, res) => {
    const { contractId } = req.params;
    const { companyId } = req.body || {};

    if (!contractId || !companyId) {
      return res.status(400).json({ error: 'contractId and companyId are required' });
    }
    if (!(await guardCompanyAccess(req, res, companyId, OWNER_ONLY))) return;

    try {
      const wallet = await EscrowWallet.findOne({ companyId });
      if (!wallet) {
        return res.status(404).json({ error: 'Wallet not found' });
      }

      const contract = wallet.contracts.id(contractId);
      if (!contract) {
        return res.status(404).json({ error: 'Escrow contract not found' });
      }

      if (contract.status !== 'locked') {
        return res.status(400).json({ error: `Contract is already ${contract.status}` });
      }

      contract.status = 'refunded';
      wallet.escrow -= contract.amount;
      wallet.minutes += contract.amount;
      await wallet.save();

      const transaction = new EscrowTransaction({
        companyId,
        type: 'escrow_refund',
        amount: contract.amount,
        status: 'completed'
      });
      await transaction.save();

      res.status(200).json({ success: true, data: wallet, contract });
    } catch (err) {
      console.error('Error refunding escrow funds:', err);
      res.status(500).json({ error: 'Failed to refund escrow funds' });
    }
  },

  // Get Gigs and Enrolled Representatives
  getGigsAndReps: async (req, res) => {
    const { companyId } = req.params;
    if (!(await guardCompanyAccess(req, res, companyId))) return;
    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    try {
      const db = mongoose.connection.db;

      const companyObjectId = mongoose.Types.ObjectId.isValid(companyId)
        ? new mongoose.Types.ObjectId(companyId)
        : companyId;

      const gigs = await db.collection('gigs').find({
        $or: [
          { companyId: companyObjectId },
          { companyId: companyId }
        ]
      }).toArray();

      const result = [];

      for (const gig of gigs) {
        const enrolledReps = [];
        if (gig.agents && Array.isArray(gig.agents)) {
          for (const agentObj of gig.agents) {
            if (agentObj.status === 'enrolled') {
              const agentId = agentObj.agentId;
              const agentIdObj = mongoose.Types.ObjectId.isValid(agentId)
                ? new mongoose.Types.ObjectId(agentId)
                : agentId;

              const agentDoc = await db.collection('agents').findOne({
                $or: [
                  { _id: agentIdObj },
                  { _id: agentId }
                ]
              });

              if (agentDoc) {
                let name = agentDoc.personalInfo?.name || agentDoc.personalInfo?.email || 'Unnamed Agent';
                enrolledReps.push({
                  agentId: agentId.toString(),
                  name
                });
              }
            }
          }
        }

        let destinationCountry = 'US';


        console.log(`[getGigsAndReps] --------------------------------------------`);
        console.log(`[getGigsAndReps] Processing gig: "${gig.title}" (ID: ${gig._id})`);
        console.log(`[getGigsAndReps] gig.destination_zone value:`, gig.destination_zone);
        if (gig.destination_zone) {
          const zoneIdObj = mongoose.Types.ObjectId.isValid(gig.destination_zone)
            ? new mongoose.Types.ObjectId(gig.destination_zone)
            : gig.destination_zone;
          const countryDoc = await db.collection('countries').findOne({
            $or: [
              { _id: zoneIdObj },
              { _id: gig.destination_zone }
            ]
          });
          console.log(`[getGigsAndReps] Found countryDoc:`, countryDoc);
          if (countryDoc && countryDoc.cca2) {
            destinationCountry = countryDoc.cca2;
          } else {
            console.log(`[getGigsAndReps] countryDoc is missing or cca2 is undefined inside countryDoc`);
          }
        } else {
          console.log(`[getGigsAndReps] No destination_zone configured on this gig`);
        }
        console.log(`[getGigsAndReps] Resolved destinationCountry:`, destinationCountry);
        console.log(`[getGigsAndReps] --------------------------------------------`);

        result.push({
          gigId: gig._id.toString(),
          title: gig.title || 'Untitled Gig',
          destinationCountry,
          enrolledReps
        });
      }

      res.status(200).json({ success: true, data: result });
    } catch (err) {
      console.error('Error fetching gigs and reps:', err);
      res.status(500).json({ error: 'Failed to fetch gigs and enrolled representatives' });
    }
  },

  // Get calls and transactions for a company
  getCompanyCallsAndTransactions: async (req, res) => {
    const { companyId } = req.params;
    if (!(await guardCompanyAccess(req, res, companyId))) return;
    if (!companyId) {
      return res.status(400).json({ error: 'companyId is required' });
    }

    try {
      const db = mongoose.connection.db;

      const companyObjectId = mongoose.Types.ObjectId.isValid(companyId)
        ? new mongoose.Types.ObjectId(companyId)
        : companyId;

      const calls = await db.collection('calls').find({
        $or: [
          { companyId: companyObjectId },
          { companyId: companyId }
        ]
      }).sort({ startTime: -1 }).toArray();

      const result = [];

      for (const call of calls) {
        // Find transaction associated with this call
        const callIdObj = call._id;
        const transaction = await db.collection('transactions').findOne({
          $or: [
            { call: callIdObj },
            { call: callIdObj.toString() }
          ]
        });

        // Find Agent Name
        let agentName = 'Agent';
        if (call.agent) {
          const agentIdObj = mongoose.Types.ObjectId.isValid(call.agent)
            ? new mongoose.Types.ObjectId(call.agent)
            : call.agent;
          const agentDoc = await db.collection('agents').findOne({
            $or: [
              { _id: agentIdObj },
              { _id: call.agent }
            ]
          });
          if (agentDoc) {
            agentName = agentDoc.personalInfo?.name || agentDoc.personalInfo?.email || 'Unnamed Agent';
          }
        }

        // Find Lead Name
        let leadName = 'Lead';
        let callRate = 0;
        let txRate = 0;
        if (call.lead) {
          const leadIdObj = mongoose.Types.ObjectId.isValid(call.lead)
            ? new mongoose.Types.ObjectId(call.lead)
            : call.lead;
          const leadDoc = await db.collection('leads').findOne({
            $or: [
              { _id: leadIdObj },
              { _id: call.lead }
            ]
          });
          if (leadDoc) {
            leadName = leadDoc.name || `${leadDoc.First_Name || ''} ${leadDoc.Last_Name || ''}`.trim() || leadDoc.email || 'Unnamed Lead';
            if (leadDoc.gigId) {
              const gigIdObj = mongoose.Types.ObjectId.isValid(leadDoc.gigId) ? new mongoose.Types.ObjectId(leadDoc.gigId) : leadDoc.gigId;
              const gig = await db.collection('gigs').findOne({ _id: gigIdObj });
              if (gig) {
                callRate =
                  firstFiniteNumber(gig.commission?.commission_per_call, gig.rewardPerCall) ?? 0;
                txRate =
                  firstFiniteNumber(gig.commission?.transactionCommission, gig.rewardPerSale) ?? 0;
              }
            }
          }
        }

        result.push({
          callId: call._id.toString(),
          agent: agentName,
          lead: leadName,
          leadObj: { First_Name: leadName, Last_Name: '' },
          direction: call.direction || 'outbound',
          duration: call.duration || 0, // seconds
          startTime: call.startTime,
          createdAt: call.createdAt || call.startTime || null,
          status: call.status || 'completed',
          repCallCommission: callRate * 0.7,
          repTransactionCommission: txRate * 0.7,
          validByCompany: (() => {
            if (transaction && transaction.validByCompany !== undefined) return transaction.validByCompany;
            if (call.validByCompany !== undefined && call.validByCompany !== null) return call.validByCompany;
            if (call.companyValidation === 'approved') return true;
            if (call.companyValidation === 'rejected') return false;
            return null;
          })(),
          validByAI: (() => {
            if (transaction && transaction.validByAI !== undefined) return transaction.validByAI;
            return null;
          })(),
          validByReps: (() => {
            if (transaction && transaction.validByReps !== undefined) return transaction.validByReps;
            if (call.validByReps !== undefined && call.validByReps !== null) return call.validByReps;
            if (call.agentValidation === 'approved') return true;
            if (call.agentValidation === 'rejected') return false;
            return null;
          })(),
          valid: (() => {
            if (transaction && transaction.valid !== undefined) return transaction.valid;
            if (call.valid !== undefined && call.valid !== null) return call.valid;
            const companyOk = (transaction?.validByCompany !== undefined)
              ? transaction.validByCompany
              : (call.validByCompany !== undefined && call.validByCompany !== null ? call.validByCompany : (call.companyValidation === 'approved' ? true : (call.companyValidation === 'rejected' ? false : null)));
            const repsOk = (transaction?.validByReps !== undefined)
              ? transaction.validByReps
              : (call.validByReps !== undefined && call.validByReps !== null ? call.validByReps : (call.agentValidation === 'approved' ? true : (call.agentValidation === 'rejected' ? false : null)));
            return (companyOk === true && repsOk === true);
          })(),
          price: call.price || 0,
          recording_url: call.recording_url || call.recording_url_cloudinary || null,
          recording_url_cloudinary: call.recording_url_cloudinary || null,
          transcript: call.transcript || [],
          ai_call_score: call.ai_call_score || null,
        });
      }

      res.status(200).json({ success: true, data: result });
    } catch (err) {
      console.error('Error fetching company calls and transactions:', err);
      res.status(500).json({ error: 'Failed to fetch company calls' });
    }
  },

  // Approve or refuse a call transaction
  approveOrRefuseCallTransaction: async (req, res) => {
    const { callId } = req.params;
    const { companyId, action } = req.body || {}; // action: 'approve' or 'refuse'

    if (!callId || !companyId || !action) {
      return res.status(400).json({ error: 'callId, companyId, and action are required' });
    }
    if (!(await guardCompanyAccess(req, res, companyId, OWNER_ONLY))) return;

    try {
      const db = mongoose.connection.db;

      const callIdObj = mongoose.Types.ObjectId.isValid(callId)
        ? new mongoose.Types.ObjectId(callId)
        : callId;

      const companyIdObj = mongoose.Types.ObjectId.isValid(companyId)
        ? new mongoose.Types.ObjectId(companyId)
        : companyId;

      // Find call doc
      const call = await db.collection('calls').findOne({
        $or: [
          { _id: callIdObj },
          { _id: callId }
        ]
      });

      // L'appel doit appartenir à la société de l'appelant : celui d'une autre société est « introuvable » (rien n'est lu de plus ni écrit).
      if (!call || String(call.companyId) !== String(companyId)) {
        return res.status(404).json({ error: 'Call not found' });
      }

      // Find or create transaction associated with call
      let transaction = await db.collection('transactions').findOne({
        $or: [
          { call: callIdObj },
          { call: callIdObj.toString() }
        ]
      });

      const isApprove = action === 'approve';
      const signedAt = new Date();
      let retractionDaysForCall = RETRACTION_DAYS;
      if (call.gigId) {
        const callGigId = mongoose.Types.ObjectId.isValid(call.gigId)
          ? new mongoose.Types.ObjectId(call.gigId)
          : call.gigId;
        const callGigDoc = await db.collection('gigs').findOne({ _id: callGigId });
        if (callGigDoc) {
          retractionDaysForCall = await resolveRetractionDays(db, callGigDoc);
        }
      }
      const retractionEndsAt = computeRetractionEndsAt(signedAt, retractionDaysForCall);

      // Update calls collection document directly too!
      await db.collection('calls').updateOne(
        { _id: callIdObj },
        {
          $set: {
            validByCompany: isApprove,
            validByReps: true, // Auto-reps valid for admin actions
            valid: isApprove,
            companyValidation: isApprove ? 'approved' : 'rejected',
            agentValidation: 'approved',
            updatedAt: new Date()
          }
        }
      );

      if (!transaction) {
        // Create matching Transaction doc
        const newTx = {
          call: callIdObj,
          agent: call.agent,
          lead: call.lead,
          gigId: call.gigId,
          companyId: companyIdObj,
          validByReps: true,
          validByCompany: isApprove,
          valid: isApprove,
          signedAt: isApprove ? signedAt : null,
          retractionEndsAt: isApprove ? retractionEndsAt : null,
          retractionStatus: isApprove ? 'pending' : null,
          createdAt: new Date(),
          updatedAt: new Date()
        };
        const insertRes = await db.collection('transactions').insertOne(newTx);
        transaction = { _id: insertRes.insertedId, ...newTx };
      } else {
        const txUpdate = {
          validByCompany: isApprove,
          valid: (transaction.validByReps === true && isApprove),
          updatedAt: new Date()
        };
        if (isApprove) {
          txUpdate.signedAt = transaction.signedAt || signedAt;
          txUpdate.retractionEndsAt = transaction.retractionEndsAt || retractionEndsAt;
          txUpdate.retractionStatus = transaction.retractionStatus || 'pending';
        }
        await db.collection('transactions').updateOne({ _id: transaction._id }, { $set: txUpdate });
        transaction.validByCompany = isApprove;
        transaction.valid = (transaction.validByReps === true && isApprove);
        if (isApprove) {
          transaction.signedAt = transaction.signedAt || signedAt;
          transaction.retractionEndsAt = transaction.retractionEndsAt || retractionEndsAt;
          transaction.retractionStatus = transaction.retractionStatus || 'pending';
        }
      }

      // This endpoint governs the TRANSACTION/sale only — a call's commission
      // is already credited immediately when the AI validates it
      // (bookMissingEarningsForCall) and is cancelled separately
      // (cancelCallCommission), not approved/refused here. Both approve AND
      // refuse must run the booking pass: refuse resolves the pending_review
      // hold (credits the company back, no HARX row), approve releases it.
      let bookedRepTx = { call: null, transaction: null };
      if (call.agent) {
        try {
          bookedRepTx = await bookEarningsForApprovedCall(call, transaction);
        } catch (bookErr) {
          console.error('[approveOrRefuseCallTransaction] booking failed:', bookErr);
        }
        // Keep legacy reconciliations in sync (pending totals, HarxWallet aggregate, etc.)
        await reconcileAgentEarnings(call.agent);
        await reconcileHarxEarnings();
      }

      // Broadcast update to connected clients
      broadcastUpdate({
        type: 'escrow_update',
        companyId: companyId,
        callId: callId,
        action: action
      });

      // Return the authoritative WalletCompany balance.
      const walletCompanyDoc =
        (await WalletCompany.findOne({ companyId: companyIdObj })) ||
        (await WalletCompany.findOne({ companyId }));

      res.status(200).json({
        success: true,
        data: {
          walletCompany: walletCompanyDoc,
          transaction,
          repTransactions: bookedRepTx
        }
      });
    } catch (err) {
      console.error('Error approving/refusing call transaction:', err);
      res.status(500).json({ error: 'Failed to process transaction approval' });
    }
  },

  // List the rep's transactions (validated calls, sales, bonuses).
  // Enriched with call/gig/company info so the rep dashboard can render
  // a full history in one round-trip.
  getAgentTransactions: async (req, res) => {
    const { agentId } = req.params;
    if (!agentId) return res.status(400).json({ error: 'agentId is required' });
    if (!(await guardAgentSelf(req, res, agentId))) return;

    try {
      const repId = mongoose.Types.ObjectId.isValid(agentId)
        ? new mongoose.Types.ObjectId(agentId)
        : agentId;

      const { type, status, limit = 200 } = req.query;
      const filter = { repId };
      if (type) filter.type = type;
      if (status) filter.status = status;

      const rows = await RepTransaction.find(filter)
        .sort({ createdAt: -1 })
        .limit(Math.min(Number(limit) || 200, 500))
        .lean();

      const db = mongoose.connection.db;
      const callIds = [...new Set(rows.map(r => r.callId).filter(Boolean).map(id => id.toString()))];
      const gigIds = [...new Set(rows.map(r => r.gigId).filter(Boolean).map(id => id.toString()))];

      const callDocs = callIds.length
        ? await db.collection('calls').find({
            _id: { $in: callIds.map(id => new mongoose.Types.ObjectId(id)) }
          }).toArray()
        : [];
      const gigDocs = gigIds.length
        ? await db.collection('gigs').find({
            _id: { $in: gigIds.map(id => new mongoose.Types.ObjectId(id)) }
          }).toArray()
        : [];

      const callMap = new Map(callDocs.map(c => [c._id.toString(), c]));
      const gigMap = new Map(gigDocs.map(g => [g._id.toString(), g]));

      const enriched = rows.map(row => {
        const callDoc = row.callId ? callMap.get(row.callId.toString()) : null;
        const gigDoc = row.gigId ? gigMap.get(row.gigId.toString()) : null;
        return {
          ...row,
          call: callDoc ? {
            _id: callDoc._id,
            sid: callDoc.sid,
            duration: callDoc.duration,
            startTime: callDoc.startTime,
            direction: callDoc.direction,
            to: callDoc.to,
            from: callDoc.from
          } : null,
          gig: gigDoc ? {
            _id: gigDoc._id,
            title: gigDoc.title || gigDoc.name,
            commission_per_call: firstFiniteNumber(
              gigDoc.commission?.commission_per_call,
              gigDoc.rewardPerCall
            ),
            transactionCommission: firstFiniteNumber(
              gigDoc.commission?.transactionCommission,
              gigDoc.rewardPerSale
            ),
          } : null
        };
      });

      const totals = enriched.reduce(
        (acc, r) => {
          acc.amount += r.amount || 0;
          acc.repShare += r.repShare || 0;
          acc.harxShare += r.harxShare || 0;
          acc.countByType[r.type] = (acc.countByType[r.type] || 0) + 1;
          return acc;
        },
        { amount: 0, repShare: 0, harxShare: 0, countByType: {} }
      );

      res.status(200).json({
        success: true,
        data: enriched,
        totals: {
          amount: Number(totals.amount.toFixed(2)),
          repShare: Number(totals.repShare.toFixed(2)),
          harxShare: Number(totals.harxShare.toFixed(2)),
          countByType: totals.countByType,
          count: enriched.length
        }
      });
    } catch (err) {
      console.error('Error fetching rep transactions:', err);
      res.status(500).json({ error: 'Failed to fetch rep transactions' });
    }
  },

  // Company-side ledger: list every RepTransaction booked under this company
  // (one row per validated call / sale / bonus). Used by the company wallet
  // panel to display the real commission history — not the raw call list.
  // Enriched with call / gig / rep info so the table is rendered in one trip.
  getCompanyRepTransactions: async (req, res) => {
    const { companyId } = req.params;
    if (!(await guardCompanyAccess(req, res, companyId))) return;
    if (!companyId) return res.status(400).json({ error: 'companyId is required' });

    try {
      const companyObjectId = mongoose.Types.ObjectId.isValid(companyId)
        ? new mongoose.Types.ObjectId(companyId)
        : companyId;

      const { type, status, gigId, limit = 200 } = req.query;
      const filter = {
        $or: [{ companyId: companyObjectId }, { companyId: String(companyId) }],
      };
      if (type) filter.type = type;
      // By default hide reversed/refused corrections so the wallet table matches cash.
      if (status) filter.status = status;
      else filter.status = { $nin: ['reversed', 'refused'] };
      if (gigId && gigId !== 'all' && mongoose.Types.ObjectId.isValid(gigId)) {
        filter.gigId = new mongoose.Types.ObjectId(gigId);
      }

      const rows = await RepTransaction.find(filter)
        .sort({ createdAt: -1 })
        .limit(Math.min(Number(limit) || 200, 500))
        .lean();

      const db = mongoose.connection.db;
      const toId = (id) => (id && id.toString ? id.toString() : id);
      const callIds = [...new Set(rows.map(r => r.callId).filter(Boolean).map(toId))];
      const gigIds = [...new Set(rows.map(r => r.gigId).filter(Boolean).map(toId))];
      const repIds = [...new Set(rows.map(r => r.repId).filter(Boolean).map(toId))];

      const [callDocs, gigDocs, repDocs] = await Promise.all([
        callIds.length
          ? db.collection('calls').find({
              _id: { $in: callIds.map(id => new mongoose.Types.ObjectId(id)) }
            }).toArray()
          : [],
        gigIds.length
          ? db.collection('gigs').find({
              _id: { $in: gigIds.map(id => new mongoose.Types.ObjectId(id)) }
            }).toArray()
          : [],
        repIds.length
          ? db.collection('agents').find({
              _id: { $in: repIds.map(id => new mongoose.Types.ObjectId(id)) }
            }).toArray()
          : []
      ]);

      // Resolve leads tied to the underlying calls (one batch query).
      const leadRefs = [...new Set(
        callDocs.map(c => c.lead).filter(Boolean).map(toId)
      )];
      const leadDocs = leadRefs.length
        ? await db.collection('leads').find({
            _id: { $in: leadRefs.map(id => mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id) }
          }).toArray()
        : [];
      const leadMap = new Map(leadDocs.map(l => [l._id.toString(), l]));

      const callMap = new Map(callDocs.map(c => [c._id.toString(), c]));
      const gigMap = new Map(gigDocs.map(g => [g._id.toString(), g]));
      const repMap = new Map(repDocs.map(a => [a._id.toString(), a]));

      const enriched = rows.map(row => {
        const callDoc = row.callId ? callMap.get(row.callId.toString()) : null;
        const gigDoc = row.gigId ? gigMap.get(row.gigId.toString()) : null;
        const repDoc = row.repId ? repMap.get(row.repId.toString()) : null;
        const leadDoc = callDoc && callDoc.lead ? leadMap.get(callDoc.lead.toString()) : null;
        const leadName = leadDoc
          ? (leadDoc.name || `${leadDoc.First_Name || ''} ${leadDoc.Last_Name || ''}`.trim() || leadDoc.email || 'Lead')
          : 'Lead';
        return {
          ...row,
          call: callDoc ? {
            _id: callDoc._id,
            sid: callDoc.sid,
            duration: callDoc.duration,
            startTime: callDoc.startTime,
            direction: callDoc.direction,
            to: callDoc.to,
            from: callDoc.from,
            recording_url_cloudinary: callDoc.recording_url_cloudinary,
            recording_url: callDoc.recording_url,
            transcript: callDoc.transcript,
            ai_call_score: callDoc.ai_call_score,
            validByAI: callDoc.validByAI,
            transactionOccurred: callDoc.transactionOccurred,
            lead: leadName,
            leadObj: { First_Name: leadName, Last_Name: '' }
          } : null,
          gig: gigDoc ? {
            _id: gigDoc._id,
            title: gigDoc.title || gigDoc.name
          } : null,
          rep: repDoc ? (() => {
            // Agents store their name under personalInfo.name (not top-level firstName/lastName)
            const fullName = repDoc.personalInfo?.name || repDoc.firstName || '';
            const parts = fullName.trim().split(/\s+/);
            return {
              _id: repDoc._id,
              firstName: parts.slice(0, -1).join(' ') || fullName,
              lastName: parts.length > 1 ? parts[parts.length - 1] : '',
              email: repDoc.personalInfo?.email || repDoc.email,
              phone: repDoc.personalInfo?.phone || repDoc.phone
            };
          })() : null
        };
      });

      const totals = enriched.reduce(
        (acc, r) => {
          acc.amount += r.amount || 0;
          acc.repShare += r.repShare || 0;
          acc.harxShare += r.harxShare || 0;
          acc.countByType[r.type] = (acc.countByType[r.type] || 0) + 1;
          acc.countByStatus[r.status] = (acc.countByStatus[r.status] || 0) + 1;
          return acc;
        },
        { amount: 0, repShare: 0, harxShare: 0, countByType: {}, countByStatus: {} }
      );

      res.status(200).json({
        success: true,
        data: enriched,
        totals: {
          amount: Number(totals.amount.toFixed(2)),
          repShare: Number(totals.repShare.toFixed(2)),
          harxShare: Number(totals.harxShare.toFixed(2)),
          countByType: totals.countByType,
          countByStatus: totals.countByStatus,
          count: enriched.length
        }
      });
    } catch (err) {
      console.error('Error fetching company rep transactions:', err);
      res.status(500).json({ error: 'Failed to fetch company rep transactions' });
    }
  },

  // Award a manual bonus to a rep (tied to gig + company). Same 70/30 split,
  // same WalletCompany debit, fully idempotent on the provided bonusId.
  awardRepBonus: async (req, res) => {
    const { agentId, companyId, gigId, amount, bonusId, description } = req.body || {};
    if (!agentId || !companyId || positiveAmount(amount) === null) {
      return res.status(400).json({ error: 'agentId, companyId and positive amount are required' });
    }
    if (!(await guardCompanyAccess(req, res, companyId, OWNER_ONLY))) return;

    try {
      const repObjectId = mongoose.Types.ObjectId.isValid(agentId)
        ? new mongoose.Types.ObjectId(agentId)
        : agentId;
      const companyObjectId = mongoose.Types.ObjectId.isValid(companyId)
        ? new mongoose.Types.ObjectId(companyId)
        : companyId;
      const gigObjectId = gigId && mongoose.Types.ObjectId.isValid(gigId)
        ? new mongoose.Types.ObjectId(gigId)
        : undefined;

      const finalBonusId = String(bonusId || `BONUS-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);

      const repTx = await bookRepTransaction({
        type: 'bonus',
        sourceId: finalBonusId,
        repId: repObjectId,
        companyId: companyObjectId,
        gigId: gigObjectId,
        amount: Number(amount),
        description: description || `Bonus accordé — ${amount}€ (70% rep / 30% HARX)`
      });

      if (!repTx) {
        return res.status(409).json({ error: 'Bonus already booked or invalid input' });
      }

      await reconcileAgentEarnings(repObjectId).catch(() => null);

      res.status(200).json({ success: true, data: repTx });
    } catch (err) {
      console.error('Error awarding rep bonus:', err);
      res.status(500).json({ error: 'Failed to award bonus' });
    }
  },

  // Agent Specific Methods
  getAgentWallet: async (req, res) => {
    const { agentId } = req.params;
    if (!agentId) return res.status(400).json({ error: 'agentId is required' });
    if (!(await guardAgentSelf(req, res, agentId))) return;

    try {
      await reconcileAgentRewards(agentId);
      const wallet = await reconcileAgentEarnings(agentId);
      res.status(200).json({ success: true, data: wallet });
    } catch (err) {
      console.error('Error fetching agent wallet:', err);
      res.status(500).json({ error: 'Failed to fetch agent wallet' });
    }
  },

  getAgentWithdrawals: async (req, res) => {
    const { agentId } = req.params;
    if (!agentId) return res.status(400).json({ error: 'agentId is required' });
    if (!(await guardAgentSelf(req, res, agentId))) return;

    try {
      const withdrawals = await AgentWithdrawal.find({ agentId }).sort({ createdAt: -1 });
      res.status(200).json({ success: true, data: withdrawals });
    } catch (err) {
      console.error('Error fetching agent withdrawals:', err);
      res.status(500).json({ error: 'Failed to fetch agent withdrawals' });
    }
  },

  /** PAY-11: send a real, randomly-generated, short-lived SMS code before a withdrawal can be confirmed. */
  requestAgentWithdrawalOtp: async (req, res) => {
    const { agentId } = req.body || {};
    if (!agentId) {
      return res.status(400).json({ error: 'agentId is required' });
    }
    if (!(await guardAgentSelf(req, res, agentId))) return;

    try {
      const db = mongoose.connection.db;
      const agentDoc = await db.collection('agents').findOne({ _id: new mongoose.Types.ObjectId(agentId) });
      const phone = agentDoc?.personalInfo?.phone;
      if (!phone) {
        return res.status(400).json({ error: 'No phone number on file for this agent', code: 'NO_PHONE_ON_FILE' });
      }

      if (!config.twilioAccountSid || !config.twilioAuthToken || !config.twilioPhoneNumber) {
        console.error('Missing Twilio configuration for withdrawal OTP (TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN/TWILIO_PHONE_NUMBER)');
        return res.status(500).json({ error: 'SMS verification is not configured' });
      }

      const code = String(Math.floor(100000 + Math.random() * 900000));
      const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

      await AgentWithdrawalOtp.create({ agentId, code, expiresAt });

      const client = twilio(config.twilioAccountSid, config.twilioAuthToken);
      await client.messages.create({
        to: phone,
        from: config.twilioPhoneNumber,
        body: `HARX : votre code de confirmation de retrait est ${code}. Il expire dans 5 minutes.`,
      });

      res.status(200).json({ success: true, message: 'Code sent' });
    } catch (err) {
      console.error('Error sending withdrawal OTP:', err);
      res.status(500).json({ error: 'Failed to send verification code' });
    }
  },

  requestAgentWithdrawal: async (req, res) => {
    const { agentId, amount, method, methodDetails, description, companyId, code } = req.body || {};
    const MIN_WITHDRAWAL_AMOUNT = 1;
    if (!agentId || !amount || amount <= 0 || !method) {
      return res.status(400).json({ error: 'agentId, positive amount, and method are required' });
    }
    if (!(await guardAgentSelf(req, res, agentId))) return;

    const parsedAmount = parseFloat(amount);
    if (Number.isNaN(parsedAmount) || parsedAmount < MIN_WITHDRAWAL_AMOUNT) {
      return res.status(400).json({
        error: `Le montant minimum de retrait est de ${MIN_WITHDRAWAL_AMOUNT}€.`,
        code: 'MIN_WITHDRAWAL_NOT_MET',
        minAmount: MIN_WITHDRAWAL_AMOUNT
      });
    }

    if (!code || typeof code !== 'string') {
      return res.status(400).json({ error: 'Verification code is required', code: 'OTP_REQUIRED' });
    }

    try {
      // 0. Verify the SMS code sent by requestAgentWithdrawalOtp — the most
      // recent unconsumed, unexpired code for this agent must match exactly.
      const otp = await AgentWithdrawalOtp.findOne({
        agentId,
        consumedAt: null,
        expiresAt: { $gt: new Date() },
      }).sort({ createdAt: -1 });

      if (!otp || otp.code !== code.trim()) {
        return res.status(400).json({ error: 'Code de vérification incorrect ou expiré.', code: 'OTP_INVALID' });
      }
      otp.consumedAt = new Date();
      await otp.save();

      // 1. Book any missing commissions, then reconcile balance
      await reconcileAgentRewards(agentId);
      const wallet = await reconcileAgentEarnings(agentId);

      if (wallet.availableBalance < parsedAmount) {
        return res.status(400).json({ error: 'Insufficient available balance' });
      }

      // 2. Create withdrawal record
      const reference = `WTH-${Math.floor(100000 + Math.random() * 900000)}-${Date.now().toString().slice(-4)}`;

      const parsedCompanyId = companyId && mongoose.Types.ObjectId.isValid(companyId)
        ? new mongoose.Types.ObjectId(companyId)
        : undefined;

      const withdrawal = new AgentWithdrawal({
        agentId,
        companyId: parsedCompanyId,
        amount: parsedAmount,
        method,
        methodDetails,
        description: description || `Retrait via ${method}`,
        reference,
        status: 'pending'
      });
      await withdrawal.save();

      // 3. Reconcile again to update wallet state (deduct available, add pending)
      const updatedWallet = await reconcileAgentEarnings(agentId);

      res.status(200).json({ success: true, data: updatedWallet, withdrawal });
    } catch (err) {
      console.error('Error requesting withdrawal:', err);
      res.status(500).json({ error: 'Failed to request withdrawal' });
    }
  },

  // Company-side Agent Withdrawal Management
  getAgentWithdrawalsForCompany: async (req, res) => {
    const { companyId } = req.params;
    if (!(await guardCompanyAccess(req, res, companyId))) return;
    if (!companyId) return res.status(400).json({ error: 'companyId is required' });

    try {
      const companyObjectId = mongoose.Types.ObjectId.isValid(companyId) ? new mongoose.Types.ObjectId(companyId) : companyId;

      // Find withdrawals linked to this company or agents enrolled in this company's gigs
      // For now, let's look for withdrawals specifically tagged with this companyId
      const withdrawals = await AgentWithdrawal.find({
        companyId: companyObjectId,
        status: 'pending'
      }).sort({ createdAt: -1 });

      const db = mongoose.connection.db;
      const result = [];

      for (const w of withdrawals) {
        const agentDoc = await db.collection('agents').findOne({ _id: w.agentId });
        result.push({
          ...w.toObject(),
          agentName: agentDoc?.personalInfo?.name || 'Unknown Agent',
          agentEmail: agentDoc?.personalInfo?.email || ''
        });
      }

      res.status(200).json({ success: true, data: result });
    } catch (err) {
      console.error('Error fetching agent withdrawals for company:', err);
      res.status(500).json({ error: 'Failed to fetch agent withdrawals' });
    }
  },

  approveOrRefuseAgentWithdrawal: async (req, res) => {
    const { withdrawalId } = req.params;
    const { action } = req.body || {}; // action: 'approve' or 'refuse'

    if (!withdrawalId || !mongoose.Types.ObjectId.isValid(withdrawalId) || !['approve', 'refuse'].includes(action)) {
      return res.status(400).json({ error: "A valid withdrawalId and action ('approve' or 'refuse') are required" });
    }
    // Propriétaire de la société de l'appelant uniquement ; le retrait est ensuite cherché DANS cette société (jamais celui d'une autre,
    // jamais un retrait sans société enregistrée : propriété invérifiable).
    const access = await guardCompanyAccess(req, res, null, OWN_COMPANY_OWNER);
    if (!access) return;

    try {
      const companyObjectId = new mongoose.Types.ObjectId(String(access.companyId));
      // Atomique : seul un retrait EN ATTENTE est traité, une seule fois (plus de ré-approbation ni de retournement refus <-> approuvé).
      const withdrawal = await AgentWithdrawal.findOneAndUpdate(
        { _id: withdrawalId, companyId: companyObjectId, status: 'pending' },
        { $set: { status: action === 'approve' ? 'completed' : 'failed' } },
        { new: true }
      );
      if (!withdrawal) {
        const own = await AgentWithdrawal.findOne({ _id: withdrawalId, companyId: companyObjectId });
        return own
          ? res.status(409).json({ error: `Withdrawal already ${own.status}` })
          : res.status(404).json({ error: 'Withdrawal request not found' });
      }
      withdrawal.description = (withdrawal.description || '') + (action === 'approve' ? ' (Approuvé par la compagnie)' : ' (Refusé par la compagnie)');
      await withdrawal.save();

      // Trigger reconciliation for the agent to update their wallet (moving pending to completed/removed)
      await reconcileAgentEarnings(withdrawal.agentId);

      res.status(200).json({ success: true, data: withdrawal });
    } catch (err) {
      console.error('Error approving/refusing agent withdrawal:', err);
      res.status(500).json({ error: 'Failed to process withdrawal action' });
    }
  },

  triggerReconciliation: async (req, res) => {
    try {
      const { companyId } = req.params;
      if (!companyId || !mongoose.Types.ObjectId.isValid(String(companyId))) {
        return res.status(400).json({ error: 'Company ID is required' });
      }
      // Jeton de service (service des appels) : accepté pour toute société. Sinon : titulaire de CETTE société, refusé AVANT toute écriture.
      if (!req.serviceCaller) {
        const access = await guardCompanyAccess(req, res, companyId, { ownerOnly: true });
        if (!access) return;
        if (!takeReconcileSlot(String(companyId))) {
          return res.status(429).json({ error: 'Too many reconciliations for this company, retry shortly', code: 'RATE_LIMITED' });
        }
      }

      const zeroRateFix = await runReconciliationCoalesced(String(companyId), async () => {
        const fix = await correctZeroRateOvercharges(companyId);
        await reconcilePendingTransactions(companyId);
        await reconcileCallCharges(companyId);
        await reconcileCompanyRewards(companyId);
        await reconcileHarxEarnings();
        // Diffusé aux seules connexions de CETTE société (filtrage côté serveur, websocket/escrowUpdates.js).
        broadcastUpdate({ type: 'reconciliation_complete', companyId: String(companyId) });
        return fix;
      });

      res.status(200).json({
        success: true,
        message: 'Reconciliation triggered',
        zeroRateCommissionsReversed: zeroRateFix?.reversed || 0,
      });
    } catch (err) {
      console.error('Error triggering reconciliation:', err);
      res.status(500).json({ error: 'Failed to trigger reconciliation' });
    }
  },

  /** Company signals a client retraction on a validated sale. */
  // Company cancels an already-credited call commission, within its
  // cancellation window (reviewDeadlineAt — same country-based delay as a
  // sale's retraction window). The AI credits the call immediately; this
  // is the company's opt-out, not a pre-credit approval.
  cancelCallCommission: async (req, res) => {
    const { callId } = req.params;
    const { reason } = req.body || {};
    if (!callId) {
      return res.status(400).json({ error: 'callId is required' });
    }
    const access = await guardCompanyAccess(req, res, null, OWN_COMPANY_OWNER);
    if (!access) return;

    try {
      // La commission doit être celle de la société de l'appelant : celle d'une autre société est « introuvable ».
      const repTx = await RepTransaction.findOne({ type: 'call_validated', sourceId: String(callId), companyId: access.companyId });
      if (!repTx) {
        return res.status(404).json({ error: 'No call commission found for this call' });
      }
      if (repTx.status === 'reversed' || repTx.status === 'refused') {
        return res.status(409).json({ error: 'Commission already cancelled' });
      }
      if (repTx.reviewDeadlineAt && new Date(repTx.reviewDeadlineAt).getTime() <= Date.now()) {
        return res.status(410).json({ error: 'Cancellation window has expired for this call' });
      }

      // Atomique : un seul appelant fait passer la commission à « annulée » et déclenche le crédit (plus de double crédit par requêtes simultanées).
      const cancelled = await RepTransaction.findOneAndUpdate(
        { _id: repTx._id, companyId: access.companyId, status: { $nin: ['reversed', 'refused'] } },
        { $set: { status: 'reversed', companyDecision: 'contradicted', meta: { ...(repTx.meta || {}), cancelledAt: new Date(), cancelReason: reason || 'Annulé par l\'entreprise' } } },
        { new: true }
      );
      if (!cancelled) {
        return res.status(409).json({ error: 'Commission already cancelled' });
      }

      await WalletCompany.findOneAndUpdate(
        { companyId: cancelled.companyId },
        { $inc: { balance: cancelled.amount } },
        { upsert: true, setDefaultsOnInsert: true }
      );

      // Void the 30% HARX cut that was booked alongside the credit.
      await HarxCommission.deleteOne({ type: 'call_commission', callId: String(callId) });

      await reconcileAgentEarnings(cancelled.repId);

      res.status(200).json({ success: true, data: cancelled });
    } catch (err) {
      console.error('Error cancelling call commission:', err);
      res.status(500).json({ error: 'Failed to cancel call commission' });
    }
  },

  retractSale: async (req, res) => {
    const { transactionId } = req.params;
    const { companyId, reason } = req.body || {};

    if (!transactionId || !companyId) {
      return res.status(400).json({ error: 'transactionId and companyId are required' });
    }
    if (!(await guardCompanyAccess(req, res, companyId, OWNER_ONLY))) return;

    try {
      const { repTx } = await reverseSaleCommission({
        transactionDocId: transactionId,
        companyId,
        reason: reason || 'Rétractation client',
      });

      if (repTx?.repId) {
        await reconcileAgentEarnings(repTx.repId);
      }

      res.status(200).json({ success: true, data: repTx });
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) console.error('Error retracting sale:', err);
      res.status(status).json({ error: err.message || 'Failed to retract sale' });
    }
  },

  // Pending AI-prevalidated calls/sales the company hasn't decided on yet —
  // for the login popup (cahier de recette VAL-01).
  getPendingReviews: async (req, res) => {
    const { companyId } = req.params;
    if (!(await guardCompanyAccess(req, res, companyId))) return;
    if (!companyId) return res.status(400).json({ error: 'companyId is required' });
    try {
      const rows = await RepTransaction.find({ companyId, status: 'pending_review' })
        .sort({ reviewDeadlineAt: 1 })
        .lean();
      res.status(200).json({ success: true, data: rows });
    } catch (err) {
      console.error('Error fetching pending reviews:', err);
      res.status(500).json({ error: 'Failed to fetch pending reviews' });
    }
  },

  // AI-agreement rate (cahier de recette VAL-02): share of company decisions
  // that matched the AI's verdict, over the full volume since the start.
  // Rows resolved by timeout count neither for nor against (the company
  // never actually decided).
  getAiAgreementRate: async (req, res) => {
    const { companyId } = req.params;
    if (!(await guardCompanyAccess(req, res, companyId))) return;
    if (!companyId) return res.status(400).json({ error: 'companyId is required' });
    try {
      const data = await computeAiAgreementRate(companyId);
      res.status(200).json({ success: true, data });
    } catch (err) {
      console.error('Error computing AI agreement rate:', err);
      res.status(500).json({ error: 'Failed to compute AI agreement rate' });
    }
  },

  // VAL-03/VAL-04: turn AI-delegated validation on (refused below the 85%
  // threshold) or off.
  getAiDelegation: async (req, res) => {
    const { companyId } = req.params;
    if (!(await guardCompanyAccess(req, res, companyId))) return;
    if (!companyId) return res.status(400).json({ error: 'companyId is required' });
    try {
      const rate = await computeAiAgreementRate(companyId);
      const settings = await CompanyAiDelegation.findOne({ companyId }).lean();
      res.status(200).json({
        success: true,
        data: {
          enabled: settings?.enabled || false,
          auditFrequency: settings?.auditFrequency || 'weekly',
          threshold: AI_DELEGATION_THRESHOLD,
          ...rate
        }
      });
    } catch (err) {
      console.error('Error fetching AI delegation settings:', err);
      res.status(500).json({ error: 'Failed to fetch AI delegation settings' });
    }
  },

  setAiDelegation: async (req, res) => {
    const { companyId } = req.params;
    if (!(await guardCompanyAccess(req, res, companyId, OWNER_ONLY))) return;
    const { enabled } = req.body;
    if (!companyId || typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'companyId and a boolean enabled are required' });
    }
    try {
      if (enabled) {
        const rate = await computeAiAgreementRate(companyId);
        if (!(rate.agreementRate >= AI_DELEGATION_THRESHOLD)) {
          return res.status(400).json({
            error: 'AI_AGREEMENT_RATE_TOO_LOW',
            message: `Taux d'accord actuel ${rate.agreementRate ?? 0} % — le seuil de ${AI_DELEGATION_THRESHOLD} % n'est pas atteint.`,
            data: rate
          });
        }
      }

      const update = enabled
        ? { enabled: true, enabledAt: new Date(), disabledAt: null, disabledReason: null }
        : { enabled: false, disabledAt: new Date(), disabledReason: 'manual' };

      const settings = await CompanyAiDelegation.findOneAndUpdate(
        { companyId },
        { $set: update },
        { new: true, upsert: true, setDefaultsOnInsert: true }
      );
      res.status(200).json({ success: true, data: settings });
    } catch (err) {
      console.error('Error updating AI delegation settings:', err);
      res.status(500).json({ error: 'Failed to update AI delegation settings' });
    }
  },

  // VAL-03: this company's currently flagged audit rows, to review.
  getAiAudits: async (req, res) => {
    const { companyId } = req.params;
    if (!(await guardCompanyAccess(req, res, companyId))) return;
    if (!companyId) return res.status(400).json({ error: 'companyId is required' });
    try {
      const rows = await RepTransaction.find({ companyId, auditFlag: true, companyDecision: { $exists: false } })
        .sort({ createdAt: -1 })
        .lean();
      res.status(200).json({ success: true, data: rows });
    } catch (err) {
      console.error('Error fetching AI audits:', err);
      res.status(500).json({ error: 'Failed to fetch AI audits' });
    }
  },

  // VAL-05: the company confirms or contradicts an audited row. A
  // contradiction that drops the agreement rate below the threshold
  // auto-disables AI delegation.
  respondToAiAudit: async (req, res) => {
    const { repTransactionId } = req.params;
    const { confirm } = req.body || {}; // true = agrees with the AI, false = contradicts
    if (!repTransactionId || typeof confirm !== 'boolean') {
      return res.status(400).json({ error: 'repTransactionId and a boolean confirm are required' });
    }
    const access = await guardCompanyAccess(req, res, null, OWN_COMPANY_OWNER);
    if (!access) return;
    try {
      const repTx = await RepTransaction.findById(repTransactionId);
      // La ligne doit appartenir à la société de l'appelant : celle d'une autre société est « introuvable ».
      if (!repTx || !repTx.auditFlag || String(repTx.companyId) !== String(access.companyId)) {
        return res.status(404).json({ error: 'Audit row not found' });
      }
      if (repTx.companyDecision) {
        return res.status(409).json({ error: 'Audit already answered' });
      }

      repTx.companyDecision = confirm ? 'agreed' : 'contradicted';
      repTx.auditedAt = new Date();
      await repTx.save();

      let delegationDisabled = false;
      if (!confirm) {
        const rate = await computeAiAgreementRate(repTx.companyId);
        if (rate.agreementRate !== null && rate.agreementRate < AI_DELEGATION_THRESHOLD) {
          await CompanyAiDelegation.findOneAndUpdate(
            { companyId: repTx.companyId },
            { $set: { enabled: false, disabledAt: new Date(), disabledReason: 'audit_contradiction' } }
          );
          delegationDisabled = true;
        }
      }

      res.status(200).json({ success: true, data: { repTransaction: repTx, delegationDisabled } });
    } catch (err) {
      console.error('Error responding to AI audit:', err);
      res.status(500).json({ error: 'Failed to respond to AI audit' });
    }
  },

  /** APL-09: company approves/refuses a REP-declared callback/appointment held as pending_review. */
  approveOrRefuseCallCommission: async (req, res) => {
    const { repTransactionId } = req.params;
    const { action } = req.body || {}; // 'approve' or 'refuse'
    if (!repTransactionId || (action !== 'approve' && action !== 'refuse')) {
      return res.status(400).json({ error: 'repTransactionId and action ("approve"|"refuse") are required' });
    }
    const access = await guardCompanyAccess(req, res, null, OWN_COMPANY_OWNER);
    if (!access) return;
    try {
      const repTx = await RepTransaction.findById(repTransactionId);
      // La commission doit être celle de la société de l'appelant : celle d'une autre société est « introuvable ».
      if (!repTx || repTx.type !== 'call_validated' || String(repTx.companyId) !== String(access.companyId)) {
        return res.status(404).json({ error: 'Call commission not found' });
      }
      if (repTx.status !== 'pending_review') {
        return res.status(409).json({ error: 'This commission is not awaiting review' });
      }

      const resolved = await resolvePendingReview(repTx, action);
      res.status(200).json({ success: true, data: resolved });
    } catch (err) {
      console.error('Error approving/refusing call commission:', err);
      res.status(500).json({ error: 'Failed to process call commission decision' });
    }
  },

  // Commissions de la PLATEFORME (toutes sociétés) : aucune société n'y a droit. Réservé aux identifiants listés dans HARX_ADMIN_USER_IDS
  // (virgules) ; variable absente ou vide : fermé pour tout le monde (aucun appelant connu dans les fronts lus).
  getHarxCommissions: async (req, res) => {
    const uid = req.user && (req.user.userId || req.user.id);
    const admins = String(process.env.HARX_ADMIN_USER_IDS || '').split(',').map((v) => v.trim()).filter(Boolean);
    if (!uid) return res.status(401).json({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
    if (!admins.includes(String(uid))) return res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
    try {
      const commissions = await HarxCommission.find({}).sort({ createdAt: -1 });
      res.status(200).json({ success: true, data: commissions });
    } catch (err) {
      console.error('Error fetching Harx commissions:', err);
      res.status(500).json({ error: 'Failed to fetch Harx commissions' });
    }
  },

  /** Broadcast en temps réel quand l'analyse IA d'un appel est terminée. */
  broadcastCallAnalysisComplete: async (req, res) => {
    const {
      callId,
      repId,
      companyId,
      leadName,
      ai_call_status,
      validByAI,
      completedAt,
    } = req.body || {};

    if (!callId || !repId) {
      return res.status(400).json({ error: 'callId and repId are required' });
    }
    // Utilisateur (pas le service des appels) : il doit nommer SA société, contrôlée avant toute diffusion, et le `repId` qu'il fournit
    // est IGNORÉ (rien ne prouve que ce rep est de sa société) : l'évènement ne part qu'aux connexions de sa société, jamais à un agent.
    // Seul le service des appels (jeton de service) peut adresser l'évènement à un agent.
    if (!req.serviceCaller && !(await guardCompanyAccess(req, res, companyId))) return;

    broadcastUpdate({
      type: 'call_analysis_complete',
      callId: String(callId),
      repId: req.serviceCaller ? String(repId) : undefined,
      companyId: companyId ? String(companyId) : undefined,
      leadName: leadName || 'Client',
      ai_call_status: ai_call_status || 'scored',
      validByAI: validByAI === true ? true : validByAI === false ? false : null,
      completedAt: completedAt || new Date().toISOString(),
    });

    res.status(200).json({ success: true });
  },

  /** Broadcast en temps réel quand un rep signale une analyse bloquée. */
  broadcastCallAnalysisHelp: async (req, res) => {
    const { companyId, callId, repName, leadName, message, requestedAt, requestCount } = req.body || {};
    if (!companyId || !callId) {
      return res.status(400).json({ error: 'companyId and callId are required' });
    }
    if (!req.serviceCaller && !(await guardCompanyAccess(req, res, companyId))) return;

    broadcastUpdate({
      type: 'call_analysis_help_requested',
      companyId: String(companyId),
      callId: String(callId),
      repName: repName || 'Rep',
      leadName: leadName || 'Client',
      message:
        message ||
        `Le rep ${repName || 'Rep'} signale une analyse bloquée pour l'appel avec ${leadName || 'Client'}.`,
      requestedAt: requestedAt || new Date().toISOString(),
      requestCount: requestCount || 1,
    });

    res.status(200).json({ success: true });
  },
};
