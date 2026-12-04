import assert from "node:assert/strict";
import test from "node:test";

import {
  analyzeEthiopicLanguage,
  cleanGeezPunctuation,
  cleanPages,
  computeEthiopicMetrics,
  isEthiopicChar,
  isEthiopicLetter,
  normalizeGeezText,
} from "../../src/platform/static/js/pdf-ingestion/cleaner.mjs";
import {
  deduplicateInMemory,
  markDatabaseDuplicates,
} from "../../src/platform/static/js/pdf-ingestion/deduplicator.mjs";
import { reconstructPageLines } from "../../src/platform/static/js/pdf-ingestion/extractor.mjs";
import {
  buildIngestionBatch,
  decodeRtfText,
  extractDocPages,
  extractDocxPages,
  parseDocxXmlParagraphs,
  runDocumentPipeline,
  submitBatchInChunks,
} from "../../src/platform/static/js/pdf-ingestion/index.mjs";
import { loadCFB } from "../../src/platform/static/js/pdf-ingestion/doc-extractor.mjs";
import { loadJSZip } from "../../src/platform/static/js/pdf-ingestion/docx-extractor.mjs";
import { countWords, segmentParagraphs } from "../../src/platform/static/js/pdf-ingestion/segmenter.mjs";

test("detects Ge'ez & Awingi-specific fidels while excluding Ge'ez punctuation", () => {
  for (const ch of ["ጝ", "ቕ", "ኽ", "ፅ", "አ", "ዊ", "፠", "ⶀ"]) {
    assert.equal(isEthiopicChar(ch), true, `Expected ${ch} in Ethiopic blocks`);
  }
  for (const fidel of ["ጝ", "ቕ", "ኽ", "ፅ", "አ"]) {
    assert.equal(isEthiopicLetter(fidel), true, `Expected ${fidel} as Ethiopic letter`);
  }
  assert.equal(isEthiopicLetter("።"), false);
  assert.equal(isEthiopicLetter("1"), false);
});

test("reconstructPageLines orders out-of-order (x, y) PDF coordinates", () => {
  const items = [
    { str: "ቁትርስ።", transform: [12, 0, 0, 12, 160, 700], width: 40, height: 12 },
    { str: "ድንኽዋ", transform: [12, 0, 0, 12, 50, 680], width: 45, height: 12 },
    { str: "አዊ", transform: [12, 0, 0, 12, 50, 700], width: 25, height: 12 },
    { str: "አገውኺ", transform: [12, 0, 0, 12, 85, 700], width: 55, height: 12 },
    { str: "ክዳ", transform: [12, 0, 0, 12, 105, 680], width: 25, height: 12 },
    { str: "አገውኺ።", transform: [12, 0, 0, 12, 140, 680], width: 45, height: 12 },
  ];

  const lines = reconstructPageLines(items);
  assert.deepEqual(lines, ["አዊ አገውኺ ቁትርስ።", "ድንኽዋ ክዳ አገውኺ።"]);
});

test("reconstructPageLines reads two-column pages column by column", () => {
  const items = [
    // Title spanning both columns
    { str: "አዊ አገውኺ መጽሐፍ", transform: [14, 0, 0, 14, 150, 760], width: 260, height: 14 },
    // Two columns across 4 rows (gutter around x=275)
    { str: "ግራ አንድ", transform: [12, 0, 0, 12, 40, 720], width: 60, height: 12 },
    { str: "ቀኝ አንድ", transform: [12, 0, 0, 12, 320, 720], width: 60, height: 12 },
    { str: "ግራ ሁለት", transform: [12, 0, 0, 12, 40, 700], width: 60, height: 12 },
    { str: "ቀኝ ሁለት", transform: [12, 0, 0, 12, 320, 700], width: 60, height: 12 },
    { str: "ግራ ሶስት", transform: [12, 0, 0, 12, 40, 680], width: 60, height: 12 },
    { str: "ቀኝ ሶስት", transform: [12, 0, 0, 12, 320, 680], width: 60, height: 12 },
    { str: "ግራ አራት", transform: [12, 0, 0, 12, 40, 660], width: 60, height: 12 },
    { str: "ቀኝ አራት", transform: [12, 0, 0, 12, 320, 660], width: 60, height: 12 },
  ];

  const lines = reconstructPageLines(items);
  assert.deepEqual(lines, [
    "አዊ አገውኺ መጽሐፍ",
    "ግራ አንድ",
    "ግራ ሁለት",
    "ግራ ሶስት",
    "ግራ አራት",
    "ቀኝ አንድ",
    "ቀኝ ሁለት",
    "ቀኝ ሶስት",
    "ቀኝ አራት",
  ]);
});

