/**
 * Proof: every signature the repository's proof files record, with explorer links. Listed in
 * navigation after the working screens, so on a phone it sits under "More".
 */
import { Proof } from "./Proof.tsx";

export const path = "/proof";
export const title = "Proof";
export const nav = { order: 900 };
export const element = <Proof />;
