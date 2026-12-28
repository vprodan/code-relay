import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOrder } from '../src/orders.js';

const products = [{ sku: 'MUG', name: 'Mug', price: 1250, stock: 12 }];

test('an order adds up its lines', () => {
  const order = createOrder({ id: 'o-1', customer: 'Ada', lines: [{ sku: 'MUG', quantity: 2 }] }, products);
  assert.equal(order.total, 2500);
});

test('a fixed discount lowers the total', () => {
  const order = createOrder({ id: 'o-1', customer: 'Ada', lines: [{ sku: 'MUG', quantity: 1 }], code: 'WELCOME' }, products);
  assert.deepEqual([order.discount, order.total], [500, 750]);
});

test('an unknown discount code is refused', () => {
  assert.throws(() => createOrder({ id: 'o-1', customer: 'Ada', lines: [{ sku: 'MUG', quantity: 1 }], code: 'NOPE' }, products), /Unknown discount code: NOPE/);
});
