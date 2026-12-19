#!/usr/bin/env python3
"""Collect Awi articles from the AMECO Cherbewa WordPress API.

Default operation exports one platform-compatible JSON batch per article. Nothing
is sent to the live platform unless the separate ``upload`` action is run.
"""

from __future__ import annotations

import argparse
import csv
from concurrent.futures import ThreadPoolExecutor, as_completed
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import socket
import sys
import time
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from uuid import uuid4

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from src.common.schemas import IngestionBatch
from src.platform.text_utils import clean_manual_geez_line, count_awingi_words


CHERBEWA_API = "https://ameco.et/cherbewa/index.php/wp-json/wp/v2"
DEFAULT_PLATFORM = "https://awingi-nlp-platform.vercel.app"
USER_AGENT = "AwingiNLPPlatformCorpusCollector/1.0"
PAGE_SIZE = 100
PIPELINE_VERSION = "cherbewa-1.0"
TERMINATORS = frozenset("።፧?!")
ASCII_TERMINATORS = frozenset(".!?")
CLOSING_MARKS = frozenset('"\'’”»)]}')


class ArticleTextParser(HTMLParser):
    """Extract readable article text while dropping scripts and media markup."""

    BLOCK_TAGS = frozenset({
        "address", "article", "blockquote", "br", "dd", "div", "dl", "dt",
        "figcaption", "h1", "h2", "h3", "h4", "h5", "h6", "li", "ol",
        "p", "pre", "section", "table", "td", "th", "tr", "ul",
    })
    SKIP_TAGS = frozenset({"script", "style", "noscript", "svg", "iframe"})

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.skip_stack: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if self.skip_stack:
            if tag in self.SKIP_TAGS:
                self.skip_stack.append(tag)
            return
        if tag in self.SKIP_TAGS:
            self.skip_stack.append(tag)
            return
        if tag in self.BLOCK_TAGS:
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if self.skip_stack:
            if tag == self.skip_stack[-1]:
                self.skip_stack.pop()
            return
        if tag in self.BLOCK_TAGS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if not self.skip_stack and data:
            self.parts.append(data)

    def get_text(self) -> str:
        lines = [re.sub(r"\s+", " ", part).strip() for part in "".join(self.parts).splitlines()]
        return "\n".join(line for line in lines if line)


def http_json(
    url: str,
    *,
    payload: dict[str, Any] | None = None,
    retries: int = 3,
    retry_dns_only: bool = False,
) -> tuple[Any, dict[str, str]]:
    """Fetch JSON with a descriptive user agent and modest retry handling."""
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    if body is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
    request = Request(url, data=body, headers=headers, method="POST" if body is not None else "GET")

    for attempt in range(retries + 1):
        try:
            with urlopen(request, timeout=45) as response:
                data = json.loads(response.read().decode("utf-8"))
                response_headers = {key.lower(): value for key, value in response.headers.items()}
                return data, response_headers
        except HTTPError as exc:
            if retry_dns_only or exc.code not in (429, 500, 502, 503, 504) or attempt >= retries:
                detail = exc.read(1000).decode("utf-8", "replace")
                raise RuntimeError(f"HTTP {exc.code} for {url}: {detail}") from exc
        except (URLError, TimeoutError) as exc:
            dns_error = isinstance(exc, URLError) and isinstance(exc.reason, socket.gaierror)
            if attempt >= retries or (retry_dns_only and not dns_error):
                raise RuntimeError(f"Could not reach {url}: {exc}") from exc
        time.sleep(min(2 ** attempt, 8))
    raise RuntimeError(f"Request failed after retries: {url}")


def category_catalog() -> dict[int, str]:
    query = urlencode({"per_page": PAGE_SIZE, "_fields": "id,name,slug,count"})
    rows, _ = http_json(f"{CHERBEWA_API}/categories?{query}")
    return {int(row["id"]): row["name"] for row in rows}


