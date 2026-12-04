/** Browser entry of the /kit page; `#parts` opens the second page. */
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { Kit } from "./Kit.ts";
import { Parts } from "./Parts.ts";

const root = document.getElementById("root");
if (root) createRoot(root).render(h(location.hash === "#parts" ? Parts : Kit));
