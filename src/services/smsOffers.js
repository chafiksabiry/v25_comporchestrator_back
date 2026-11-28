import { blockCentsFor } from './nomadOffers.js';

/**
 * Packs de SMS (maquette SMS validée le 28/11/2026) : solde de SMS SÉPARÉ des minutes, 0 SMS inclus (NOMAD et NOMAD Traveler).
 *  - tranche de 30 SMS = 5 (€, $, £) ; 8 $ CA en dollars canadiens (même règle que les minutes : blockCentsFor) ;
 *  - choix 60 / 150 / 300 SMS = 10 / 25 / 50 (au prorata en dollars canadiens : 16 / 40 / 80) ;
 *  - aucun prix à l'unité affiché ; paiement Stripe seulement (Checkout, price_data), sans code promo.
 * Chaque partie envoyée décompte 1 SMS ; les SMS reçus sont gratuits ; solde 0 : envoi bloqué.
 */
export const SMS_BLOCK = Object.freeze({ sms: 30 });
export const SMS_PACKS = Object.freeze([60, 150, 300]);
export const DEFAULT_SMS_PACK = 150;
export const MAX_SMS_PER_PURCHASE = 3000;
export const SMS_INCLUDED = 0;

/** Prix (centimes) de `sms` SMS dans `currency` : multiple positif de 30, au plus MAX_SMS_PER_PURCHASE ; sinon null (refusé). */
export function smsBlockPriceCents(sms, currency = 'EUR') {
  const qty = Number(sms);
  if (!Number.isInteger(qty) || qty <= 0 || qty > MAX_SMS_PER_PURCHASE || qty % SMS_BLOCK.sms !== 0) return null;
  return (qty / SMS_BLOCK.sms) * blockCentsFor(currency);
}

/** Les trois packs proposés, au prix de la devise. */
export const smsPacksFor = (currency) => SMS_PACKS.map((sms) => ({ sms, priceCents: smsBlockPriceCents(sms, currency) }));
