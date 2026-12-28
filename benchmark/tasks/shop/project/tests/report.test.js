import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stockList } from '../src/catalog.js';
import { formatCents } from '../src/money.js';
import { salesReport } from '../src/report.js';

test('cents have two decimals', () => {
  assert.deepEqual([5, 1250, -50].map(formatCents), ['0.05', '12.50', '-0.50']);
});

test('sales are grouped by customer', () => {
  assert.deepEqual(salesReport([{ customer: 'B', total: 100 }, { customer: 'A', total: 50 }, { customer: 'B', total: 25 }]), ['A: 0.50', 'B: 1.25']);
});

test('stock is sorted by name', () => {
  assert.deepEqual(stockList([{ sku: 'B', name: 'Bowl', stock: 1 }, { sku: 'A', name: 'Apron', stock: 2 }]).map((p) => p.sku), ['A', 'B']);
});
