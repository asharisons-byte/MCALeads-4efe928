/**
 * MCA design tokens (MCA-055, Sprint 7 Batch A).
 *
 * Single source of truth for the colour / focus / touch / motion
 * values that `src/index.css` mirrors as CSS custom properties and
 * Tailwind `@theme` colours. The app is dark-only today; every text
 * token below is chosen to meet WCAG 2.2 AA contrast (>= 4.5:1 for
 * normal text) on every MCA surface token, including the lightest
 * hover surface. `CONTRAST_PAIRS` is consumed by the static a11y
 * tests, which recompute the ratios — if a token is darkened below
 * AA, the test fails instead of the regression shipping silently.
 */

export const colorTokens = {
  // Surfaces (darkest -> lightest). Text must pass AA on all of these.
  surfaceVoid: '#07090e',
  surfaceBg: '#0c0e15',
  surfacePanel: '#12141d',
  surfaceCard: '#161924',
  surfaceHover: '#1e2230',

  // Text
  textPrimary: '#e2e8f0', // slate-200
  textSecondary: '#cbd5e1', // slate-300
  textMuted: '#94a3b8', // slate-400 — AA on every surface above
  /**
   * Dim text. Previously slate-500 (#64748b), which is only ~3.3:1
   * on the hover surface and fails AA for normal text. #8494ad is
   * >= 4.5:1 even on surfaceHover. `index.css` re-bases the Tailwind
   * slate-500/600 steps onto AA values so the ~400 existing
   * `text-slate-500` usages inherit the fix without a class rewrite.
   */
  textDim: '#8494ad',
  textDimmer: '#7c8da6', // slate-600 re-base; >= 4.5:1 up to surfaceHover

  // Accents (text-safe variants; neonPurple #9d4edd is decorative /
  // large-text only at ~3.4:1 on hover, so text uses violetText).
  accentGreen: '#00ff9d',
  accentCyan: '#00e5ff',
  accentAmber: '#ffb703',
  violetText: '#c4b5fd',
  dangerText: '#fb7185',

  // Focus indicator: >= 3:1 against every surface (WCAG 2.2
  // non-text contrast / focus appearance) and never colour-alone —
  // the CSS pairs it with a 2px outline + offset.
  focusRing: '#00e5ff',
} as const;

export const layoutTokens = {
  /** WCAG 2.2 target size (AA 2.5.8 is 24px; we use the 44px
   *  platform convention for primary mobile actions). */
  touchTargetPx: 44,
  focusOutlinePx: 2,
  focusOutlineOffsetPx: 2,
} as const;

export interface ContrastPair {
  foreground: string;
  background: string;
  /** Minimum WCAG ratio required for this pair. */
  minimum: number;
  usage: string;
}

const surfaces = [
  colorTokens.surfaceVoid,
  colorTokens.surfaceBg,
  colorTokens.surfacePanel,
  colorTokens.surfaceCard,
  colorTokens.surfaceHover,
];

/** Every text token on every surface, plus the focus indicator. */
export const CONTRAST_PAIRS: ContrastPair[] = [
  ...surfaces.flatMap((background) =>
    (
      [
        [colorTokens.textPrimary, 'primary text'],
        [colorTokens.textSecondary, 'secondary text'],
        [colorTokens.textMuted, 'muted text'],
        [colorTokens.textDim, 'dim text (re-based slate-500)'],
        [colorTokens.textDimmer, 'dimmer text (re-based slate-600)'],
        [colorTokens.accentGreen, 'green accent text'],
        [colorTokens.accentCyan, 'cyan accent text'],
        [colorTokens.accentAmber, 'amber accent text'],
        [colorTokens.violetText, 'violet accent text'],
        [colorTokens.dangerText, 'danger text'],
      ] as Array<[string, string]>
    ).map(([foreground, usage]) => ({ foreground, background, minimum: 4.5, usage }))
  ),
  ...surfaces.map((background) => ({
    foreground: colorTokens.focusRing,
    background,
    minimum: 3,
    usage: 'focus indicator (non-text)',
  })),
];

/** WCAG 2.x relative-luminance contrast ratio for two hex colours. */
export function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string): number => {
    const h = hex.replace('#', '');
    const channels = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
    const [r, g, b] = channels.map((c) =>
      c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
    );
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort(
    (a, b) => b - a
  );
  return (lighter + 0.05) / (darker + 0.05);
}
