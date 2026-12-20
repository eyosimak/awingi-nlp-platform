"""
Awingi NLP Platform — Dataset Export Engine
Generates reproducible, leak-free train/validation/test splits formatted as
JSONL, plain TXT (for SentencePiece), or CSV for tokenizer training and LLM fine-tuning.
"""

import csv
import io
import json
import random
from urllib.parse import urlsplit
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import HTMLResponse, StreamingResponse
from sqlalchemy import func, or_
from sqlalchemy.orm import Session, joinedload
from src.platform.database import get_db
from src.platform.models import Document, Sentence, User
from src.platform.templates import templates
from src.platform.text_utils import normalize_awingi_text
from src.platform.auth.dependencies import require_authorized_page

router = APIRouter(tags=["export"])
ALLOWED_FORMATS = {"jsonl", "txt", "csv"}
ALLOWED_SPLITS = {"all", "train", "val", "test"}
ALLOWED_SOURCE_MODES = {"all", "selected"}
ALLOWED_SPLIT_UNITS = {"sentence", "source"}
CHERBEWA_SOURCE_GROUP = "collection:ameco-cherbewa"


def _is_cherbewa_source(source_filename: str) -> bool:
    parsed = urlsplit((source_filename or "").strip())
    return (
        parsed.netloc.casefold() in {"ameco.et", "www.ameco.et"}
        and parsed.path.casefold().startswith("/cherbewa/")
    )


def _source_label(document: Document) -> str:
    title = (document.title or "").strip()
    source = (document.source_filename or "").strip()
    if source.startswith(("http://", "https://")):
        parsed = urlsplit(source)
        last_path_part = parsed.path.rstrip("/").split("/")[-1]
        hint = f"{parsed.netloc} / {last_path_part}" if last_path_part else parsed.netloc
    else:
        hint = source
    if title and hint and title.casefold() != hint.casefold():
        return f"{title} — {hint}"
    return title or hint or document.id


def _build_splits(
    sentences: list[Sentence],
    *,
    train_ratio: float,
    val_ratio: float,
    seed: int,
    split_unit: str,
) -> tuple[dict[str, list[Sentence]], int]:
    """Create deterministic partitions, keeping each source group in one split when requested."""
    rng = random.Random(seed)
    if split_unit == "sentence":
        indices = list(range(len(sentences)))
        rng.shuffle(indices)
        train_end = int(len(sentences) * train_ratio)
        val_end = train_end + int(len(sentences) * val_ratio)
        return {
            "train": [sentences[i] for i in indices[:train_end]],
            "val": [sentences[i] for i in indices[train_end:val_end]],
            "test": [sentences[i] for i in indices[val_end:]],
        }, len(sentences)

    groups: dict[str, list[Sentence]] = {}
    for sent in sentences:
        document = sent.document
        if document is None:
            group_key = f"sentence:{sent.id}"
        else:
            source = (document.source_filename or "").strip()
            if source.startswith(("http://", "https://")):
                parsed = urlsplit(source)
                host = (parsed.hostname or parsed.netloc).casefold()
                if host.startswith("www."):
                    host = host[4:]
                group_key = f"url:{host}{parsed.path.rstrip('/')}"
            elif source:
                group_key = f"file:{document.doc_type}:{source.casefold()}"
            else:
                group_key = f"document:{document.id}"
        groups.setdefault(group_key, []).append(sent)

    group_values = list(groups.values())
    rng.shuffle(group_values)
    group_values.sort(key=lambda rows: -sum(max(row.word_count, 0) for row in rows))

    ratios = {"train": train_ratio, "val": val_ratio, "test": max(0.0, 1.0 - train_ratio - val_ratio)}
    active_splits = [name for name, ratio in ratios.items() if ratio > 0]
    total_words = sum(max(sent.word_count, 0) for sent in sentences)
    targets = {name: total_words * ratio for name, ratio in ratios.items()}
    assigned_words = {name: 0 for name in ratios}
    splits = {name: [] for name in ratios}
    for rows in group_values:
        weight = sum(max(row.word_count, 0) for row in rows)
        deficits = {name: targets[name] - assigned_words[name] for name in active_splits}
        largest_deficit = max(deficits.values())
        choices = [name for name in active_splits if deficits[name] == largest_deficit]
        chosen = rng.choice(choices)
        splits[chosen].extend(rows)
        assigned_words[chosen] += weight
    return splits, len(groups)


