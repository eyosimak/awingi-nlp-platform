/**
 * Sentence Deduplicator (In-PDF & Database Pre-Check)
 * Identifies exact normalized duplicates within an extracted PDF and checks
 * existing PostgreSQL/SQLite entries via POST /api/ingest/check-duplicates.
 */

/**
 * Compute canonical deduplication key matching Python Deduplicator.compute_hash().
 * @param {string} text
 * @returns {string}
 */
export function normalizeDedupKey(text) {
  return (text || "").trim().toLowerCase();
}

/**
 * Deduplicate sentence candidates within a single PDF upload.
 * Marks duplicates cleanly so reviewers/dry-run preview can inspect totals.
 * @param {Array<{ rawText: string, normalizedText: string, wordCount: number, charCount: number }>} sentences
 * @returns {{
 *   candidates: Array<{
 *     id: string,
 *     rawText: string,
 *     normalizedText: string,
 *     wordCount: number,
 *     charCount: number,
 *     isDuplicate: boolean,
 *     duplicateOfId: string | null,
 *     duplicateSource: string | null
 *   }>,
 *   inPdfDuplicatesSkipped: number
 * }}
 */
export function deduplicateInMemory(sentences) {
  const seen = new Map();
  const candidates = [];
  let inPdfDuplicatesSkipped = 0;

  for (let i = 0; i < (sentences || []).length; i += 1) {
    const item = sentences[i];
    const key = normalizeDedupKey(item.normalizedText);
    const id =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `pdf-sent-${i + 1}`;

    if (seen.has(key)) {
      inPdfDuplicatesSkipped += 1;
      candidates.push({
        ...item,
        id,
        isDuplicate: true,
        duplicateOfId: seen.get(key),
        duplicateSource: "in_pdf",
      });
    } else {
      seen.set(key, id);
      candidates.push({
        ...item,
        id,
        isDuplicate: false,
        duplicateOfId: null,
        duplicateSource: null,
      });
    }
  }

  return { candidates, inPdfDuplicatesSkipped };
}

/**
 * Query the backend duplicate pre-check endpoint in chunks to mark sentences
 * that already exist in PostgreSQL.
 * @param {Array<any>} candidates
 * @param {(texts: string[]) => Promise<string[]>} fetchExistingFn
 * @param {number} [chunkSize=400]
 * @returns {Promise<{ candidates: Array<any>, dbDuplicatesSkipped: number }>}
 */
export async function markDatabaseDuplicates(candidates, fetchExistingFn, chunkSize = 400) {
  const uniqueTexts = [];
  const seenLookup = new Set();

  for (const c of candidates) {
    if (!c.isDuplicate && !seenLookup.has(c.normalizedText)) {
      seenLookup.add(c.normalizedText);
      uniqueTexts.push(c.normalizedText);
    }
  }

  const existingSet = new Set();
  for (let i = 0; i < uniqueTexts.length; i += chunkSize) {
    const slice = uniqueTexts.slice(i, i + chunkSize);
    const matches = await fetchExistingFn(slice);
    for (const m of matches || []) {
      existingSet.add(normalizeDedupKey(m));
    }
  }

  let dbDuplicatesSkipped = 0;
  const updated = candidates.map((c) => {
    if (!c.isDuplicate && existingSet.has(normalizeDedupKey(c.normalizedText))) {
      dbDuplicatesSkipped += 1;
      return {
        ...c,
        isDuplicate: true,
        duplicateOfId: "db-existing",
        duplicateSource: "database",
      };
    }
    return c;
  });

  return { candidates: updated, dbDuplicatesSkipped };
}