def list_categories(_args: argparse.Namespace) -> None:
    query = urlencode({"per_page": PAGE_SIZE, "_fields": "id,name,slug,count,description"})
    rows, _ = http_json(f"{CHERBEWA_API}/categories?{query}")
    print("ID\tARTICLES\tCATEGORY\tSLUG\tDESCRIPTION")
    for row in sorted(rows, key=lambda item: (-int(item.get("count", 0)), int(item["id"]))):
        description = html_to_text(row.get("description", "")).replace("\t", " ")
        print(f"{row['id']}\t{row.get('count', 0)}\t{row.get('name', '')}\t{row.get('slug', '')}\t{description}")


def fetch_posts(limit: int | None, include_categories: set[int], exclude_categories: set[int]):
    fields = "id,date,modified,link,title,content,categories,author,slug"
    total_pages: int | None = None
    selected = 0
    page = 1
    while total_pages is None or page <= total_pages:
        query = urlencode({
            "per_page": PAGE_SIZE,
            "page": page,
            "status": "publish",
            "_fields": fields,
        })
        posts, headers = http_json(f"{CHERBEWA_API}/posts?{query}")
        if total_pages is None:
            total_pages = int(headers.get("x-wp-totalpages", "1"))
            print(f"Cherbewa reports {headers.get('x-wp-total', '?')} published articles.")
        for post in posts:
            categories = {int(value) for value in post.get("categories", [])}
            if include_categories and not categories.intersection(include_categories):
                continue
            if categories.intersection(exclude_categories):
                continue
            yield post
            selected += 1
            if limit is not None and selected >= limit:
                return
        page += 1
        if page <= (total_pages or 0):
            time.sleep(0.25)


def html_to_text(markup: str) -> str:
    parser = ArticleTextParser()
    parser.feed(markup or "")
    parser.close()
    return parser.get_text()


def split_awngi_sentences(text: str) -> list[str]:
    """Split Cherbewa paragraphs on Ethiopic sentence stops and Latin stops."""
    result: list[str] = []
    for paragraph in text.splitlines():
        paragraph = paragraph.strip().replace("፡፡", "።").replace("::", "።")
        if not paragraph:
            continue
        current: list[str] = []
        index = 0
        while index < len(paragraph):
            char = paragraph[index]
            current.append(char)
            terminal = char in TERMINATORS
            if char in ASCII_TERMINATORS:
                next_char = paragraph[index + 1] if index + 1 < len(paragraph) else ""
                terminal = not next_char or next_char.isspace() or next_char in CLOSING_MARKS
            if terminal:
                while index + 1 < len(paragraph) and paragraph[index + 1] in CLOSING_MARKS:
                    index += 1
                    current.append(paragraph[index])
                candidate = clean_manual_geez_line("".join(current), "geez_official")
                if candidate and count_awingi_words(candidate) >= 2:
                    result.append(candidate)
                current = []
                while index + 1 < len(paragraph) and paragraph[index + 1].isspace():
                    index += 1
            index += 1
        remainder = clean_manual_geez_line("".join(current), "geez_official")
        if remainder and count_awingi_words(remainder) >= 2:
            result.append(remainder)
    return result


