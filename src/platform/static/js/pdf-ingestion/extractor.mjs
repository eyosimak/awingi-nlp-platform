/**
 * Coordinate-Aware Client-Side PDF Text Extractor
 * Uses pdfjs-dist in the browser via same-origin ESM & Web Worker assets.
 * Preserves natural reading order using (x, y) coordinates and handles multi-column layouts.
 */

import { computeEthiopicMetrics, normalizeGeezText } from "./cleaner.mjs";

const PDFJS_MODULE_URL = "/static/vendor/pdfjs/pdf.min.mjs";
const PDFJS_WORKER_URL = "/static/vendor/pdfjs/pdf.worker.min.mjs";

let cachedPdfjsLib = null;

/**
 * Lazily import pdfjs-dist ESM build and configure its same-origin Web Worker.
 * @returns {Promise<any>}
 */
async function loadPdfJs() {
  if (cachedPdfjsLib) return cachedPdfjsLib;
  const pdfjsLib = await import(PDFJS_MODULE_URL);
  pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
  cachedPdfjsLib = pdfjsLib;
  return pdfjsLib;
}

/**
 * Group raw PDF.js text items by baseline Y coordinate into visual rows.
 * @param {Array<any>} items
 * @param {number} yTolerance
 * @returns {Array<{ y: number, segments: Array<{ x: number, width: number, height: number, str: string }> }>}
 */
function groupItemsByBaseline(items, yTolerance = 3.0) {
  const normalized = [];

  for (const item of items || []) {
    const str = typeof item?.str === "string" ? item.str : "";
    if (!str && !item?.hasEOL) continue;
    const transform = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
    const x = Number(transform[4] ?? 0);
    const y = Number(transform[5] ?? 0);
    const height = Math.abs(Number(item.height ?? transform[3] ?? 12)) || 12;
    const width = Math.max(0, Number(item.width ?? 0));

    if (!str.trim() && str !== " ") continue;
    normalized.push({ x, y, width, height, str });
  }

  // Sort top-to-bottom (higher Y = higher on PDF page), then left-to-right
  normalized.sort((a, b) => {
    if (Math.abs(b.y - a.y) > yTolerance) {
      return b.y - a.y;
    }
    return a.x - b.x;
  });

  const rows = [];
  for (const seg of normalized) {
    const lastRow = rows[rows.length - 1];
    if (lastRow && Math.abs(lastRow.y - seg.y) <= yTolerance) {
      lastRow.segments.push(seg);
    } else {
      rows.push({ y: seg.y, segments: [seg] });
    }
  }

  for (const row of rows) {
    row.segments.sort((a, b) => a.x - b.x);
  }

  return rows;
}

/**
 * Join a horizontally ordered list of PDF segments into one text line,
 * inserting spaces based on inter-glyph gap thresholds.
 * @param {Array<{ x: number, width: number, height: number, str: string }>} segments
 * @returns {string}
 */
function joinRowSegments(segments) {
  if (!segments || segments.length === 0) return "";
  let out = "";
  let prev = null;

  for (const seg of segments) {
    if (!prev) {
      out = seg.str;
      prev = seg;
      continue;
    }

    const gap = seg.x - (prev.x + prev.width);
    const spaceThreshold = Math.max(1.5, (prev.height || 12) * 0.18);
    const needsSpace =
      gap > spaceThreshold && !out.endsWith(" ") && !seg.str.startsWith(" ");

    out += (needsSpace ? " " : "") + seg.str;
    prev = seg;
  }

  return normalizeGeezText(out);
}

/**
 * Detect whether the page uses a consistent two-column layout and return the gutter X coordinate.
 * @param {Array<{ y: number, segments: Array<any> }>} rows
 * @param {number} minColumnGap
 * @returns {number | null}
 */
function detectTwoColumnGutter(rows, minColumnGap = 45) {
  const gutterMidpoints = [];

  for (const row of rows) {
    let bestGap = 0;
    let bestMid = null;
    for (let i = 1; i < row.segments.length; i += 1) {
      const left = row.segments[i - 1];
      const right = row.segments[i];
      const gap = right.x - (left.x + left.width);
      if (gap >= minColumnGap && gap > bestGap) {
        bestGap = gap;
        bestMid = (left.x + left.width + right.x) / 2;
      }
    }
    if (bestMid !== null) {
      gutterMidpoints.push(bestMid);
    }
  }

  if (gutterMidpoints.length < 4) return null;

  gutterMidpoints.sort((a, b) => a - b);
  const medianMid = gutterMidpoints[Math.floor(gutterMidpoints.length / 2)];
  const consistentCount = gutterMidpoints.filter((m) => Math.abs(m - medianMid) <= 25).length;

  return consistentCount >= 4 && consistentCount / rows.length >= 0.25 ? medianMid : null;
}

/**
 * Compute median vertical step between consecutive visual rows on a page
 * so real paragraph gaps can be preserved as blank-line breaks.
 * @param {Array<{ y: number }>} rows
 * @returns {number}
 */
function estimateLineStep(rows) {
  const steps = [];
  for (let i = 1; i < rows.length; i += 1) {
    const dy = rows[i - 1].y - rows[i].y;
    if (dy > 2 && dy < 80) {
      steps.push(dy);
    }
  }
  if (steps.length === 0) return 18;
  steps.sort((a, b) => a - b);
  return steps[Math.floor(steps.length / 2)];
}

