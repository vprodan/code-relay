/** Finds a product. Throws when the SKU is unknown. */
export function findProduct(products, sku) {
  const product = products.find((p) => p.sku === sku);
  if (!product) throw new RangeError(`Unknown product: ${sku}`);
  return product;
}

/** Lists the stock of every product, sorted by name. */
export function stockList(products) {
  return [...products].sort((a, b) => a.name.localeCompare(b.name)).map(({ sku, name, stock }) => ({ sku, name, stock }));
}
