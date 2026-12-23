/**
 * Normalizes a WhatsApp / phone number string to digits-only E.164 format.
 * - Strips +, spaces, dashes, parentheses, and @s.whatsapp.net suffix
 * - Strips leading "00" international prefix
 * - Prepends defaultCountryCode ("91") for 10-digit local numbers (or 0 + 10 digits)
 * Returns '' if invalid (< 10 or > 15 digits).
 */
export function normalizePhoneDigits(input, { defaultCountryCode = '91' } = {}) {
  const raw = String(input ?? '').split('@')[0].split(':')[0];
  let digits = raw.replace(/\D/g, '');
  if (!digits) return '';

  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = `${defaultCountryCode}${digits.slice(1)}`;
  } else if (digits.length === 10) {
    digits = `${defaultCountryCode}${digits}`;
  }

  if (digits.length < 10 || digits.length > 15) {
    return '';
  }
  return digits;
}

export function formatPhoneDisplay(digits) {
  const clean = normalizePhoneDigits(digits);
  return clean ? `+${clean}` : '';
}
