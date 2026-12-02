"""
Awingi NLP Platform — Document & Sentence Ingestion (API & Web UI)
Bridge for adding authentic Awingi corpus data via REST API or direct browser ingestion.
"""

import json
import uuid
from datetime import datetime
from typing import Dict, List, Optional
from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile, status
from fastapi.responses import HTMLResponse, RedirectResponse
from pydantic import BaseModel, Field
from sqlalchemy import or_
from sqlalchemy.orm import Session
from src.common.schemas import IngestionBatch
from src.platform.database import get_db
from src.platform.models import Document, Sentence
from src.platform.templates import templates
from src.platform.text_utils import (
    clean_manual_geez_line,
    compute_text_hash,
    count_awingi_words,
    detect_amharic_contamination,
    normalize_awingi_text,
)
from src.platform.auth.dependencies import get_current_user_optional

router = APIRouter(tags=["ingestion"])


class DuplicateCheckRequest(BaseModel):
    """Payload for pre-checking normalized sentences against existing corpus records."""

    normalized_texts: List[str] = Field(default_factory=list, max_length=1000)


def _find_existing_texts(db: Session, texts: List[str], document_id: Optional[str] = None) -> set:
    """
    Query existing normalized_text matches via indexed SHA-256 text_hash in safe chunks
    (with NULL-hash legacy fallback) to respect SQL parameter limits across PostgreSQL & SQLite.
    """
    cleaned = list({normalize_awingi_text(t) for t in texts if t and t.strip()})
    if not cleaned:
        return set()

    existing = set()
    chunk_size = 400
    for idx in range(0, len(cleaned), chunk_size):
        slice_texts = cleaned[idx : idx + chunk_size]
        slice_hashes = list({compute_text_hash(t) for t in slice_texts})
        query = db.query(Sentence.normalized_text).filter(
            Sentence.is_duplicate == False,
            or_(
                Sentence.text_hash.in_(slice_hashes),
                (Sentence.text_hash.is_(None)) & (Sentence.normalized_text.in_(slice_texts)),
            ),
        )
        if document_id:
            query = query.filter(Sentence.document_id == document_id)
        for (val,) in query.all():
            existing.add(val)
    return existing


def _build_sentence_mapping(
    *,
    document_id: str,
    raw_text: str,
    normalized_text: str,
    language: str,
    domain: str,
    orthography_standard: str,
    is_duplicate: bool,
    duplicate_of_id: Optional[str],
    auto_flag_amharic: bool,
    created_at: datetime,
) -> Dict[str, object]:
    """Build a bulk-insertable Sentence row dict with text_hash and Amharic flagging."""
    row_status = "pending"
    reviewer_note = None
    if auto_flag_amharic and not is_duplicate:
        lang_info = detect_amharic_contamination(normalized_text)
        classification = lang_info["classification"]
        if classification in ("suspect_amharic", "mixed_example"):
            markers = ", ".join(lang_info["markers"])
            row_status = "flagged"
            reviewer_note = (
                f"Auto-flagged ({classification}): possible Amharic markers [{markers}]"
            )

    return {
        "id": str(uuid.uuid4()),
        "document_id": document_id,
        "raw_text": raw_text,
        "normalized_text": normalized_text,
        "text_hash": compute_text_hash(normalized_text),
        "language": language or "awn",
        "char_count": len(normalized_text),
        "word_count": count_awingi_words(normalized_text),
        "is_duplicate": is_duplicate,
        "duplicate_of_id": duplicate_of_id,
        "orthography_standard": orthography_standard or "geez_official",
        "domain": domain or "general",
        "status": row_status,
        "reviewer_note": reviewer_note,
        "created_at": created_at,
    }


