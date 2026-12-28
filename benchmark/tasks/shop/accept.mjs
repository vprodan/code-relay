// Acceptance checks. Agents never see this file. Run it with the workspace as the current folder.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const load = (path) => import(pathToFileURL(`${process.cwd()}/${path}`).href);
const cli = (...args) => execFileSync(process.execPath, ['src/cli.js', ...args], { encoding: 'utf8' });
const products = [{ sku: 'C', name: 'Cup', stock: 5 }, { sku: 'B', name: 'Bowl', stock: 0 }, { sku: 'A', name: 'Apron', stock: 0 }, { sku: 'D', name: 'Dish', stock: 6 }];

export default {
  'percent discounts work': async () => assert.equal((await load('src/discounts.js')).discountFor('P', 1000, [{ code: 'P', percent: 15 }]), 150),
  'percent discounts round half up': async () => assert.equal((await load('src/discounts.js')).discountFor('P', 1250, [{ code: 'P', percent: 5 }]), 63),
  'fixed discounts stop at the subtotal': async () => assert.equal((await load('src/discounts.js')).discountFor('F', 300, [{ code: 'F', amount: 500 }]), 300),
  'an order total is never negative': async () => assert.equal((await load('src/orders.js')).createOrder({ id: 'x', customer: 'c', lines: [{ sku: 'A', quantity: 1 }], code: 'F' }, [{ sku: 'A', name: 'A', price: 300, stock: 1 }], [{ code: 'F', amount: 500 }]).total, 0),
  'a code expires at its exact time': async () => {
    const { discountFor } = await load('src/discounts.js');
    const codes = [{ code: 'E', percent: 10, expires: '2026-01-01T00:00:00Z' }];
    assert.throws(() => discountFor('E', 100, codes, new Date('2026-01-01T00:00:00Z')), { name: 'RangeError', message: 'Expired discount code: E' });
    assert.equal(discountFor('E', 100, codes, new Date('2025-12-31T23:59:59Z')), 10);
  },
  'existing codes still work': async () => assert.equal((await load('src/discounts.js')).discountFor('WELCOME', 2500), 500),
  'CSV has a header, amounts and CRLF': async () => assert.equal((await load('src/export.js')).toCsv([{ id: 'o-1', customer: 'Ada', discount: 5, total: 1250, lines: [] }]), 'id,customer,discount,total\r\no-1,Ada,0.05,12.50\r\n'),
  'CSV quotes only where needed': async () => assert.equal((await load('src/export.js')).toCsv([{ id: 'o 1', customer: 'A "B", C\nD', discount: 0, total: 0, lines: [] }]), 'id,customer,discount,total\r\no 1,"A ""B"", C\nD",0.00,0.00\r\n'),
  'CSV of no orders is the header': async () => assert.equal((await load('src/export.js')).toCsv([]), 'id,customer,discount,total\r\n'),
  'the export command prints the CSV': async () => assert.match(cli('export'), /^id,customer,discount,total\r\no-1,Ada,0\.00,25\.00\r\no-2,"Lin, Mae",1\.00,6\.99\r\n\n?$/),
  'low stock uses 5 by default and sorts': async () => assert.deepEqual((await load('src/catalog.js')).lowStock(products), [{ sku: 'A', name: 'Apron', stock: 0 }, { sku: 'B', name: 'Bowl', stock: 0 }, { sku: 'C', name: 'Cup', stock: 5 }]),
  'low stock accepts zero': async () => assert.deepEqual((await load('src/catalog.js')).lowStock(products, 0).map((p) => p.sku), ['A', 'B']),
  'the stock command accepts --low with and without a number': async () => {
    assert.equal(cli('stock', '--low').trim(), 'Teapot: 0\nGreen tea: 3');
    assert.equal(cli('stock', '--low', '0').trim(), 'Teapot: 0');
    assert.equal(cli('stock').trim(), 'Green tea: 3\nMug: 12\nTeapot: 0');
  },
};
