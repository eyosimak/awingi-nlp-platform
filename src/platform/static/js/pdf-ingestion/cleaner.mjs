/**
 * Ge'ez-aware PDF Text Cleaner & Script Filter
 * Handles repeating headers/footers, standalone page numbers, wrapped prose
 * reconstruction, NFKC normalization, Ge'ez punctuation cleanup, and Ethiopic
 * script ratio filtering.
 */

const ETHIOPIC_BLOCKS = [
  [0x1200, 0x137f], // Ethiopic
  [0x1380, 0x139f], // Ethiopic Supplement
  [0x2d80, 0x2ddf], // Ethiopic Extended
  [0xab00, 0xab2f], // Ethiopic Extended-A
];

const LETTER_RE = /\p{L}/u;
const TERMINAL_PUNCT_RE = /(?:[።፧?!:፦፤;]|፡፡|::)$/u;
const LIST_OR_BULLET_RE =
  /^(?:[-•▪▫◦●○■□❖➤➢➣✓✔★☆*+]|\(\d{1,3}\)|\[\d{1,3}\]|\d{1,3}(?:\.\d{1,3})*[.),:/]|[፩-፼]+[.),:]|[\u1200-\u135A][.)/])\s*/u;
const SECTION_HEADING_RE =
  /^(?:ምዕራፍ|ክፍል|ርዕስ|ትምህርት|ክለሳ|መግቢያ|ማጠቃለያ|chapter|unit|lesson|section|part)(?=\s|$|:|፡)/iu;
const STANDALONE_PAGE_NUM_RE =
  /^(?:[-–—[\]()]*\s*\d{1,4}\s*[-–—[\]()]*|(?:page|p\.?|ገጽ|ገፅ)\s*\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?|[ivxlcdm]{1,6})$/iu;

// Ethiopic fidels distinctive to Awngi/Awingi orthography (absent in standard Amharic):
// ጘ-ጟ (U+1318..U+131F, velar nasal ŋ / ጝ) and ቐ-ቖ (U+1248..U+1256, uvular q / ቕ)
const AWINGI_DISTINCT_FIDEL_RE = /[\u1318-\u131F\u1248-\u1256]/u;

// High-precision closed-class Amharic copulas, auxiliaries, and discourse connectors
const AMHARIC_FUNCTION_MARKERS = new Set([
  "ነው",
  "ናት",
  "ናቸው",
  "ነበር",
  "ነበሩ",
  "ይሆናል",
  "ይችላል",
  "አለበት",
  "የለም",
  "አይደለም",
  "ሆኖም",
  "ስለሆነ",
  "ስለዚህ",
  "እንዲሁም",
  "በተጨማሪም",
  "ምክንያቱም",
  "ለምሳሌ",
  "ሲሆን",
  "ከሆነ",
  "በመሆኑ",
  "ይህንን",
  "ያለው",
  "የሚል",
  "የሚባል",
  "የተባለ",
  "ነገር",
  "ማለት",
  "ወይም",
]);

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
 * Non-destructively classify whether a Ge'ez sentence contains strong Amharic
 * explanatory framing without losing Awingi sentences that share loanwords.
 * @param {string} text
 * @returns {{
 *   classification: "awingi_clean" | "mixed_example" | "suspect_amharic",
 *   amharicMarkers: string[],
 *   hasAwingiDistinctFidel: boolean
 * }}
 */
