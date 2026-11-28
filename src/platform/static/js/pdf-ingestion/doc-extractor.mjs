/**
 * Client-Side Legacy Word (.doc) Text Extractor
 * Supports:
 *   1. True Word 97-2003 OLE2 Binary (.doc) via vendored CFB + MS-DOC Piece Table (PlcPcd)
 *      decoding both 16-bit UTF-16LE (Ge'ez) and 8-bit CP1252 text pieces
 *   2. RTF documents saved with .doc extension (including \uN Ge'ez escapes)
 *   3. Misnamed OOXML (.docx) ZIP files saved with .doc extension
 *   4. HTML/XML Word exports saved with .doc extension
 */

import { computeEthiopicMetrics, normalizeGeezText } from "./cleaner.mjs";
import { decodeXmlEntities, extractDocxPages } from "./docx-extractor.mjs";

const CFB_SCRIPT_URL = "/static/vendor/word/cfb.min.js";
const SKIP_RTF_GROUPS = new Set([
  "fonttbl",
  "colortbl",
  "stylesheet",
  "info",
  "pict",
  "object",
  "header",
  "footer",
  "headerl",
  "headerr",
  "headerf",
  "footerl",
  "footerr",
  "footerf",
  "footnote",
  "listtable",
  "listoverridetable",
  "xmlnstbl",
  "rsidtbl",
  "themedata",
  "colorschememapping",
  "latentstyles",
  "datastore",
]);

/**
 * Load SheetJS CFB in browser (<script> UMD) or Node test environments cleanly.
 * @returns {Promise<any>}
 */
export async function loadCFB() {
  if (globalThis.CFB) return globalThis.CFB;

  if (typeof document !== "undefined") {
    await new Promise((resolve, reject) => {
      const existing = document.querySelector(`script[src="${CFB_SCRIPT_URL}"]`);
      if (existing) {
        if (globalThis.CFB) return resolve();
        existing.addEventListener("load", () => resolve(), { once: true });
        existing.addEventListener("error", () => reject(new Error("Failed to load CFB")), {
          once: true,
        });
        return;
      }
      const script = document.createElement("script");
      script.src = CFB_SCRIPT_URL;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("Failed to load CFB vendor script"));
      document.head.appendChild(script);
    });
    if (globalThis.CFB) return globalThis.CFB;
  }

  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  return require("../../vendor/word/cfb.min.js");
}

/**
 * Find an OLE2 stream entry case-insensitively inside a parsed CFB container.
 * @param {any} cfb
 * @param {string} targetName
 * @returns {Uint8Array | null}
 */
function findCfbStream(cfb, targetName) {
  const lower = targetName.toLowerCase();
  const entries = cfb?.FileIndex || [];
  for (const entry of entries) {
    if (entry && typeof entry.name === "string" && entry.name.toLowerCase() === lower && entry.content) {
      return entry.content instanceof Uint8Array
        ? entry.content
        : new Uint8Array(entry.content);
    }
  }
  return null;
}

/**
 * Strip MS-DOC inline field codes (\x13 instr \x14 display \x15) preserving
 * visible display text while discarding TOC/PAGE/HYPERLINK instructions.
 * @param {string} raw
 * @returns {string}
 */
function cleanWordControlChars(raw) {
  let out = "";
  let inFieldInstr = false;
  let depth = 0;

  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x13) {
      depth += 1;
      inFieldInstr = true;
      continue;
    }
    if (code === 0x14) {
      inFieldInstr = false;
      continue;
    }
    if (code === 0x15) {
      if (depth > 0) depth -= 1;
      if (depth === 0) inFieldInstr = false;
      continue;
    }
    if (inFieldInstr) continue;

    if (code === 0x0d || code === 0x0b || code === 0x0c || code === 0x07) {
      out += "\n";
    } else if (code === 0x09) {
      out += " ";
    } else if (code < 0x20 && code !== 0x0a) {
      continue;
    } else {
      out += raw[i];
    }
  }

  return out;
}

/**
 * Split extracted raw text blocks into paragraph-separated lines.
 * @param {string} rawText
 * @returns {string[]}
 */
function textToParagraphLines(rawText) {
  const lines = [];
  for (const rawPara of rawText.split(/\n+/)) {
    const cleaned = normalizeGeezText(rawPara);
    if (!cleaned) continue;
    if (lines.length > 0) lines.push("");
    lines.push(cleaned);
  }
  return lines;
}

/**
 * Decode an MS Word 97-2003 OLE2 binary .doc buffer via CFB + PlcPcd piece table.
 * @param {Uint8Array} bytes
 * @returns {Promise<string>}
 */
