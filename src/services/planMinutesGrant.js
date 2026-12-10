import mongoose from 'mongoose';
import MinutesCompany from '../models/MinutesCompany.js';
import { Subscription } from '../models/Subscription.js';
import { stripeService } from './stripeService.js';
import { isInboundOnlyIncludedTier, tierOfPlan } from './nomadCredit.js';

/**
 * Monthly communication minutes from plan metadata
 * ("COMMUNICATION MINUTES Included"). No plan-name default.
 */
export function resolvePlanCommunicationMinutes(plan) {
  if (!plan) return 0;
  const fromMeta = stripeService.extractStripeProductLimits({ metadata: plan.metadata });
  if (fromMeta.communicationMinutes != null) return fromMeta.communicationMinutes;
  const fromPlan = Number(plan.communicationMinutes);
  if (Number.isFinite(fromPlan) && fromPlan > 0) return Math.round(fromPlan);
  return 0;
}

function toCompanyObjectId(companyId) {
  const s = String(companyId || '').trim();
  if (!s || !mongoose.Types.ObjectId.isValid(s)) return null;
  return new mongoose.Types.ObjectId(s);
}

function periodGrantKey(subscription) {
  const subRef = subscription.stripeSubscriptionId || String(subscription._id);
  const periodStart = subscription.currentPeriodStart
    ? new Date(subscription.currentPeriodStart).toISOString()
    : 'unknown';
  return `${subRef}:${periodStart}`;
}

async function ensureMinutesWallet(companyId) {
  const oid = toCompanyObjectId(companyId);
  if (!oid) return null;
  let wallet = await MinutesCompany.findOne({ companyId: oid });
  if (!wallet) {
    wallet = await MinutesCompany.create({
      companyId: oid,
      minutes: 0,
      purchasedMinutes: 0,
      consumedSeconds: 0,
      planMinutesGranted: 0,
      planGrantKeys: [],
    });
  }
  return wallet;
}

function creditDateFromGrantKey(grantKey, fallback) {
  const iso = String(grantKey || '').includes(':')
    ? String(grantKey).slice(String(grantKey).indexOf(':') + 1)
    : '';
  const parsed = Date.parse(iso);
  if (!Number.isNaN(parsed)) return new Date(parsed);
  return fallback || new Date();
}

/**
 * One ledger row per period already granted, dated at that period start.
 *
 * Pushes one grantKey at a time with the "not already present" check baked
 * into the same atomic updateOne filter — a read-then-push of the whole
 * batch would race with a concurrent caller (e.g. the Stripe webhook firing
 * alongside the frontend's post-checkout confirm call) and could duplicate
 * a row between the read and the write.
 */
async function backfillPlanCredits(companyId, { allowance, planName }) {
  if (allowance <= 0) return;
  const wallet = await MinutesCompany.findOne({ companyId }, { planGrantKeys: 1 });
  if (!wallet) return;
  for (const grantKey of wallet.planGrantKeys || []) {
    if (!grantKey) continue;
    await MinutesCompany.updateOne(
      { companyId, 'credits.grantKey': { $ne: grantKey } },
      {
        $push: {
          credits: {
            at: creditDateFromGrantKey(grantKey),
            minutes: allowance,
            planName: planName || '',
            kind: 'plan',
            grantKey,
          },
        },
      }
    );
  }
}

/**
 * Idempotently credit the plan's included communication minutes for the
 * current subscription period (active or trialing).
 *
 * @returns {{ granted: boolean, allowance: number, minutes: number, planName?: string, grantKey?: string }}
 */
