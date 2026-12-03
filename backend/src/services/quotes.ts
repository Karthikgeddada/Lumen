// Verbatim-quote verification for Extraction & Review transparency.
//
// The extraction model claims each value came from a specific span of the
// cited evidence (a "quote"). Before that claim is stored — and shown to a
// reviewer as proof — it is checked here against the evidence chunk it
// supposedly came from. This is what keeps extraction from being a black
// box: a reviewer sees the model's exact words next to the document's exact
// words, and a fabricated or paraphrased quote is discarded and flagged.
//
// Pure functions, unit-tested (quotes.test.ts) — no imports, no I/O.

// Normalize ONLY what copying from a rendered document can legitimately
// change: case, curly vs straight quotes/apostrophes, dash variants, and
// whitespace runs. Anything more aggressive (punctuation stripping,
// stemming) would let paraphrases pass as "verbatim".
export function normalizeForQuoteMatch(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\u2018\u2019\u201B\u0060\u00B4]/g, "'") // curly/back ticks → '
    .replace(/[\u201C\u201D]/g, '"') // curly double quotes → "
    .replace(/[\u2013\u2014\u2212]/g, '-') // en/em/minus dash → -
    .replace(/\s+/g, ' ')
    .trim();
}

// True when the claimed quote appears in the evidence text. A too-short
// quote (a lone word or number) proves nothing about WHERE a value came
// from, so it is rejected — the model must quote a real phrase.
export function verifyQuote(quote: string | null | undefined, evidenceText: string | null | undefined): boolean {
  if (!quote || !evidenceText) return false;
  const q = normalizeForQuoteMatch(quote);
  if (q.length < 8) return false;
  return normalizeForQuoteMatch(evidenceText).includes(q);
}