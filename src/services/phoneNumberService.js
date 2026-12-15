import { buildLocalSearchOptions, buildPrefixSearchOptions } from './numberSearchOptions.js';
import { stampJourneyLater } from './signupJourney.js';
import { frenchZoneFor, frenchZonePrefix, zoneOfFrenchNumber } from './frenchZones.js';
import { addressSidFromAssignments, isRejectedRange, rememberRejectedRange } from './rejectedNumberRanges.js';
import { countryOfE164 } from '../utils/e164Country.js';
import { sameNumberZone } from '../utils/numberZone.js';
import { PhoneNumber } from '../models/PhoneNumber.js';
import { cancelLineSubscription } from './phoneLineSubscription.js';
import { config } from '../config/env.js';
import { resolveGbMobileBundle } from './gbMobileBundle.js';
import { foreignHarxHost, inboundWebhookUrls } from './inboundWebhook.js';
import { smsCapable, smsWebhookUrls } from './smsLine.js';
import { isPremiumRate } from './outboundDestinations.js';
import telnyx from 'telnyx';
import twilio from 'twilio';
import axios from 'axios';
import FormData from 'form-data';
import mongoose from 'mongoose';
import { heldNumbers } from './inventoryHolders.js';
import { configuredTrialNumbers } from './trialCall/config.js';

/**
 * Pays où Twilio n'exige AUCUN dossier réglementaire (Regulatory Bundle) pour acheter un numéro local : ils ne figurent pas dans la
 * liste des pays à exigences de Twilio (https://www.twilio.com/en-us/guidelines/regulatory, qui liste la France et le Royaume-Uni).
 * L'API Regulations de Twilio renvoie pourtant des régulations pour ces pays (dossiers facultatifs) : sans cette liste, la recherche,
 * la disponibilité Nomad Solo et le contrôle avant paiement les bloquaient à tort (« regulatory »). +1 couvre les deux pays.
 */
export const NO_LOCAL_BUNDLE_COUNTRIES = Object.freeze(['US', 'CA']);

/** Nom convivial donné par la plateforme aux numéros qu'elle achète : sert à reconnaître l'inventaire proposable. */
export const INVENTORY_FRIENDLY_PREFIX = 'Gig Number:';

/** Réglages voix d'un numéro de l'inventaire relevés à sa prise, rétablis s'il est remis en stock (voir returnToInventory). */
const INVENTORY_STOCK_FIELDS = ['friendlyName', 'voiceUrl', 'voiceMethod', 'voiceFallbackUrl', 'voiceApplicationSid', 'statusCallback', 'smsUrl', 'smsMethod'];

const inventoryStockSnapshot = (n) => {
  const snap = { sid: n?.sid || null, claimedAt: new Date().toISOString() };
  for (const field of INVENTORY_STOCK_FIELDS) {
    if (n && field in n) snap[field] = n[field] ?? '';
  }
  return snap;
};

/**
 * SMS (maquette validée le 28/11/2026) : numéros proposés AVEC SMS en plus des numéros sans SMS, dans une seule liste :
 *  - France : +339 (non géographiques, dossier « France: National - Business ») en plus des géographiques +331–5 (sans SMS) ;
 *  - Royaume-Uni : mobiles +447 (jamais +4470) en plus des géographiques (sans SMS) ;
 *  - États-Unis / Canada : capacité lue chez Twilio (tous avec SMS).
 * Les 09 ne sont pas géographiques : une recherche par ville les ajoute quand même.
 */
export const isFrenchSmsNumber = (e164) => /^\+339\d{8}$/.test(String(e164 || ''));
export const isUkMobileNumber = (e164) => /^\+447[1-9]\d{8}$/.test(String(e164 || '')) && !isPremiumRate(String(e164));

/** Alterne numéros avec et sans SMS (les deux options visibles en tête de liste), ordre conservé dans chaque groupe. */
export function interleaveBySms(numbers) {
  const withSms = numbers.filter((n) => n.sms);
  const without = numbers.filter((n) => !n.sms);
  if (!withSms.length || !without.length) return numbers;
  const out = [];
  for (let i = 0; i < Math.max(withSms.length, without.length); i++) {
    if (withSms[i]) out.push(withSms[i]);
    if (without[i]) out.push(without[i]);
  }
  return out;
}

/** Nombre de numéros d'une zone française en dessous duquel la recherche par ville est complétée par le préfixe de la zone. */
export const MIN_ZONE_RESULTS = 12;

class PhoneNumberService {
  constructor() {
    if (!config.telnyxApiKey) {
      throw new Error('TELNYX_API_KEY is not defined in environment variables');
    }
    this.telnyxClient = telnyx(config.telnyxApiKey);
    if (!config.twilioAccountSid || !config.twilioAuthToken) {
      throw new Error('TWILIO credentials are not defined in environment variables');
    }
    this.twilioClient = twilio(config.twilioAccountSid, config.twilioAuthToken);
  }

  /**
   * Telnyx account credit available to place a number order.
   * Returns null when the balance endpoint cannot be read.
   */
  async getTelnyxAvailableCredit() {
    const response = await axios.get('https://api.telnyx.com/v2/balance', {
      headers: { Authorization: `Bearer ${config.telnyxApiKey}` },
      timeout: 8000
    });
    const data = response.data?.data || response.data || {};
    const amount = Number(data.available_credit ?? data.balance);
    return Number.isFinite(amount) ? amount : null;
  }

  /**
   * A US local order costs about 2 USD on Telnyx. Refuse before Stripe/PayPal
   * when the operator account cannot cover that, so the customer is not charged
   * and then refunded.
   */
  async assertTelnyxCanOrderNumber(minCredit = 2) {
    const available = await this.getTelnyxAvailableCredit();
    if (available == null) return;
    if (available < minCredit) {
      const err = new Error("L'achat de numéro est temporairement indisponible.");
      err.code = 'TELNYX_INSUFFICIENT_CREDIT';
      err.availableCredit = available;
      err.requiredCredit = minCredit;
      throw err;
    }
  }

  async searchAvailableNumbers({ countryCode, type: reqType, features, limit }) {
    try {
      const cc = String(countryCode || '').toUpperCase();
      if (cc === 'FR') {
        throw new Error('France phone numbers must be searched via Twilio (use /search/twilio)');
      }

      console.log(`🔍 Searching Telnyx numbers for country: ${countryCode}`);
      
      const searchType = async (type) => {
        const response = await this.telnyxClient.availablePhoneNumbers.list({
          filter: {
            country_code: countryCode,
            features: ['voice'],
            phone_number_type: type
          }
        });
        return (response.data || []).map(number => ({
          ...number,
          type: type
        }));
      };

      return await searchType('local');
    } catch (error) {
      console.error('❌ Error searching Telnyx numbers:', error);
      throw error;
    }
  }

