/**
 * Ge'ez-aware PDF Text Cleaner & Script Filter
 * Handles repeating headers/footers, standalone page numbers, wrapped prose
 * reconstruction, NFKC normalization, and Ethiopic script ratio filtering.
 */

const ETHIOPIC_BLOCKS = [
  [0x1200, 0x137f], // Ethiopic
  [0x1380, 0x139f], // Ethiopic Supplement
  [0x2d80, 0x2ddf], // Ethiopic Extended
  [0xab00, 0xab2f], // Ethiopic Extended-A
];

const LETTER_RE = /\p{L}/u;
const TERMINAL_PUNCT_RE = /[።፧?!:፦]$/u;
const LIST_OR_BULLET_RE = /^(?:[-•▪◦*]|\d+[.)]|[፩-፼]+[.)]|[ሀ-ፐ][.)])\s+/u;
const STANDALONE_PAGE_NUM_RE =
  /^(?:[-–—[\]()]*\s*\d{1,4}\s*[-–—[\]()]*|(?:page|p\.?|ገጽ|ገፅ)\s*\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?|[ivxlcdm]{1,6})$/iu;

/**
 * Check whether a single character belongs to any Unicode Ethiopic block.
 * @param {string} ch
 * @returns {boolean}
 */
export function isEthiopicChar(ch) {
  if (!ch) return false;
  const cp = ch.codePointAt(0);
  if (cp === undefined) return false;
  return ETHIOPIC_BLOCKS.some(([start, end]) => cp >= start && cp <= end);
}

/**
 * Check whether a character is an Ethiopic alphabetic letter (fidel),
 * excluding punctuation (U+1360-U+1368) and Ethiopic digits.
 * @param {string} ch
 * @returns {boolean}
 */
export function isEthiopicLetter(ch) {
  return isEthiopicChar(ch) && LETTER_RE.test(ch);
}

/**
 * Compute Ethiopic vs. non-Ethiopic alphabetic letter metrics.
 * @param {string} text
 * @returns {{ totalLetters: number, ethiopicLetters: number, nonEthiopicLetters: number, ratio: number }}
 */
export function computeEthiopicMetrics(text) {
  if (!text) {
    return { totalLetters: 0, ethiopicLetters: 0, nonEthiopicLetters: 0, ratio: 0 };
  }

  let totalLetters = 0;
  let ethiopicLetters = 0;

  for (const ch of text) {
    if (LETTER_RE.test(ch)) {
      totalLetters += 1;
      if (isEthiopicChar(ch)) {
        ethiopicLetters += 1;
      }
    }
  }

  const nonEthiopicLetters = totalLetters - ethiopicLetters;
  const ratio = totalLetters > 0 ? ethiopicLetters / totalLetters : 0;
  return { totalLetters, ethiopicLetters, nonEthiopicLetters, ratio };
}

/**
 * Apply Unicode NFKC normalization, smart-quote cleanup, and whitespace
 * collapsing while strictly preserving Ge'ez fidels and punctuation.
 * @param {string} text
 * @returns {string}
 */