export function analyzeEthiopicLanguage(text) {
  if (!text) {
    return { classification: "awingi_clean", amharicMarkers: [], hasAwingiDistinctFidel: false };
  }

  const hasAwingiDistinctFidel = AWINGI_DISTINCT_FIDEL_RE.test(text);
  const tokens = text
    .split(/[\s፡]+/u)
    .map((t) => t.replace(/^[።፣፤፥፧፨.,!?;:"'()[\]{}]+|[።፣፤፥፧፨.,!?;:"'()[\]{}]+$/gu, ""))
    .filter(Boolean);

  const matched = [];
  const seen = new Set();
  for (const tok of tokens) {
    if (AMHARIC_FUNCTION_MARKERS.has(tok) && !seen.has(tok)) {
      seen.add(tok);
      matched.push(tok);
    }
  }

  if (matched.length >= 2) {
    return {
      classification: hasAwingiDistinctFidel ? "mixed_example" : "suspect_amharic",
      amharicMarkers: matched,
      hasAwingiDistinctFidel,
    };
  }

  return {
    classification: "awingi_clean",
    amharicMarkers: matched,
    hasAwingiDistinctFidel,
  };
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
 * Strip unnecessary PDF/textbook punctuation artifacts while keeping valid
 * Ge'ez sentence & clause punctuation (።, ፧, ፣, ፤, ?, !).
 * @param {string} text
 * @returns {string}
 */
export function cleanGeezPunctuation(text) {
  let out = normalizeGeezText(text);
  if (!out) return "";

  // Convert legacy double word-space / ASCII double-colon terminators into standard Ge'ez full stop ።
  out = out.replace(/፡፡|::/gu, "።");

  // Convert single Ethiopic word-separator colon (U+1361) into standard space
  out = out.replace(/፡/gu, " ");

  // Remove Private Use Area font symbols (Word/PowerGeez bullets) and decorative glyphs
  out = out.replace(/[\uE000-\uF8FF•▪▫◦●○■□❖➤➢➣✓✔★☆※§¶¦|\\^~@#$]/gu, " ");

  // Remove textbook fill-in-the-blank runs (____, ....., -----, =====, ****)
  out = out.replace(/_{2,}|\.{3,}|…+|-{3,}|={2,}|\*{2,}|~{2,}/g, " ");

  // Remove inline citation/footnote number markers and empty brackets
  out = out.replace(/\(\s*\d{1,3}\s*\)|\[\s*\d{1,3}\s*\]|\(\s*\)|\[\s*\]|\{\s*\}/g, " ");

  // Strip leading list numbering / bullet prefixes (e.g. "490, ", "1. ", "፩) ", "ሀ. ")
  for (let i = 0; i < 2; i += 1) {
    out = out.replace(LIST_OR_BULLET_RE, "").trim();
  }

  // Collapse repeated punctuation and normalize mixed Ethiopic/ASCII end stops
  out = out
    .replace(/[።.]{2,}|።\.|\.።/gu, "።")
    .replace(/፣{2,}/gu, "፣")
    .replace(/፤{2,}/gu, "፤")
    .replace(/,{2,}/g, ",")
    .replace(/\?{2,}/g, "?")
    .replace(/!{2,}/g, "!")
    .replace(/፧{2,}/gu, "፧");

  // Remove space before punctuation, ensure space after internal clause punctuation
  out = out
    .replace(/\s+([።፣፤፥፧?!.,;:])/gu, "$1")
    .replace(/([፣፤,;])(?=\p{L})/gu, "$1 ");

  // Remove stray isolated symbol tokens surrounded by whitespace
  out = out.replace(/(?:^|\s)[-–—/*+_=]+(?=\s|$)/gu, " ");

  // Strip stray leading punctuation artifacts
  out = out.replace(/^[\s,፣፤:;.\-–—/?!*+_=()[\]{}]+/gu, "");

  return normalizeGeezText(out);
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
 * Inspects the top 2 and bottom 2 non-empty lines of each page while preserving
 * empty-string paragraph breaks.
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
      if (isStandalonePageNumber(candidate)) continue;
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
  const cleanedPages = pagesLines.map((rawLines) => {
    const nonEmptyCount = rawLines.filter((l) => l.trim().length > 0).length;
    if (nonEmptyCount === 0) return [];

    let nonEmptySeen = 0;
    return rawLines.filter((rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return true; // Keep paragraph gap markers
      const pos = nonEmptySeen;
      nonEmptySeen += 1;
      const isEdge = pos <= 1 || pos >= nonEmptyCount - 2;
      if (!isEdge) return true;
      const sig = headerFooterSignature(trimmed);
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
 * Respects vertical blank-line breaks, terminal punctuation, short headings,
 * and list items to avoid merging unrelated lines into overly long sentences.
 * @param {string[]} lines
 * @param {{ cleanPunctuation?: boolean }} [options]
 * @returns {string[]}
 */
export function rejoinWrappedLines(lines, options = {}) {
  const shouldCleanPunct = options.cleanPunctuation ?? true;
  const paragraphs = [];
  let buffer = "";

  for (const rawLine of lines) {
    const trimmed = normalizeGeezText(rawLine);
    if (!trimmed) {
      if (buffer) {
        paragraphs.push(buffer);
        buffer = "";
      }
      continue;
    }

    const lineStartsList = LIST_OR_BULLET_RE.test(trimmed);
    const cleanedLine = shouldCleanPunct ? cleanGeezPunctuation(trimmed) : trimmed;
    if (!cleanedLine) continue;

    if (!buffer) {
      buffer = cleanedLine;
      continue;
    }

    const prevEndsTerminal = TERMINAL_PUNCT_RE.test(buffer);
    const prevWordCount = buffer.split(/\s+/).filter(Boolean).length;
    const prevLooksLikeHeading =
      !/[፣,-]$/.test(buffer) &&
      (SECTION_HEADING_RE.test(buffer) ||
        (prevWordCount === 1 && buffer.length <= 14 && lineStartsList));

    if (prevEndsTerminal || lineStartsList || prevLooksLikeHeading) {
      paragraphs.push(buffer);
      buffer = cleanedLine;
    } else if (buffer.endsWith("-") && !buffer.endsWith(" -")) {
      buffer = buffer.slice(0, -1) + cleanedLine;
    } else {
      buffer = `${buffer} ${cleanedLine}`;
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
 * @param {{ minEthiopicRatio?: number, cleanPunctuation?: boolean }} [options]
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
  const cleanPunctuation = options.cleanPunctuation ?? true;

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

  // Strip standalone page numbers per page while trimming outer page-edge blanks
  const cleanedPages = [];
  for (const pageLines of noHeaderPages) {
    const contentLines = pageLines.filter(
      (line) => !line.trim() || !isStandalonePageNumber(line)
    );
    while (contentLines.length > 0 && !contentLines[0].trim()) contentLines.shift();
    while (contentLines.length > 0 && !contentLines[contentLines.length - 1].trim()) {
      contentLines.pop();
    }
    if (contentLines.length > 0) {
      cleanedPages.push(contentLines);
    }
  }

  // Stitch pages continuously across page breaks when an unfinished sentence spans pages
  const stitchedLines = [];
  for (let pIdx = 0; pIdx < cleanedPages.length; pIdx += 1) {
    const currentLines = cleanedPages[pIdx];
    if (pIdx > 0 && stitchedLines.length > 0) {
      const prevRaw = stitchedLines[stitchedLines.length - 1];
      const nextRaw = currentLines[0];
      const prevClean = cleanPunctuation
        ? cleanGeezPunctuation(prevRaw)
        : normalizeGeezText(prevRaw);
      const nextClean = normalizeGeezText(nextRaw);

      const shouldContinueAcrossPage =
        Boolean(prevClean) &&
        Boolean(nextClean) &&
        !TERMINAL_PUNCT_RE.test(prevClean) &&
        !SECTION_HEADING_RE.test(prevClean) &&
        !LIST_OR_BULLET_RE.test(nextClean) &&
        !SECTION_HEADING_RE.test(nextClean) &&
        computeEthiopicMetrics(prevClean).ratio >= 0.5 &&
        computeEthiopicMetrics(nextClean).ratio >= 0.5;

      if (!shouldContinueAcrossPage) {
        stitchedLines.push("");
      }
    }
    stitchedLines.push(...currentLines);
  }

  const allParagraphs = rejoinWrappedLines(stitchedLines, { cleanPunctuation });
  const paragraphs = [];
  let filteredNonGeezCount = 0;

  for (const para of allParagraphs) {
    const metrics = computeEthiopicMetrics(para);
    if (metrics.totalLetters === 0 || metrics.ratio < minEthiopicRatio) {
      filteredNonGeezCount += 1;
      continue;
    }
    paragraphs.push(para);
  }

  return {
    paragraphs,
    filteredNonGeezCount,
    strippedHeadersFootersCount: strippedCount,
    totalRawLines,
    totalRawCharacters,
  };
}
