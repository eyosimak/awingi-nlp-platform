/**
 * Ethiopic / Awingi Sentence Segmenter
 * Splits cleaned Ge'ez paragraphs on Ethiopic full stop (። U+1362),
 * Ethiopic question mark (፧ U+1367), ?, and !, breaks oversized run-ons at
 * clause boundaries (፤, ;, ፦), and strips trailing/fragment noise.
 */

import {
  cleanGeezPunctuation,
  computeEthiopicMetrics,
  normalizeGeezText,
} from "./cleaner.mjs";

const HAS_LETTER_RE = /\p{L}/u;
const HAS_WORD_CONTENT_RE = /[\p{L}\p{N}]/u;
const WORD_SPLIT_RE = /[\s፡]+/u;
const PRIMARY_BOUNDARY_RE = /([።፧?!]["')\]»]?)(?=\s|\p{L}|$)/gu;
const SECONDARY_BOUNDARY_RE = /([፤;፦])(?=\s|\p{L}|$)/gu;
const TRAILING_NOISE_PUNCT_RE = /[,፣፤;:\-–—/|\\]+$/gu;
const CITATION_ABBR_RE = /((?:ገጽ|ገፅ|ቁ|ምዕ|ተመ|ዓ\.ም)።)(?=\s*\d)/gu;
const ABBR_TOKEN = "__ETH_ABBR_STOP__";

/**
 * Count words in an Awingi sentence (supports ASCII whitespace and Ethiopic word-space ፡).
 * Ignores isolated punctuation symbols.
 * @param {string} sentence
 * @returns {number}
 */
export function countWords(sentence) {
  if (!sentence) return 0;
  return sentence
    .trim()
    .split(WORD_SPLIT_RE)
    .filter((tok) => tok && HAS_WORD_CONTENT_RE.test(tok)).length;
}

/**
 * Strip unbalanced quotes/brackets and trailing non-terminal punctuation
 * left after splitting across sentence boundaries.
 * @param {string} text
 * @param {boolean} cleanPunctuation
 * @returns {string}
 */
function finalizeSentence(text, cleanPunctuation) {
  let out = cleanPunctuation ? cleanGeezPunctuation(text) : normalizeGeezText(text);
  if (!out) return "";

  out = out.replace(TRAILING_NOISE_PUNCT_RE, "").trim();

  // Strip unbalanced outer quotes if only one side appears
  for (const q of ['"', "'"]) {
    const count = out.split(q).length - 1;
    if (count === 1) {
      if (out.startsWith(q)) out = out.slice(1).trim();
      else if (out.endsWith(q)) out = out.slice(0, -1).trim();
    }
  }

  return normalizeGeezText(out);
}

/**
 * Segment cleaned paragraphs into validated Awingi sentence objects.
 * @param {string[]} paragraphs
 * @param {{
 *   minWords?: number,
 *   maxWords?: number,
 *   minEthiopicRatio?: number,
 *   cleanPunctuation?: boolean
 * }} [options]
 * @returns {{
 *   sentences: Array<{ rawText: string, normalizedText: string, wordCount: number, charCount: number }>,
 *   filteredFragmentCount: number,
 *   filteredOverlongCount: number
 * }}
 */
export function segmentParagraphs(paragraphs, options = {}) {
  const minWords = options.minWords ?? 3;
  const maxWords = options.maxWords ?? 40;
  const minEthiopicRatio = options.minEthiopicRatio ?? 0.7;
  const cleanPunctuation = options.cleanPunctuation ?? true;

  const sentences = [];
  let filteredFragmentCount = 0;
  let filteredOverlongCount = 0;

  for (const rawParagraph of paragraphs || []) {
    if (!rawParagraph || !rawParagraph.trim()) continue;

    // Normalize legacy terminators (፡፡ / :: -> ።) before splitting so boundaries trigger reliably
    const prepParagraph = cleanPunctuation
      ? cleanGeezPunctuation(rawParagraph)
      : normalizeGeezText(rawParagraph);

    // Protect citation markers (e.g., ገጽ። 12) before sentence boundary splitting
    const preservedAbbrs = [];
    const maskedParagraph = prepParagraph.replace(CITATION_ABBR_RE, (match) => {
      const token = `${ABBR_TOKEN}${preservedAbbrs.length}__`;
      preservedAbbrs.push(match);
      return token;
    });

    const primaryParts = maskedParagraph
      .replace(PRIMARY_BOUNDARY_RE, "$1\n")
      .split(/\n+/)
      .map((part) =>
        part.replace(/__ETH_ABBR_STOP__(\d+)__/g, (_, idx) => preservedAbbrs[Number(idx)] ?? "")
      );

    // If a segment is still oversized (> maxWords), split on secondary clause boundaries (፤, ;, ፦)
    const expandedParts = [];
    for (const part of primaryParts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (maxWords > 0 && countWords(trimmed) > maxWords) {
        const subParts = trimmed.replace(SECONDARY_BOUNDARY_RE, "$1\n").split(/\n+/);
        expandedParts.push(...subParts);
      } else {
        expandedParts.push(trimmed);
      }
    }

    for (const part of expandedParts) {
      const rawText = part.trim();
      if (!rawText) continue;

      const normalizedText = finalizeSentence(rawText, cleanPunctuation);
      if (!normalizedText || !HAS_LETTER_RE.test(normalizedText)) {
        filteredFragmentCount += 1;
        continue;
      }

      const wordCount = countWords(normalizedText);
      if (wordCount < minWords) {
        filteredFragmentCount += 1;
        continue;
      }

      if (maxWords > 0 && wordCount > Math.round(maxWords * 1.5)) {
        filteredOverlongCount += 1;
        continue;
      }

      const metrics = computeEthiopicMetrics(normalizedText);
      if (metrics.totalLetters === 0 || metrics.ratio < minEthiopicRatio) {
        filteredFragmentCount += 1;
        continue;
      }

      sentences.push({
        rawText,
        normalizedText,
        wordCount,
        charCount: normalizedText.length,
      });
    }
  }

  return { sentences, filteredFragmentCount, filteredOverlongCount };
}