test("cleanPages strips repeating headers/footers, page numbers, and English front-matter", () => {
  const pages = [
    [
      "Institute of Agaw Studies",
      "ISBN 978-99944-0-001-2",
      "Copyright 2024 Injibara University",
      "1",
    ],
    [
      "Institute of Agaw Studies",
      "አዊ አገውኺ ቁትርስ",
      "ብስታ አንትርስ።",
      "2",
    ],
    [
      "Institute of Agaw Studies",
      "ድንኽዋ ክዳ አገውኺ",
      "ጝና ቕርፅ ፅንስ።",
      "3",
    ],
  ];

  const result = cleanPages(pages, { minEthiopicRatio: 0.7 });
  assert.equal(result.strippedHeadersFootersCount, 3);
  assert.ok(result.filteredNonGeezCount >= 1);
  assert.deepEqual(result.paragraphs, [
    "አዊ አገውኺ ቁትርስ ብስታ አንትርስ።",
    "ድንኽዋ ክዳ አገውኺ ጝና ቕርፅ ፅንስ።",
  ]);
});

test("normalizeGeezText preserves NFKC and Awingi fidels cleanly", () => {
  const raw = "  “አዊ\u00A0ጝና\u200B  ቕርፅ   ‘ፅንስ’”  ";
  assert.equal(normalizeGeezText(raw), '"አዊ ጝና ቕርፅ \'ፅንስ\'"');
  const metrics = computeEthiopicMetrics("አዊ ቁትርስ።");
  assert.equal(metrics.ratio, 1);
});

test("segmentParagraphs splits on Ethiopic ። ፧ ? ! and drops <3 word fragments", () => {
  const paragraphs = [
    "አዊ አገውኺ ቁትርስ። ድንኽዋ ክዳ አገውኺ፧ አንባጘ ብስታ ጝና አንትርስ! አጭር። 1234",
    "This English note should be dropped completely!",
  ];

  const { sentences, filteredFragmentCount } = segmentParagraphs(paragraphs, {
    minWords: 3,
    minEthiopicRatio: 0.7,
  });

  assert.equal(sentences.length, 3);
  assert.deepEqual(
    sentences.map((s) => s.normalizedText),
    [
      "አዊ አገውኺ ቁትርስ።",
      "ድንኽዋ ክዳ አገውኺ፧",
      "አንባጘ ብስታ ጝና አንትርስ!",
    ]
  );
  assert.ok(filteredFragmentCount >= 2);
});