def _persist_ingestion_batch(
    db: Session,
    batch: IngestionBatch,
    auto_flag_amharic: bool = True,
) -> Dict[str, object]:
    """
    Persist an IngestionBatch into PostgreSQL/SQLite using fast bulk inserts.
    If batch.batch_id matches an existing Document (e.g., chunked browser PDF upload),
    append sentences to that Document instead of creating duplicate Document entries.
    """
    doc_type_val = (
        batch.document.doc_type.value
        if hasattr(batch.document.doc_type, "value")
        else str(batch.document.doc_type)
    )
    status_val = (
        batch.document.extraction_status.value
        if hasattr(batch.document.extraction_status, "value")
        else str(batch.document.extraction_status)
    )

    doc = None
    if batch.batch_id and (batch.pipeline_version or "").startswith("pdf-client-"):
        doc = db.query(Document).filter(Document.batch_id == batch.batch_id).first()

    is_existing_doc = doc is not None
    if not doc:
        doc = Document(
            id=str(uuid.uuid4()),
            source_filename=batch.document.source_filename,
            doc_type=doc_type_val,
            title=batch.document.title or "",
            total_characters=batch.document.total_characters,
            total_raw_lines=batch.document.total_raw_lines,
            total_sentences=0,
            extraction_status=status_val,
            error_log=batch.document.error_log,
            pipeline_version=batch.pipeline_version,
            batch_id=batch.batch_id,
        )
        db.add(doc)
        db.flush()

    # Prevent duplicate inserts when retrying chunks within the same Document/batch
    existing_in_doc = (
        _find_existing_texts(
            db,
            [s.normalized_text for s in batch.sentences if not s.is_duplicate],
            document_id=doc.id,
        )
        if is_existing_doc
        else set()
    )
    existing_hashes_in_doc = {compute_text_hash(val) for val in existing_in_doc}

    added = 0
    skipped = 0
    flagged_amharic = 0
    seen_hashes_in_payload = set()
    mappings: List[Dict[str, object]] = []
    now_ts = datetime.utcnow()

    for sent in batch.sentences:
        if sent.is_duplicate:
            skipped += 1
            continue

        norm_key = normalize_awingi_text(sent.normalized_text)
        if not norm_key:
            skipped += 1
            continue
        norm_hash = compute_text_hash(norm_key)
        if norm_hash in existing_hashes_in_doc or norm_hash in seen_hashes_in_payload:
            skipped += 1
            continue
        seen_hashes_in_payload.add(norm_hash)

        row_dict = _build_sentence_mapping(
            document_id=doc.id,
            raw_text=sent.raw_text,
            normalized_text=norm_key,
            language=sent.language or "awn",
            domain=sent.domain or "general",
            orthography_standard=sent.orthography_standard or "geez_official",
            is_duplicate=sent.is_duplicate,
            duplicate_of_id=sent.duplicate_of_id,
            auto_flag_amharic=auto_flag_amharic,
            created_at=now_ts,
        )
        if row_dict["status"] == "flagged":
            flagged_amharic += 1
        mappings.append(row_dict)
        added += 1

    if mappings:
        db.bulk_insert_mappings(Sentence, mappings)

    doc.total_sentences = (doc.total_sentences or 0) + added
    db.commit()

    return {
        "status": "success",
        "document_id": doc.id,
        "batch_id": doc.batch_id,
        "sentences_added": added,
        "duplicates_skipped": skipped,
        "flagged_amharic": flagged_amharic,
    }


@router.get("/ingest", response_class=HTMLResponse)
async def ingest_page(
    request: Request,
    message: Optional[str] = None,
    error: Optional[str] = None,
    user=Depends(get_current_user_optional),
):
    """Render data ingestion UI for adding real documents and sentences."""
    return templates.TemplateResponse(
        request=request,
        name="ingest.html",
        context={
            "message": message,
            "error": error,
            "user": user,
        },
    )


