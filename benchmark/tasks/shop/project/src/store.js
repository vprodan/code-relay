import { readFileSync } from 'node:fs';

const DEFAULT_FILE = new URL('../data/shop.json', import.meta.url);

export function loadShop(file = process.env.SHOP_DATA || DEFAULT_FILE) {
  return JSON.parse(readFileSync(file, 'utf8'));
}
