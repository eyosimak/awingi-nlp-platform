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
const TERMINAL_PUNCT_RE = /(?:[።፧?!:፦፤;]|፡፡|::)["')\]»\u201D\u2019]?$/u;
export const SENTENCE_END_RE = /(?:[።፧?!]|፡፡|::)["')\]»\u201D\u2019]?$/u;
const MULTI_LEVEL_NUMBER_RE = /^\d{1,3}(?:\.\d{1,3})+\.?(?=\s|$)/u;
const LIST_OR_BULLET_RE =
  /^(?:[-•▪▫◦●○■□❖➤➢➣✓✔★☆*+]|\(\d{1,3}\)|\[\d{1,3}\]|\d{1,3}(?:\.\d{1,3})+\.?|\d{1,3}[.),:/]|[፩-፼]+[.),:]|[\u1200-\u135A][.)/])\s*/u;
export const SECTION_HEADING_RE =
  /^(?:ምዕራፍ|ክፍል|ርዕስ|ትምህርት|ትምህርቲ|ክለሳ|መግቢያ|ማጠቃለያ|ፋንቲቲ|ፊንቲቲ|ክንቲ|ቴግባር|ዋቢ|ቲክሊልፂ|ቲክሉሌፂ|ምልኻቲ|ጉሊሉ|ማውጫ|ይዘት|ፌሽፂ|ፍሽፂ|chapter|unit|lesson|section|part)(?=\s|$|:|፡|።)/iu;
const TOC_HEADER_RE = /^(?:ማውጫ|ይዘት|ፌሽፂ|ፍሽፂ(?:\s+ፍን)?|እምካ\s+ፌን|(?:table\s+of\s+)?contents):?$/iu;
const TOC_LEADER_RE = /(?:\.{3,}|…+|_+|\s-{3,})\s*(?:\d{1,4}|[ivxlcdm]{1,6})\s*$/iu;
const TOC_TRAILING_PAGE_RE = /\s\d{1,3}\s*$/u;
const COVER_OR_CREDIT_RE =
  /(?:ዩንቨርሲቲ|ዩኒቨርሲቲ|ኮሌጅ|ኮርሱ|ክሬዱቱ|ኤዲተር|ቴርሳንቲ|ቴርሳንታ|አሬማንትካ|ም\.ኣ|ም\.ዓ|\b(?:ELAW|CHr\.?|MA\s+in|BA\s+in|Workshop|Folklore|Applied\s+Linguistics|TEFL|ISBN|ISSN)\b)/iu;
const BILINGUAL_GLOSS_TAIL_RE =
  /(?:\([A-Za-z][^)]{1,80}\)|\/[A-Za-z\u1200-\u135A][^/]{1,80}\/)\s*$/u;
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
 * Determine whether a line looks like a Table of Contents (TOC) entry or page-indexed title.
 * @param {string} rawLine
 * @returns {boolean}
 */
export function isTocLine(rawLine) {
  const norm = normalizeGeezText(rawLine);
  if (!norm) return false;
  if (TOC_LEADER_RE.test(norm)) return true;
  if (SENTENCE_END_RE.test(norm)) return false;

  const words = norm.split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 18) return false;
  if (!TOC_TRAILING_PAGE_RE.test(norm)) return false;

  // Guard against real citations ending in parenthetical years or prose prepositions
  if (/\(\s*\d{4}\s*\)$/.test(norm)) return false;

  const stripped = norm.replace(LIST_OR_BULLET_RE, "").trim();
  if (
    MULTI_LEVEL_NUMBER_RE.test(norm) ||
    /^\d{1,2}\s+\p{L}/u.test(norm) ||
    SECTION_HEADING_RE.test(stripped) ||
    BILINGUAL_GLOSS_TAIL_RE.test(norm.replace(TOC_TRAILING_PAGE_RE, "").trim())
  ) {
    return true;
  }
  return false;
}

/**
 * Determine whether an unpunctuated line has a short page-number suffix suitable for cluster TOC matching.
 * @param {string} line
 * @returns {boolean}
 */
