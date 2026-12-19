// Reading platform pages: htmlparser2's DOM (no HTML5 tree repair, as the platforms' markup is read by browsers that
// tolerate it) queried with css-select.
import { selectAll, selectOne } from "css-select";
import { isTag, isText, type AnyNode, type Document, type Element } from "domhandler";
import { filter } from "domutils";
import { parseDocument } from "htmlparser2";

export const dom = (html: string): Document => parseDocument(html);
export const all = (selector: string, root: AnyNode | AnyNode[]): Element[] => selectAll<AnyNode, Element>(selector, root);
export const one = (selector: string, root: AnyNode | AnyNode[]): Element | null => selectOne<AnyNode, Element>(selector, root);

/** The text of `node`, a space at every tag boundary, whitespace collapsed (entities decoded by the parser). */
export function text(node: AnyNode): string {
  return squash(filter(isText, node).map((t) => (t as { data: string }).data).join(" "));
}

const BREAKS = new Set(["p", "li", "div", "br", "tr", "ul", "ol", "h2", "h3", "h4", "h5", "h6"]);
/** The text of `nodes` with a line per paragraph, list item (marked „- ”) and table row. */
export function lines(nodes: AnyNode[]): string {
  const walk = (n: AnyNode): string => {
    if (isText(n)) return n.data.replace(/\s+/gu, " ");
    if (!isTag(n) || n.name === "script" || n.name === "style") return "";
    const inner = n.children.map(walk).join(n.name === "tr" ? " | " : "");
    return BREAKS.has(n.name) ? `\n${n.name === "li" ? "- " : ""}${inner}\n` : inner;
  };
  return nodes.map(walk).join("").split("\n").map(squash).filter((l) => l && l !== "-").join("\n");
}

const EMAIL = /[\p{L}\p{N}._%+-]{1,64}@[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63})+/gu;
const PHONE = /(?<!\p{L})(tel(?:efon\p{L}*|\.)?\s{0,3}(?:kom\.?|komórkowy|kontaktowy)?\s{0,3}:?\s{0,3})[+(]?\d[\d \-()]{6,20}\d/giu;
// a number with its area code, whatever stands before it: the groups 2-3-2-2 are never an amount of money
const MOBILE = /(?<!\p{L})((?:kontakt\p{L}*|kom\.|numer\p{L}*)\s{0,3}:?\s{0,3})\d{3}[ -]\d{3}[ -]\d{3}(?![ -]?\d)/giu;
const LANDLINE = /(?<![\p{L}\d])(?:\+48[ -]?)?(?:\(\d\d\)|\d\d)[ -]\d{3}[ -]\d\d[ -]\d\d(?!\d)|\+\d(?:[ –\-()]{0,3}\d){8,13}(?!\d)/gu;
export const REMOVED = "[usunięto]";

/** Free text with e-mail addresses and phone numbers (after „tel” or „kontakt”, or written as one) replaced; names stay (ADR 0005 D-BK7, ADR 0007 G8). */
export function scrub(s: string): string {
  return s.replace(EMAIL, REMOVED).replace(PHONE, (_m, head: string) => head + REMOVED).replace(MOBILE, (_m, head: string) => head + REMOVED).replace(LANDLINE, REMOVED);
}

/** Whitespace runs as one space, trimmed. */
export function squash(s: string): string {
  return s.split(/\s+/u).filter(Boolean).join(" ");
}

/** The text an element starts with, before its first child element; "" when it starts with an element. */
export function leading(el: Element): string {
  const first = el.children[0];
  return first && isText(first) ? squash(first.data) : "";
}
