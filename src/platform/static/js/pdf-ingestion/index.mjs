/**
 * Client-Side PDF Ingestion Pipeline Orchestrator
 * Coordinates extraction, Ge'ez filtering, segmentation, deduplication,
 * IngestionBatch JSON export, and chunked submission to POST /api/ingest.
 */

import { analyzeEthiopicLanguage, cleanPages } from "./cleaner.mjs";
import { deduplicateInMemory, markDatabaseDuplicates } from "./deduplicator.mjs";
import { extractDocPages } from "./doc-extractor.mjs";
import { extractDocxPages } from "./docx-extractor.mjs";
import { extractPdfPages } from "./extractor.mjs";
import { segmentParagraphs } from "./segmenter.mjs";

export {
  analyzeEthiopicLanguage,
  cleanGeezPunctuation,
  cleanPages,
  computeEthiopicMetrics,
  isHeadingCandidateLine,
  isTocLine,
  normalizeGeezText,
  stripTocAndFrontMatter,
} from "./cleaner.mjs";
export { deduplicateInMemory, markDatabaseDuplicates } from "./deduplicator.mjs";
export { decodeRtfText, decodeWordBinaryDoc, extractDocPages } from "./doc-extractor.mjs";
export { decodeXmlEntities, extractDocxPages, parseDocxXmlParagraphs } from "./docx-extractor.mjs";
export { extractPdfPages, reconstructPageLines } from "./extractor.mjs";
export { countWords, segmentParagraphs } from "./segmenter.mjs";

export const PIPELINE_VERSION = "pdf-client-0.2.0";

/**
 * Generate a UUID v4 identifier safely in browser or Node environments.
 * @returns {string}
 */
export function generateBatchId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Call backend /api/ingest/check-duplicates to identify sentences already stored.
 * @param {string[]} normalizedTexts
 * @returns {Promise<string[]>}
 */
export async function fetchExistingDuplicates(normalizedTexts) {
  if (!normalizedTexts || normalizedTexts.length === 0) return [];
  const resp = await fetch("/api/ingest/check-duplicates", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ normalized_texts: normalizedTexts }),
  });
  if (!resp.ok) {
    throw new Error(`Duplicate check failed (HTTP ${resp.status})`);
  }
  const data = await resp.json();
  return data.existing_texts || [];
}

/**
 * Determine document extension from a File object or optional filename hint.
 * @param {any} file
 * @param {string} [filenameHint]
 * @returns {"pdf" | "docx" | "doc"}
 */
export function detectDocumentFormat(file, filenameHint = "") {
  const name = (filenameHint || file?.name || "").toLowerCase();
  if (name.endsWith(".docx")) return "docx";
  if (name.endsWith(".doc")) return "doc";
  return "pdf";
}

/**
 * Execute the complete client-side document (.pdf, .docx, .doc) preprocessing pipeline for Dry-Run Preview.
 * @param {File | Blob | ArrayBuffer | Uint8Array} file
 * @param {{
 *   filename?: string,
 *   startPage?: number,
 *   endPage?: number,
 *   minEthiopicRatio?: number,
 *   minWords?: number,
 *   maxWords?: number,
 *   cleanPunctuation?: boolean,
 *   skipDbCheck?: boolean,
 *   onProgress?: (stage: { phase: string, message: string, percent: number }) => void
 * }} [options]
 */