@router.post("/ingest/manual")
async def ingest_manual_text(
    request: Request,
    source_filename: str = Form(...),
    title: str = Form(""),
    doc_type: str = Form("other"),
    domain: str = Form("general"),
    orthography_standard: str = Form("geez_official"),
    text_content: str = Form(...),
    db: Session = Depends(get_db),
    user=Depends(get_current_user_optional),
):
    """
    Ingest authentic Awingi sentences directly from manual text input.
    Each non-empty line is normalized and stored as a pending sentence.
    """
    lines = [line.strip() for line in text_content.splitlines() if line.strip()]
    if not lines:
        return templates.TemplateResponse(
            request=request,
            name="ingest.html",
            context={"error": "Text content contains no valid non-empty lines.", "user": user},
            status_code=status.HTTP_400_BAD_REQUEST,
        )

    clean_ortho = orthography_standard.strip() or "geez_official"
    normalized_pairs = []
    seen_local = set()
    for line in lines:
        cleaned_text = clean_manual_geez_line(line, clean_ortho)
        if not cleaned_text or cleaned_text in seen_local:
            continue
        seen_local.add(cleaned_text)
        normalized_pairs.append((line, cleaned_text))

    existing_texts = _find_existing_texts(db, [cleaned for _, cleaned in normalized_pairs])
    existing_hashes = {compute_text_hash(val) for val in existing_texts}
    deduped_pairs = [
        (raw, cleaned)
        for raw, cleaned in normalized_pairs
        if compute_text_hash(cleaned) not in existing_hashes
    ]

    total_chars = sum(len(cleaned) for _, cleaned in deduped_pairs)
    doc = Document(
        id=str(uuid.uuid4()),
        source_filename=source_filename.strip(),
        doc_type=doc_type.strip(),
        title=title.strip() if title else source_filename.strip(),
        total_characters=total_chars,
        total_raw_lines=len(lines),
        total_sentences=len(deduped_pairs),
        extraction_status="success",
        pipeline_version="direct-input-0.2.0",
        batch_id=str(uuid.uuid4()),
    )
    db.add(doc)
    db.flush()

    now_ts = datetime.utcnow()
    mappings = [
        _build_sentence_mapping(
            document_id=doc.id,
            raw_text=raw_line,
            normalized_text=cleaned_text,
            language="awn",
            domain=domain.strip(),
            orthography_standard=clean_ortho,
            is_duplicate=False,
            duplicate_of_id=None,
            auto_flag_amharic=True,
            created_at=now_ts,
        )
        for raw_line, cleaned_text in deduped_pairs
    ]
    if mappings:
        db.bulk_insert_mappings(Sentence, mappings)

    db.commit()
    return RedirectResponse(
        url=f"/review?status=pending&domain={domain.strip()}&document_id={doc.id}",
        status_code=status.HTTP_303_SEE_OTHER,
    )


@router.post("/ingest/upload")
async def ingest_upload_file(
    request: Request,
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    user=Depends(get_current_user_optional),
):
    """
    Upload and parse an IngestionBatch JSON file directly via the web interface.
    """
    try:
        content = await file.read()
        data = json.loads(content.decode("utf-8"))
        batch = IngestionBatch.model_validate(data)
        _persist_ingestion_batch(db, batch)
        return RedirectResponse(
            url="/review?status=pending",
            status_code=status.HTTP_303_SEE_OTHER,
        )

    except Exception as e:
        db.rollback()
        return templates.TemplateResponse(
            request=request,
            name="ingest.html",
            context={"error": f"Failed to parse or ingest batch JSON: {str(e)}", "user": user},
            status_code=status.HTTP_400_BAD_REQUEST,
        )


@router.post("/api/ingest/check-duplicates", status_code=status.HTTP_200_OK)
async def check_duplicates(payload: DuplicateCheckRequest, db: Session = Depends(get_db)):
    """
    Pre-check candidate normalized sentences against existing records in PostgreSQL/SQLite.
    Used by client-side PDF ingestion Dry-Run Preview before chunked upload.
    """
    existing = _find_existing_texts(db, payload.normalized_texts)
    return {"existing_texts": sorted(existing)}


@router.post("/api/ingest", status_code=status.HTTP_200_OK)
async def ingest_batch(
    batch: IngestionBatch,
    auto_flag_amharic: bool = Query(default=True),
    db: Session = Depends(get_db),
):
    """
    Accept a batch (or chunk) of cleaned sentences from Computer 2's pipeline or
    browser-side PDF extractor. Validates strictly against IngestionBatch and persists
    Document and Sentence records via indexed text_hash dedup and bulk insert.
    """
    try:
        return _persist_ingestion_batch(db, batch, auto_flag_amharic=auto_flag_amharic)
    except Exception as e:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Failed to ingest batch: {str(e)}",
        )
