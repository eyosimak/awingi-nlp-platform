/**
 * Ethiopic / Awingi Sentence Segmenter
 * Splits cleaned Ge'ez paragraphs on Ethiopic full stop (። U+1362),
 * Ethiopic question mark (፧ U+1367), ?, and !, and filters out short/noisy fragments.
 */

import { computeEthiopicMetrics, normalizeGeezText } from "./cleaner.mjs";

const HAS_LETTER_RE = /\p{L}/u;
const WORD_SPLIT_RE = /[\s፡]+/u;
const SENTENCE_BOUNDARY_RE = /([።፧?!]["')\]»]?)(?=\s|\p{L}|$)/gu;

/**
 * Count words in an Awingi sentence (supports ASCII whitespace and Ethiopic word-space ፡).
 * @param {string} sentence
 * @returns {number}
 */
export function countWords(sentence) {
  if (!sentence) return 0;
  return sentence.trim().split(WORD_SPLIT_RE).filter(Boolean).length;
}

/**
 * Segment cleaned paragraphs into validated Awingi sentence objects.
 * @param {string[]} paragraphs
 * @param {{ minWords?: number, minEthiopicRatio?: number }} [options]
 * @returns {{ sentences: Array<{ rawText: string, normalizedText: string, wordCount: number, charCount: number }>, filteredFragmentCount: number }}
 */
export function segmentParagraphs(paragraphs, options = {}) {
  const minWords = options.minWords ?? 3;
  const minEthiopicRatio = options.minEthiopicRatio ?? 0.7;

  const sentences = [];
  let filteredFragmentCount = 0;

  for (const rawParagraph of paragraphs || []) {
    if (!rawParagraph || !rawParagraph.trim()) continue;

    // Normalize boundary spacing safely without relying on variable-length lookbehinds
    const marked = rawParagraph.replace(SENTENCE_BOUNDARY_RE, "$1\n");
    const parts = marked.split(/\n+/);

    for (const part of parts) {
      const rawText = part.trim();
      if (!rawText) continue;

      const normalizedText = normalizeGeezText(rawText);
      if (!normalizedText || !HAS_LETTER_RE.test(normalizedText)) {
        filteredFragmentCount += 1;
        continue;
      }

      const wordCount = countWords(normalizedText);
      if (wordCount < minWords) {
        filteredFragmentCount += 1;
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

  return { sentences, filteredFragmentCount };
}
