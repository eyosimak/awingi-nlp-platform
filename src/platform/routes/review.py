"""
Awingi NLP Platform — Reviewer Quality Assurance Dashboard
Enables human-in-the-loop review, approval, flagging, and inline corrections
for extracted Awingi sentences.
"""

from datetime import datetime
from typing import Optional
from urllib.parse import urlencode
from fastapi import APIRouter, Depends, Form, Query, Request, status
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from sqlalchemy import func
from sqlalchemy.orm import Session
from src.platform.database import get_db
from src.platform.models import Document, Sentence, User
from src.platform.templates import templates
from src.platform.text_utils import compute_text_hash, count_awingi_words, normalize_awingi_text
from src.platform.auth.dependencies import require_authorized_page, safe_next_url

router = APIRouter(tags=["review"])


@router.get("/review", response_class=HTMLResponse)
async def review_page(
    request: Request,
    page: int = Query(default=1, ge=1),
    per_page: int = Query(default=50, ge=10, le=200),
    status_filter: str = Query(default="pending", alias="status"),
    domain: str = Query(default="all"),
    document_id: str = Query(default="all"),
    batch_id: str = Query(default=""),
    q: Optional[str] = Query(default=None),
    source_approved: Optional[int] = Query(default=None, ge=0),
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["reviewer", "admin"])),
):
    """
    Paginated reviewer dashboard showing sentences filtered by status, domain, source document, or batch.
    """
    query = db.query(Sentence).filter(Sentence.is_duplicate == False)

    if status_filter != "all":
        query = query.filter(Sentence.status == status_filter)

    if domain != "all":
        query = query.filter(Sentence.domain == domain)

    if document_id and document_id != "all":
        query = query.filter(Sentence.document_id == document_id)

    clean_batch_id = batch_id.strip() if batch_id else ""
    if clean_batch_id:
        batch_doc_ids = [
            row[0] for row in db.query(Document.id).filter(Document.batch_id == clean_batch_id).all()
        ]
        if batch_doc_ids:
            query = query.filter(Sentence.document_id.in_(batch_doc_ids))
        else:
            query = query.filter(Sentence.document_id == "__no_matching_batch__")

    if q and q.strip():
        search_term = f"%{q.strip()}%"
        query = query.filter(
            Sentence.normalized_text.ilike(search_term) | Sentence.raw_text.ilike(search_term)
        )

    total = query.count()
    total_pages = max(1, (total + per_page - 1) // per_page)
    offset = (page - 1) * per_page
    sentences = query.order_by(Sentence.created_at.desc()).offset(offset).limit(per_page).all()

    # Single grouped aggregation query for status tab counts (respecting document/batch filters when set)
    count_query = db.query(Sentence.status, func.count(Sentence.id)).filter(
        Sentence.is_duplicate == False
    )
    if document_id and document_id != "all":
        count_query = count_query.filter(Sentence.document_id == document_id)
    if clean_batch_id:
        batch_doc_ids = [
            row[0] for row in db.query(Document.id).filter(Document.batch_id == clean_batch_id).all()
        ]
        if batch_doc_ids:
            count_query = count_query.filter(Sentence.document_id.in_(batch_doc_ids))
        else:
            count_query = count_query.filter(Sentence.document_id == "__no_matching_batch__")

    status_rows = count_query.group_by(Sentence.status).all()
    counts = {"all": 0, "pending": 0, "approved": 0, "flagged": 0, "rejected": 0}
    for st_name, cnt in status_rows:
        counts["all"] += cnt
        if st_name in counts:
            counts[st_name] = cnt

    # Available domains & documents for dropdown filters
    domains = [
        row[0]
        for row in db.query(Sentence.domain)
        .filter(Sentence.is_duplicate == False)
        .distinct()
        .all()
        if row[0]
    ]
    documents_list = db.query(Document).order_by(Document.created_at.desc()).all()
    selected_source = None
    source_pending_count = 0
    if document_id and document_id != "all":
        selected_source = db.query(Document).filter(Document.id == document_id).first()
        if selected_source:
            source_pending_count = db.query(Sentence).filter(
                Sentence.document_id == selected_source.id,
                Sentence.status == "pending",
                Sentence.is_duplicate == False,
            ).count()

    return templates.TemplateResponse(
        request=request,
        name="review.html",
        context={
            "sentences": sentences,
            "page": page,
            "per_page": per_page,
            "total": total,
            "total_pages": total_pages,
            "status_filter": status_filter,
            "domain_filter": domain,
            "document_filter": document_id,
            "batch_filter": clean_batch_id,
            "domains": sorted(domains),
            "documents_list": documents_list,
            "selected_source": selected_source,
            "source_pending_count": source_pending_count,
            "source_approved": source_approved,
            "search_query": q or "",
            "counts": counts,
            "user": user,
        },
    )


def _review_action_response(
    request: Request,
    return_url: str,
    payload: dict,
):
    """Return JSON for in-place AJAX review updates or preserve 303 redirect for form submissions."""
    if "application/json" in request.headers.get("accept", ""):
        return JSONResponse(payload)
    return RedirectResponse(url=safe_next_url(return_url, "/review"), status_code=status.HTTP_303_SEE_OTHER)


@router.post("/review/{sentence_id}/approve")
async def approve_sentence(
    request: Request,
    sentence_id: str,
    return_url: str = Form(default="/review"),
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["reviewer", "admin"])),
):
    """Approve a sentence for inclusion in the final training dataset."""
    sentence = db.query(Sentence).filter(Sentence.id == sentence_id).first()
    if not sentence:
        return _review_action_response(
            request, return_url, {"ok": False, "detail": "Sentence not found", "sentence_id": sentence_id}
        )

    previous_status = sentence.status
    sentence.status = "approved"
    sentence.reviewed_by = user.id
    sentence.reviewed_at = datetime.utcnow()
    db.commit()
    return _review_action_response(
        request,
        return_url,
        {
            "ok": True,
            "sentence_id": sentence.id,
            "previous_status": previous_status,
            "new_status": sentence.status,
            "normalized_text": sentence.normalized_text,
            "char_count": sentence.char_count,
            "word_count": sentence.word_count,
            "reviewer_note": sentence.reviewer_note,
        },
    )


