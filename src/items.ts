// Order lines for `checkoutSessions.create`. CoolPay requires sum(qty x price) + shipping_fee === amount and has no
// discount, tax, or fee line, so an order whose lines do not add up is sent as ONE line for the whole order.

import type { CheckoutItem } from './types.js';

const MAX_ITEMS = 100;
const MAX_NAME_LENGTH = 120;
const MAX_QTY = 10_000;
const MAX_PRICE = 100_000_000;
const MAX_IMAGE_URL_LENGTH = 2048;

function isWhole(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

// Characters the API refuses in an item name (422): NUL, bidi direction controls, and lone surrogates.
const NUL_AND_BIDI = /[\u0000\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * Makes a name the API accepts: drops refused characters, trims, and cuts it to 120 UTF-16 units (the API's
 * limit) without splitting a character such as an emoji.
 */
function cleanName(name: string): string {
  let out = '';
  for (const char of name.replace(NUL_AND_BIDI, '').replace(LONE_SURROGATE, '\ufffd').trim()) {
    if (out.length + char.length > MAX_NAME_LENGTH) break;
    out += char;
  }
  return out.trim();
}

/** The image URL when the API would accept it (HTTPS, a host, no credentials, at most 2048), else undefined. */
function usableImageUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_IMAGE_URL_LENGTH) return undefined;
  try {
    const url = new URL(value);
    const ok = url.protocol === 'https:' && url.hostname && !url.username && !url.password;
    return ok && url.href.length <= MAX_IMAGE_URL_LENGTH ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Builds the `items` of a checkout session.
 *
 * Returns `lines` (names cleaned and cut to 120 characters, `image_url` kept only when it is HTTPS) when they are valid
 * and add up: every `qty` a whole number from 1 to 10,000, every `price` a whole number from 0 to 100,000,000,
 * 1 to 100 lines, and sum(qty x price) + shippingFee === amount. Otherwise, for example when the order has a
 * coupon, a tax, or a fee, returns one line `{ name: fallbackName, qty: 1, price: amount - shippingFee }`.
 *
 * @param lines The order lines in whole rupiah.
 * @param amount The order total the customer pays, in whole rupiah.
 * @param shippingFee The shipping fee in whole rupiah (0 when none); send the same value as `shipping_fee`.
 * @param fallbackName The single line's name, for example `Pesanan #123`.
 * @throws {RangeError} when `amount` or `shippingFee` is not a whole number, or `shippingFee` is above `amount`.
 */
export function buildCheckoutItems(
  lines: readonly CheckoutItem[],
  amount: number,
  shippingFee: number,
  fallbackName: string,
): CheckoutItem[] {
  if (!isWhole(amount, 0, Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('buildCheckoutItems: amount must be a whole number of rupiah, 0 or more.');
  }
  if (!isWhole(shippingFee, 0, amount)) {
    throw new RangeError('buildCheckoutItems: shippingFee must be a whole number of rupiah from 0 to amount.');
  }
  const name = typeof fallbackName === 'string' ? cleanName(fallbackName) : '';
  if (!name) throw new TypeError('buildCheckoutItems: fallbackName must not be empty, for example "Pesanan #123".');

  const valid =
    Array.isArray(lines) &&
    lines.length >= 1 &&
    lines.length <= MAX_ITEMS &&
    lines.every(
      (line) =>
        line !== null &&
        typeof line === 'object' &&
        typeof line.name === 'string' &&
        cleanName(line.name) !== '' &&
        isWhole(line.qty, 1, MAX_QTY) &&
        isWhole(line.price, 0, MAX_PRICE),
    );

  if (valid && lines.reduce((sum, line) => sum + line.qty * line.price, 0) + shippingFee === amount) {
    return lines.map((line) => {
      const imageUrl = usableImageUrl(line.image_url);
      return {
        name: cleanName(line.name),
        qty: line.qty,
        price: line.price,
        ...(imageUrl ? { image_url: imageUrl } : {}),
      };
    });
  }
  return [{ name, qty: 1, price: amount - shippingFee }];
}
