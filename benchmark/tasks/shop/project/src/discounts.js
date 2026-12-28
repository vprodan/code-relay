const CODES = [
  { code: 'WELCOME', amount: 500 },
  { code: 'TEATIME', amount: 100 },
];

/** Returns the discount in cents for a subtotal in cents. */
export function discountFor(code, subtotal, codes = CODES) {
  if (!code) return 0;
  const match = codes.find((c) => c.code === code);
  if (!match) throw new RangeError(`Unknown discount code: ${code}`);
  return match.amount;
}
