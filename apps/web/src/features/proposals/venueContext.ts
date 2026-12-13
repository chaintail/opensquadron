import { createContext } from "react";
import type { SquadronSnapshot } from "@opensquadron/contracts";

/** Supply the roster and vault scope accepted by the detail page, never a prior or failed read. */
export const ReviewedSquadron = createContext<SquadronSnapshot | null>(null);
