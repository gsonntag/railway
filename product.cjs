// The product name users see, from package.json's productName: the one place to rename the app.
// The renderer reads the same field through src/product.ts; the relay bundle gets it baked in by
// scripts/build-relay.cjs. Names that must not change with it are listed under "Renaming" in
// the README.
module.exports = { PRODUCT_NAME: require('./package.json').productName };