test("deduplicator flags in-PDF and DB duplicates and builds valid IngestionBatch", async () => {
  const segmented = [
    { rawText: "አዊ አገውኺ ቁትርስ።", normalizedText: "አዊ አገውኺ ቁትርስ።", wordCount: 3, charCount: 15 },
    { rawText: "አዊ አገውኺ ቁትርስ።", normalizedText: "አዊ አገውኺ ቁትርስ።", wordCount: 3, charCount: 15 },
    { rawText: "ድንኽዋ ክዳ አገውኺ።", normalizedText: "ድንኽዋ ክዳ አገውኺ።", wordCount: 3, charCount: 15 },
    { rawText: "ጝና ቕርፅ ፅንስ አንትርስ።", normalizedText: "ጝና ቕርፅ ፅንስ አንትርስ።", wordCount: 4, charCount: 20 },
  ];

  const inPdf = deduplicateInMemory(segmented);
  assert.equal(inPdf.inPdfDuplicatesSkipped, 1);

  const dbCheck = await markDatabaseDuplicates(inPdf.candidates, async () => [
    "ድንኽዋ ክዳ አገውኺ።",
  ]);
  assert.equal(dbCheck.dbDuplicatesSkipped, 1);

  const ready = dbCheck.candidates.filter((c) => !c.isDuplicate);
  assert.equal(ready.length, 2);
  assert.deepEqual(
    ready.map((c) => c.normalizedText),
    ["አዊ አገውኺ ቁትርስ።", "ጝና ቕርፅ ፅንስ አንትርስ።"]
  );

  const batch = buildIngestionBatch(dbCheck.candidates, {
    sourceFilename: "agaw_grade4.pdf",
    title: "Agaw Grade 4",
    docType: "textbook",
    domain: "education",
    orthographyStandard: "geez_official",
    totalCharacters: 500,
    totalRawLines: 20,
    batchId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  });

  assert.equal(batch.document.source_filename, "agaw_grade4.pdf");
  assert.equal(batch.batch_id, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
  assert.equal(batch.sentences[0].orthography_standard, "geez_official");
  assert.equal(batch.sentences[0].language, "awn");
});

test("reconstructPageLines inserts blank-line breaks on large vertical paragraph gaps", () => {
  const items = [
    { str: "አዊ አገውኺ ቁትርስ", transform: [12, 0, 0, 12, 50, 740], width: 120, height: 12 },
    { str: "ብስታ አንትርስ።", transform: [12, 0, 0, 12, 50, 722], width: 90, height: 12 }, // dy = 18
    { str: "ድንኽዋ ክዳ አገውኺ", transform: [12, 0, 0, 12, 50, 704], width: 110, height: 12 }, // dy = 18
    // Paragraph gap dy = 40 (> 1.55 * 18)
    { str: "ጝና ቕርፅ ፅንስ", transform: [12, 0, 0, 12, 50, 664], width: 100, height: 12 },
  ];

  const lines = reconstructPageLines(items);
  assert.deepEqual(lines, [
    "አዊ አገውኺ ቁትርስ",
    "ብስታ አንትርስ።",
    "ድንኽዋ ክዳ አገውኺ",
    "",
    "ጝና ቕርፅ ፅንስ",
  ]);
});

test("cleanGeezPunctuation removes textbook noise, list prefixes, and legacy colons", () => {
  assert.equal(
    cleanGeezPunctuation("490, ኬቴምዳ እምፕሉላ አቒ እላኪ።።"),
    "ኬቴምዳ እምፕሉላ አቒ እላኪ።"
  );
  assert.equal(
    cleanGeezPunctuation("1. \uF0D8 አዊ፡አገውኺ፡ቁትርስ፡፡"),
    "አዊ አገውኺ ቁትርስ።"
  );
  assert.equal(
    cleanGeezPunctuation("2) _____ ድንኽዋ (3) ክዳ አገውኺ....።"),
    "ድንኽዋ ክዳ አገውኺ።"
  );
  assert.equal(
    cleanGeezPunctuation("አንባጘ * ጝና | ብስታ::"),
    "አንባጘ ጝና ብስታ።"
  );
});

test("segmentParagraphs splits oversized clause chains and drops unpunctuated run-on dumps", () => {
  const longClauseChain =
    "አዊ አገውኺ ቁትርስ ጝና ቕርፅ ፅንስ ብስታ አንትርስ፤ " +
    "ድንኽዋ ክዳ አገውኺ ተገኜ እላፎ ቑሴይላኪ ላምባው ውፍቺ ፍቻላኪ።";

  const unpunctuatedDump = Array(70).fill("አዊ").join(" ");

  const { sentences, filteredOverlongCount } = segmentParagraphs(
    [longClauseChain, unpunctuatedDump],
    { minWords: 3, maxWords: 12 }
  );

  assert.equal(sentences.length, 2);
  assert.equal(sentences[0].normalizedText, "አዊ አገውኺ ቁትርስ ጝና ቕርፅ ፅንስ ብስታ አንትርስ");
  assert.equal(sentences[1].normalizedText, "ድንኽዋ ክዳ አገውኺ ተገኜ እላፎ ቑሴይላኪ ላምባው ውፍቺ ፍቻላኪ።");
  assert.equal(filteredOverlongCount, 1);
});

test("parseDocxXmlParagraphs extracts Ge'ez paragraphs and skips deleted/field noise", () => {
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
  <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
    <w:body>
      <w:p><w:r><w:t>Institute of Agaw Studies</w:t></w:r></w:p>
      <w:p>
        <w:r><w:instrText>TOC \\o "1-3"</w:instrText></w:r>
        <w:r><w:t>1. አዊ አገውኺ ቁትርስ።</w:t></w:r>
        <w:del><w:r><w:delText>DELETED</w:delText></w:r></w:del>
      </w:p>
      <w:tbl><w:tr><w:tc>
        <w:p><w:r><w:t>ድንኽዋ ክዳ አገውኺ።</w:t></w:r></w:p>
      </w:tc></w:tr></w:tbl>
    </w:body>
  </w:document>`;

  const lines = parseDocxXmlParagraphs(xml);
  assert.deepEqual(lines, [
    "Institute of Agaw Studies",
    "",
    "1. አዊ አገውኺ ቁትርስ።",
    "",
    "ድንኽዋ ክዳ አገውኺ።",
  ]);
});

test("runDocumentPipeline processes real .docx archive end-to-end", async () => {
  const JSZip = await loadJSZip();
  const zip = new JSZip();
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:r><w:t>Preface in English should be ignored.</w:t></w:r></w:p>
        <w:p><w:r><w:t>1. አዊ አገውኺ ቁትርስ። ጝና ቕርፅ ፅንስ አንትርስ።</w:t></w:r></w:p>
        <w:p><w:r><w:t>አዊ አገውኺ ቁትርስ።</w:t></w:r></w:p>
      </w:body>
    </w:document>`
  );
  zip.file("word/header1.xml", `<w:hdr><w:p><w:r><w:t>Header noise</w:t></w:r></w:p></w:hdr>`);

  const buf = await zip.generateAsync({ type: "uint8array" });
  const result = await runDocumentPipeline(buf, {
    filename: "agaw_grammar.docx",
    skipDbCheck: true,
  });

  assert.equal(result.summary.format, "docx");
  assert.equal(result.summary.inPdfDuplicatesSkipped, 1);
  assert.deepEqual(
    result.candidates.filter((c) => !c.isDuplicate).map((c) => c.normalizedText),
    ["አዊ አገውኺ ቁትርስ።", "ጝና ቕርፅ ፅንስ አንትርስ።"]
  );
});