export async function runDocumentPipeline(file, options = {}) {
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const minEthiopicRatio = options.minEthiopicRatio ?? 0.7;
  const minWords = options.minWords ?? 3;
  const maxWords = options.maxWords ?? 40;
  const cleanPunctuation = options.cleanPunctuation ?? true;
  const filterTextbookNoise = options.filterTextbookNoise ?? true;
  const requireTerminalPunctuation = options.requireTerminalPunctuation ?? false;
  const docFormat = detectDocumentFormat(file, options.filename);

  let extraction;
  if (docFormat === "docx") {
    onProgress({ phase: "extract", message: "Reading .docx Word XML locally...", percent: 25 });
    extraction = await extractDocxPages(file, {
      onProgress: () => onProgress({ phase: "extract", message: "Parsed .docx paragraphs & tables.", percent: 70 }),
    });
  } else if (docFormat === "doc") {
    onProgress({ phase: "extract", message: "Decoding .doc Word binary stream locally...", percent: 25 });
    extraction = await extractDocPages(file, {
      onProgress: () => onProgress({ phase: "extract", message: "Decoded .doc Word document.", percent: 70 }),
    });
  } else {
    onProgress({ phase: "extract", message: "Loading PDF document...", percent: 5 });
    extraction = await extractPdfPages(file, {
      startPage: options.startPage,
      endPage: options.endPage,
      signal: options.signal,
      onProgress: ({ currentPage, totalPages, pageNumber }) => {
        const pct = Math.min(70, Math.round(10 + (currentPage / Math.max(1, totalPages)) * 60));
        onProgress({
          phase: "extract",
          message: `Extracting page ${currentPage} of ${totalPages} (PDF p.${pageNumber})...`,
          percent: pct,
        });
      },
    });
  }

  onProgress({
    phase: "clean",
    message: "Stripping headers/footers, cleaning punctuation, and filtering Ge'ez content...",
    percent: 76,
  });

  const cleaned = cleanPages(extraction.pagesLines, {
    minEthiopicRatio,
    cleanPunctuation,
    filterTextbookNoise,
  });

  onProgress({
    phase: "segment",
    message: "Segmenting Ethiopic sentences (።, ፧, ?, !)...",
    percent: 84,
  });

  const segmented = segmentParagraphs(cleaned.paragraphs, {
    minWords,
    maxWords,
    minEthiopicRatio,
    cleanPunctuation,
    filterTextbookNoise,
    requireTerminalPunctuation,
    headingTexts: cleaned.headingTexts,
  });

  const inPdf = deduplicateInMemory(segmented.sentences);

  let finalCandidates = inPdf.candidates;
  let dbDuplicatesSkipped = 0;

  if (!options.skipDbCheck && finalCandidates.length > 0) {
    onProgress({
      phase: "dedup",
      message: "Checking PostgreSQL corpus for existing duplicates...",
      percent: 92,
    });
    const dbCheck = await markDatabaseDuplicates(finalCandidates, fetchExistingDuplicates);
    finalCandidates = dbCheck.candidates;
    dbDuplicatesSkipped = dbCheck.dbDuplicatesSkipped;
  }

  // Non-destructive Amharic / mixed-language classification on unique candidates
  let suspectAmharicCount = 0;
  let mixedLanguageCount = 0;
  finalCandidates = finalCandidates.map((c) => {
    const langInfo = analyzeEthiopicLanguage(c.normalizedText);
    if (!c.isDuplicate) {
      if (langInfo.classification === "suspect_amharic") suspectAmharicCount += 1;
      else if (langInfo.classification === "mixed_example") mixedLanguageCount += 1;
    }
    return {
      ...c,
      languageClassification: langInfo.classification,
      amharicMarkers: langInfo.amharicMarkers,
    };
  });

  const readyItems = finalCandidates.filter((c) => !c.isDuplicate);
  const readyCount = readyItems.length;
  const avgWords =
    readyCount > 0
      ? Number((readyItems.reduce((sum, r) => sum + r.wordCount, 0) / readyCount).toFixed(1))
      : 0;
  onProgress({ phase: "ready", message: "Dry-run preview ready.", percent: 100 });

  return {
    batchId: generateBatchId(),
    candidates: finalCandidates,
    summary: {
      format: extraction.format || docFormat,
      totalPdfPages: extraction.totalPdfPages,
      processedPages: extraction.processedPages,
      totalRawCharacters: cleaned.totalRawCharacters,
      totalRawLines: cleaned.totalRawLines,
      totalEthiopicLetters: extraction.totalEthiopicLetters,
      scannedOrLegacyWarning: extraction.scannedOrLegacyWarning,
      strippedHeadersFootersCount: cleaned.strippedHeadersFootersCount,
      filteredTextbookNoiseCount:
        (cleaned.filteredTextbookNoiseCount || 0) + (segmented.filteredTextbookCount || 0),
      filteredNonGeezCount:
        cleaned.filteredNonGeezCount +
        segmented.filteredFragmentCount +
        segmented.filteredOverlongCount,
      filteredOverlongCount: segmented.filteredOverlongCount,
      candidateSentencesCount: finalCandidates.length,
      inPdfDuplicatesSkipped: inPdf.inPdfDuplicatesSkipped,
      dbDuplicatesSkipped,
      totalDuplicatesSkipped: inPdf.inPdfDuplicatesSkipped + dbDuplicatesSkipped,
      suspectAmharicCount,
      mixedLanguageCount,
      readyToSubmitCount: readyCount,
      avgWordsPerSentence: avgWords,
    },
  };
}

