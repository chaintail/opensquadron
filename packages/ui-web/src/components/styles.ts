/**
 * Puts the kit stylesheet in the document once. React hoists it to the head and dedupes by href.
 */
import { createElement as h, type ReactElement } from "react";
import { kitCss } from "../styles.ts";

export function KitStyles(): ReactElement {
  return h("style", { href: "opensquadron-ui-web", precedence: "default" }, kitCss);
}