@router.get("/export", response_class=HTMLResponse)
async def export_page(
    request: Request,
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["reviewer", "admin"])),
):
    """
    Renders export configuration interface showing corpus availability and split settings.
    """
    approved_count = db.query(Sentence).filter(
        Sentence.is_duplicate == False, Sentence.status == "approved"
    ).count()
    total_count = db.query(Sentence).filter(Sentence.is_duplicate == False).count()

    domains = [
        row[0]
        for row in db.query(Sentence.domain)
        .filter(Sentence.is_duplicate == False)
        .distinct()
        .all()
        if row[0]
    ]

    source_documents = (
        db.query(Document)
        .join(Sentence, Sentence.document_id == Document.id)
        .filter(Sentence.is_duplicate == False)
        .distinct()
        .all()
    )
    source_documents.sort(key=lambda document: _source_label(document).casefold())
    cherbewa_document_ids = {
        document.id for document in source_documents if _is_cherbewa_source(document.source_filename)
    }
    source_options = [
        {"id": document.id, "label": _source_label(document)}
        for document in source_documents
        if document.id not in cherbewa_document_ids
    ]
    if cherbewa_document_ids:
        source_options.insert(0, {
            "id": CHERBEWA_SOURCE_GROUP,
            "label": "AMECO Cherbewa — all articles",
        })

    source_stats = {"__all__": {"approved": {"total": 0, "domains": {}}, "all": {"total": 0, "domains": {}}}}
    stat_rows = (
        db.query(Sentence.document_id, Sentence.status, Sentence.domain, func.count(Sentence.id))
        .filter(Sentence.is_duplicate == False)
        .group_by(Sentence.document_id, Sentence.status, Sentence.domain)
        .all()
    )
    for document_id, sentence_status, sentence_domain, count in stat_rows:
        keys = ["__all__"]
        if document_id:
            keys.append(document_id)
            if document_id in cherbewa_document_ids:
                keys.append(CHERBEWA_SOURCE_GROUP)
        for key in keys:
            source_stats.setdefault(key, {"approved": {"total": 0, "domains": {}}, "all": {"total": 0, "domains": {}}})
            source_stats[key]["all"]["total"] += count
            if sentence_domain:
                source_stats[key]["all"]["domains"][sentence_domain] = (
                    source_stats[key]["all"]["domains"].get(sentence_domain, 0) + count
                )
            if sentence_status == "approved":
                source_stats[key]["approved"]["total"] += count
                if sentence_domain:
                    source_stats[key]["approved"]["domains"][sentence_domain] = (
                        source_stats[key]["approved"]["domains"].get(sentence_domain, 0) + count
                    )

    return templates.TemplateResponse(
        request=request,
        name="export.html",
        context={
            "approved_count": approved_count,
            "total_count": total_count,
            "domains": sorted(domains),
            "source_options": source_options,
            "source_stats": source_stats,
            "user": user,
        },
    )


