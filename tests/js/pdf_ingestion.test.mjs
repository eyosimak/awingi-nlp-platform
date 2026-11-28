import assert from "node:assert/strict";
import test from "node:test";

import {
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
import { buildIngestionBatch } from "../../src/platform/static/js/pdf-ingestion/index.mjs";
import { segmentParagraphs } from "../../src/platform/static/js/pdf-ingestion/segmenter.mjs";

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