def article_batch(post: dict[str, Any], category_names: dict[int, str]):
    title = html_to_text(post.get("title", {}).get("rendered", "")).replace("\n", " ")
    body = html_to_text(post.get("content", {}).get("rendered", ""))
    if not body:
        return None, "empty article body"

    sentences = []
    local_seen: set[str] = set()
    for raw in split_awngi_sentences(body):
        normalized = clean_manual_geez_line(raw.replace("፡፡", "።").replace("::", "።"), "geez_official")
        key = normalized.casefold()
        if not normalized or key in local_seen:
            continue
        local_seen.add(key)
        sentences.append({
            "raw_text": raw,
            "normalized_text": normalized,
            "language": "awn",
            "char_count": len(normalized),
            "word_count": count_awingi_words(normalized),
            "is_duplicate": False,
            "orthography_standard": "geez_official",
            "domain": "general",
        })

    if not sentences:
        return None, "no sentence-like Awingi text extracted"

    published = post.get("date", "")
    date_label = published[:10] if published else "date-unknown"
    categories = [category_names.get(int(value), str(value)) for value in post.get("categories", [])]
    display_title = f"{title} [{date_label}]"
    if categories:
        display_title += f" — {' / '.join(categories)}"
    post_id = int(post["id"])
    batch = IngestionBatch.model_validate({
        "document": {
            "source_filename": post.get("link", f"Cherbewa article {post_id}"),
            "doc_type": "other",
            "title": display_title,
            "total_characters": len(body),
            "total_raw_lines": len(body.splitlines()),
            "extraction_status": "success",
        },
        "sentences": sentences,
        "batch_id": str(uuid4()),
        "pipeline_version": PIPELINE_VERSION,
    })
    manifest_row = {
        "post_id": post_id,
        "published_at": published,
        "title": title,
        "source_url": post.get("link", ""),
        "categories": " | ".join(categories),
        "extracted_characters": len(body),
        "sentence_count": len(sentences),
        "word_count": sum(sentence["word_count"] for sentence in sentences),
        "batch_file": f"cherbewa_{post_id}.json",
        "status": "pending review after upload",
    }
    return (batch, manifest_row), ""


