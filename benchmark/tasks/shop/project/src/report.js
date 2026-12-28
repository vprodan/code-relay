import { formatCents } from './money.js';

/** Total sales per customer, as text lines sorted by customer. */
export function salesReport(orders) {
  const totals = new Map();
  for (const { customer, total } of orders) totals.set(customer, (totals.get(customer) || 0) + total);
  return [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([customer, total]) => `${customer}: ${formatCents(total)}`);
}
