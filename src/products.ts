// The two sites of ADR 0008 as auth/src/products.json names them (brand, words, document versions): the one list of
// products, which the auth service reads too. app.sql's CHECK on app.access and app.invite repeats it for the database.
import WORDS from "../auth/src/products.json" with { type: "json" };

export type ProductId = keyof typeof WORDS;
export const PRODUCTS = Object.keys(WORDS) as [ProductId, ...ProductId[]];
export { WORDS };