test("decodeRtfText decodes signed Ge'ez \\uN escapes inside RTF .doc files", () => {
  // \u4608 = አ? wait: 4608 = 0x1200 (ሀ), 4768 = 0x12A0 (አ), 4893 = 0x131D (ጝ)
  const rtf =
    String.raw`{\rtf1\ansi{\fonttbl{\f0 Nyala;}}\uc1 ` +
    String.raw`\u4768?\u4810? \u4768?\u4872?\u4813?\u4794? \u4673?\u4725?\u4653?\u4661?\u4962?\par` +
    String.raw`}`;
  const decoded = decodeRtfText(rtf).trim();
  assert.equal(decoded, "አዊ አገውኺ ቁትርስ።");
});

test("extractDocPages decodes real OLE2 binary .doc with UTF-16LE Ge'ez + compressed ANSI pieces", async () => {
  const CFB = await loadCFB();

  // Build authentic WordDocument stream (FibBase + ccpText + fcClx/lcbClx + text area)
  const ansiText = "English Header\r";
  const geezText = "አዊ አገውኺ ቁትርስ። ጝና ቕርፅ ፅንስ።\r";
  const textAreaStart = 0x0400; // byte offset 1024 inside WordDocument

  const ansiBytes = Buffer.from(ansiText, "latin1");
  const geezBytes = Buffer.from(geezText, "utf16le");
  const geezOffset = textAreaStart + ansiBytes.length;

  const wordDoc = new Uint8Array(geezOffset + geezBytes.length);
  const wdView = new DataView(wordDoc.buffer);
  wdView.setUint16(0x00, 0xa5ec, true); // wIdent
  wdView.setUint16(0x02, 0x00c1, true); // nFib (Word 97+)
  wdView.setUint16(0x0a, 0x0200, true); // flags -> fWhichTblStm = 1Table
  wdView.setInt32(0x4c, ansiText.length + geezText.length, true); // ccpText

  // Build 1Table Clx: type 0x02 (Pcdt), 2 pieces => PlcPcd len = 4 + 2*12 = 28 bytes
  const tableStream = new Uint8Array(33);
  const tsView = new DataView(tableStream.buffer);
  tableStream[0] = 0x02; // Pcdt
  tsView.setUint32(1, 28, true);
  // aCP: [0, ansiLen, totalLen]
  tsView.setUint32(5, 0, true);
  tsView.setUint32(9, ansiText.length, true);
  tsView.setUint32(13, ansiText.length + geezText.length, true);
  // Pcd 0 (8 bytes at 17): compressed ANSI (fcRaw = (offset << 1) | 0x40000000)
  tsView.setUint32(17 + 2, (textAreaStart << 1) | 0x40000000, true);
  // Pcd 1 (8 bytes at 25): uncompressed UTF-16LE (fcRaw = geezOffset)
  tsView.setUint32(25 + 2, geezOffset, true);

  wdView.setUint32(0x01a2, 0, true); // fcClx = 0
  wdView.setUint32(0x01a6, tableStream.length, true); // lcbClx

  wordDoc.set(ansiBytes, textAreaStart);
  wordDoc.set(geezBytes, geezOffset);

  const cfb = CFB.utils.cfb_new();
  CFB.utils.cfb_add(cfb, "WordDocument", wordDoc);
  CFB.utils.cfb_add(cfb, "1Table", tableStream);
  const docBinary = CFB.write(cfb, { type: "array" });

  const result = await runDocumentPipeline(new Uint8Array(docBinary), {
    filename: "legacy_word.doc",
    skipDbCheck: true,
  });

  assert.equal(result.summary.format, "doc-binary");
  assert.deepEqual(
    result.candidates.filter((c) => !c.isDuplicate).map((c) => c.normalizedText),
    ["አዊ አገውኺ ቁትርስ።", "ጝና ቕርፅ ፅንስ።"]
  );
});