function hasTocClusterSignal(line) {
  const norm = normalizeGeezText(line);
  if (!norm) return false;
  if (isTocLine(norm)) return true;
  if (SENTENCE_END_RE.test(norm)) return false;
  const words = norm.split(/\s+/).filter(Boolean);
  return words.length >= 2 && words.length <= 16 && TOC_TRAILING_PAGE_RE.test(norm);
}

/**
 * Detect whether a standalone unpunctuated line looks like a heading, section title,
 * or bilingual gloss header rather than running prose.
 * @param {string} rawLine
 * @param {string} [nextRawLine]
 * @returns {boolean}
 */
export function isHeadingCandidateLine(rawLine, nextRawLine = "", prevRawLine = "") {
  const raw = normalizeGeezText(rawLine);
  if (!raw) return false;
  if (SENTENCE_END_RE.test(raw)) return false;
  if (/[,፣-]$/.test(raw)) return false;

  const noPrefix = raw.replace(LIST_OR_BULLET_RE, "").trim();
  if (MULTI_LEVEL_NUMBER_RE.test(raw) || SECTION_HEADING_RE.test(noPrefix)) {
    return true;
  }

  const words = noPrefix.split(/\s+/).filter(Boolean);
  if (words.length <= 8 && BILINGUAL_GLOSS_TAIL_RE.test(noPrefix)) {
    return true;
  }

  const nextNorm = normalizeGeezText(nextRawLine);
  if (words.length === 1 && raw.length <= 14 && LIST_OR_BULLET_RE.test(nextNorm)) {
    return true;
  }

  // Only treat an unpunctuated short line before a blank gap as a standalone title if it did
  // NOT continue an unfinished wrapped line immediately above it.
  const prevNorm = normalizeGeezText(prevRawLine);
  const startedCleanly = !prevNorm || TERMINAL_PUNCT_RE.test(prevNorm);
  if (startedCleanly && words.length >= 2 && words.length <= 6 && !nextNorm && !/[።፧?!]$/.test(noPrefix)) {
    return true;
  }

  return false;
}

/**
 * Strip front-matter cover/editorial credits and Table of Contents blocks across
 * both single-page (.doc/.docx) and multi-page (.pdf) extracted lines.
 * @param {string[][]} pagesLines
 * @returns {{ pages: string[][], strippedCount: number }}
 */