export async function ensurePlanMinutesGranted(companyId) {
  const oid = toCompanyObjectId(companyId);
  if (!oid) {
    return { granted: false, allowance: 0, minutes: 0 };
  }

  const subscription = await Subscription.findOne({
    companyId: String(companyId),
    status: { $in: ['active', 'trialing'] },
  }).populate('planId');

  if (!subscription?.planId) {
    const wallet = await ensureMinutesWallet(companyId);
    return {
      granted: false,
      allowance: 0,
      minutes: typeof wallet?.minutes === 'number' ? wallet.minutes : 0,
    };
  }

  let plan = subscription.planId;

  // Refresh communicationMinutes from Stripe when missing on the DB plan
  if (
    (!Number.isFinite(Number(plan.communicationMinutes)) || Number(plan.communicationMinutes) <= 0) &&
    plan.stripePriceId &&
    stripeService.isConfigured()
  ) {
    try {
      const price = await stripeService.retrievePriceWithProduct(plan.stripePriceId);
      const product = price?.product;
      if (product && typeof product === 'object') {
        const limits = stripeService.extractStripeProductLimits(product);
        if (limits.communicationMinutes != null) {
          plan.communicationMinutes = limits.communicationMinutes;
          if (typeof plan.save === 'function') {
            await plan.save().catch(() => null);
          }
        }
      }
    } catch (err) {
      console.warn('[planMinutes] Stripe limits refresh failed:', err?.message || err);
    }
  }

  const allowance = resolvePlanCommunicationMinutes(plan);
  const planName = String(plan.name || '');
  const grantKey = periodGrantKey(subscription);
  const grantedAt = subscription.currentPeriodStart
    ? new Date(subscription.currentPeriodStart)
    : new Date();

  await ensureMinutesWallet(companyId);

  if (allowance <= 0) {
    const wallet = await MinutesCompany.findOne({ companyId: oid });
    return {
      granted: false,
      allowance: 0,
      minutes: typeof wallet?.minutes === 'number' ? wallet.minutes : 0,
      planName,
      grantKey,
    };
  }

  // NOMAD (10/12/2026) : les minutes incluses ne couvrent que les appels reçus : versées à part (remises à `allowance` à chaque période,
  // jamais ajoutées au crédit d'appels), une fois par période (même clé d'idempotence).
  if (isInboundOnlyIncludedTier(tierOfPlan(plan))) {
    const inbound = await MinutesCompany.findOneAndUpdate(
      { companyId: oid, planGrantKeys: { $ne: grantKey } },
      {
        $set: { includedInboundMinutes: allowance },
        $inc: { planMinutesGranted: allowance },
        $addToSet: { planGrantKeys: grantKey },
        $push: { credits: { at: grantedAt, minutes: allowance, planName, kind: 'plan_inbound', grantKey } },
      },
      { new: true }
    );
    const wallet = inbound || (await MinutesCompany.findOne({ companyId: oid }));
    if (inbound) console.log(`[planMinutes] ${allowance} min reçues incluses pour l'entreprise ${companyId} (${planName}) key=${grantKey}`);
    return {
      granted: Boolean(inbound),
      allowance,
      minutes: typeof wallet?.minutes === 'number' ? wallet.minutes : 0,
      includedInboundMinutes: Number(wallet?.includedInboundMinutes) || 0,
      planName,
      grantKey,
      ...(inbound ? { grantedAt } : { alreadyGranted: true }),
    };
  }

  // Atomic idempotent credit for this billing/trial period
  const updated = await MinutesCompany.findOneAndUpdate(
    { companyId: oid, planGrantKeys: { $ne: grantKey } },
    {
      $inc: {
        minutes: allowance,
        planMinutesGranted: allowance,
      },
      $addToSet: { planGrantKeys: grantKey },
    },
    { new: true }
  );

  if (updated) {
    await backfillPlanCredits(oid, { allowance, planName });
    console.log(
      `[planMinutes] Granted ${allowance} min to company ${companyId} (${planName}) key=${grantKey}`
    );
    return {
      granted: true,
      allowance,
      minutes: updated.minutes,
      planName,
      grantKey,
      grantedAt,
      planMinutesGranted: updated.planMinutesGranted,
    };
  }

  await backfillPlanCredits(oid, { allowance, planName });
  const wallet = await MinutesCompany.findOne({ companyId: oid });
  return {
    granted: false,
    allowance,
    minutes: typeof wallet?.minutes === 'number' ? wallet.minutes : 0,
    planName,
    grantKey,
    planMinutesGranted: wallet?.planMinutesGranted || 0,
    alreadyGranted: true,
  };
}