test("extractDocPages seamlessly handles .docx saved with a .doc filename", async () => {
  const JSZip = await loadJSZip();
  const zip = new JSZip();
  zip.file(
    "word/document.xml",
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>ድንኽዋ ክዳ አገውኺ።</w:t></w:r></w:p></w:body></w:document>`
  );
  const buf = await zip.generateAsync({ type: "uint8array" });
  const extracted = await extractDocPages(buf);
  assert.equal(extracted.format, "doc-ooxml");
  assert.deepEqual(extracted.pagesLines[0], ["ድንኽዋ ክዳ አገውኺ።"]);
});

test("cleanPages stitches unfinished sentences across page breaks and preserves narrow wrapped openings", () => {
  const pages = [
    ["አዊ አገውኺ", "ቁትርስ ብስታ"],
    ["ጝና ቕርፅ አንትርስ።", "ምዕራፍ አንድ", "ድንኽዋ ክዳ አገውኺ።"],
  ];

  const cleaned = cleanPages(pages, { minEthiopicRatio: 0.7 });
  assert.deepEqual(cleaned.paragraphs, [
    "አዊ አገውኺ ቁትርስ ብስታ ጝና ቕርፅ አንትርስ።",
    "ምዕራፍ አንድ",
    "ድንኽዋ ክዳ አገውኺ።",
  ]);
});

test("segmentParagraphs protects Ge'ez citations and ignores stray punctuation in countWords", () => {
  const { sentences } = segmentParagraphs(
    ["አዊ አገውኺ ተመ። 12 ጝና ቕርፅ - አንትርስ።"],
    { minWords: 3 }
  );
  assert.equal(sentences.length, 1);
  assert.equal(sentences[0].normalizedText, "አዊ አገውኺ ተመ። 12 ጝና ቕርፅ አንትርስ።");
  assert.equal(countWords("አዊ ጝና - / ቕርፅ።"), 3);
});

test("analyzeEthiopicLanguage non-destructively classifies clean, mixed, and suspect Amharic", () => {
  assert.equal(
    analyzeEthiopicLanguage("አዊ አገውኺ ቁትርስ ነው").classification,
    "awingi_clean" // Only 1 shared word, never over-flagged
  );
  const mixed = analyzeEthiopicLanguage("ጝና ቕርፅ ማለት ምሳሌ ነው ስለዚህ ይህንን እናያለን።");
  assert.equal(mixed.classification, "mixed_example");
  assert.equal(mixed.hasAwingiDistinctFidel, true);

  const suspect = analyzeEthiopicLanguage("ይህ ምሳሌ ስለዚህ ጥሩ ነው።");
  assert.equal(suspect.classification, "suspect_amharic");
  assert.ok(suspect.amharicMarkers.includes("ነው"));
  assert.ok(suspect.amharicMarkers.includes("ስለዚህ"));
});

test("submitBatchInChunks batches up to 400 unique sentences per request by default", async () => {
  const origFetch = globalThis.fetch;
  const chunkSizes = [];
  globalThis.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    chunkSizes.push(body.sentences.length);
    return {
      ok: true,
      json: async () => ({
        document_id: "doc-123",
        sentences_added: body.sentences.length,
        duplicates_skipped: 0,
      }),
    };
  };

  try {
    const candidates = Array.from({ length: 450 }, (_, i) => ({
      id: `id-${i}`,
      rawText: `አዊ አገውኺ ${i}።`,
      normalizedText: `አዊ አገውኺ ${i}።`,
      wordCount: 3,
      charCount: 12,
      isDuplicate: false,
    }));
    const res = await submitBatchInChunks(candidates, { sourceFilename: "big.pdf" });
    assert.deepEqual(chunkSizes, [400, 50]);
    assert.equal(res.sentencesAdded, 450);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("strips hierarchical section prefixes cleanly without orphan digits", () => {
  assert.equal(cleanGeezPunctuation("1.1.2 እንዲራይ ፃፉናው?"), "እንዲራይ ፃፉናው?");
  assert.equal(cleanGeezPunctuation("2.2.1. ይዎት ታሪኮ ፃፉጙ ትክም"), "ይዎት ታሪኮ ፃፉጙ ትክም");
});

test("cleanPages and segmentParagraphs suppress PDF dot-leader TOCs, DOC TOC blocks, and cover credits", async () => {
  const JSZip = await loadJSZip();
  const zip = new JSZip();
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
      <w:body>
        <w:p><w:r><w:t>እንጃቢሪ ዩንቨርሲቲ</w:t></w:r></w:p>
        <w:p><w:r><w:t>ኮርሱ ይዝኩት፡ 2CHr.</w:t></w:r></w:p>
        <w:p><w:r><w:t>ፍሽፂ ፍን</w:t></w:r></w:p>
        <w:p><w:r><w:t>ፋንቲቲ ላኹ 4</w:t></w:r></w:p>
        <w:p><w:r><w:t>1.1. ታሪክ ልቦሌዳው ዳሲሲ 7</w:t></w:r></w:p>
        <w:p><w:r><w:t>3 ስራስራው ልግሱ አችስታ ፁፍፅንታ 19</w:t></w:r></w:p>
        <w:p><w:r><w:t>ዋቢ መጽሕፍት 88</w:t></w:r></w:p>
        <w:p><w:r><w:t>1.1.2 ታሪክ ልቦሌድኩ አይኔትካ</w:t></w:r></w:p>
        <w:p><w:r><w:t>ፄጌሮ ኬሴትጝ (Imaging)</w:t></w:r></w:p>
        <w:p><w:r><w:t>አዊ አገውኺ ቁትርስ ብስታ አንትርስ።</w:t></w:r></w:p>
      </w:body>
    </w:document>`
  );

  const buf = await zip.generateAsync({ type: "uint8array" });
  const docResult = await runDocumentPipeline(buf, { filename: "module.docx", skipDbCheck: true });

  assert.deepEqual(
    docResult.candidates.map((c) => c.normalizedText),
    ["አዊ አገውኺ ቁትርስ ብስታ አንትርስ።"]
  );
  assert.ok(docResult.summary.filteredTextbookNoiseCount >= 6);

  // Also test multi-page PDF dot-leader TOC with wrapped lines
  const pdfPages = [
    [
      "ፌሽፂ",
      "ፊንቲቲ ሊኹ .................................................. 1",
      "ፋቴራ-ፁፌ (Creative",
      "writing) .................................................... 2",
      "1.2.1 ጋው ሌቦላዴ ፋቴራ ፁፌ (non-fiction) .......... 4",
    ],
    [
      "ድንኽዋ ክዳ አገውኺ ጝና ቕርፅ ፅንስ።",
    ],
  ];
  const cleanedPdf = cleanPages(pdfPages, { minEthiopicRatio: 0.7 });
  const segPdf = segmentParagraphs(cleanedPdf.paragraphs, { headingTexts: cleanedPdf.headingTexts });
  assert.deepEqual(
    segPdf.sentences.map((s) => s.normalizedText),
    ["ድንኽዋ ክዳ አገውኺ ጝና ቕርፅ ፅንስ።"]
  );
});