@router.post("/review/{sentence_id}/flag")
async def flag_sentence(
    request: Request,
    sentence_id: str,
    note: str = Form(default=""),
    return_url: str = Form(default="/review"),
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["reviewer", "admin"])),
):
    """Flag a sentence for linguistic anomalies, OCR noise, or orthographic defects."""
    sentence = db.query(Sentence).filter(Sentence.id == sentence_id).first()
    if not sentence:
        return _review_action_response(
            request, return_url, {"ok": False, "detail": "Sentence not found", "sentence_id": sentence_id}
        )

    previous_status = sentence.status
    sentence.status = "flagged"
    sentence.reviewer_note = note.strip()
    sentence.reviewed_by = user.id
    sentence.reviewed_at = datetime.utcnow()
    db.commit()
    return _review_action_response(
        request,
        return_url,
        {
            "ok": True,
            "sentence_id": sentence.id,
            "previous_status": previous_status,
            "new_status": sentence.status,
            "normalized_text": sentence.normalized_text,
            "char_count": sentence.char_count,
            "word_count": sentence.word_count,
            "reviewer_note": sentence.reviewer_note,
        },
    )


@router.post("/review/{sentence_id}/edit")
async def edit_sentence(
    request: Request,
    sentence_id: str,
    normalized_text: str = Form(...),
    return_url: str = Form(default="/review"),
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["reviewer", "admin"])),
):
    """
    Allow a reviewer to manually correct orthographic errors in normalized text.
    Preserves raw_text for provenance tracking and marks the sentence as approved.
    """
    sentence = db.query(Sentence).filter(Sentence.id == sentence_id).first()
    if not sentence:
        return _review_action_response(
            request, return_url, {"ok": False, "detail": "Sentence not found", "sentence_id": sentence_id}
        )

    previous_status = sentence.status
    if normalized_text.strip():
        clean_text = normalize_awingi_text(normalized_text)
        sentence.normalized_text = clean_text
        sentence.text_hash = compute_text_hash(clean_text)
        sentence.char_count = len(clean_text)
        sentence.word_count = count_awingi_words(clean_text)
        sentence.status = "approved"
        sentence.reviewed_by = user.id
        sentence.reviewed_at = datetime.utcnow()
        db.commit()

    return _review_action_response(
        request,
        return_url,
        {
            "ok": True,
            "sentence_id": sentence.id,
            "previous_status": previous_status,
            "new_status": sentence.status,
            "normalized_text": sentence.normalized_text,
            "char_count": sentence.char_count,
            "word_count": sentence.word_count,
            "reviewer_note": sentence.reviewer_note,
        },
    )