def collect(args: argparse.Namespace) -> None:
    output_dir = Path(args.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    categories = category_catalog()
    manifest: list[dict[str, Any]] = []
    exported = 0
    for post in fetch_posts(args.limit, set(args.category or []), set(args.exclude_category or [])):
        result, reason = article_batch(post, categories)
        if result is None:
            if not args.quiet:
                print(f"Skipped {post.get('id')}: {reason}")
            title = html_to_text(post.get("title", {}).get("rendered", "")).replace("\n", " ")
            published = post.get("date", "")
            post_categories = [categories.get(int(value), str(value)) for value in post.get("categories", [])]
            manifest.append({
                "post_id": int(post["id"]),
                "published_at": published,
                "title": title,
                "source_url": post.get("link", ""),
                "categories": " | ".join(post_categories),
                "extracted_characters": 0,
                "sentence_count": 0,
                "word_count": 0,
                "batch_file": "",
                "status": f"skipped: {reason}",
            })
            continue
        batch, row = result
        path = output_dir / row["batch_file"]
        path.write_text(
            json.dumps(batch.model_dump(mode="json"), ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        manifest.append(row)
        exported += 1
        if not args.quiet:
            print(f"Saved {path.name}: {row['sentence_count']} sentences, {row['word_count']} words")

    manifest_path = output_dir / "manifest.csv"
    columns = [
        "post_id", "published_at", "title", "source_url", "categories",
        "extracted_characters", "sentence_count", "word_count", "batch_file", "status",
    ]
    with manifest_path.open("w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=columns)
        writer.writeheader()
        writer.writerows(manifest)
    skipped = len(manifest) - exported
    print(f"\nExported {exported} article batches; skipped {skipped}. Manifest: {manifest_path}")
    print("No articles were sent to the live platform. Use the upload action after reviewing the files.")


def remote_existing_texts(target: str, texts: list[str]) -> set[str]:
    found: set[str] = set()
    url = target.rstrip("/") + "/api/ingest/check-duplicates"
    for start in range(0, len(texts), 1000):
        data, _ = http_json(url, payload={"normalized_texts": texts[start:start + 1000]})
        found.update(data.get("existing_texts", []))
    return found


def dashboard_word_count(target: str) -> int:
    """Read the current total word count displayed on the live platform dashboard."""
    request = Request(
        target.rstrip("/") + "/",
        headers={"User-Agent": USER_AGENT, "Accept": "text/html"},
    )
    try:
        with urlopen(request, timeout=45) as response:
            html = response.read().decode("utf-8", "replace")
    except (HTTPError, URLError, TimeoutError) as exc:
        raise RuntimeError(f"Could not read the live dashboard word count: {exc}") from exc
    parser = ArticleTextParser()
    parser.feed(html)
    parser.close()
    visible = re.sub(r"\s+", " ", " ".join(parser.parts))
    match = re.search(r"Total\s+Word\s+Count\s+WORDS\s+([\d,]+)", visible, flags=re.IGNORECASE)
    if not match:
        raise RuntimeError("Could not find Total Word Count on the live dashboard; no upload was started")
    return int(match.group(1).replace(",", ""))


def post_ingestion_batch(target: str, batch: IngestionBatch, pause: float) -> dict[str, Any]:
    endpoint = target.rstrip("/") + "/api/ingest?auto_flag_amharic=true"
    result, _ = http_json(
        endpoint,
        payload=batch.model_dump(mode="json"),
        retries=2,
        retry_dns_only=True,
    )
    if result.get("status") != "success":
        raise RuntimeError(f"Platform did not confirm successful ingestion: {result}")
    if pause:
        time.sleep(pause)
    return result


def ready_batches(input_dir: Path) -> list[Path]:
    manifest_path = input_dir / "manifest.csv"
    if not manifest_path.is_file():
        raise RuntimeError(f"Collection manifest not found: {manifest_path}; collect articles first")
    with manifest_path.open("r", encoding="utf-8-sig", newline="") as stream:
        manifest_rows = list(csv.DictReader(stream))
    files = [
        input_dir / row["batch_file"]
        for row in manifest_rows
        if row.get("batch_file") and row.get("status") == "pending review after upload"
    ]
    missing = [str(path) for path in files if not path.is_file()]
    if missing:
        raise RuntimeError(f"Manifest references missing article batch: {missing[0]}")
    return files


def preview(args: argparse.Namespace) -> None:
    input_dir = Path(args.input_dir)
    files = ready_batches(input_dir)
    files = files[args.offset:]
    if args.limit is not None:
        files = files[:args.limit]
    if not files:
        raise RuntimeError(f"No uploadable article batches found in {input_dir}")

    sentence_count = word_count = 0
    unique_sentence_count = unique_word_count = 0
    seen_sentences: set[str] = set()
    category_counts: dict[str, int] = {}
    for path in files:
        batch = IngestionBatch.model_validate_json(path.read_text(encoding="utf-8"))
        sentence_count += len(batch.sentences)
        word_count += sum(sentence.word_count for sentence in batch.sentences)
        for sentence in batch.sentences:
            key = sentence.normalized_text.casefold()
            if key in seen_sentences:
                continue
            seen_sentences.add(key)
            unique_sentence_count += 1
            unique_word_count += sentence.word_count
    with (input_dir / "manifest.csv").open("r", encoding="utf-8-sig", newline="") as stream:
        manifest_rows = {row["batch_file"]: row for row in csv.DictReader(stream)}
    for path in files:
        row = manifest_rows[path.name]
        for category in filter(None, (part.strip() for part in row.get("categories", "").split("|"))):
            category_counts[category] = category_counts.get(category, 0) + 1

    print(f"Ready to upload: {len(files)} articles, {sentence_count} sentences, {word_count} words")
    print(
        f"After within-collection deduplication: {unique_sentence_count} sentences, "
        f"{unique_word_count} words ({sentence_count - unique_sentence_count} repeated sentences skipped)"
    )
    if category_counts:
        print("Categories:")
        for category, count in sorted(category_counts.items(), key=lambda item: (-item[1], item[0])):
            print(f"  {count:>3}  {category}")
    if not args.summary_only:
        print("\nArticles:")
        for path in files:
            row = manifest_rows[path.name]
            print(f"  {row['published_at'][:10]} | {row['sentence_count']} sentences | {row['title']} | {row['source_url']}")


def upload(args: argparse.Namespace) -> None:
    input_dir = Path(args.input_dir)
    files = ready_batches(input_dir)
    if not files:
        raise RuntimeError(f"No cherbewa_*.json article batches found in {input_dir}")

    target = args.target.rstrip("/")
    files = files[args.offset:]
    if args.limit is not None:
        files = files[:args.limit]
    if not files:
        raise RuntimeError(f"No article batches found at offset {args.offset} in {input_dir}")
    prepared = [
        (path, IngestionBatch.model_validate_json(path.read_text(encoding="utf-8")))
        for path in files
    ]
    starting_total = None
    if args.target_total_words is not None:
        starting_total = dashboard_word_count(target)
        if starting_total >= args.target_total_words:
            print(
                f"Current dashboard total is {starting_total:,}; target is "
                f"{args.target_total_words:,}. Nothing uploaded."
            )
            return

    unique_candidates: dict[str, str] = {}
    for _path, batch in prepared:
        for sentence in batch.sentences:
            unique_candidates.setdefault(sentence.normalized_text.casefold(), sentence.normalized_text)
    candidate_texts = list(unique_candidates.values())
    already_there = {text.casefold() for text in remote_existing_texts(target, candidate_texts)}
    print(f"Checked {len(candidate_texts)} candidate sentences against the platform.", flush=True)

    word_budget = None
    if args.target_total_words is not None:
        current_total = dashboard_word_count(target)
        word_budget = max(0, args.target_total_words - current_total)
        print(
            f"Live total is {current_total:,}; remaining room is {word_budget:,} words "
            f"up to {args.target_total_words:,}.",
            flush=True,
        )

    seen_text: set[str] = set()
    selected_by_path: dict[Path, list[Any]] = {}
    uploaded = skipped = skipped_by_cap = selected_words = 0
    for path, batch in prepared:
        unique_sentences = []
        for sentence in batch.sentences:
            text = sentence.normalized_text
            key = text.casefold()
            if key in already_there or key in seen_text:
                skipped += 1
                continue
            seen_text.add(key)
            if word_budget is not None:
                if sentence.word_count > word_budget:
                    skipped_by_cap += 1
                    continue
                word_budget -= sentence.word_count
                selected_words += sentence.word_count
            unique_sentences.append(sentence)
        if unique_sentences:
            selected_by_path[path] = unique_sentences

    if args.target_total_words is not None:
        projected_total = current_total + selected_words
        print(
            f"Selected {sum(map(len, selected_by_path.values()))} new sentences / "
            f"{selected_words:,} words; projected total {projected_total:,}. "
            f"{skipped_by_cap} sentences did not fit the remaining budget.",
            flush=True,
        )
    elif not selected_by_path:
        print("All candidate sentences already exist in the platform or this upload run.")
        return

    upload_jobs = []
    for path, batch in prepared:
        unique_sentences = selected_by_path.get(path, [])
        if not unique_sentences:
            continue

        batch.sentences = unique_sentences
        upload_jobs.append((path, batch))

    failures = []
    with ThreadPoolExecutor(max_workers=args.workers) as pool:
        futures = {
            pool.submit(post_ingestion_batch, target, batch, args.pause): path
            for path, batch in upload_jobs
        }
        for future in as_completed(futures):
            path = futures[future]
            try:
                result = future.result()
            except Exception as exc:
                failures.append((path.name, str(exc)))
                print(f"Failed {path.name}: {exc}", flush=True)
                continue
            uploaded += int(result.get("sentences_added", 0))
            skipped += int(result.get("duplicates_skipped", 0))
            print(
                f"Uploaded {path.name}: {result.get('sentences_added', 0)} pending sentences; "
                f"{result.get('flagged_amharic', 0)} auto-flagged for review",
                flush=True,
            )

    print(f"\nUpload finished: {uploaded} sentences added; {skipped} duplicates skipped.")
    print("New sentences remain pending review unless the platform auto-flags them.")
    if args.target_total_words is not None:
        final_total = dashboard_word_count(target)
        print(f"Final dashboard total: {final_total:,} words (target {args.target_total_words:,}).")
    if failures:
        raise RuntimeError(f"{len(failures)} article batches failed; rerun the same command to skip completed sentences and retry.")


def positive_limit(value: str) -> int:
    limit = int(value)
    if limit < 1:
        raise argparse.ArgumentTypeError("limit must be at least 1")
    return limit


def nonnegative_offset(value: str) -> int:
    offset = int(value)
    if offset < 0:
        raise argparse.ArgumentTypeError("offset must be zero or greater")
    return offset


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="action", required=True)

    category_parser = subparsers.add_parser("categories", help="List Cherbewa WordPress categories")
    category_parser.set_defaults(func=list_categories)

    preview_parser = subparsers.add_parser("preview", help="Summarize the latest collection before upload")
    preview_scope = preview_parser.add_mutually_exclusive_group()
    preview_scope.add_argument("--limit", type=positive_limit, default=20, help="Maximum article batches to preview (default: 20)")
    preview_scope.add_argument("--all", action="store_true", help="Preview every batch in the current manifest")
    preview_parser.add_argument("--offset", type=nonnegative_offset, default=0, help="Skip this many manifest batches before previewing")
    preview_parser.add_argument("--input-dir", default="data/processed/cherbewa", help="Folder containing collected article JSON")
    preview_parser.add_argument("--summary-only", action="store_true", help="Print totals and categories without every article")
    preview_parser.set_defaults(func=preview)

    collect_parser = subparsers.add_parser("collect", help="Export Cherbewa articles as reviewable JSON batches")
    collect_scope = collect_parser.add_mutually_exclusive_group()
    collect_scope.add_argument("--limit", type=positive_limit, default=20, help="Maximum articles to export (default: 20)")
    collect_scope.add_argument("--all", action="store_true", help="Export every published article from Cherbewa")
    collect_parser.add_argument("--output-dir", default="data/processed/cherbewa", help="Batch output folder")
    collect_parser.add_argument("--category", type=int, action="append", help="Include only posts in this WordPress category ID; repeatable")
    collect_parser.add_argument("--exclude-category", type=int, action="append", help="Exclude posts in this WordPress category ID; repeatable")
    collect_parser.add_argument("--quiet", action="store_true", help="Print only the final collection summary")
    collect_parser.set_defaults(func=collect)

    upload_parser = subparsers.add_parser("upload", help="Send exported batches to the Awingi platform for human review")
    upload_scope = upload_parser.add_mutually_exclusive_group()
    upload_scope.add_argument("--limit", type=positive_limit, default=20, help="Maximum article batches to upload (default: 20)")
    upload_scope.add_argument("--all", action="store_true", help="Upload all article batches in the input folder")
    upload_parser.add_argument("--offset", type=nonnegative_offset, default=0, help="Skip this many manifest batches before uploading")
    upload_parser.add_argument("--input-dir", default="data/processed/cherbewa", help="Folder containing collected article JSON")
    upload_parser.add_argument("--target", default=DEFAULT_PLATFORM, help="Platform base URL")
    upload_parser.add_argument("--target-total-words", type=positive_limit, help="Cap imports at this live dashboard word total")
    upload_parser.add_argument("--workers", type=positive_limit, default=4, help="Concurrent article uploads (default: 4)")
    upload_parser.add_argument("--pause", type=float, default=0.5, help="Seconds between successful uploads")
    upload_parser.set_defaults(func=upload)
    return parser


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    if getattr(args, "all", False):
        args.limit = None
    if hasattr(args, "pause") and args.pause < 0:
        parser.error("--pause must be zero or greater")
    try:
        args.func(args)
    except (RuntimeError, ValueError, OSError) as exc:
        parser.exit(1, f"Error: {exc}\n")


if __name__ == "__main__":
    main()
