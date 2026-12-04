/** Browser entry of the /kit page. */
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { Kit } from "./Kit.ts";

const root = document.getElementById("root");
if (root) createRoot(root).render(h(Kit));