@router.get("/api/export")
async def export_corpus(
    format: str = Query(default="jsonl"),
    status_filter: str = Query(default="approved", alias="status"),
    domain: str = Query(default="all"),
    source_mode: str = Query(default="all"),
    source_ids: list[str] = Query(default=[]),
    split_unit: str = Query(default="sentence"),
    split: str = Query(default="all"),
    train_ratio: float = Query(default=0.8, ge=0.0, le=1.0),
    val_ratio: float = Query(default=0.1, ge=0.0, le=1.0),
    seed: int = Query(default=42),
    persist_splits: bool = Query(default=False),
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["reviewer", "admin"], redirect_unauthenticated=False)),
):
    """
    Export dataset as JSONL, plain TXT, or CSV with deterministic train/val/test splits.
    Supports source-level grouping to prevent article/document leakage, as well as
    sentence-level random splits for compatibility. Optionally persists assignments.
    """
    clean_format = format.strip().lower()
    if clean_format not in ALLOWED_FORMATS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Unsupported export format. Allowed formats: jsonl, txt, csv.",
        )

    clean_split = split.strip().lower()
    if clean_split not in ALLOWED_SPLITS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Unsupported split filter. Allowed values: all, train, val, test.",
        )

    if source_mode not in ALLOWED_SOURCE_MODES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="source_mode must be all or selected.")

    if source_mode == "selected" and not source_ids:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Select at least one source material to export.",
        )

    if split_unit not in ALLOWED_SPLIT_UNITS:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="split_unit must be sentence or source.")

    if train_ratio + val_ratio > 1.0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="The sum of train_ratio and val_ratio cannot exceed 1.0",
        )

    query = db.query(Sentence).filter(Sentence.is_duplicate == False)

    if status_filter == "approved":
        query = query.filter(Sentence.status == "approved")
    elif status_filter != "all":
        query = query.filter(Sentence.status == status_filter)

    if domain != "all":
        query = query.filter(Sentence.domain == domain)

    if source_mode == "selected":
        selected_documents = [source_id for source_id in source_ids if source_id != CHERBEWA_SOURCE_GROUP]
        selected_cherbewa = CHERBEWA_SOURCE_GROUP in source_ids
        source_filters = []
        if selected_documents:
            source_filters.append(Sentence.document_id.in_(selected_documents))
        if selected_cherbewa:
            query = query.join(Document, Sentence.document_id == Document.id)
            source_filters.append(
                Document.source_filename.ilike("http://ameco.et/cherbewa/%")
                | Document.source_filename.ilike("http://www.ameco.et/cherbewa/%")
                | Document.source_filename.ilike("https://ameco.et/cherbewa/%")
                | Document.source_filename.ilike("https://www.ameco.et/cherbewa/%")
            )
        query = query.filter(or_(*source_filters)) if source_filters else query.filter(Sentence.id == "")

    # Deterministic sorting by ID first to ensure order is stable across platforms
    sentences = query.options(joinedload(Sentence.document)).order_by(Sentence.id).all()
    n = len(sentences)

    splits, source_group_count = _build_splits(
        sentences,
        train_ratio=train_ratio,
        val_ratio=val_ratio,
        seed=seed,
        split_unit=split_unit,
    )

    if persist_splits and n > 0:
        # Keep round trips to hosted databases small for full corpus exports.
        chunk_size = 5000
        for split_name, split_sents in splits.items():
            ids = [s.id for s in split_sents]
            for idx in range(0, len(ids), chunk_size):
                db.query(Sentence).filter(Sentence.id.in_(ids[idx : idx + chunk_size])).update(
                    {Sentence.split: split_name}, synchronize_session=False
                )
        db.commit()

    selected_split_names = ("train", "val", "test") if clean_split == "all" else (clean_split,)
    exported_count = sum(len(splits[s_name]) for s_name in selected_split_names)

    output = io.StringIO()
    if clean_format == "jsonl":
        media_type = "application/x-ndjson; charset=utf-8"
        for split_name in selected_split_names:
            for sent in splits[split_name]:
                record = {
                    "id": sent.id,
                    "text": normalize_awingi_text(sent.normalized_text),
                    "raw_text": sent.raw_text,
                    "language": sent.language,
                    "domain": sent.domain,
                    "orthography_standard": sent.orthography_standard,
                    "split": split_name,
                    "word_count": sent.word_count,
                    "char_count": sent.char_count,
                    "document_id": sent.document_id,
                    "source_title": sent.document.title if sent.document else "",
                    "source_filename": sent.document.source_filename if sent.document else "",
                }
                output.write(json.dumps(record, ensure_ascii=False) + "\n")
    elif clean_format == "txt":
        media_type = "text/plain; charset=utf-8"
        for split_name in selected_split_names:
            for sent in splits[split_name]:
                norm_line = normalize_awingi_text(sent.normalized_text)
                if norm_line:
                    output.write(norm_line + "\n")
    else:  # csv
        media_type = "text/csv; charset=utf-8"
        writer = csv.writer(output)
        writer.writerow([
            "id",
            "text",
            "raw_text",
            "language",
            "domain",
            "orthography_standard",
            "split",
            "word_count",
            "char_count",
            "document_id",
            "source_title",
            "source_filename",
        ])
        for split_name in selected_split_names:
            for sent in splits[split_name]:
                writer.writerow([
                    sent.id,
                    normalize_awingi_text(sent.normalized_text),
                    sent.raw_text,
                    sent.language,
                    sent.domain,
                    sent.orthography_standard,
                    split_name,
                    sent.word_count,
                    sent.char_count,
                    sent.document_id or "",
                    sent.document.title if sent.document else "",
                    sent.document.source_filename if sent.document else "",
                ])

    output.seek(0)
    split_suffix = f"_{clean_split}" if clean_split != "all" else ""
    source_suffix = "_selected_sources" if source_mode == "selected" else "_all_sources"
    filename = f"awingi_corpus_{status_filter}{source_suffix}{split_suffix}_{exported_count}_sentences.{clean_format}"

    return StreamingResponse(
        output,
        media_type=media_type,
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "X-Train-Count": str(len(splits["train"])),
            "X-Val-Count": str(len(splits["val"])),
            "X-Test-Count": str(len(splits["test"])),
            "X-Total-Count": str(n),
            "X-Exported-Count": str(exported_count),
            "X-Source-Group-Count": str(source_group_count),
        },
    )
