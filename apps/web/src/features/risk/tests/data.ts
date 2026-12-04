/**
 * Data for the S21 test page: the scenarios the spec lists, and the stress rows `@opensquadron/risk`
 * computes for an exposure. The page never writes a stress figure by hand.
 */
import type { ExposureLine, RiskReport } from "@opensquadron/contracts";
import { calculateStress } from "@opensquadron/risk";

export const SCENARIOS = [
  { scenario: "SOL falls 30%", moves: { SOL: "-30" } },
  { scenario: "SOL falls 10%", moves: { SOL: "-10" } },
  { scenario: "SOL rises 10%", moves: { SOL: "10" } },
  { scenario: "SOL rises 30%", moves: { SOL: "30" } },
];

/** Puts an exposure on the report and recomputes its stress rows with the risk package. */
export function withExposure(report: RiskReport, lines: ExposureLine[], scenarios: typeof SCENARIOS): void {
  report.exposure = lines;
  report.stress = calculateStress(report.navUsd, lines, scenarios);
}
