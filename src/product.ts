// The product name users see, from package.json's productName (product.cjs reads the same field
// for the main process, runner and relay). Only this field is bundled into the renderer.
import { productName } from '../package.json';

export const PRODUCT_NAME: string = productName;