test("preserves wrapped parenthetical citations, quote attributions, and enforces strict terminal mode", () => {
  const pages = [
    [
      "ግትም ፅንታኻዲ ጁዋንኩ ጉዲይካ ዱጋና። ብርሃኑ",
      "(1999፣ 299) ፄጌሮ ካንታውስ \"አዊ አገውኺ ቁትርስ።\" ናማ ጌላፄ።",
    ],
  ];

  const cleaned = cleanPages(pages, { minEthiopicRatio: 0.7 });
  const defaultSeg = segmentParagraphs(cleaned.paragraphs, {
    minWords: 3,
    headingTexts: cleaned.headingTexts,
  });

  assert.deepEqual(
    defaultSeg.sentences.map((s) => s.normalizedText),
    [
      "ግትም ፅንታኻዲ ጁዋንኩ ጉዲይካ ዱጋና።",
      'ብርሃኑ (1999፣ 299) ፄጌሮ ካንታውስ "አዊ አገውኺ ቁትርስ።" ናማ ጌላፄ።',
    ]
  );

  // Strict terminal mode drops unpunctuated >=8 word fragments while smart mode preserves them
  const unpunctuatedLong = "አዊ አገውኺ ቁትርስ ብስታ አንትርስ ጝና ቕርፅ ፅንስ ድንኽዋ ክዳ";
  const smartRes = segmentParagraphs([unpunctuatedLong], {
    filterTextbookNoise: true,
    requireTerminalPunctuation: false,
  });
  const strictRes = segmentParagraphs([unpunctuatedLong], {
    filterTextbookNoise: true,
    requireTerminalPunctuation: true,
  });
  assert.equal(smartRes.sentences.length, 1);
  assert.equal(strictRes.sentences.length, 0);
  assert.equal(strictRes.filteredTextbookCount, 1);
});
