"""
Awingi NLP Platform — Dataset Export Engine
Generates reproducible, leak-free train/validation/test splits formatted as
JSONL, plain TXT (for SentencePiece), or CSV for tokenizer training and LLM fine-tuning.
"""

import csv
import io
import json
import random
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import HTMLResponse, StreamingResponse
from sqlalchemy.orm import Session
from src.platform.database import get_db
from src.platform.models import Sentence, User
from src.platform.templates import templates
from src.platform.text_utils import normalize_awingi_text
from src.platform.auth.dependencies import require_authorized_page

router = APIRouter(tags=["export"])
ALLOWED_FORMATS = {"jsonl", "txt", "csv"}
ALLOWED_SPLITS = {"all", "train", "val", "test"}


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

    return templates.TemplateResponse(
        request=request,
        name="export.html",
        context={
            "approved_count": approved_count,
            "total_count": total_count,
            "domains": sorted(domains),
            "user": user,
        },
    )


@router.get("/api/export")
async def export_corpus(
    format: str = Query(default="jsonl"),
    status_filter: str = Query(default="approved", alias="status"),
    domain: str = Query(default="all"),
    split: str = Query(default="all"),
    train_ratio: float = Query(default=0.8, ge=0.0, le=1.0),
    val_ratio: float = Query(default=0.1, ge=0.0, le=1.0),
    seed: int = Query(default=42),
    persist_splits: bool = Query(default=True),
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["reviewer", "admin"], redirect_unauthenticated=False)),
):
    """
    Export dataset as JSONL, plain TXT, or CSV with deterministic train/val/test splits.
    Guarantees no data leakage across splits via pseudo-random seed shuffling.
    Optionally persists split assignments via chunked bulk updates.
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

    # Deterministic sorting by ID first to ensure order is stable across platforms
    sentences = query.order_by(Sentence.id).all()
    n = len(sentences)

    # Shuffle deterministically using provided seed
    rng = random.Random(seed)
    indices = list(range(n))
    rng.shuffle(indices)

    train_end = int(n * train_ratio)
    val_end = train_end + int(n * val_ratio)

    splits = {
        "train": [sentences[i] for i in indices[:train_end]],
        "val": [sentences[i] for i in indices[train_end:val_end]],
        "test": [sentences[i] for i in indices[val_end:]],
    }

    if persist_splits and n > 0:
        chunk_size = 500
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
                ])

    output.seek(0)
    split_suffix = f"_{clean_split}" if clean_split != "all" else ""
    filename = f"awingi_corpus_{status_filter}{split_suffix}_{exported_count}_sentences.{clean_format}"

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
        },
    )