  async purchaseNumber(phoneNumber, provider, gigId, requirementGroupId, companyId, options = {}) {
    if (!companyId) {
      throw new Error('companyId is required to purchase a number');
    }

    // France is Twilio-only — never route +33 through Telnyx.
    const resolvedProvider =
      String(phoneNumber || '').replace(/[^\d+]/g, '').startsWith('+33')
        ? 'twilio'
        : provider;

    try {
      if (resolvedProvider === 'twilio') {
        return await this.purchaseTwilioNumber(phoneNumber, null, gigId, companyId, options);
      } else if (resolvedProvider === 'telnyx') {
        // 1. Créer la commande avec le requirement group
        const orderData = {
          phone_numbers: [
            {
              phone_number: phoneNumber
            }
          ]
        };

        if (requirementGroupId) {
          orderData.phone_numbers[0].requirement_group_id = requirementGroupId;
        }

        // 2. Envoyer la commande à Telnyx
        const response = await this.telnyxClient.numberOrders.create(orderData);
        console.log('📝 Telnyx response:', response.data);

        if (!response.data) {
          throw new Error('Invalid response from Telnyx');
        }

        // 3. Sauvegarder en DB avec le statut Telnyx
        const phoneNumberData = {
          phoneNumber: phoneNumber,
          provider: 'telnyx',
          // The order is placed. HARX treats a purchased line as active
          // instead of leaving Telnyx's initial "pending" on the document.
          status: 'active',
          gigId,
          companyId,
          orderId: response.data.id,
          telnyxId: response.data.phone_numbers[0]?.id,
          features: {
            voice: true,
            sms: false,
            mms: false
          },
          // Lignes à abonnement mensuel uniquement : prix payé, devise, paiement et marqueur. Les autres lignes Telnyx
          // gardent exactement leur enregistrement actuel.
          ...(options.billingModel === 'monthly'
            ? {
                billingModel: 'monthly',
                billingStatus: 'pending',
                price: typeof options.price === 'number' ? options.price : 0,
                currency: typeof options.currency === 'string' && options.currency ? options.currency.toUpperCase() : 'EUR',
                ...(options.paymentRef ? { paymentRef: options.paymentRef } : {}),
              }
            : {}),
          ...(options.assignedRole ? { assignedRole: options.assignedRole, assignedAgentId: options.assignedAgentId || null, assignedAt: options.assignedAt || null } : {})
        };

        const newPhoneNumber = new PhoneNumber(phoneNumberData);
        await newPhoneNumber.save();
        // Parcours d'inscription du titulaire : numéro choisi (première fois seulement, jamais bloquant).
        stampJourneyLater({ companyId }, 'number_chosen');

        // 4. Retourner la réponse Telnyx (ligne mensuelle : avec l'id de la ligne HARX, pour son abonnement)
        return options.billingModel === 'monthly' ? { ...response.data, _id: newPhoneNumber._id } : response.data;
      } else {
        throw new Error(`Unsupported provider: ${resolvedProvider}`);
      }
    } catch (error) {
      console.error('❌ Error purchasing number:', error);

      if (error.raw) {
        const errorCode = error.raw.code || (error.raw.errors && error.raw.errors[0]?.code);
        const errorMessage = error.raw.message || (error.raw.errors && error.raw.errors[0]?.detail) || error.message || 'Failed to purchase number';
        const creditShort = errorCode === 'insufficient_funds'
          || /not enough credit|insufficient funds|insufficient balance/i.test(String(errorMessage));

        if (creditShort) {
          const err = new Error("L'achat de cette ligne est impossible pour le moment : le compte opérateur n'a pas assez de crédit.");
          err.code = 'TELNYX_INSUFFICIENT_CREDIT';
          throw err;
        }

        switch (errorCode) {
          case 'number_already_registered':
            throw new Error('This number already exists in your account');
          case 'number_not_available':
            throw new Error('This number is no longer available');
          default:
            throw new Error(errorMessage);
        }
      }

      throw error;
    }
  }