export function stripTocAndFrontMatter(pagesLines) {
  if (!pagesLines || pagesLines.length === 0) {
    return { pages: [], strippedCount: 0 };
  }

  // Flatten with (pageIdx, lineIdx) coordinates so TOC cluster detection works identically
  // whether a document is 1 logical page (.doc/.docx) or 120 pages (.pdf).
  const flat = [];
  for (let p = 0; p < pagesLines.length; p += 1) {
    const lines = pagesLines[p] || [];
    for (let l = 0; l < lines.length; l += 1) {
      flat.push({ p, text: lines[l] });
    }
  }

  const drop = new Uint8Array(flat.length);

  // 1. Mark explicit TOC lines & standalone dot-leader lines immediately
  for (let i = 0; i < flat.length; i += 1) {
    const norm = normalizeGeezText(flat[i].text);
    if (!norm) continue;
    if (TOC_LEADER_RE.test(norm) || isTocLine(norm)) {
      drop[i] = 1;
    }
  }

  // 2. Detect contiguous TOC blocks (windows containing >= 3 TOC-tailed lines)
  const nonEmptyIdx = [];
  for (let i = 0; i < flat.length; i += 1) {
    if (normalizeGeezText(flat[i].text)) nonEmptyIdx.push(i);
  }

  let runStart = 0;
  while (runStart < nonEmptyIdx.length) {
    const firstFlat = flat[nonEmptyIdx[runStart]];
    if (!hasTocClusterSignal(firstFlat.text) && !TOC_HEADER_RE.test(normalizeGeezText(firstFlat.text))) {
      runStart += 1;
      continue;
    }

    let runEnd = runStart;
    let tocHits = hasTocClusterSignal(firstFlat.text) ? 1 : 0;
    let gapNonToc = 0;

    for (let k = runStart + 1; k < nonEmptyIdx.length; k += 1) {
      const candidateText = normalizeGeezText(flat[nonEmptyIdx[k]].text);
      const isProse =
        SENTENCE_END_RE.test(candidateText) && candidateText.split(/\s+/).length >= 6;
      if (isProse) break;

      if (hasTocClusterSignal(candidateText) || TOC_HEADER_RE.test(candidateText)) {
        tocHits += 1;
        gapNonToc = 0;
        runEnd = k;
      } else {
        gapNonToc += 1;
        // Allow at most 2 wrapped title continuation / category lines between TOC entries
        if (gapNonToc > 2 || candidateText.split(/\s+/).length > 10) {
          break;
        }
      }
    }

    if (tocHits >= 3) {
      // Include immediate preceding TOC header label if adjacent
      if (runStart > 0) {
        const prevNorm = normalizeGeezText(flat[nonEmptyIdx[runStart - 1]].text);
        if (TOC_HEADER_RE.test(prevNorm)) {
          drop[nonEmptyIdx[runStart - 1]] = 1;
        }
      }
      for (let k = runStart; k <= runEnd; k += 1) {
        drop[nonEmptyIdx[k]] = 1;
      }
      runStart = runEnd + 1;
    } else {
      runStart += 1;
    }
  }

  // 3. Cover page & course/editorial credits before the first real prose sentence or TOC
  let firstProsePos = nonEmptyIdx.length;
  for (let k = 0; k < Math.min(nonEmptyIdx.length, 90); k += 1) {
    const norm = normalizeGeezText(flat[nonEmptyIdx[k]].text);
    if (SENTENCE_END_RE.test(norm)) {
      firstProsePos = k;
      break;
    }
  }

  // Only treat the opening page (p === coverPage) before the first prose/TOC block as cover metadata
  const coverPage = nonEmptyIdx.length > 0 ? flat[nonEmptyIdx[0]].p : 0;
  let hasCreditMarkers = false;
  let coverEndPos = 0;
  for (let k = 0; k < firstProsePos; k += 1) {
    const entry = flat[nonEmptyIdx[k]];
    if (entry.p !== coverPage || drop[nonEmptyIdx[k]]) break;
    coverEndPos = k + 1;
    if (COVER_OR_CREDIT_RE.test(entry.text)) {
      hasCreditMarkers = true;
    }
  }
  if (hasCreditMarkers) {
    for (let k = 0; k < coverEndPos; k += 1) {
      const idx = nonEmptyIdx[k];
      const norm = normalizeGeezText(flat[idx].text);
      // Leave pure-English front-matter lines to the Ge'ez script filter so
      // `filteredNonGeezCount` accurately accounts for non-Ethiopic noise.
      if (!SENTENCE_END_RE.test(norm) && computeEthiopicMetrics(norm).ratio >= 0.4) {
        drop[idx] = 1;
      }
    }
  }

  // Rebuild page arrays cleanly preserving paragraph breaks
  const outPages = pagesLines.map(() => []);
  let strippedCount = 0;
  for (let i = 0; i < flat.length; i += 1) {
    if (drop[i]) {
      strippedCount += 1;
      continue;
    }
    outPages[flat[i].p].push(flat[i].text);
  }

  return { pages: outPages, strippedCount };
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
  const headingTexts = options.headingTexts instanceof Set ? options.headingTexts : null;
  const paragraphs = [];
  let buffer = "";
  let bufferIsHeading = false;

  const flushBuffer = () => {
    if (!buffer) return;
    const finalized = shouldCleanPunct ? cleanGeezPunctuation(buffer) : normalizeGeezText(buffer);
    if (finalized) {
      paragraphs.push(finalized);
      if (bufferIsHeading && headingTexts) {
        headingTexts.add(finalized);
      }
    }
    buffer = "";
    bufferIsHeading = false;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = normalizeGeezText(lines[i]);
    if (!trimmed) {
      flushBuffer();
      continue;
    }

    // Ignore decorative divider lines (e.g. "..........", "-----") without merging prose across them
    if (!/[\p{L}\p{N}]/u.test(trimmed)) {
      flushBuffer();
      continue;
    }

    const prevTrimmed = i > 0 ? lines[i - 1] : "";
    const nextTrimmed = i + 1 < lines.length ? lines[i + 1] : "";
    const lineStartsList = LIST_OR_BULLET_RE.test(trimmed);
    const lineIsHeading = isHeadingCandidateLine(trimmed, nextTrimmed, prevTrimmed);

    // Strip bullet/numbering prefix per item cleanly while preserving leading "(" citations like "(1999፣ 299)"
    let lineText = trimmed;
    if (shouldCleanPunct && lineStartsList) {
      lineText = lineText.replace(LIST_OR_BULLET_RE, "").trim();
      lineText = lineText.replace(LIST_OR_BULLET_RE, "").trim();
    }
    if (!lineText) continue;

    if (!buffer) {
      buffer = lineText;
      bufferIsHeading = lineIsHeading;
      continue;
    }

    const prevEndsTerminal = TERMINAL_PUNCT_RE.test(buffer);
    if (prevEndsTerminal || lineStartsList || bufferIsHeading || lineIsHeading) {
      flushBuffer();
      buffer = lineText;
      bufferIsHeading = lineIsHeading;
    } else if (buffer.endsWith("-") && !buffer.endsWith(" -")) {
      buffer = buffer.slice(0, -1) + lineText;
    } else {
      buffer = `${buffer} ${lineText}`;
    }
  }

  flushBuffer();
  return paragraphs;
}

