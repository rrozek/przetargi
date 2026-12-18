// Reading platform pages: htmlparser2's DOM (no HTML5 tree repair, as the platforms' markup is read by browsers that
// tolerate it) queried with css-select.
import { selectAll, selectOne } from "css-select";
import { isText, type AnyNode, type Document, type Element } from "domhandler";
import { filter } from "domutils";
import { parseDocument } from "htmlparser2";

export const dom = (html: string): Document => parseDocument(html);
export const all = (selector: string, root: AnyNode | AnyNode[]): Element[] => selectAll<AnyNode, Element>(selector, root);
export const one = (selector: string, root: AnyNode | AnyNode[]): Element | null => selectOne<AnyNode, Element>(selector, root);

/** The text of `node`, a space at every tag boundary, whitespace collapsed (entities decoded by the parser). */
export function text(node: AnyNode): string {
  return squash(filter(isText, node).map((t) => (t as { data: string }).data).join(" "));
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
