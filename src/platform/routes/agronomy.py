"""
Awingi NLP Platform — Agronomic Fact Sheet & QA Curation Routes (RAG Preparation)
Supports structured Awingi agricultural Q&A creation, reviewer verification,
crop/topic filtering, and FAISS-ready JSONL export.
"""

import io
import json
import uuid
from datetime import datetime
from typing import Optional
from urllib.parse import quote_plus
from fastapi import APIRouter, Depends, Form, HTTPException, Query, Request, status
from fastapi.responses import HTMLResponse, RedirectResponse, StreamingResponse
from sqlalchemy import func
from sqlalchemy.orm import Session
from src.platform.database import get_db, init_db
from src.platform.models import AgronomicEntry, Document, User
from src.platform.templates import templates
from src.platform.text_utils import normalize_awingi_text
from src.platform.auth.dependencies import get_current_user_optional, require_authorized_page

router = APIRouter(tags=["agronomy"])

AGRONOMY_TOPICS = {
    "potato_late_blight": "Potato Late Blight",
    "soil_acidity_liming": "Soil Acidity & Liming",
    "teff_wheat_fertilization": "Teff & Wheat Fertilization",
    "livestock_health": "Livestock Health",
    "other_agronomy": "Other Agronomy",
}

ALLOWED_VERIFICATION_STATES = {"unverified", "expert_verified", "needs_revision"}


@router.get("/agronomy", response_class=HTMLResponse)
async def agronomy_page(
    request: Request,
    topic: str = Query(default="all"),
    status_filter: str = Query(default="all", alias="status"),
    q: Optional[str] = Query(default=None),
    message: Optional[str] = None,
    error: Optional[str] = None,
    db: Session = Depends(get_db),
    user: Optional[User] = Depends(get_current_user_optional),
):
    """
    Public Agronomic Fact Sheet & QA catalog with crop/topic filtering.
    Authenticated users can draft Q&A pairs; Reviewers & Admins can verify and export for RAG.
    """
    try:
        base_query = db.query(AgronomicEntry)
        status_rows = (
            db.query(AgronomicEntry.verification_status, func.count(AgronomicEntry.id))
            .group_by(AgronomicEntry.verification_status)
            .all()
        )
    except Exception:
        db.rollback()
        init_db()
        base_query = db.query(AgronomicEntry)
        status_rows = []

    counts = {"all": 0, "expert_verified": 0, "unverified": 0, "needs_revision": 0}
    for st_name, cnt in status_rows:
        counts["all"] += cnt
        if st_name in counts:
            counts[st_name] = cnt

    if topic != "all" and topic in AGRONOMY_TOPICS:
        base_query = base_query.filter(AgronomicEntry.crop_topic == topic)

    if status_filter != "all" and status_filter in ALLOWED_VERIFICATION_STATES:
        base_query = base_query.filter(AgronomicEntry.verification_status == status_filter)

    if q and q.strip():
        pattern = f"%{q.strip()}%"
        base_query = base_query.filter(
            AgronomicEntry.question_geez.ilike(pattern)
            | AgronomicEntry.answer_geez.ilike(pattern)
            | AgronomicEntry.fact_summary_en.ilike(pattern)
        )

    entries = base_query.order_by(AgronomicEntry.created_at.desc()).limit(100).all()
    documents_list = db.query(Document).order_by(Document.created_at.desc()).all()

    return templates.TemplateResponse(
        request=request,
        name="agronomy.html",
        context={
            "entries": entries,
            "topic_map": AGRONOMY_TOPICS,
            "topic_filter": topic,
            "status_filter": status_filter,
            "search_query": q or "",
            "counts": counts,
            "documents_list": documents_list,
            "message": message,
            "error": error,
            "user": user,
        },
    )


