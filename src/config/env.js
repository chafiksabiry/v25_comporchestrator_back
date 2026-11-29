import dotenv from 'dotenv';

// Load .env file silently (won't throw if file is missing)
dotenv.config({ silent: true });

export const config = {
  port: process.env.PORT || 3003,
  nodeEnv: process.env.NODE_ENV,
  mongodbUri: process.env.MONGODB_URI,
  telnyxApiKey: process.env.TELNYX_API_KEY,
  telnyxPublicKey: process.env.TELNYX_PUBLIC_KEY,
  telnyxConnectionId: process.env.TELNYX_CONNECTION_ID,
  baseUrl: process.env.BASE_URL,
  webhookSecret: process.env.TELNYX_WEBHOOK_SECRET,
  // Délai d'expiration pour les requirement groups (90 jours par défaut)
  requirementGroupExpiration: parseInt(process.env.REQUIREMENT_GROUP_EXPIRATION) || 90 * 24 * 60 * 60 * 1000,
  twilioAccountSid: process.env.TWILIO_ACCOUNT_SID,
  twilioAuthToken: process.env.TWILIO_AUTH_TOKEN,
  twilioPhoneNumber: process.env.TWILIO_PHONE_NUMBER,
  stripeSecretKey: process.env.STRIPE_SECRET_KEY,
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
  /** Public API base injected into stripe-return.html (?apiBase=). Must include /api. */
  publicApiBaseUrl: (
    process.env.PUBLIC_API_BASE_URL
    || process.env.API_BASE_URL
    || 'https://v25comporchestratorback-production.up.railway.app/api'
  ).replace(/\/$/, ''),
  stripeReturnBaseUrl: (
    process.env.STRIPE_RETURN_BASE_URL
    || process.env.PAYPAL_RETURN_BASE_URL
    || 'https://harxv25comporchestratorfront.netlify.app'
  ).replace(/\/$/, ''),
  paypalClientId: process.env.PAYPAL_CLIENT_ID,
  paypalClientSecret: process.env.PAYPAL_CLIENT_SECRET,
  paypalMode: (process.env.PAYPAL_MODE || 'sandbox').toLowerCase(),
  stripePriceStarter: process.env.STRIPE_PRICE_STARTER || 'price_starter_placeholder',
  stripePriceGrowth: process.env.STRIPE_PRICE_GROWTH || 'price_growth_placeholder',
  stripePriceScale: process.env.STRIPE_PRICE_SCALE || 'price_scale_placeholder',
  // PAY-19: recurring monthly price charged once a phone line's 15-day free
  // trial ends. Distinct from PHONE_LINE_SETUP_FEE_CENTS (one-shot, paid at
  // acquisition for non-trial lines).
  stripePricePhoneLine: process.env.STRIPE_PRICE_PHONE_LINE || 'price_phone_line_placeholder',
  // Abonnement mensuel par ligne (offres Call Centre) : produit « Ligne téléphonique — Abonnement mensuel » ; à défaut,
  // déduit du prix STRIPE_PRICE_PHONE_LINE ci-dessus.
  stripeProductPhoneLine: process.env.STRIPE_PRODUCT_PHONE_LINE || '',
  // Repli du prix mensuel d'une ligne supplémentaire des offres CLOUD quand le produit Stripe de l'offre ne porte pas
  // `phone_line_price_cents` (décision du 18/11/2026 : 14,99 € TTC). La source normale reste la métadonnée Stripe.
  // Nom neuf, volontairement : PHONE_LINE_MONTHLY_PRICE_CENTS existe déjà en recette (valeur héritée, probablement 999) et n'est plus
  // lu par le code. Vide ou invalide : 1499.
  phoneLineFallbackPriceCents: process.env.PHONE_LINE_FALLBACK_PRICE_CENTS,
  // Royaume-Uni : dossier réglementaire Twilio « United Kingdom: Local - Business » (approuvé) et son adresse. Tant que ces deux
  // variables sont vides, la recherche de numéros +44 répond « dossier requis » (rien n'est vendu sans dossier approuvé).
  // Numéros de l'inventaire Twilio à ne JAMAIS proposer à la vente (numéros propres de HARX, séparés par des virgules, format E.164).
  // TWILIO_INVENTORY_EXCLUDE_EXTRA complète la liste sans réécrire la variable existante (27/11/2026 : numéros d'essai US, CA, UK de la recette,
  // compte Twilio partagé avec la production).
  twilioInventoryExclude: [process.env.TWILIO_INVENTORY_EXCLUDE, process.env.TWILIO_INVENTORY_EXCLUDE_EXTRA].map((v) => String(v || '')).join(',')
    .split(',').map((x) => x.trim()).filter(Boolean),
  twilioGbBundleSid: process.env.TWILIO_GB_BUNDLE_SID || '',
  twilioGbAddressSid: process.env.TWILIO_GB_ADDRESS_SID || '',
  // Mobile britannique +447 (29/11/2026) : dossier Twilio « United Kingdom: Mobile » approuvé et, s'il en exige une, son adresse.
  // Twilio refuse l'achat d'un +447 sans dossier (21649 « Bundle required … GB MOBILE »).
  twilioGbMobileBundleSid: process.env.TWILIO_GB_MOBILE_BUNDLE_SID || '',
  twilioGbMobileAddressSid: process.env.TWILIO_GB_MOBILE_ADDRESS_SID || '',
  twilioFrenchBundleSid: process.env.TWILIO_FRENCH_BUNDLE_SID || 'BUf007aeefc1a71ad9ac096a4d205563b0',
  twilioFrenchAddressSid: process.env.TWILIO_FRENCH_ADDRESS_SID || 'ADfa022505e9b0433a23c8b4f6e56cf15a',
  // Dossier « France: National - Business » (approuvé) et son adresse : requis pour les numéros que Twilio classe « national » (ex. +33 1 62 04).
  // Clés de notification push Twilio (console Twilio > Voice > Push Credentials) : APNs VoIP pour iOS, FCM pour Android.
  twilioPushCredentialSidIos: process.env.TWILIO_PUSH_CREDENTIAL_SID_IOS || '',
  twilioPushCredentialSidAndroid: process.env.TWILIO_PUSH_CREDENTIAL_SID_ANDROID || '',
  twilioFrenchNationalBundleSid: process.env.TWILIO_FRENCH_NATIONAL_BUNDLE_SID || 'BUe5aead3361e804e3aa18d455178dd069',
  twilioFrenchNationalAddressSid: process.env.TWILIO_FRENCH_NATIONAL_ADDRESS_SID || 'AD5d0160ef54cf901e419ac73e873b970e'
};