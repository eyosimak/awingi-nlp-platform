/**
 * Client-Side DOCX Text Extractor
 * Reads .docx (OOXML ZIP) files locally in the browser using vendored JSZip,
 * extracts paragraphs and tables from word/document.xml (skipping headers,
 * footers, tracked deletions, and Word field instruction codes), and emits
 * normalized paragraph lines compatible with the Ge'ez cleaner & segmenter.
 */

import { computeEthiopicMetrics, normalizeGeezText } from "./cleaner.mjs";

const JSZIP_SCRIPT_URL = "/static/vendor/word/jszip.min.js";

/**
 * Load JSZip in browser (<script> UMD) or Node test environments cleanly.
 * @returns {Promise<any>}
 */
export async function loadJSZip() {
  if (globalThis.JSZip) return globalThis.JSZip;

  if (typeof document !== "undefined") {
    await new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${JSZIP_SCRIPT_URL}"]`);
      if (existing) {
        if (globalThis.JSZip) return resolve();
        existing.addEventListener("load", () => resolve(), { once: true });
        existing.addEventListener("error", () => reject(new Error("Failed to load JSZip")), {
          once: true,
        });
        return;
      }
      const script = document.createElement("script");
      script.src = JSZIP_SCRIPT_URL;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("Failed to load JSZip vendor script"));
      document.head.appendChild(script);
    });
    if (globalThis.JSZip) return globalThis.JSZip;
  }

  // Node.js fallback for automated unit tests
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  return require("../../vendor/word/jszip.min.js");
}

/**
 * Decode standard XML named and numeric character entities.
 * @param {string} str
 * @returns {string}
 */
export function decodeXmlEntities(str) {
  if (!str) return "";
  return str.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_, entity) => {
    if (entity === "amp") return "&";
    if (entity === "lt") return "<";
    if (entity === "gt") return ">";
    if (entity === "quot") return '"';
    if (entity === "apos") return "'";
    if (entity.startsWith("#x")) {
      const cp = parseInt(entity.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    }
    if (entity.startsWith("#")) {
      const cp = parseInt(entity.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
    }
    return "";
  });
}

/**
 * Parse WordprocessingML (`word/document.xml`) into paragraph-separated lines.
 * Strips `<w:del>`, `<w:delText>`, and `<w:instrText>` field codes, preserves
 * `<w:tab/>` and `<w:br/>` / `<w:cr/>`, and separates distinct `<w:p>` elements
 * with empty-string paragraph breaks.
 * @param {string} xmlString
 * @returns {string[]}
 */
export function parseDocxXmlParagraphs(xmlString) {
  if (!xmlString) return [];

  // Remove tracked deletions and field instruction codes before extracting runs
  const sanitizedXml = xmlString
    .replace(/<w:del\b[\s\S]*?<\/w:del>/gi, "")
    .replace(/<w:delText\b[\s\S]*?<\/w:delText>/gi, "")
    .replace(/<w:instrText\b[\s\S]*?<\/w:instrText>/gi, "");

  const paragraphBlocks = sanitizedXml.match(/<w:p(?:\s[^>]*)?>[\s\S]*?<\/w:p>|<w:p\s*\/>/gi) || [];
  const outLines = [];

  for (const pXml of paragraphBlocks) {
    // Tokenize inline text runs, tabs, and soft line breaks in document order
    const tokens =
      pXml.match(
        /<w:t(?:\s[^>]*)?>[\s\S]*?<\/w:t>|<w:tab(?:\s[^>]*)?\/>|<w:(?:br|cr)(?:\s[^>]*)?\/>/gi
      ) || [];

    if (tokens.length === 0) continue;

    let currentLine = "";
    const pushLine = (lineStr) => {
      const cleaned = normalizeGeezText(lineStr);
      if (cleaned) {
        if (outLines.length > 0 && outLines[outLines.length - 1] !== "") {
          outLines.push("");
        }
        outLines.push(cleaned);
      }
    };

    let paragraphLines = [];
    for (const tok of tokens) {
      if (/^<w:tab/i.test(tok)) {
        currentLine += " ";
      } else if (/^<w:(?:br|cr)/i.test(tok)) {
        const cleaned = normalizeGeezText(currentLine);
        if (cleaned) paragraphLines.push(cleaned);
        currentLine = "";
      } else {
        const inner = tok.replace(/^<w:t(?:\s[^>]*)?>/i, "").replace(/<\/w:t>$/i, "");
        currentLine += decodeXmlEntities(inner);
      }
    }

    const tail = normalizeGeezText(currentLine);
    if (tail) paragraphLines.push(tail);

    if (paragraphLines.length > 0) {
      if (outLines.length > 0 && outLines[outLines.length - 1] !== "") {
        outLines.push("");
      }
      for (const l of paragraphLines) {
        if (l) outLines.push(l);
      }
    } else {
      pushLine("");
    }
  }

  return outLines;
}

/**
 * Extract text lines from a .docx File, Blob, ArrayBuffer, or Uint8Array.
 * @param {File | Blob | ArrayBuffer | Uint8Array} fileOrBuffer
 * @param {{ onProgress?: (info: { currentPage: number, totalPages: number, pageNumber: number }) => void }} [options]
 */
export async function extractDocxPages(fileOrBuffer, options = {}) {
  const JSZip = await loadJSZip();
  const data =
    fileOrBuffer instanceof Uint8Array
      ? fileOrBuffer
      : fileOrBuffer instanceof ArrayBuffer
        ? new Uint8Array(fileOrBuffer)
        : new Uint8Array(await fileOrBuffer.arrayBuffer());

  let zip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch (err) {
    throw new Error(`Invalid or corrupted .docx archive: ${err?.message || err}`);
  }

  // Find word/document.xml (case-insensitive safety)
  const docEntryName = Object.keys(zip.files).find(
    (name) => name.toLowerCase() === "word/document.xml"
  );
  if (!docEntryName) {
    throw new Error("Could not find word/document.xml inside this .docx file.");
  }

  const documentXml = await zip.files[docEntryName].async("string");
  const lines = parseDocxXmlParagraphs(documentXml);

  if (typeof options.onProgress === "function") {
    options.onProgress({ currentPage: 1, totalPages: 1, pageNumber: 1 });
  }

  const joined = lines.filter(Boolean).join("\n");
  const totalEthiopicLetters = computeEthiopicMetrics(joined).ethiopicLetters;

  return {
    pagesLines: [lines],
    totalPdfPages: 1,
    processedPages: 1,
    totalEthiopicLetters,
    totalChars: joined.length,
    scannedOrLegacyWarning: totalEthiopicLetters < 20,
    format: "docx",
  };
}
