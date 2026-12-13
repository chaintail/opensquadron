// App entry. Order matters: the browser globals first, then the design tokens, then the shell.
import "./globals.ts";
// The entry loads design tokens and local fonts. Shell mounts the kit stylesheet.
import "@opensquadron/ui-tokens/tokens.css";
import "./shell.css";
import { loadFonts } from "./fonts.ts";

// Fonts download while the app's code loads; the first frame waits for them (see fonts.ts).
const fontsReady = loadFonts();
const { mount } = await import("./mount.tsx");
await fontsReady;
mount();