/** Backwards-compatible alias for PDF callers. */
export const runPdfPipeline = runDocumentPipeline;

/**
 * Construct an IngestionBatch object strictly conforming to src.common.schemas.
 * @param {Array<any>} candidates
 * @param {{
 *   sourceFilename: string,
 *   title?: string,
 *   docType?: string,
 *   domain?: string,
 *   orthographyStandard?: string,
 *   totalCharacters?: number,
 *   totalRawLines?: number,
 *   batchId?: string
 * }} metadata
 */
export function buildIngestionBatch(candidates, metadata) {
  const orthography = metadata.orthographyStandard || "geez_official";
  const domain = metadata.domain || "general";
  const batchId = metadata.batchId || generateBatchId();

  return {
    document: {
      source_filename: (metadata.sourceFilename || "uploaded_document.pdf").trim(),
      doc_type: metadata.docType || "textbook",
      title: (metadata.title || metadata.sourceFilename || "Uploaded PDF").trim(),
      total_characters: metadata.totalCharacters ?? 0,
      total_raw_lines: metadata.totalRawLines ?? 0,
      extraction_status: "success",
    },
    sentences: candidates.map((c) => ({
      raw_text: c.rawText,
      normalized_text: c.normalizedText,
      language: "awn",
      char_count: c.charCount,
      word_count: c.wordCount,
      is_duplicate: Boolean(c.isDuplicate),
      duplicate_of_id: c.duplicateOfId || null,
      orthography_standard: orthography,
      domain,
    })),
    batch_id: batchId,
    pipeline_version: PIPELINE_VERSION,
  };
}

/**
 * Submit extracted sentences to POST /api/ingest in size-safe chunks under Vercel's 4.5 MB limit.
 * Shares a single batch_id across chunks so the backend attaches them to one Document record.
 * @param {Array<any>} candidates
 * @param {any} metadata
 * @param {{
 *   chunkSize?: number,
 *   onChunkProgress?: (info: { chunkIndex: number, totalChunks: number, sentencesAdded: number, duplicatesSkipped: number }) => void
 * }} [options]
 */
export async function submitBatchInChunks(candidates, metadata, options = {}) {
  const chunkSize = options.chunkSize ?? 400;
  const autoFlagAmharic = options.autoFlagAmharic ?? true;
  const onChunkProgress =
    typeof options.onChunkProgress === "function" ? options.onChunkProgress : () => {};

  const activeSentences = (candidates || []).filter((c) => !c.isDuplicate);
  if (activeSentences.length === 0) {
    throw new Error("No unique new sentences remain to submit.");
  }

  const batchId = metadata.batchId || generateBatchId();
  const totalChunks = Math.ceil(activeSentences.length / chunkSize);

  let documentId = null;
  let totalAdded = 0;
  let totalSkipped = 0;

  for (let i = 0; i < totalChunks; i += 1) {
    if (options.signal?.aborted) {
      throw new Error("Upload cancelled by user.");
    }
    const slice = activeSentences.slice(i * chunkSize, (i + 1) * chunkSize);
    const payload = buildIngestionBatch(slice, { ...metadata, batchId });

    const endpoint = `/api/ingest?auto_flag_amharic=${autoFlagAmharic ? "true" : "false"}`;
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: options.signal,
    });

    if (!resp.ok) {
      let detail = `HTTP ${resp.status}`;
      try {
        const errJson = await resp.json();
        if (errJson.detail) detail = errJson.detail;
      } catch {
        // ignore non-JSON error body
      }
      throw new Error(`Chunk ${i + 1}/${totalChunks} failed: ${detail}`);
    }

    const result = await resp.json();
    documentId = result.document_id || documentId;
    totalAdded += Number(result.sentences_added || 0);
    totalSkipped += Number(result.duplicates_skipped || 0);

    onChunkProgress({
      chunkIndex: i + 1,
      totalChunks,
      sentencesAdded: totalAdded,
      duplicatesSkipped: totalSkipped,
    });
  }

  return {
    documentId,
    batchId,
    sentencesAdded: totalAdded,
    duplicatesSkipped: totalSkipped,
  };
}
