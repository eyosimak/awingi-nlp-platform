# Cherbewa article ingestion

The collector uses AMECO's WordPress REST API for the Cherbewa section. It exports one JSON ingestion batch per article, preserving the source URL, title, publication date, and categories in the batch filename/metadata manifest. Each extracted sentence is submitted as Awingi in Ge'ez orthography and the platform places accepted rows into its existing human review queue.

## Collect a small pilot

Run these commands from the repository root. Collection is local and does not write to the live website:

```bash
./venv/bin/python scripts/cherbewa_pipeline.py categories
./venv/bin/python scripts/cherbewa_pipeline.py collect --limit 20
```

The first command lists source categories, counts, and any descriptions; use `--category ID` or `--exclude-category ID` on `collect` to focus the pilot. Inspect `data/processed/cherbewa/manifest.csv` and several `cherbewa_<post-id>.json` files. The manifest records source URL, title, date, category, sentence count, and word count, including a reason for each skipped entry.

## Upload after reviewing the pilot

Run the preview to see the exact article list and corpus counts that will be sent:

```bash
./venv/bin/python scripts/cherbewa_pipeline.py preview --limit 20
```

If the preview looks right, send those batches to the review queue:

```bash
./venv/bin/python scripts/cherbewa_pipeline.py upload --limit 20
```

The uploader checks the collection against the existing platform corpus first, skips matches, then sends each article to `/api/ingest`. It can be rerun after an interruption: existing sentences are skipped on the next pass. The API's Awingi/Amharic detector can flag suspicious rows; new rows otherwise remain pending for reviewer approval. It does not auto-approve corpus sentences.

To enforce a live dashboard word ceiling, pass `--target-total-words 300000`. The uploader reads the current dashboard count, deduplicates against the platform, and selects only sentences that fit below that ceiling; it checks the dashboard again after the upload finishes.

## Collect and upload the full archive

After the pilot behaves as expected, collect into a separate folder so the pilot files and manifest stay intact. `79` is Cherbewa's Sports category; omit the exclusion flag if you want every category.

```bash
./venv/bin/python scripts/cherbewa_pipeline.py collect --all --exclude-category 79 --output-dir data/processed/cherbewa_full --quiet
./venv/bin/python scripts/cherbewa_pipeline.py preview --all --input-dir data/processed/cherbewa_full --summary-only
./venv/bin/python scripts/cherbewa_pipeline.py preview --limit 20 --offset 0 --input-dir data/processed/cherbewa_full
./venv/bin/python scripts/cherbewa_pipeline.py upload --limit 20 --offset 0 --input-dir data/processed/cherbewa_full
```

Upload the next 20 with `--offset 20`, then `--offset 40`, and continue in steps of 20. The offset is based on the collection manifest order; repeating an offset after an interruption is safe.

Use `--category CATEGORY_ID` or `--exclude-category CATEGORY_ID` on the `collect` action to scope source sections. The REST API reports its category IDs and article totals in the source site. The default pilot limit is 20 articles for both actions.

## Source and review notes

- The WordPress REST API is `https://ameco.et/cherbewa/index.php/wp-json/wp/v2/`.
- Image-only/download-only entries are not treated as article text; the manifest should be checked for skipped posts.
- Sentence splitting recognizes Ethiopic `።`, `፧`, legacy `፡፡`/`::`, and common Latin sentence stops. Reviewers should inspect the first pilot before using full-archive collection.
- Articles use the `general` semantic domain because the current platform domain control does not define separate social, economic, and political values. WordPress categories are recorded in the local manifest and the platform document title.
- Review, edit, flag, or reject imported sentences as usual. Export tokenizer/model data only from approved rows.
