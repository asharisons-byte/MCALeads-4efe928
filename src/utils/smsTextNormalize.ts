/** Canonical SMS text for dedupe keys: server sanitizes curly quotes
 * to GSM straight quotes before storing, client local/comm copies keep
 * the original — raw-text buckets then miss and one send shows twice. */
export function normalizeSmsTextForDedupe(input: unknown): string {
  return String(input || '')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