/**
 * Clean extracted pages, strip layout/TOC/cover noise, rejoin wrapped lines, and filter out
 * non-Ge'ez / English blocks below `minEthiopicRatio`.
 * @param {string[][]} pagesLines
 * @param {{ minEthiopicRatio?: number, cleanPunctuation?: boolean, filterTextbookNoise?: boolean }} [options]
 * @returns {{
 *   paragraphs: string[],
 *   headingTexts: Set<string>,
 *   filteredNonGeezCount: number,
 *   filteredTextbookNoiseCount: number,
 *   strippedHeadersFootersCount: number,
 *   totalRawLines: number,
 *   totalRawCharacters: number
 * }}
 */
export function cleanPages(pagesLines, options = {}) {
  const minEthiopicRatio = options.minEthiopicRatio ?? 0.7;
  const cleanPunctuation = options.cleanPunctuation ?? true;
  const filterTextbookNoise = options.filterTextbookNoise ?? true;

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

  const tocCleaned = filterTextbookNoise
    ? stripTocAndFrontMatter(noHeaderPages)
    : { pages: noHeaderPages, strippedCount: 0 };

  // Strip standalone page numbers per page while trimming outer page-edge blanks
  const cleanedPages = [];
  for (const pageLines of tocCleaned.pages) {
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

      const prevOfPrev = stitchedLines.length >= 2 ? stitchedLines[stitchedLines.length - 2] : "";
      const shouldContinueAcrossPage =
        Boolean(prevClean) &&
        Boolean(nextClean) &&
        !TERMINAL_PUNCT_RE.test(prevClean) &&
        !isHeadingCandidateLine(prevRaw, nextRaw, prevOfPrev) &&
        !LIST_OR_BULLET_RE.test(nextClean) &&
        !isHeadingCandidateLine(nextRaw, currentLines[1] || "", "") &&
        computeEthiopicMetrics(prevClean).ratio >= 0.5 &&
        computeEthiopicMetrics(nextClean).ratio >= 0.5;

      if (!shouldContinueAcrossPage) {
        stitchedLines.push("");
      }
    }
    stitchedLines.push(...currentLines);
  }

  const headingTexts = new Set();
  const allParagraphs = rejoinWrappedLines(stitchedLines, { cleanPunctuation, headingTexts });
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
    headingTexts,
    filteredNonGeezCount,
    filteredTextbookNoiseCount: tocCleaned.strippedCount,
    strippedHeadersFootersCount: strippedCount,
    totalRawLines,
    totalRawCharacters,
  };
}
