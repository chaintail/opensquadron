/**
 * Landing: the public first page. Registered at "/", so a visitor with no wallet and no squadron
 * link lands on the live squadron instead of a prompt. Not in navigation: the product name in the
 * shell header leads here.
 */
import { Landing } from "./Landing.tsx";

export const path = "/";
export const title = "OpenSquadron";
export const element = <Landing />;
