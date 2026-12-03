/** Maximum continuation token length accepted by the listing API (UTF-16 code units). */
export const MAX_LISTING_TOKEN_LENGTH = 4096;

export function isValidListingToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_LISTING_TOKEN_LENGTH && !value.includes('\u0000');
}
