/**
 * The shell's glyphs, drawn on the reference entry's 24 px grid with its 1.6 stroke. Decorative:
 * the control that holds a glyph carries the words (a label or an accessible name).
 */
import type { ReactNode } from "react";
import { tokens } from "@opensquadron/ui-tokens";

type GlyphProps = { className?: string };

function Svg({ className, children }: GlyphProps & { children: ReactNode }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" className={className ?? "h-5 w-5 shrink-0"}>
      {children}
    </svg>
  );
}

const stroke = { fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round" } as const;

/** The product mark: four darts in a diamond, from the token file. */
export function Mark({ className }: GlyphProps) {
  const { viewBox, darts } = tokens.mark;
  return (
    <svg viewBox={viewBox} aria-hidden="true" focusable="false" className={className}>
      <g fill="currentColor">
        {Object.values(darts).map((d) => <path key={d} d={d} />)}
      </g>
    </svg>
  );
}

export function BackGlyph({ className }: GlyphProps) {
  return <Svg className={className}><path d="M15 5 8 12l7 7" {...stroke} strokeWidth={1.8} /></Svg>;
}

export function ChevronGlyph({ className }: GlyphProps) {
  return <Svg className={className}><path d="M9 5l7 7-7 7" {...stroke} strokeWidth={1.8} /></Svg>;
}

export function GearGlyph({ className }: GlyphProps) {
  return (
    <Svg className={className}>
      <g {...stroke}>
        <circle cx="12" cy="12" r="3.2" />
        <path d="M12 3.5v2.6M12 17.9v2.6M3.5 12h2.6M17.9 12h2.6M6 6l1.8 1.8M16.2 16.2 18 18M6 18l1.8-1.8M16.2 7.8 18 6" />
      </g>
    </Svg>
  );
}

/** Watching an address: an eye, read only. */
export function EyeGlyph({ className }: GlyphProps) {
  return (
    <Svg className={className}>
      <g {...stroke}>
        <path d="M2.8 12S6.2 5.8 12 5.8 21.2 12 21.2 12 17.8 18.2 12 18.2 2.8 12 2.8 12Z" />
        <circle cx="12" cy="12" r="2.8" />
      </g>
    </Svg>
  );
}
