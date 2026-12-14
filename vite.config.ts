import { defineConfig } from 'vite';
import { PRODUCT_NAME } from './src/product';

export default defineConfig({
  base: './',
  // The page title is the product name from package.json (src/product.ts).
  plugins: [{ name: 'product-name', transformIndexHtml: (html) => html.replaceAll('%PRODUCT_NAME%', PRODUCT_NAME) }],
});
