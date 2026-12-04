/**
 * A card is built as a tree of plain nodes and mounted with text-only DOM writes (`createElement`,
 * `createTextNode`, `setAttribute`). No markup string is ever parsed, so a value from a tool result can
 * only become text or an attribute value, never markup.
 */
export interface VNode {
  tag: string;
  attrs: Record<string, string>;
  children: (VNode | string)[];
}
export type Child = VNode | string | null | false | undefined;

/** A tag starting with "svg:" is made in the SVG namespace. */
export function h(tag: string, attrs: Record<string, string | undefined> | null, ...children: (Child | Child[])[]): VNode {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(attrs ?? {})) if (v !== undefined) clean[k] = v;
  const flat: (VNode | string)[] = [];
  for (const c of children.flat()) if (c !== null && c !== false && c !== undefined) flat.push(c);
  return { tag, attrs: clean, children: flat };
}

/** Every node under `node` (and itself) for which `test` holds. */
export function findAll(node: VNode, test: (n: VNode) => boolean): VNode[] {
  const out: VNode[] = test(node) ? [node] : [];
  for (const c of node.children) if (typeof c !== "string") out.push(...findAll(c, test));
  return out;
}

/** The node carrying `data-testid`. */
export function byTestId(node: VNode, id: string): VNode | undefined {
  return findAll(node, (n) => n.attrs["data-testid"] === id)[0];
}

/** All the text under a node, in reading order, joined without separators. */
export function textOf(node: VNode | string): string {
  if (typeof node === "string") return node;
  return node.children.map(textOf).join("");
}

/** A class list from the names that are set. */
export function cls(...names: (string | false | null | undefined)[]): string {
  return names.filter(Boolean).join(" ");
}

/** Builds the DOM for a node. Text goes in as text nodes; attributes as attribute values. */
export function mountNode(doc: Document, node: VNode | string): Node {
  if (typeof node === "string") return doc.createTextNode(node);
  const svg = node.tag.startsWith("svg:");
  const el = svg ? doc.createElementNS("http://www.w3.org/2000/svg", node.tag.slice(4)) : doc.createElement(node.tag);
  for (const [k, v] of Object.entries(node.attrs)) el.setAttribute(k, v);
  for (const c of node.children) el.appendChild(mountNode(doc, c));
  return el;
}
