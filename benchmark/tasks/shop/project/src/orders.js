import { findProduct } from './catalog.js';
import { discountFor } from './discounts.js';

/** Creates an order. `lines` holds { sku, quantity }. */
export function createOrder({ id, customer, lines, code }, products, codes) {
  if (!lines.length) throw new RangeError('An order needs at least one line');
  const priced = lines.map(({ sku, quantity }) => ({ sku, quantity, price: findProduct(products, sku).price }));
  const subtotal = priced.reduce((sum, line) => sum + line.price * line.quantity, 0);
  const discount = discountFor(code, subtotal, codes);
  return { id, customer, lines: priced, discount, total: subtotal - discount };
}
