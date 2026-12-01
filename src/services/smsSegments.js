/**
 * Découpage d'un SMS en parties (maquette SMS validée le 28/11/2026) : logique PURE, partagée à l'identique par le portail
 * (src/domain/smsSegments.ts) et l'app.
 *  - alphabet GSM 7 bits : 160 caractères pour un SMS, 153 par partie au-delà ; les caractères de l'extension GSM (€ [ ] { } ^ ~ \ |)
 *    comptent pour deux ;
 *  - tout autre caractère (ê â î ô û ç, guillemets typographiques, emoji…) fait passer le message en Unicode : 70 caractères pour un SMS,
 *    67 par partie au-delà (un emoji hors du plan de base compte pour deux unités, comme chez l'opérateur).
 * Chaque partie envoyée décompte 1 SMS du solde (règle de gestion).
 */
export const GSM_BASIC = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
export const GSM_EXTENSION = '^{}\\[~]|€\f';
/** Parties au plus par message (garde-fou : 10 parties = 1 530 caractères GSM ou 670 en Unicode). */
export const MAX_SMS_PARTS = 10;

const BASIC = new Set([...GSM_BASIC]);
const EXT = new Set([...GSM_EXTENSION]);

/**
 * @param {string} text
 * @returns {{ encoding: 'GSM-7'|'UCS-2', units: number, length: number, parts: number, perPart: number, max: number }}
 *   `length` : longueur affichée (unités comptées par l'opérateur) ; `max` : capacité des parties utilisées (160, 306, 459… ou 70, 134…).
 */
export function smsSegments(text) {
  const s = String(text ?? '');
  const chars = [...s];
  const gsm = chars.every((c) => BASIC.has(c) || EXT.has(c));
  if (gsm) {
    const units = chars.reduce((n, c) => n + (EXT.has(c) ? 2 : 1), 0);
    const parts = units === 0 ? 0 : units <= 160 ? 1 : Math.ceil(units / 153);
    return { encoding: 'GSM-7', units, length: units, parts, perPart: parts > 1 ? 153 : 160, max: parts > 1 ? parts * 153 : 160 };
  }
  // UCS-2 : unités de 16 bits (un emoji hors du plan de base = 2 unités).
  const units = s.length;
  const parts = units <= 70 ? 1 : Math.ceil(units / 67);
  return { encoding: 'UCS-2', units, length: units, parts, perPart: parts > 1 ? 67 : 70, max: parts > 1 ? parts * 67 : 70 };
}