  async searchTwilioNumbers(searchParams) {
    const countryCode = (searchParams.countryCode || 'US').toString().toUpperCase();
    // Hard floor at 50 — Twilio AvailablePhoneNumbers defaults to a tiny page
    // (~10) when under-requested, which empties the buy UI after filtering.
    const limit = Math.min(Math.max(parseInt(searchParams.limit, 10) || 50, 50), 100);
    const areaCode = searchParams.areaCode;

    // Chercher dans le catalogue Twilio n'exige aucun dossier réglementaire : AvailablePhoneNumbers n'a pas de paramètre Bundle
    // (https://www.twilio.com/docs/phone-numbers/api/availablephonenumberlocal-resource). Le dossier et l'adresse ne servent qu'à
    // l'ACHAT (IncomingPhoneNumbers : BundleSid / AddressSid, https://www.twilio.com/docs/phone-numbers/api/incomingphonenumber-resource) :
    // ils sont attachés dans purchaseTwilioNumber, et le contrôle avant paiement (initLineCheckout) reste en place. Règle du fondateur :
    // proposer les numéros du stock (marqués), puis ceux à acheter chez Twilio.

    const mapNumber = (number) => ({
      phoneNumber: number.phoneNumber,
      friendlyName: number.friendlyName,
      locality: number.locality,
      region: number.region,
      isoCountry: number.isoCountry,
      type: countryCode === 'GB' && isUkMobileNumber(number.phoneNumber) ? 'mobile' : 'local',
      // Capacité SMS lue chez Twilio au moment de la recherche (« SMS offerts » / « Sans SMS » à l'écran).
      sms: smsCapable(number.capabilities),
      capabilities: {
        voice: number.capabilities?.voice,
        SMS: smsCapable(number.capabilities),
        sms: smsCapable(number.capabilities),
        MMS: number.capabilities?.MMS
      }
    });

    const listWithTimeout = (searchOptions, kind = 'local') =>
      Promise.race([
        this.twilioClient.availablePhoneNumbers(countryCode)[kind].list(searchOptions),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('Twilio search timeout')), 25000)
        )
      ]);

    try {
      console.log(`📡 Searching Twilio numbers for ${countryCode} (limit=${limit})...`);

      let numbers = [];

      // FR: Twilio Local inventory is mostly geographic landlines (+331–5).
      // Prefer a broad voiceEnabled list, then keep only prefixes compatible
      // with the local Regulatory Bundle (+33[1-5]). Always pass pageSize —
      // without it Twilio AvailablePhoneNumbers often returns only ~10 rows.
      // Twilio SDK param is voiceEnabled (not voice).
      const pageSize = Math.min(Math.max(limit, 50), 100);
      numbers = await listWithTimeout(buildLocalSearchOptions({ pageSize, areaCode, locality: searchParams.locality }));

      console.log(`✅ Found ${numbers.length} numbers for ${countryCode}`);

      // FR avec une ville (ou un département, un code postal) reconnue : Twilio renseigne rarement la localité des numéros français,
      // la recherche par ville revient souvent vide. On garde ce qu'elle a trouvé dans la zone, puis on complète par le préfixe de la
      // zone (`contains: "+334"` pour le Sud-Est). Ville non reconnue : rien ne change.
      const zone = countryCode === 'FR' ? frenchZoneFor(searchParams.locality, { postalCode: searchParams.postalCode }) : null;
      if (zone) {
        const inZone = numbers.filter((n) => zoneOfFrenchNumber(n.phoneNumber) === zone);
        if (inZone.length < MIN_ZONE_RESULTS) {
          const prefix = frenchZonePrefix(zone);
          // Filet : si Twilio refuse ou dépasse le délai sur la recherche par préfixe, on garde ce que la recherche par ville a trouvé.
          let byPrefix = [];
          try {
            byPrefix = await listWithTimeout(buildPrefixSearchOptions({ pageSize, prefix }));
            console.log(`✅ Found ${byPrefix.length} numbers for ${countryCode} with prefix ${prefix}`);
          } catch (prefixErr) {
            console.warn(`[telephony] recherche par préfixe ${prefix} indisponible, résultats par ville conservés :`, prefixErr?.message || prefixErr);
          }
          const seen = new Set(inZone.map((n) => n.phoneNumber));
          for (const n of byPrefix) {
            if (zoneOfFrenchNumber(n.phoneNumber) === zone && !seen.has(n.phoneNumber)) {
              seen.add(n.phoneNumber);
              inZone.push(n);
            }
          }
        }
        numbers = inZone;
      }

      // Numéros AVEC SMS (28/11/2026) : France +339 (catalogue « local » de Twilio), Royaume-Uni mobiles +447.
      // Une panne de ce catalogue n'empêche jamais la liste des numéros sans SMS.
      const extra = [];
      if (countryCode === 'FR') {
        try {
          // Constat recette du 28/11 : Twilio range les +339 dans le catalogue « local » (le catalogue « national » FR répond 404).
          extra.push(...(await listWithTimeout({ limit: pageSize, pageSize, voiceEnabled: true, smsEnabled: true, contains: '+339' }, 'local')));
        } catch (e) {
          console.warn('[telephony] numéros +339 indisponibles :', e?.message || e);
        }
      } else if (countryCode === 'GB') {
        try {
          extra.push(...(await listWithTimeout({ limit: pageSize, pageSize, voiceEnabled: true, smsEnabled: true }, 'mobile')));
        } catch (e) {
          console.warn('[telephony] mobiles +447 indisponibles :', e?.message || e);
        }
      }
      if (extra.length) {
        const seenNumbers = new Set(numbers.map((n) => n.phoneNumber));
        for (const n of extra) if (!seenNumbers.has(n.phoneNumber)) { seenNumbers.add(n.phoneNumber); numbers.push(n); }
      }

      // Twilio's "local" search bucket sometimes returns numbers that legally
      // require a DIFFERENT regulatory bundle than the one we have approved
      // (e.g. for FR, +33 9 numbers are non-geographic and need a separate
      // bundle from the standard local one). Surface only the prefixes that
      // are actually compatible with our approved bundle — otherwise the user
      // pays for a line Twilio will refuse (error 21649).
      const compatible = numbers.filter((n) =>
        this.isCompatibleWithLocalBundle(n.phoneNumber, countryCode) && !isRejectedRange(n.phoneNumber)
        // +339 et mobiles britanniques : proposés seulement AVEC SMS (c'est leur raison d'être, « SMS offerts »).
        && !((isFrenchSmsNumber(n.phoneNumber) || isUkMobileNumber(n.phoneNumber)) && !smsCapable(n.capabilities))
      );

      if (compatible.length !== numbers.length) {
        const prefixCounts = {};
        for (const n of numbers) {
          const m = String(n.phoneNumber || '').replace(/[^\d+]/g, '').match(/^\+33(\d)/);
          const key = m ? `+33${m[1]}` : 'other';
          prefixCounts[key] = (prefixCounts[key] || 0) + 1;
        }
        console.log(
          `🛡️  Filtered out ${numbers.length - compatible.length} ${countryCode} numbers incompatible with the local Regulatory Bundle.`,
          prefixCounts
        );
      }

      const mapped = compatible.map(mapNumber);
      return (countryCode === 'FR' || countryCode === 'GB' ? interleaveBySms(mapped) : mapped).slice(0, limit);
    } catch (error) {
      console.error('❌ Error in searchTwilioNumbers:', error);
      if (error.code === 'REGULATORY_BUNDLE_REQUIRED') {
        throw error;
      }
      if (error.status === 403 || error.message?.includes('403') || error.message?.includes('Forbidden')) {
        const friendlyError = new Error(`Twilio Forbidden (403): Activez les Geo Permissions pour "${countryCode}" dans Twilio Console (Voice > Settings > Geo Permissions). La recherche de numéros en France (FR) requiert également un Regulatory Bundle approuvé.`);
        friendlyError.status = 403;
        friendlyError.code = 'TWILIO_GEO_PERMISSIONS_REQUIRED';
        throw friendlyError;
      }
      throw error;
    }
  }

  /**
   * Returns true when the E.164 number is purchasable with the *standard local*
   * Regulatory Bundle for that country. Used to filter Twilio search results
   * so the user never sees numbers whose provisioning will be refused with
   * error 21649 ("Bundle does not have the correct regulation type").
   *
   * Country-specific rules:
   *  - FR : a "local" bundle approves geographic landlines only (+33[1-5],
   *    including Île-de-France +331 — Twilio's FR Local stock is mostly Paris).
   *    +33 6/7 (mobile), +33 8 (premium) and +33 9 (non-geo / VoIP) need
   *    different bundles → exclude them.
   *  - Other configured countries fall back to "compatible" (no extra filter)
   *    until they prove problematic.
   */
  isCompatibleWithLocalBundle(phoneNumber, isoCountry) {
    const raw = String(phoneNumber || '').replace(/[^\d+]/g, '');
    const cc = String(isoCountry || '').toUpperCase();
    if (!raw.startsWith('+')) return true;

    if (cc === 'FR') {
      // +33 followed by the first national digit
      const m = raw.match(/^\+33(\d)/);
      if (!m) return true;
      const firstDigit = m[1];
      // Geographic landlines: +331 (IDF) … +335 ; +339 (non géographique) : dossier « France: National - Business » (SMS, 28/11/2026).
      return ['1', '2', '3', '4', '5'].includes(firstDigit) || (isFrenchSmsNumber(raw) && Boolean(config.twilioFrenchNationalBundleSid));
    }
    if (cc === 'GB' && raw.startsWith('+447')) return isUkMobileNumber(raw);

    // No extra filter for other countries yet.
    return true;
  }

  /**
   * Guess Twilio numberType for regulatory matching (local / mobile / national).
   */
  guessTwilioNumberType(phoneNumber, isoCountry) {
    const raw = String(phoneNumber || '').replace(/[^\d+]/g, '');
    const cc = String(isoCountry || '').toUpperCase();
    if (cc === 'FR') {
      const m = raw.match(/^\+33(\d)/);
      if (!m) return 'local';
      const d = m[1];
      if (d === '6' || d === '7') return 'mobile';
      if (d === '9' || d === '8') return 'national';
      return 'local';
    }
    return 'local';
  }

  /**
   * Ensure the configured Regulatory Bundle's regulationSid matches the
   * number type we are about to buy (e.g. FR local). Throws error.code 21649
   * when it does not — same code Twilio returns so callers refund uniformly.
   */
  async assertBundleMatchesNumberType(bundleSid, phoneNumber, isoCountry) {
    if (!bundleSid) return;
    const cc = String(isoCountry || this.guessCountryFromE164(phoneNumber) || '').toUpperCase();
    if (!cc) return;

    const numberType = this.guessTwilioNumberType(phoneNumber, cc);

    let bundle;
    try {
      bundle = await this.twilioClient.numbers.v2.regulatoryCompliance
        .bundles(bundleSid)
        .fetch();
    } catch (error) {
      console.warn(`[telephony] could not fetch bundle ${bundleSid}:`, error.message);
      return;
    }

    let regulations = [];
    try {
      regulations = await this.twilioClient.numbers.v2.regulatoryCompliance
        .regulations
        .list({ isoCountry: cc, numberType, limit: 50 });
    } catch (error) {
      console.warn(`[telephony] could not list regulations for ${cc}/${numberType}:`, error.message);
      return;
    }

    const regulationSid = bundle.regulationSid || bundle.regulation_sid;
    const match = regulations.some((r) => r.sid === regulationSid);
    console.log(
      `[telephony] bundle ${bundleSid} regulation=${regulationSid} status=${bundle.status} ` +
        `vs ${cc}/${numberType} regulations=${regulations.map((r) => r.sid).join(',') || '(none)'}`
    );

    if (!match) {
      const err = new Error(
        `Bundle [${bundleSid}] does not have the correct regulation type to provision this number`
      );
      err.code = 21649;
      err.status = 400;
      err.moreInfo = 'https://www.twilio.com/docs/errors/21649';
      err.bundleSid = bundleSid;
      err.regulationSid = regulationSid;
      err.expectedNumberType = numberType;
      err.isoCountry = cc;
      throw err;
    }
  }

  /** ISO country → configured Regulatory Bundle SID (if any). */
  getBundleSidForCountry(isoCountry) {
    const cc = String(isoCountry || '').toUpperCase();
    if (cc === 'FR') return config.twilioFrenchBundleSid || null;
    if (cc === 'GB') return config.twilioGbBundleSid || null;
    return null;
  }

  /**
   * Best-effort ISO country code guess from an E.164 phone number. Used as
   * a pre-payment gate to detect numbers that need a Twilio Regulatory
   * Bundle before the customer is charged. This is a small static prefix
   * map covering the countries we support — extend as needed. Returns null
   * if the prefix is unknown so the caller can fall through (we do not want
   * to block payments for countries we haven't mapped yet).
   */
  guessCountryFromE164(phoneNumber) {
    return countryOfE164(phoneNumber);
  }

  /**
   * True when Twilio mandates regulatory compliance docs for this country/type.
   */
  async isRegulatoryBundleRequired(isoCountry, numberType = 'local') {
    const cc = String(isoCountry || '').toUpperCase();
    // États-Unis / Canada : aucun dossier exigé pour un numéro local (voir NO_LOCAL_BUNDLE_COUNTRIES), quelle que soit la réponse de l'API.
    if (String(numberType || 'local').toLowerCase() === 'local' && NO_LOCAL_BUNDLE_COUNTRIES.includes(cc)) return false;
    try {
      const regulations = await this.twilioClient.numbers.v2.regulatoryCompliance
        .regulations
        .list({
          isoCountry: cc,
          numberType,
          limit: 1
        });
      return Array.isArray(regulations) && regulations.length > 0;
    } catch (error) {
      console.warn(`[telephony] could not fetch regulations for ${isoCountry}:`, error.message);
      // Fail open for unknown errors so non-regulated countries still work.
      return false;
    }
  }

  /** True only when the bundle exists on Twilio and status is twilio-approved. */
  async isBundleApproved(bundleSid) {
    if (!bundleSid) return false;
    try {
      const bundle = await this.twilioClient.numbers.v2.regulatoryCompliance
        .bundles(bundleSid)
        .fetch();
      return bundle?.status === 'twilio-approved';
    } catch (error) {
      console.warn(`[telephony] bundle ${bundleSid} not approved or not found:`, error.message);
      return false;
    }
  }

  async configureVoiceFeature(phoneNumber) {
    try {
      console.log(`🔧 Configuring voice feature for number: ${phoneNumber}`);

      // 1. Vérifier si la voix est déjà configurée
      const existingNumber = await PhoneNumber.findOne({ phoneNumber });
      if (existingNumber?.features?.voice) {
        console.log('✅ Voice already configured');
        return existingNumber;
      }

      // 2. Obtenir l'ID Telnyx du numéro
      const response = await this.telnyxClient.phoneNumbers.list({
        filter: { phone_number: phoneNumber }
      });
      console.log("Retreiving phone number details from telnyx", response);
      if (!response.data?.[0]) {
        throw new Error('Phone number not found in Telnyx');
      }

      const telnyxNumberId = response.data[0].id;

      console.log("telnyxNumberId retrieved from telnyx", telnyxNumberId);
      // 3. Configurer la voix
      console.log("Configuring voice settings with connection_id:", config.telnyxConnectionId);
      const updateNumberVoiceSettingsResponse = await this.telnyxClient.phoneNumbers.update(telnyxNumberId, {
        connection_id: config.TELNYX_APPLICATION_ID
      });
      console.log("Voice settings update response:", updateNumberVoiceSettingsResponse);

      // 4. Mettre à jour notre base de données
      const updatedNumber = await PhoneNumber.findOneAndUpdate(
        { phoneNumber },
        {
          'features.voice': true,
          telnyxId: telnyxNumberId  // Sauvegarder l'ID pour usage futur
        },
        { new: true }
      );

      console.log('✅ Voice feature configured successfully');
      return updatedNumber;
    } catch (error) {
      console.error('❌ Failed to configure voice feature:', error);
      throw error;
    }
  }

  async configureNumberSettings(phoneNumber) {
    try {
      console.log('⚙️ Configuring number settings:', phoneNumber.telnyxId);

      await this.telnyxClient.phoneNumbers.update(phoneNumber.telnyxId, {
        connection_id: config.telnyxConnectionId,
        voice: {
          format: 'sip',
          webhook_url: `${config.baseUrl}/api/webhooks/voice`,
          outbound: {
            outbound_voice_profile_id: config.telnyxOutboundProfileId
          }
        }
      });

      return phoneNumber;
    }
    catch (error) {
      console.error('❌ Error configuring number settings:', error);
      throw error;
    }
  }

  async checkGigNumber(gigId) {
    try {
      console.log(`🔍 Checking number for gig: ${gigId}`);

      // Chercher tous les numéros actifs pour ce gig
      const numbers = await PhoneNumber.find({
        gigId,
      });

      if (!numbers || numbers.length === 0) {
        return {
          hasNumber: false,
          numbers: [],
          message: 'No active phone numbers found for this gig'
        };
      }

      return {
        hasNumber: true,
        numbers: numbers.map(number => ({
          phoneNumber: number.phoneNumber,
          provider: number.provider,
          status: number.status,
          features: number.features
        }))
      };
    } catch (error) {
      console.error('❌ Error checking gig number:', error);
      throw error;
    }
  }

  async updateNumberOrderStatus({ eventId, occurredAt, orderId, orderStatus, phoneNumbers, requirementsMet, subOrderIds }) {
    try {
      console.log(`📝 Processing number order update for ${phoneNumbers.length} numbers`);

      let updatedCount = 0;

      // Pour chaque numéro dans la commande
      for (const phoneNumberData of phoneNumbers) {
        const {
          id: telnyxId,
          status
        } = phoneNumberData;

        // Trouver le numéro dans notre base de données par telnyxId
        let phoneNumber = telnyxId ? await PhoneNumber.findOne({ telnyxId }) : null;
        if (!phoneNumber && phoneNumberData.phone_number) {
          phoneNumber = await PhoneNumber.findOne({ phoneNumber: phoneNumberData.phone_number });
        }
        if (!phoneNumber && orderId) {
          phoneNumber = await PhoneNumber.findOne({ orderId });
        }

        if (!phoneNumber) {
          console.warn(`⚠️ Phone number not found in DB for telnyxId: ${telnyxId}`);
          continue;
        }

        // A purchased line stays active. Only a hard failure leaves that state.
        const raw = String(status || '').toLowerCase();
        phoneNumber.status = (raw === 'failed' || raw === 'error' || raw === 'cancelled')
          ? 'error'
          : 'active';

        // Sauvegarder les changements
        await phoneNumber.save();
        console.log(`✅ Updated phone number ${phoneNumber.phoneNumber} status to: ${status}`);
        updatedCount++;
      }

      return {
        success: true,
        updatedCount
      };
    } catch (error) {
      console.error('❌ Error updating number order status:', error);
      throw error;
    }
  }

  /**
   * Numéros déjà dans l'inventaire Twilio et pas encore rattachés à un compte HARX : proposés en premier à l'achat.
   * Tout numéro de l'inventaire (déjà payé), compatible voix, qu'aucune entreprise ne détient dans la base HARX, est éligible, quel que soit
   * son nom dans la console Twilio (numéro acheté à la main compris). Seule exception, un choix explicite : les numéros listés dans
   * TWILIO_INVENTORY_EXCLUDE (ex. un numéro que HARX garde pour son propre usage) ne sont jamais offerts.
   */
  isInventoryCandidate(n) {
    const e164 = String(n?.phoneNumber || '');
    if (!e164.startsWith('+')) return false;
    if (n?.capabilities && n.capabilities.voice === false) return false;
    // Garde-fou recette / production (même compte Twilio) : un numéro dont la voice_url pointe vers l'API HARX d'un AUTRE environnement
    // appartient à cet environnement (sa base, pas la nôtre) : il n'est jamais proposé ni pris ici.
    if (foreignHarxHost(n?.voiceUrl)) return false;
    // Numéros d'essai gratuit (TRIAL_CALL_NUMBERS, quel que soit le drapeau) ou branchés sur le webhook de l'essai : jamais vendus.
    if (configuredTrialNumbers().includes(e164) || String(n?.voiceUrl || '').includes('/api/trial-call/')) return false;
    return !(config.twilioInventoryExclude || []).includes(e164);
  }

  /**
   * Parmi des numéros possédés, ceux qu'aucune entreprise ne détient dans la base HARX (surchargé dans les tests).
   * Une fiche dont la ligne est libérée / résiliée, ou dont l'entreprise n'existe plus, ne retient pas le numéro (inventoryHolders.js).
   */
  async unassignedAmong(owned) {
    if (!owned.length) return [];
    const docs = await PhoneNumber.find({ phoneNumber: { $in: owned.map((n) => n.phoneNumber) } })
      .select('phoneNumber companyId status billingStatus').lean();
    const taken = await heldNumbers(docs);
    const free = owned.filter((n) => !taken.has(n.phoneNumber));
    // Opération « 1 mois offert » : numéro d'un mois offert arrêté sans carte, gardé 30 jours en réserve (jamais proposé ni repris).
    const { reservedLaunchNumbers } = await import('./launchOffer/index.js');
    const reserved = await reservedLaunchNumbers(free.map((n) => n.phoneNumber));
    return reserved.size ? free.filter((n) => !reserved.has(n.phoneNumber)) : free;
  }

  /**
   * Numéro d'inventaire repris par une nouvelle entreprise : retire l'ancienne fiche (ligne libérée ou entreprise disparue) pour que
   * la nouvelle puisse être créée sans conflit sur l'index unique `phoneNumber`. Suppression conditionnelle (fiche inchangée depuis
   * la lecture) : si elle a bougé entre-temps, le numéro est refusé. Renvoie la fiche retirée (à remettre si la création échoue).
   * Ne touche jamais au numéro chez Twilio.
   */
  async takeOverStaleHolder(phoneNumber) {
    const stale = await PhoneNumber.findOne({ phoneNumber }).lean();
    if (!stale) return null;
    const free = await this.unassignedAmong([{ phoneNumber }]);
    const removed = free.length
      ? await PhoneNumber.collection.findOneAndDelete({ _id: stale._id, updatedAt: stale.updatedAt ?? null })
      : null;
    const doc = removed && Object.prototype.hasOwnProperty.call(removed, 'value') ? removed.value : removed;
    if (!doc) {
      const err = new Error('Ce numéro n’est pas disponible.');
      err.code = 'NUMBER_NOT_AVAILABLE';
      err.status = 409;
      throw err;
    }
    console.log(`[telephony] ${phoneNumber} repris du stock : ancienne fiche ${doc._id} (entreprise ${doc.companyId}, statut ${doc.status}/${doc.billingStatus || 'n/a'}) retirée.`);
    return doc;
  }

  async listClaimableInventory({ countryCode, limit = 50 } = {}) {
    const cc = String(countryCode || '').toUpperCase();
    const owned = await this.twilioClient.incomingPhoneNumbers.list({ limit: 1000 });
    // Zone d'indicatif (numberZone.js) : pour US comme pour CA, tout numéro +1 libre du stock convient (+1 est classé US par e164Country).
    const candidates = owned.filter((n) => this.isInventoryCandidate(n) && sameNumberZone(this.guessCountryFromE164(n.phoneNumber), cc));
    const free = await this.unassignedAmong(candidates);
    return free.slice(0, limit).map((n) => ({
      phoneNumber: n.phoneNumber,
      friendlyName: n.phoneNumber,
      locality: null,
      region: null,
      isoCountry: cc,
      type: 'local',
      inventory: true,
      sms: smsCapable(n.capabilities),
      capabilities: { voice: n.capabilities?.voice !== false, SMS: smsCapable(n.capabilities), sms: smsCapable(n.capabilities), MMS: Boolean(n.capabilities?.mms ?? n.capabilities?.MMS) },
    }));
  }

  /** Le numéro (déjà possédé chez Twilio) si une entreprise peut le prendre ; `null` s'il n'est pas dans l'inventaire ou n'est pas éligible. */
  async findClaimableInventoryNumber(phoneNumber) {
    let owned;
    try {
      owned = await this.twilioClient.incomingPhoneNumbers.list({ phoneNumber, limit: 1 });
    } catch (err) {
      console.warn('[telephony] inventaire Twilio illisible:', err.message);
      return null;
    }
    const n = Array.isArray(owned) ? owned.find((x) => x.phoneNumber === phoneNumber) : null;
    if (!n) return { owned: false, claimable: false, number: null };
    const free = this.isInventoryCandidate(n) ? await this.unassignedAmong([n]) : [];
    return { owned: true, claimable: free.length > 0, number: n };
  }

  async purchaseTwilioNumber(phoneNumber, baseUrl, gigId, companyId, { bundleSid, addressSid, type, price, currency, paymentRef, isTrial, trialExpiresAt, billingModel, assignedRole, assignedAgentId, assignedAt, webhookUrls } = {}) {
    if (!companyId) {
      throw new Error('companyId is required to purchase a phone number');
    }

    console.log(`🛒 Attempting to purchase number: ${phoneNumber} for gig: ${gigId}`);

    let purchasedNumber;
    let inventoryClaimed = false;
    let inventorySnapshot = null; // réglages « stock » du numéro pris dans l'inventaire, pour l'y remettre si l'achat échoue
    // Branchement des appels entrants sur l'API de CET environnement (jamais celle de l'autre : recette et production partagent le compte Twilio).
    const inbound = webhookUrls === undefined ? inboundWebhookUrls() : webhookUrls;
    try {
      // Numéro déjà dans l'inventaire Twilio : on le prend sans le racheter ; s'il est possédé mais pas proposable (déjà détenu par une entreprise,
      // sans voix ou exclu par la configuration), on refuse plutôt que de tenter un achat qui échouerait.
      const inventory = await this.findClaimableInventoryNumber(phoneNumber);
      if (inventory?.owned && !inventory.claimable) {
        const err = new Error('Ce numéro n’est pas disponible.');
        err.code = 'NUMBER_NOT_AVAILABLE';
        err.status = 409;
        throw err;
      }
      const purchaseOptions = {
        phoneNumber: phoneNumber,
        friendlyName: 'Gig Number:' + phoneNumber,
        ...(inbound || {}),
      };

      // Mobile britannique (+447, NOMAD Traveler) : Twilio exige un dossier « mobile » (21649 constaté le 29/11) ; le dossier GB « local »
      // ne lui correspond pas : chacun reçoit le sien.
      const gbLocal = phoneNumber.startsWith('+44') && !phoneNumber.startsWith('+447');
      const gbMobile = phoneNumber.startsWith('+447');
      // France +339 (SMS, 28/11/2026) : dossier « France: National - Business » et son adresse d'abord ; en cas de refus (21649), le dossier Local.
      const frNational = isFrenchSmsNumber(phoneNumber) && Boolean(config.twilioFrenchNationalBundleSid);
      // Dossier GB mobile : variable prioritaire, sinon dossier `twilio-approved` GB / mobile / business trouvé chez Twilio (29/11/2026).
      const gbMobileAuto = gbMobile && !bundleSid && !config.twilioGbMobileBundleSid
        ? await resolveGbMobileBundle({ twilioClient: this.twilioClient }).catch(() => null)
        : null;
      const currentBundleSid = bundleSid
        || (frNational ? config.twilioFrenchNationalBundleSid : null)
        || (phoneNumber.startsWith('+33') ? config.twilioFrenchBundleSid : null)
        || (gbLocal ? config.twilioGbBundleSid || null : null)
        || (gbMobile ? config.twilioGbMobileBundleSid || gbMobileAuto?.bundleSid || null : null);
      const currentAddressSid = addressSid
        // Dossier National : d'abord l'adresse déjà acceptée par ce dossier (lue chez Twilio), sinon celle configurée.
        || (frNational ? this._nationalAddressSid || config.twilioFrenchNationalAddressSid || null : null)
        || (phoneNumber.startsWith('+33') ? config.twilioFrenchAddressSid : null)
        || (gbLocal ? config.twilioGbAddressSid || null : null)
        || (gbMobile ? (config.twilioGbMobileBundleSid ? config.twilioGbMobileAddressSid : gbMobileAuto?.addressSid) || null : null);

      // Fail early (before Twilio IncomingPhoneNumbers.create) when the
      // configured FR bundle is not a "local" regulation — same 21649 Twilio
      // would return, so the controller can refund the payment.
      if (!inventory?.claimable && currentBundleSid && phoneNumber.startsWith('+33') && !frNational) {
        if (!this.isCompatibleWithLocalBundle(phoneNumber, 'FR')) {
          const err = new Error(
            `Bundle [${currentBundleSid}] does not have the correct regulation type to provision this number`
          );
          err.code = 21649;
          err.status = 400;
          err.moreInfo = 'https://www.twilio.com/docs/errors/21649';
          throw err;
        }
        await this.assertBundleMatchesNumberType(currentBundleSid, phoneNumber, 'FR');
      }

      if (currentBundleSid) purchaseOptions.bundleSid = currentBundleSid;
      if (currentAddressSid) purchaseOptions.addressSid = currentAddressSid;

      try {
        if (inventory?.claimable) {
          purchasedNumber = inventory.number;
          inventoryClaimed = true;
          inventorySnapshot = inventoryStockSnapshot(inventory.number);
          console.log(`📦 Numéro pris dans l'inventaire Twilio : ${phoneNumber}`);
          // Rebranché tout de suite sur cet environnement ; les réglages d'avant sont dans inventorySnapshot (rétablis par returnToInventory).
          if (inbound && (inventory.number.voiceUrl !== inbound.voiceUrl || String(inventory.number.voiceMethod || '').toUpperCase() !== inbound.voiceMethod)) {
            await this.twilioClient.incomingPhoneNumbers(String(inventory.number.sid)).update(inbound);
          }
        } else {
          purchasedNumber = await this.twilioClient.incomingPhoneNumbers.create(purchaseOptions);
        }
      } catch (firstError) {
        // Twilio classe certains numéros +33 1… « national » : ils exigent le dossier National, pas le dossier Local.
        const nationalBundle = config.twilioFrenchNationalBundleSid;
        // +339 refusé avec le dossier National : nouvel essai avec le dossier Local (Twilio range certains +339 en « local »).
        if (firstError?.code === 21649 && !bundleSid && frNational && config.twilioFrenchBundleSid && config.twilioFrenchBundleSid !== currentBundleSid) {
          console.warn(`[telephony] ${phoneNumber} refusé avec le dossier National (21649) : nouvel essai avec le dossier Local.`);
          purchasedNumber = await this.twilioClient.incomingPhoneNumbers.create({ ...purchaseOptions, bundleSid: config.twilioFrenchBundleSid, addressSid: config.twilioFrenchAddressSid });
        } else {
        // 15/12 : un +339 acheté directement avec le dossier National et une adresse hors du dossier (21651) est aussi
        // retenté avec les adresses rattachées au dossier, lues chez Twilio (régression du 28/11 : plus aucun +339 n'aboutissait).
        const nationalAddressMismatch = firstError?.code === 21651 && !bundleSid && !addressSid && frNational
          && nationalBundle && nationalBundle === currentBundleSid;
        const canRetry = nationalAddressMismatch || (firstError?.code === 21649 && !bundleSid && phoneNumber.startsWith('+33')
          && nationalBundle && nationalBundle !== currentBundleSid);
        if (!canRetry) throw firstError;
        console.warn(`[telephony] ${phoneNumber} refusé avec le dossier Local (21649) : nouvel essai avec le dossier National ${nationalBundle}.`);
        // L'adresse doit être contenue dans le dossier National. On essaie, dans l'ordre : la dernière qui a fonctionné,
        // celles rattachées au dossier, celle configurée, puis les adresses françaises validées du compte.
        const candidates = [];
        const add = (sid) => { if (sid && !candidates.includes(sid)) candidates.push(sid); };
        add(this._nationalAddressSid);
        try {
          const assignments = await this.twilioClient.numbers.v2.regulatoryCompliance.bundles(nationalBundle).itemAssignments.list({ limit: 50 });
          console.log(`[telephony] éléments du dossier National : ${assignments.map((a) => a.objectSid).join(', ') || '(aucun)'}`);
          add(addressSidFromAssignments(assignments));
        } catch (assignErr) {
          console.warn(`[telephony] éléments du dossier ${nationalBundle} illisibles:`, assignErr.message);
        }
        add(config.twilioFrenchNationalAddressSid);
        try {
          const addresses = await this.twilioClient.addresses.list({ limit: 50 });
          addresses.filter((ad) => ad.isoCountry === 'FR' && ad.validated).forEach((ad) => add(ad.sid));
        } catch (listErr) {
          console.warn('[telephony] adresses du compte illisibles:', listErr.message);
        }
        console.log(`[telephony] dossier National ${nationalBundle}, adresses à essayer : ${candidates.join(', ') || '(aucune)'}`);
        let lastError = firstError;
        for (const addressSid of candidates.length ? candidates.slice(0, 8) : [null]) {
          try {
            purchasedNumber = await this.twilioClient.incomingPhoneNumbers.create({
              ...purchaseOptions,
              bundleSid: nationalBundle,
              ...(addressSid ? { addressSid } : {}),
            });
            if (addressSid) {
              this._nationalAddressSid = addressSid;
              console.log(`[telephony] adresse ${addressSid} acceptée par le dossier National.`);
            }
            lastError = null;
            break;
          } catch (tryError) {
            lastError = tryError;
            if (!/not contained in bundle/i.test(String(tryError?.message || ''))) break;
            console.warn(`[telephony] adresse ${addressSid} absente du dossier National, suivante.`);
          }
        }
        if (lastError) throw lastError;
        console.log('[telephony] achat réussi avec le dossier National.');
        }
      }
      // SMS (28/11/2026) : capacité lue chez Twilio sur le numéro acheté ; s'il a les SMS, ses SMS entrants arrivent sur CET environnement.
      if (smsCapable(purchasedNumber?.capabilities)) {
        const smsUrls = webhookUrls === undefined ? smsWebhookUrls() : null;
        if (smsUrls && purchasedNumber?.sid && (purchasedNumber.smsUrl !== smsUrls.smsUrl)) {
          try {
            await this.twilioClient.incomingPhoneNumbers(String(purchasedNumber.sid)).update(smsUrls);
            purchasedNumber = { ...purchasedNumber, smsUrl: smsUrls.smsUrl, phoneNumber: purchasedNumber.phoneNumber, sid: purchasedNumber.sid, capabilities: purchasedNumber.capabilities };
          } catch (smsErr) {
            console.warn(`[telephony] SMS entrants non branchés pour ${phoneNumber} :`, smsErr?.message || smsErr);
          }
        }
      }
      console.log('✅ Twilio purchase successful:', JSON.stringify(purchasedNumber, null, 2));
    } catch (twilioError) {
      console.error('❌ detailed Twilio API Error:', JSON.stringify(twilioError, Object.getOwnPropertyNames(twilioError), 2));
      if (twilioError.code === 21649) {
        // Refusé avec les dossiers Local puis National : on ne repropose plus sa plage.
        const range = rememberRejectedRange(phoneNumber);
        if (range) console.warn(`[telephony] plage ${range} refusée par l'opérateur (21649) : elle n'est plus proposée.`);
      }
      const error = new Error(`Twilio Purchase Failed: ${twilioError.message}`);
      error.code = twilioError.code;
      error.status = twilioError.status;
      error.moreInfo = twilioError.moreInfo;
      throw error;
    }

    // Create document with only the necessary fields for Twilio
    const phoneNumberData = {
      phoneNumber: purchasedNumber.phoneNumber,
      twilioId: purchasedNumber.sid,
      provider: 'twilio',
      status: 'active',
      // Capacités lues chez Twilio sur le numéro acheté (avant le 28/11/2026, SMS et MMS étaient marqués d'office).
      features: {
        voice: purchasedNumber?.capabilities?.voice !== false,
        sms: smsCapable(purchasedNumber?.capabilities),
        mms: Boolean(purchasedNumber?.capabilities?.mms ?? purchasedNumber?.capabilities?.MMS)
      },
      gigId,
      companyId,
      // Price actually paid via Stripe / PayPal (NOT debited from the wallet).
      price: typeof price === 'number' ? price : 0,
      currency: typeof currency === 'string' && currency ? currency.toUpperCase() : 'EUR',
      ...(paymentRef ? { paymentRef } : {}),
      isTrial: Boolean(isTrial),
      ...(trialExpiresAt ? { trialExpiresAt } : {}),
      // PAY-19: a trial line enters the post-trial billing lifecycle;
      // a paid-up-front line has no recurring charge to track here.
      billingStatus: isTrial ? 'trial' : billingModel === 'monthly' ? 'pending' : 'n/a',
      // Abonnement mensuel par ligne : marqueur posé à la création ; l'abonnement Stripe est créé juste après l'achat.
      ...(billingModel === 'monthly' ? { billingModel: 'monthly' } : {}),
      // Affectation (offres à agents) : écrite seulement quand l'appelant la fournit ; sinon aucun champ (lignes historiques inchangées).
      ...(assignedRole ? { assignedRole, assignedAgentId: assignedAgentId || null, assignedAt: assignedAt || null } : {}),
      metadata: {
        type: type, // Save the original type (local, national, mobile)
        ...(isTrial ? { trial: { granted: true, expiresAt: trialExpiresAt } } : {}),
        // Numéro venu de l'inventaire HARX (pas commandé neuf) : un achat qui échoue le REMET EN STOCK (returnToInventory), il n'est pas rendu à Twilio.
        ...(inventorySnapshot ? { inventory: inventorySnapshot } : {}),
        ...(inbound ? { inboundWebhook: inbound.voiceUrl } : {}),
        smsCheckedAt: new Date(),
        ...(purchasedNumber?.smsUrl && smsCapable(purchasedNumber?.capabilities) ? { smsWebhook: purchasedNumber.smsUrl } : {})
      }
    };

    // Numéro repris du stock : l'ancienne fiche (ligne libérée ou entreprise disparue) laisse la place, trace gardée dans metadata.
    const previous = inventoryClaimed ? await this.takeOverStaleHolder(purchasedNumber.phoneNumber) : null;
    if (previous) {
      phoneNumberData.metadata.previousHolder = {
        phoneNumberId: String(previous._id),
        companyId: previous.companyId ? String(previous.companyId) : null,
        status: previous.status || null,
        billingStatus: previous.billingStatus || null,
        releasedAt: new Date(),
      };
    }

    // Save to database
    const newPhoneNumber = new PhoneNumber(phoneNumberData);
    try {
      await newPhoneNumber.save();
    } catch (saveErr) {
      if (previous) {
        await PhoneNumber.collection.insertOne(previous).catch((restoreErr) => console.error(`[telephony] fiche ${previous._id} non restaurée:`, restoreErr.message));
      }
      throw saveErr;
    }
    // Parcours d'inscription du titulaire : numéro choisi (première fois seulement, jamais bloquant).
    stampJourneyLater({ companyId: phoneNumberData.companyId }, 'number_chosen');

    console.log("newPhoneNumber", newPhoneNumber);
    return newPhoneNumber;

  }

  async getAllPhoneNumbers() {
    // Lines already bought were stored as Telnyx "pending". A purchase is active.
    await PhoneNumber.updateMany(
      { status: { $regex: /^pending$/i } },
      { $set: { status: 'active', 'features.voice': true } }
    );
    return await PhoneNumber.find();
  }

  async getPhoneNumberByNumber(phoneNumber) {
    return await PhoneNumber.findOne({ phoneNumber });
  }

  async getPhoneNumbersByGigId(gigId) {
    return await PhoneNumber.find({ gigId });
  }

  /**
   * Re-attach an existing company phone line to a gig (e.g. orphan / wrong gig).
   */
  async assignPhoneNumberToGig({ id, phoneNumber, gigId, companyId }) {
    if (!gigId || !companyId) {
      const err = new Error('gigId and companyId are required');
      err.status = 400;
      throw err;
    }
    if (!mongoose.Types.ObjectId.isValid(gigId) || !mongoose.Types.ObjectId.isValid(companyId)) {
      const err = new Error('Invalid gigId or companyId');
      err.status = 400;
      throw err;
    }

    const query = { companyId };
    if (id && mongoose.Types.ObjectId.isValid(id)) {
      query._id = id;
    } else if (phoneNumber) {
      query.phoneNumber = String(phoneNumber).trim();
    } else {
      const err = new Error('id or phoneNumber is required');
      err.status = 400;
      throw err;
    }

    const doc = await PhoneNumber.findOne(query);
    if (!doc) {
      const err = new Error('Phone number not found for this company');
      err.status = 404;
      throw err;
    }

    doc.gigId = gigId;
    await doc.save();
    return doc;
  }

  /**
   * Défait une ligne dont l'ACHAT a échoué (rollback, réconciliation d'une ligne jamais activée, nouvelle tentative d'une libération
   * en échec) : un numéro pris dans l'inventaire HARX est remis en stock (returnToInventory) ; un numéro commandé neuf pendant
   * l'achat est rendu à l'opérateur (deletePhoneNumber), comme avant. La résiliation par le client n'utilise PAS ce chemin.
   */
  async releaseFailedPurchase({ id, companyId, line } = {}) {
    // `line` : le document déjà chargé par l'appelant (évite une relecture) ; sinon la ligne est relue.
    const doc = line && String(line._id) === String(id) ? line
      : id && mongoose.Types.ObjectId.isValid(String(id)) ? await PhoneNumber.findOne({ _id: id, ...(companyId ? { companyId } : {}) }) : null;
    if (doc?.metadata?.inventory) return this.returnToInventory({ id, companyId });
    return this.deletePhoneNumber({ id, companyId });
  }

  /**
   * Remet en stock un numéro pris dans l'inventaire Twilio de HARX pour un achat qui a échoué. AUCUN remove() chez Twilio :
   *  - les réglages voix (webhook, application, nom) relevés au moment de la prise sont rétablis s'ils ont changé ;
   *  - l'abonnement mensuel éventuel de la ligne est résilié (idempotent) ;
   *  - le document PhoneNumber créé pour la société est supprimé : le numéro redevient proposable (listClaimableInventory).
   * Échec chez Twilio ou Stripe : lève (code LINE_RELEASE_FAILED / LINE_SUBSCRIPTION_CANCEL_FAILED), la ligne reste pour une nouvelle tentative.
   */
  async returnToInventory({ id, companyId } = {}) {
    if (!id || !mongoose.Types.ObjectId.isValid(String(id))) {
      const err = new Error('id is required');
      err.status = 400;
      throw err;
    }
    if (companyId && !mongoose.Types.ObjectId.isValid(String(companyId))) {
      const err = new Error('Invalid companyId');
      err.status = 400;
      throw err;
    }
    const doc = await PhoneNumber.findOne({ _id: id, ...(companyId ? { companyId } : {}) });
    if (!doc) {
      const err = new Error('Phone number not found');
      err.status = 404;
      throw err;
    }
    const e164 = String(doc.phoneNumber || '').trim();
    const stock = doc.metadata?.inventory || {};
    const sid = String(stock.sid || doc.twilioId || '');
    if (sid && this.twilioClient) {
      try {
        const current = await this.twilioClient.incomingPhoneNumbers(sid).fetch();
        const restore = {};
        for (const field of INVENTORY_STOCK_FIELDS) {
          if (!(field in stock)) continue;
          const wanted = stock[field] ?? '';
          if ((current?.[field] ?? '') !== wanted) restore[field] = wanted;
        }
        if (Object.keys(restore).length) {
          await this.twilioClient.incomingPhoneNumbers(sid).update(restore);
          console.log(`📦 Réglages « stock » rétablis pour ${e164} : ${Object.keys(restore).join(', ')}`);
        }
      } catch (twilioErr) {
        const status = Number(twilioErr?.status || twilioErr?.statusCode || 0);
        const msg = String(twilioErr?.message || twilioErr || '');
        if (status === 404 || /not\s*found|does not exist|no longer exists/i.test(msg)) {
          console.warn(`⚠️ ${e164} n'est plus dans le compte Twilio : seule la ligne HARX est supprimée (${msg})`);
        } else {
          const err = new Error(`Échec de la remise en stock chez twilio: ${msg}`);
          err.status = status >= 400 ? status : 502;
          err.code = 'LINE_RELEASE_FAILED';
          err.cause = twilioErr;
          throw err;
        }
      }
    }
    try {
      await cancelLineSubscription(doc);
    } catch (stripeErr) {
      const err = new Error(`Échec de la résiliation de l'abonnement de la ligne: ${stripeErr.message}`);
      err.status = 502;
      err.code = 'LINE_SUBSCRIPTION_CANCEL_FAILED';
      err.cause = stripeErr;
      throw err;
    }
    await PhoneNumber.deleteOne({ _id: doc._id });
    console.log(`📦 Numéro remis dans l'inventaire Twilio (achat échoué) : ${e164}`);
    return { message: 'Phone number returned to inventory', phoneNumber: e164, provider: 'twilio', returnedToInventory: true };
  }

  /**
   * Terminate a line at the telephony provider (Telnyx / Twilio) then remove it
   * from HARX. Requires company ownership when companyId is provided.
   */
  async deletePhoneNumber({ id, phoneNumber, companyId } = {}) {
    const query = {};
    if (id && mongoose.Types.ObjectId.isValid(String(id))) {
      query._id = id;
    } else if (phoneNumber) {
      query.phoneNumber = String(phoneNumber).trim();
    } else if (typeof arguments[0] === 'string' && mongoose.Types.ObjectId.isValid(arguments[0])) {
      // Legacy: deletePhoneNumber(mongoId)
      query._id = arguments[0];
    } else {
      const err = new Error('id or phoneNumber is required');
      err.status = 400;
      throw err;
    }
    if (companyId) {
      if (!mongoose.Types.ObjectId.isValid(String(companyId))) {
        const err = new Error('Invalid companyId');
        err.status = 400;
        throw err;
      }
      query.companyId = companyId;
    }

    const doc = await PhoneNumber.findOne(query);
    if (!doc) {
      const err = new Error('Phone number not found');
      err.status = 404;
      throw err;
    }

    const provider = String(doc.provider || '').toLowerCase();
    const e164 = String(doc.phoneNumber || '').trim();

    try {
      if (provider === 'twilio' || doc.twilioId) {
        let sid = doc.twilioId ? String(doc.twilioId) : '';
        if (!sid && this.twilioClient) {
          const listed = await this.twilioClient.incomingPhoneNumbers.list({
            phoneNumber: e164,
            limit: 1,
          });
          sid = listed?.[0]?.sid || '';
        }
        if (sid && this.twilioClient) {
          await this.twilioClient.incomingPhoneNumbers(sid).remove();
          console.log(`🗑️ Released Twilio number ${e164} (${sid})`);
        } else {
          console.warn(`⚠️ Twilio SID missing for ${e164} — skipping provider release`);
        }
      } else if (provider === 'telnyx' || doc.telnyxId) {
        const numbersApi = this.telnyxClient?.phoneNumbers;
        if (!numbersApi) {
          throw new Error('Telnyx client is not configured');
        }
        const release = async (id) => {
          // telnyx@1.x exposes `del` (delete is a reserved word). Newer SDKs use `delete`.
          if (typeof numbersApi.del === 'function') {
            await numbersApi.del(id);
          } else if (typeof numbersApi.delete === 'function') {
            await numbersApi.delete(id);
          } else {
            throw new Error('Telnyx SDK cannot release phone numbers');
          }
        };
        const unlock = async (id) => {
          // Portal lock "Prevent deletion" (deletion_lock_enabled) rejects DELETE.
          if (typeof numbersApi.update === 'function') {
            await numbersApi.update(id, { deletion_lock_enabled: false });
          }
        };

        let tid = '';
        try {
          const listed = await numbersApi.list({ filter: { phone_number: e164 } });
          const rows = Array.isArray(listed?.data) ? listed.data : [];
          const live = rows.find((row) => String(row?.phone_number || '') === e164);
          if (live?.id) tid = String(live.id);
        } catch (listErr) {
          console.warn(`⚠️ Telnyx lookup failed for ${e164}: ${listErr?.message || listErr}`);
        }
        if (!tid && doc.telnyxId) tid = String(doc.telnyxId);

        if (!tid) {
          console.warn(`⚠️ Telnyx number ${e164} is already absent — removing HARX record only`);
        } else {
          await unlock(tid);
          await release(tid);
          console.log(`🗑️ Released Telnyx number ${e164} (${tid})`);
        }
      } else {
        console.warn(`⚠️ Unknown provider for ${e164} — DB delete only`);
      }
    } catch (providerErr) {
      const status = Number(providerErr?.status || providerErr?.statusCode || 0);
      const msg = String(providerErr?.message || providerErr || '');
      // Already released upstream → still purge HARX record.
      if (status === 404 || /not\s*found|does not exist|no longer exists/i.test(msg)) {
        console.warn(`⚠️ Provider already released ${e164}: ${msg}`);
      } else {
        const err = new Error(
          `Échec de la résiliation chez ${provider || 'le fournisseur'}: ${msg}`
        );
        err.status = status >= 400 ? status : 502;
        err.code = 'LINE_RELEASE_FAILED';
        err.cause = providerErr;
        throw err;
      }
    }

    // Ligne à abonnement mensuel : l'abonnement Stripe est résilié (idempotent) AVANT de supprimer la ligne. Si Stripe échoue,
    // la ligne reste : une nouvelle tentative (numéro déjà libéré chez l'opérateur, toléré ci-dessus) reprend ici.
    try {
      await cancelLineSubscription(doc);
    } catch (stripeErr) {
      const err = new Error(`Échec de la résiliation de l'abonnement de la ligne: ${stripeErr.message}`);
      err.status = 502;
      err.code = 'LINE_SUBSCRIPTION_CANCEL_FAILED';
      err.cause = stripeErr;
      throw err;
    }

    await PhoneNumber.deleteOne({ _id: doc._id });
    return {
      message: 'Phone number terminated at provider and removed',
      phoneNumber: e164,
      provider: provider || null,
    };
  }
  // Twilio Regulatory Compliance Methods

  async getTwilioRequirements(isoCountry, numberType = 'local') {
    try {
      console.log(`🔍 Fetching Twilio requirements for ${isoCountry} ${numberType}`);
      const regulations = await this.twilioClient.numbers.v2.regulatoryCompliance
        .regulations
        .list({
          isoCountry: isoCountry,
          numberType: numberType,
          limit: 1
        });

      if (!regulations || regulations.length === 0) {
        return { requirements: [] };
      }

      const regulation = regulations[0];

      // Get detailed requirements including end-user and document types
      // Note: In a real implementation, we would need to fetch end-user-types and document-types linked to this regulation
      // For now, we return the regulation details and let the frontend drive the form based on known Twilio patterns
      // or we can fetch them here.

      return {
        regulationSid: regulation.sid,
        friendlyName: regulation.friendlyName,
        endUserType: regulation.endUserType,
        requirements: regulation.requirements
      };
    } catch (error) {
      console.error('❌ Error fetching Twilio requirements:', error);
      throw error;
    }
  }

  async createTwilioEndUser(friendlyName, type, attributes) {
    try {
      console.log(`👤 Creating Twilio End User: ${friendlyName} (${type})`);
      const endUser = await this.twilioClient.numbers.v2.regulatoryCompliance
        .endUsers
        .create({
          friendlyName: friendlyName,
          type: type,
          attributes: JSON.stringify(attributes)
        });

      return endUser;
    } catch (error) {
      console.error('❌ Error creating Twilio End User:', error);
    }
  }

  async createTwilioDocument(fileBuffer, mimeType, fileName, type, attributes) {
    try {
      console.log(`📄 Uploading Twilio Document via Axios: ${fileName} `);

      const form = new FormData();
      form.append('FriendlyName', fileName);
      form.append('Type', type);
      form.append('Attributes', JSON.stringify(attributes));
      form.append('File', fileBuffer, { filename: fileName, contentType: mimeType });

      const auth = Buffer.from(`${config.twilioAccountSid}:${config.twilioAuthToken} `).toString('base64');

      const response = await axios.post(
        'https://numbers.twilio.com/v2/RegulatoryCompliance/SupportingDocuments',
        form,
        {
          headers: {
            ...form.getHeaders(),
            'Authorization': `Basic ${auth} `
          }
        }
      );

      console.log('✅ Twilio Document Uploaded:', response.data.sid);
      return response.data;
    } catch (error) {
      console.error('❌ Error creating Twilio Document:', error.response?.data || error.message);
      throw error;
    }
  }

  async createTwilioBundle(friendlyName, email, statusCallback, regulationSid, isoCountry) {
    try {
      console.log(`📦 Creating Twilio Bundle: ${friendlyName} `);
      const bundle = await this.twilioClient.numbers.v2.regulatoryCompliance
        .bundles
        .create({
          friendlyName: friendlyName,
          email: email,
          statusCallback: statusCallback,
          regulationSid,
          isoCountry
        });
      return bundle;
    } catch (error) {
      console.error('❌ Error creating Twilio Bundle:', error);
      throw error;
    }
  }

  async assignItemToBundle(bundleSid, objectSid) {
    try {
      const item = await this.twilioClient.numbers.v2.regulatoryCompliance
        .bundles(bundleSid)
        .itemAssignments
        .create({ objectSid: objectSid });
      return item;
    } catch (error) {
      console.error('❌ Error assigning item to bundle:', error);
      throw error;
    }
  }

  async submitTwilioBundle(bundleSid) {
    try {
      console.log(`🚀 Submitting Twilio Bundle: ${bundleSid}`);
      const bundle = await this.twilioClient.numbers.v2.regulatoryCompliance
        .bundles(bundleSid)
        .update({ status: 'pending-review' });
      return bundle;
    } catch (error) {
      console.error('❌ Error submitting Twilio Bundle:', error);
      throw error;
    }
  }

  async createTwilioAddress(customerName, street, city, region, postalCode, isoCountry) {
    try {
      console.log(`📍 Creating Twilio Address for ${customerName} in ${isoCountry}`);
      const address = await this.twilioClient.addresses.create({
        customerName,
        street,
        city,
        region,
        postalCode,
        isoCountry
      });
      console.log('✅ Twilio Address Created:', address.sid);
      return address;
    } catch (error) {
      console.error('❌ Error creating Twilio Address:', error);
      throw error;
    }
  }
}

export const phoneNumberService = new PhoneNumberService(); 