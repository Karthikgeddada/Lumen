import { describe, expect, it } from 'vitest';
import { normalizeForQuoteMatch, verifyQuote } from './quotes';

// The quote gate is what lets a reviewer trust the "Exact quote" shown in
// the evidence view: these tests pin down exactly what counts as verbatim.
describe('normalizeForQuoteMatch', () => {
  it('is case- and whitespace-insensitive', () => {
    expect(normalizeForQuoteMatch('  Total   Revenue')).toBe(normalizeForQuoteMatch('total revenue'));
  });

  it('normalizes curly quotes, apostrophes and dash variants', () => {
    expect(normalizeForQuoteMatch('\u201Cnet income\u201D')).toBe(normalizeForQuoteMatch('"net income"'));
    expect(normalizeForQuoteMatch('company\u2019s assets')).toBe(normalizeForQuoteMatch("company's assets"));
    expect(normalizeForQuoteMatch('Q1\u2013Q2')).toBe(normalizeForQuoteMatch('Q1-Q2'));
    expect(normalizeForQuoteMatch('\u22124.2M')).toBe(normalizeForQuoteMatch('-4.2M'));
  });

  it('does not strip punctuation (a paraphrase must not pass as verbatim)', () => {
    expect(normalizeForQuoteMatch('total, revenue')).not.toBe(normalizeForQuoteMatch('total revenue'));
  });
});

describe('verifyQuote', () => {
  const evidence = 'Consolidated Statements of Operations. Total revenue was $60,922M for the year ended January 26, 2025.';

  it('accepts an exact verbatim span', () => {
    expect(verifyQuote('Total revenue was $60,922M', evidence)).toBe(true);
  });

  it('accepts a span whose whitespace/case differ only by rendering', () => {
    // The \n in the quote normalizes to a single space, matching the evidence.
    expect(verifyQuote('total revenue was\n  $60,922M', evidence)).toBe(true);
  });

  it('rejects a fabricated or paraphrased span', () => {
    expect(verifyQuote('Revenue grew strongly to $61M', evidence)).toBe(false);
    expect(verifyQuote('total revenue 60922', evidence)).toBe(false);
  });

  it('rejects too-short quotes (a lone number proves nothing)', () => {
    expect(verifyQuote('$60,922M', evidence)).toBe(false);
    expect(verifyQuote('a b', 'a b c')).toBe(false);
  });

  it('rejects empty or missing inputs', () => {
    expect(verifyQuote(null, evidence)).toBe(false);
    expect(verifyQuote('', evidence)).toBe(false);
    expect(verifyQuote('some quote span', null)).toBe(false);
    expect(verifyQuote('some quote span', '')).toBe(false);
  });
});