export function normalizeGeezText(text) {
  if (!text) return "";

  return text
    .normalize("NFKC")
    .replace(/[\u00AD\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[ \t\u00A0]+/g, " ")
    .trim();
}

/**
 * Check if a line is just a standalone page number or "Page N" marker.
 * @param {string} line
 * @returns {boolean}
 */
export function isStandalonePageNumber(line) {
  const trimmed = normalizeGeezText(line);
  if (!trimmed) return true;
  return STANDALONE_PAGE_NUM_RE.test(trimmed);
}

/**
 * Build a digit-agnostic signature for detecting repeating running headers/footers.
 * @param {string} line
 * @returns {string}
 */
function headerFooterSignature(line) {
  return normalizeGeezText(line).replace(/\d+/g, "#").toLowerCase();
}

/**
 * Strip repeating running headers and footers across multi-page documents.
 * Inspects the top 2 and bottom 2 non-empty lines of each page.
 * @param {string[][]} pagesLines
 * @returns {{ pages: string[][], strippedCount: number }}
 */
export function stripRepeatingHeadersFooters(pagesLines) {
  if (!pagesLines || pagesLines.length < 3) {
    return { pages: pagesLines || [], strippedCount: 0 };
  }

  const minOccurrences = Math.max(2, Math.ceil(pagesLines.length * 0.5));
  const sigPageSets = new Map();

  for (let pageIdx = 0; pageIdx < pagesLines.length; pageIdx += 1) {
    const nonEmpty = pagesLines[pageIdx].map((l) => l.trim()).filter(Boolean);
    const edgeIndices = new Set([
      0,
      1,
      Math.max(0, nonEmpty.length - 2),
      Math.max(0, nonEmpty.length - 1),
    ]);

    for (const idx of edgeIndices) {
      const candidate = nonEmpty[idx];
      if (!candidate) continue;
      // Standalone page numbers are handled separately and should not collapse to '#'
      if (isStandalonePageNumber(candidate)) continue;
      // Only treat shorter edge lines as running headers/footers, not full prose paragraphs
      if (candidate.length > 120) continue;
      const sig = headerFooterSignature(candidate);
      if (!sig) continue;
      if (!sigPageSets.has(sig)) sigPageSets.set(sig, new Set());
      sigPageSets.get(sig).add(pageIdx);
    }
  }

  const repeatingSigs = new Set();
  for (const [sig, pageSet] of sigPageSets.entries()) {
    if (pageSet.size >= minOccurrences) {
      repeatingSigs.add(sig);
    }
  }

  let strippedCount = 0;
  const cleanedPages = pagesLines.map((lines) => {
    const nonEmpty = lines.map((l) => l.trim()).filter(Boolean);
    if (nonEmpty.length === 0) return [];
    const lastIdx = nonEmpty.length - 1;

    return nonEmpty.filter((line, idx) => {
      const isEdge = idx <= 1 || idx >= lastIdx - 1;
      if (!isEdge) return true;
      const sig = headerFooterSignature(line);
      if (repeatingSigs.has(sig)) {
        strippedCount += 1;
        return false;
      }
      return true;
    });
  });

  return { pages: cleanedPages, strippedCount };
}

/**
 * Rejoin soft-wrapped prose lines inside a single page into coherent paragraphs.
 * @param {string[]} lines
 * @returns {string[]}
 */
export function rejoinWrappedLines(lines) {
  const paragraphs = [];
  let buffer = "";

  for (const rawLine of lines) {
    const line = normalizeGeezText(rawLine);
    if (!line) {
      if (buffer) {
        paragraphs.push(buffer);
        buffer = "";
      }
      continue;
    }

    if (!buffer) {
      buffer = line;
      continue;
    }

    const prevEndsTerminal = TERMINAL_PUNCT_RE.test(buffer);
    const nextIsListOrHeading = LIST_OR_BULLET_RE.test(line);

    if (prevEndsTerminal || nextIsListOrHeading) {
      paragraphs.push(buffer);
      buffer = line;
    } else if (buffer.endsWith("-") && !buffer.endsWith(" -")) {
      buffer = buffer.slice(0, -1) + line;
    } else {
      buffer = `${buffer} ${line}`;
    }
  }

  if (buffer) {
    paragraphs.push(buffer);
  }

  return paragraphs;
}

/**
 * Clean extracted pages, strip layout noise, rejoin wrapped lines, and filter out
 * non-Ge'ez / English blocks below `minEthiopicRatio`.
 * @param {string[][]} pagesLines
 * @param {{ minEthiopicRatio?: number }} [options]
 * @returns {{
 *   paragraphs: string[],
 *   filteredNonGeezCount: number,
 *   strippedHeadersFootersCount: number,
 *   totalRawLines: number,
 *   totalRawCharacters: number
 * }}
 */
export function cleanPages(pagesLines, options = {}) {
  const minEthiopicRatio = options.minEthiopicRatio ?? 0.7;

  let totalRawLines = 0;
  let totalRawCharacters = 0;
  for (const lines of pagesLines) {
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed) {
        totalRawLines += 1;
        totalRawCharacters += trimmed.length;
      }
    }
  }

  const { pages: noHeaderPages, strippedCount } = stripRepeatingHeadersFooters(pagesLines);

  const paragraphs = [];
  let filteredNonGeezCount = 0;

  for (const pageLines of noHeaderPages) {
    const contentLines = pageLines.filter((line) => !isStandalonePageNumber(line));
    const pageParagraphs = rejoinWrappedLines(contentLines);

    for (const para of pageParagraphs) {
      const metrics = computeEthiopicMetrics(para);
      if (metrics.totalLetters === 0 || metrics.ratio < minEthiopicRatio) {
        filteredNonGeezCount += 1;
        continue;
      }
      paragraphs.push(para);
    }
  }

  return {
    paragraphs,
    filteredNonGeezCount,
    strippedHeadersFootersCount: strippedCount,
    totalRawLines,
    totalRawCharacters,
  };
}