/**
 * Emit joined lines for a single ordered list of rows, inserting "" whenever
 * vertical spacing indicates a genuine paragraph break.
 * @param {Array<{ y: number, segments: Array<any> }>} orderedRows
 * @param {number} paragraphGapThreshold
 * @returns {string[]}
 */
function emitLinesWithParagraphBreaks(orderedRows, paragraphGapThreshold) {
  const out = [];
  let prevY = null;

  for (const row of orderedRows) {
    const line = joinRowSegments(row.segments);
    if (!line) continue;

    if (prevY !== null && prevY - row.y > paragraphGapThreshold) {
      out.push("");
    }
    out.push(line);
    prevY = row.y;
  }

  return out;
}

/**
 * Reconstruct natural reading-order lines from PDF.js text items.
 * Handles baseline alignment noise, vertical paragraph breaks, and two-column page layouts.
 * @param {Array<any>} items
 * @param {{ yTolerance?: number, minColumnGap?: number }} [options]
 * @returns {string[]}
 */
export function reconstructPageLines(items, options = {}) {
  const yTolerance = options.yTolerance ?? 3.0;
  const minColumnGap = options.minColumnGap ?? 45;

  const rows = groupItemsByBaseline(items, yTolerance);
  if (rows.length === 0) return [];

  const medianStep = estimateLineStep(rows);
  const paragraphGapThreshold = medianStep * 1.55;

  const gutterX = detectTwoColumnGutter(rows, minColumnGap);
  if (gutterX === null) {
    return emitLinesWithParagraphBreaks(rows, paragraphGapThreshold);
  }

  // Split multi-column region cleanly while keeping full-width spanning lines in place
  const lines = [];
  let leftRows = [];
  let rightRows = [];

  const flushColumns = () => {
    if (leftRows.length > 0) {
      lines.push(...emitLinesWithParagraphBreaks(leftRows, paragraphGapThreshold));
    }
    if (rightRows.length > 0) {
      lines.push(...emitLinesWithParagraphBreaks(rightRows, paragraphGapThreshold));
    }
    leftRows = [];
    rightRows = [];
  };

  for (const row of rows) {
    const spansAcrossGutter = row.segments.some(
      (s) => s.x < gutterX - 10 && s.x + s.width > gutterX + 10
    );

    if (spansAcrossGutter) {
      flushColumns();
      const line = joinRowSegments(row.segments);
      if (line) lines.push(line);
      continue;
    }

    const leftSegs = row.segments.filter((s) => s.x + s.width / 2 <= gutterX);
    const rightSegs = row.segments.filter((s) => s.x + s.width / 2 > gutterX);

    if (leftSegs.length > 0) {
      leftRows.push({ y: row.y, segments: leftSegs });
    }
    if (rightSegs.length > 0) {
      rightRows.push({ y: row.y, segments: rightSegs });
    }
  }

  flushColumns();
  return lines;
}

/**
 * Extract coordinate-ordered text lines page-by-page from a browser File/Blob.
 * @param {File | Blob | ArrayBuffer | Uint8Array} fileOrBuffer
 * @param {{
 *   startPage?: number,
 *   endPage?: number,
 *   onProgress?: (progress: { currentPage: number, totalPages: number, startPage: number, endPage: number }) => void
 * }} [options]
 * @returns {Promise<{
 *   pagesLines: string[][],
 *   totalPdfPages: number,
 *   processedPages: number,
 *   totalEthiopicLetters: number,
 *   totalChars: number,
 *   scannedOrLegacyWarning: boolean
 * }>}
 */
export async function extractPdfPages(fileOrBuffer, options = {}) {
  const pdfjsLib = await loadPdfJs();
  const data =
    fileOrBuffer instanceof Uint8Array
      ? fileOrBuffer
      : fileOrBuffer instanceof ArrayBuffer
        ? new Uint8Array(fileOrBuffer)
        : new Uint8Array(await fileOrBuffer.arrayBuffer());

  const loadingTask = pdfjsLib.getDocument({ data });
  const pdfDoc = await loadingTask.promise;
  const totalPdfPages = pdfDoc.numPages;

  const startPage = Math.max(1, Math.min(totalPdfPages, Number(options.startPage || 1)));
  const requestedEnd = options.endPage ? Number(options.endPage) : totalPdfPages;
  const endPage = Math.max(startPage, Math.min(totalPdfPages, requestedEnd));

  const pagesLines = [];
  let totalEthiopicLetters = 0;
  let totalChars = 0;

  for (let pageNum = startPage; pageNum <= endPage; pageNum += 1) {
    if (options.signal?.aborted) {
      throw new Error("Extraction cancelled by user.");
    }
    const page = await pdfDoc.getPage(pageNum);
    const textContent = await page.getTextContent();
    const lines = reconstructPageLines(textContent.items);
    pagesLines.push(lines);

    const pageText = lines.join("\n");
    totalChars += pageText.length;
    totalEthiopicLetters += computeEthiopicMetrics(pageText).ethiopicLetters;

    if (typeof options.onProgress === "function") {
      options.onProgress({
        currentPage: pageNum - startPage + 1,
        totalPages: endPage - startPage + 1,
        startPage,
        endPage,
        pageNumber: pageNum,
      });
    }

    // Yield periodically to keep browser UI & Cancel controls responsive on huge PDFs
    if ((pageNum - startPage + 1) % 5 === 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  return {
    pagesLines,
    totalPdfPages,
    processedPages: pagesLines.length,
    totalEthiopicLetters,
    totalChars,
    scannedOrLegacyWarning: totalEthiopicLetters < 20,
  };
}