export async function decodeWordBinaryDoc(bytes) {
  const CFB = await loadCFB();
  const cfb = CFB.read(bytes, { type: "array" });

  const wordDoc = findCfbStream(cfb, "WordDocument");
  if (!wordDoc || wordDoc.length < 64) {
    throw new Error("Missing or invalid WordDocument stream in .doc file.");
  }

  const view = new DataView(wordDoc.buffer, wordDoc.byteOffset, wordDoc.byteLength);
  const wIdent = view.getUint16(0x00, true);
  if (wIdent !== 0xa5ec && wIdent !== 0xa5dc) {
    throw new Error("Unrecognized Word binary signature inside .doc stream.");
  }

  const nFib = view.getUint16(0x02, true);
  const flags = view.getUint16(0x0a, true);

  if ((flags & 0x0100) !== 0) {
    throw new Error("This .doc file is password-protected or encrypted and cannot be read.");
  }

  // Legacy Word 6.0 / 95 (nFib < 0x00C1) fallback using fcMin..fcMac
  if (nFib < 0x00c1 || wordDoc.length < 0x01aa) {
    const fcMin = view.getUint32(0x18, true);
    const fcMac = Math.min(wordDoc.length, view.getUint32(0x1c, true));
    const decoder = new TextDecoder("windows-1252");
    return cleanWordControlChars(decoder.decode(wordDoc.subarray(fcMin, fcMac)));
  }

  const tableName = (flags & 0x0200) !== 0 ? "1Table" : "0Table";
  const tableStream = findCfbStream(cfb, tableName);
  if (!tableStream) {
    throw new Error(`Missing ${tableName} stream in .doc file.`);
  }

  const ccpText = view.getInt32(0x004c, true);
  const fcClx = view.getUint32(0x01a2, true);
  const lcbClx = view.getUint32(0x01a6, true);

  if (fcClx + lcbClx > tableStream.length || lcbClx === 0) {
    throw new Error("Invalid piece table offsets (fcClx/lcbClx) in .doc file.");
  }

  const clx = tableStream.subarray(fcClx, fcClx + lcbClx);
  const clxView = new DataView(clx.buffer, clx.byteOffset, clx.byteLength);
  let pos = 0;

  // Skip optional Prc (0x01) structures until Pcdt (0x02)
  while (pos < clx.length && clx[pos] === 0x01) {
    if (pos + 3 > clx.length) break;
    const cbGrpprl = clxView.getUint16(pos + 1, true);
    pos += 3 + cbGrpprl;
  }

  if (pos >= clx.length || clx[pos] !== 0x02) {
    throw new Error("Could not locate Pcdt piece table in .doc Clx stream.");
  }

  const pcdtLen = clxView.getUint32(pos + 1, true);
  const plcPcdOffset = pos + 5;
  const pieceCount = Math.floor((pcdtLen - 4) / 12);

  if (pieceCount <= 0 || plcPcdOffset + pcdtLen > clx.length) {
    return "";
  }

  const utf16Decoder = new TextDecoder("utf-16le");
  let ansiDecoder;
  try {
    ansiDecoder = new TextDecoder("windows-1252");
  } catch {
    ansiDecoder = new TextDecoder("latin1");
  }

  const textParts = [];
  const cpLimit = ccpText > 0 ? ccpText : Infinity;

  for (let i = 0; i < pieceCount; i += 1) {
    const cpStart = clxView.getUint32(plcPcdOffset + i * 4, true);
    const cpEndRaw = clxView.getUint32(plcPcdOffset + (i + 1) * 4, true);
    if (cpStart >= cpLimit) break;

    const cpEnd = Math.min(cpEndRaw, cpLimit);
    const charCount = cpEnd - cpStart;
    if (charCount <= 0) continue;

    const pcdOffset = plcPcdOffset + (pieceCount + 1) * 4 + i * 8;
    const fcCompressed = clxView.getUint32(pcdOffset + 2, true);
    const isCompressed = (fcCompressed & 0x40000000) !== 0;

    if (isCompressed) {
      const byteOffset = (fcCompressed & ~0x40000000) >>> 1;
      const byteEnd = Math.min(wordDoc.length, byteOffset + charCount);
      if (byteOffset < wordDoc.length) {
        textParts.push(ansiDecoder.decode(wordDoc.subarray(byteOffset, byteEnd)));
      }
    } else {
      const byteOffset = fcCompressed;
      const byteEnd = Math.min(wordDoc.length, byteOffset + charCount * 2);
      if (byteOffset < wordDoc.length) {
        textParts.push(utf16Decoder.decode(wordDoc.subarray(byteOffset, byteEnd)));
      }
    }
  }

  return cleanWordControlChars(textParts.join(""));
}

/**
 * Decode RTF documents (commonly saved with .doc extension) including \uN Ge'ez escapes.
 * @param {string} rtf
 * @returns {string}
 */