@router.post("/agronomy")
async def create_agronomy_entry(
    crop_topic: str = Form("other_agronomy"),
    question_geez: str = Form(...),
    answer_geez: str = Form(...),
    fact_summary_en: str = Form(""),
    source_document_id: str = Form(""),
    source_reference: str = Form(""),
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["contributor", "reviewer", "admin"])),
):
    """Create a new Awingi Agronomic QA pair linked to an optional source document."""
    clean_topic = crop_topic.strip()
    if clean_topic not in AGRONOMY_TOPICS:
        clean_topic = "other_agronomy"

    clean_q = normalize_awingi_text(question_geez)
    clean_a = normalize_awingi_text(answer_geez)
    if not clean_q or not clean_a:
        err = quote_plus("Both Ge'ez question and answer fields are required.")
        return RedirectResponse(url=f"/agronomy?error={err}", status_code=status.HTTP_303_SEE_OTHER)

    doc_id = source_document_id.strip() or None
    if doc_id:
        exists = db.query(Document.id).filter(Document.id == doc_id).first()
        if not exists:
            doc_id = None

    entry = AgronomicEntry(
        id=str(uuid.uuid4()),
        crop_topic=clean_topic,
        question_geez=clean_q,
        answer_geez=clean_a,
        fact_summary_en=normalize_awingi_text(fact_summary_en) or None,
        source_document_id=doc_id,
        source_reference=source_reference.strip() or None,
        verification_status="unverified",
        created_by=user.id,
    )
    db.add(entry)
    db.commit()

    msg = quote_plus("Agronomic QA entry saved and queued for expert verification.")
    return RedirectResponse(url=f"/agronomy?message={msg}", status_code=status.HTTP_303_SEE_OTHER)


@router.post("/agronomy/{entry_id}/verify")
async def verify_agronomy_entry(
    entry_id: str,
    verification_status: str = Form("expert_verified"),
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["reviewer", "admin"])),
):
    """Reviewer or Admin verification workflow for Agronomic QA entries."""
    clean_status = verification_status.strip().lower()
    if clean_status not in ALLOWED_VERIFICATION_STATES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid verification_status.",
        )

    entry = db.query(AgronomicEntry).filter(AgronomicEntry.id == entry_id).first()
    if not entry:
        raise HTTPException(status_code=404, detail="Agronomic entry not found")

    entry.verification_status = clean_status
    entry.verified_by = user.id
    entry.verified_at = datetime.utcnow()
    db.commit()

    msg = quote_plus(f"Agronomic QA entry marked as {clean_status}.")
    return RedirectResponse(url=f"/agronomy?message={msg}", status_code=status.HTTP_303_SEE_OTHER)


@router.post("/agronomy/{entry_id}/delete")
async def delete_agronomy_entry(
    entry_id: str,
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["admin"])),
):
    """Admin-only deletion of an agronomic QA entry."""
    entry = db.query(AgronomicEntry).filter(AgronomicEntry.id == entry_id).first()
    if not entry:
        raise HTTPException(status_code=404, detail="Agronomic entry not found")

    db.delete(entry)
    db.commit()
    msg = quote_plus("Agronomic QA entry removed.")
    return RedirectResponse(url=f"/agronomy?message={msg}", status_code=status.HTTP_303_SEE_OTHER)


@router.get("/api/export/agronomy")
async def export_agronomy_rag(
    status_filter: str = Query(default="expert_verified", alias="status"),
    topic: str = Query(default="all"),
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["reviewer", "admin"], redirect_unauthenticated=False)),
):
    """
    Export Agronomic QA fact sheets as FAISS/RAG-ready JSONL records.
    """
    query = db.query(AgronomicEntry)
    if status_filter != "all":
        if status_filter not in ALLOWED_VERIFICATION_STATES:
            raise HTTPException(status_code=400, detail="Unsupported status filter.")
        query = query.filter(AgronomicEntry.verification_status == status_filter)

    if topic != "all":
        query = query.filter(AgronomicEntry.crop_topic == topic)

    entries = query.order_by(AgronomicEntry.created_at.asc()).all()
    output = io.StringIO()
    for entry in entries:
        q_norm = normalize_awingi_text(entry.question_geez)
        a_norm = normalize_awingi_text(entry.answer_geez)
        src_name = entry.source_document.source_filename if entry.source_document else ""
        record = {
            "id": entry.id,
            "crop_topic": entry.crop_topic,
            "crop_topic_label": AGRONOMY_TOPICS.get(entry.crop_topic, entry.crop_topic),
            "question": q_norm,
            "answer": a_norm,
            "context": f"{q_norm}\n{a_norm}",
            "fact_summary_en": entry.fact_summary_en or "",
            "source_doc": src_name,
            "source_document_id": entry.source_document_id,
            "source_reference": entry.source_reference or "",
            "verification_status": entry.verification_status,
            "language": "awn",
        }
        output.write(json.dumps(record, ensure_ascii=False) + "\n")

    output.seek(0)
    filename = f"awingi_agronomy_rag_{status_filter}_{len(entries)}.jsonl"
    return StreamingResponse(
        output,
        media_type="application/x-ndjson; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "X-Total-Count": str(len(entries)),
        },
    )