@router.post("/review/{sentence_id}/reject")
async def reject_sentence(
    request: Request,
    sentence_id: str,
    return_url: str = Form(default="/review"),
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["reviewer", "admin"])),
):
    """Mark a sentence as rejected (excluded from training)."""
    sentence = db.query(Sentence).filter(Sentence.id == sentence_id).first()
    if not sentence:
        return _review_action_response(
            request, return_url, {"ok": False, "detail": "Sentence not found", "sentence_id": sentence_id}
        )

    previous_status = sentence.status
    sentence.status = "rejected"
    sentence.reviewed_by = user.id
    sentence.reviewed_at = datetime.utcnow()
    db.commit()
    return _review_action_response(
        request,
        return_url,
        {
            "ok": True,
            "sentence_id": sentence.id,
            "previous_status": previous_status,
            "new_status": sentence.status,
            "normalized_text": sentence.normalized_text,
            "char_count": sentence.char_count,
            "word_count": sentence.word_count,
            "reviewer_note": sentence.reviewer_note,
        },
    )


@router.post("/review/batch-approve")
async def batch_approve(
    sentence_ids: str = Form(default=""),
    return_url: str = Form(default="/review"),
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["reviewer", "admin"])),
):
    """
    Batch approve multiple sentences simultaneously.
    sentence_ids is a comma-separated list of UUID strings.
    """
    if sentence_ids.strip():
        ids = [i.strip() for i in sentence_ids.split(",") if i.strip()]
        if ids:
            db.query(Sentence).filter(Sentence.id.in_(ids)).update(
                {
                    Sentence.status: "approved",
                    Sentence.reviewed_by: user.id,
                    Sentence.reviewed_at: datetime.utcnow(),
                },
                synchronize_session=False,
            )
            db.commit()
    return RedirectResponse(url=safe_next_url(return_url, "/review"), status_code=status.HTTP_303_SEE_OTHER)


@router.post("/review/source/batch-approve")
async def batch_approve_source(
    document_id: str = Form(...),
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["reviewer", "admin"])),
):
    """Approve every pending, nonduplicate sentence from one selected source document."""
    source = db.query(Document).filter(Document.id == document_id).first()
    approved_count = 0
    if source:
        pending_query = db.query(Sentence).filter(
            Sentence.document_id == source.id,
            Sentence.status == "pending",
            Sentence.is_duplicate == False,
        )
        approved_count = pending_query.count()
        if approved_count:
            pending_query.update(
                {
                    Sentence.status: "approved",
                    Sentence.reviewed_by: user.id,
                    Sentence.reviewed_at: datetime.utcnow(),
                },
                synchronize_session=False,
            )
            db.commit()

    target = "/review?" + urlencode({
        "status": "pending",
        "document_id": document_id,
        "source_approved": approved_count,
    })
    return RedirectResponse(url=target, status_code=status.HTTP_303_SEE_OTHER)