export function decodeRtfText(rtf) {
  if (!rtf) return "";

  const stack = [];
  let skipDepth = null;
  let ucCount = 1;
  let skipChars = 0;
  let ignorable = false;
  let out = "";

  for (let i = 0; i < rtf.length; i += 1) {
    const ch = rtf[i];

    if (ch === "{") {
      stack.push({ ucCount, ignorable });
      ignorable = false;
      continue;
    }
    if (ch === "}") {
      const prev = stack.pop();
      if (skipDepth !== null && stack.length < skipDepth) {
        skipDepth = null;
      }
      if (prev) {
        ucCount = prev.ucCount;
        ignorable = prev.ignorable;
      }
      skipChars = 0;
      continue;
    }

    if (skipDepth !== null) continue;

    if (ch === "\r" || ch === "\n") continue;

    if (ch === "\\") {
      const next = rtf[i + 1];
      if (!next) break;

      if (next === "*" && skipDepth === null) {
        ignorable = true;
        i += 1;
        continue;
      }
      if (next === "\\" || next === "{" || next === "}") {
        if (skipChars > 0) skipChars -= 1;
        else out += next;
        i += 1;
        continue;
      }
      if (next === "'") {
        const hex = rtf.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          if (skipChars > 0) skipChars -= 1;
          else out += String.fromCharCode(parseInt(hex, 16));
          i += 3;
          continue;
        }
      }
      if (next === "~") {
        out += " ";
        i += 1;
        continue;
      }
      if (next === "-" || next === "_") {
        if (next === "_") out += "-";
        i += 1;
        continue;
      }

      // Read control word + optional numeric parameter
      const match = rtf.slice(i + 1).match(/^([a-zA-Z]+)(-?\d+)? ?/);
      if (match) {
        const word = match[1];
        const param = match[2] !== undefined ? parseInt(match[2], 10) : null;
        i += match[0].length;

        if (SKIP_RTF_GROUPS.has(word) || ignorable) {
          skipDepth = stack.length;
          ignorable = false;
          continue;
        }
        ignorable = false;

        if (word === "uc" && param !== null) {
          ucCount = Math.max(0, param);
        } else if (word === "u" && param !== null) {
          const codePoint = param < 0 ? param + 65536 : param;
          out += String.fromCodePoint(codePoint);
          skipChars = ucCount;
        } else if (word === "par" || word === "line" || word === "row") {
          out += "\n";
        } else if (word === "tab" || word === "cell") {
          out += " ";
        }
        continue;
      }
    }

    if (skipChars > 0) {
      skipChars -= 1;
      continue;
    }

    out += ch;
  }

  return out;
}

/**
 * Strip HTML markup for HTML-encoded Word .doc exports.
 * @param {string} htmlStr
 * @returns {string}
 */
function decodeHtmlDocText(htmlStr) {
  return decodeXmlEntities(
    htmlStr
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<\/(?:p|div|li|tr|h[1-6]|br)\s*>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
  );
}

/**
 * Extract paragraph lines from a legacy .doc (or misnamed OOXML/RTF/HTML) file.
 * @param {File | Blob | ArrayBuffer | Uint8Array} fileOrBuffer
 * @param {{ onProgress?: (info: { currentPage: number, totalPages: number, pageNumber: number }) => void }} [options]
 */
export async function extractDocPages(fileOrBuffer, options = {}) {
  const bytes =
    fileOrBuffer instanceof Uint8Array
      ? fileOrBuffer
      : fileOrBuffer instanceof ArrayBuffer
        ? new Uint8Array(fileOrBuffer)
        : new Uint8Array(await fileOrBuffer.arrayBuffer());

  if (bytes.length < 8) {
    throw new Error("The selected .doc file is empty or too short.");
  }

  // 1. Sniff PK\x03\x04 ZIP header (OOXML .docx misnamed as .doc)
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    const res = await extractDocxPages(bytes, options);
    return { ...res, format: "doc-ooxml" };
  }

  const headText = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, Math.min(256, bytes.length)))
    .trimStart();

  let rawText = "";
  let format = "doc";

  // 2. Sniff OLE2 Compound File binary (.doc)
  const isOle2 =
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1;

  if (isOle2) {
    rawText = await decodeWordBinaryDoc(bytes);
    format = "doc-binary";
  } else if (/^\{\\rtf/i.test(headText)) {
    rawText = decodeRtfText(new TextDecoder("latin1").decode(bytes));
    format = "doc-rtf";
  } else if (/^(?:<!doctype|<html|<xml|mime-version:)/i.test(headText)) {
    rawText = decodeHtmlDocText(new TextDecoder("utf-8", { fatal: false }).decode(bytes));
    format = "doc-html";
  } else {
    throw new Error(
      "Unsupported .doc format. Expected Microsoft Word 97-2003 binary, RTF, or OOXML file."
    );
  }

  const lines = textToParagraphLines(rawText);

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
    format,
  };
}
