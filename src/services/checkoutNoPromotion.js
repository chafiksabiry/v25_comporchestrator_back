/**
 * Paiement d'abonnement : aucune remise imposée par le serveur (décision du fondateur, 22/11/2026 : tarification simple, le prix payé
 * est le prix du catalogue). Exception décidée le 18/12/2026 : le champ de code Stripe est affiché pour que le fondateur teste la
 * production avec son code personnel à 100 % ; aucun autre code public n'est actif. `discounts` reste retiré.
 */
export function withoutPromotion(params) {
  const { discounts: _discounts, allow_promotion_codes: _allow, ...rest } = params;
  return { ...rest, allow_promotion_codes: true };
}
