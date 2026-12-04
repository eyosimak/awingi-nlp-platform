"""
Integration Tests for Client-Side PDF Ingestion Backend Support:
- Open duplicate pre-check endpoint (POST /api/ingest/check-duplicates)
- Chunked IngestionBatch merging via shared batch_id (POST /api/ingest)
- Admin-only batch rollback (POST /documents/batch/{batch_id}/delete)
- Static PDF.js assets & /ingest UI rendering
"""

import uuid
import pytest
from httpx import AsyncClient, ASGITransport
from sqlalchemy.orm import Session

from src.platform.app import app
from src.platform.auth.security import create_access_token, get_password_hash
from src.platform.database import SessionLocal
from src.platform.models import Document, Sentence, User


@pytest.fixture
def db():
    session = SessionLocal()
    try:
        yield session
    finally:
        session.close()


@pytest.fixture
async def client():
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as ac:
        yield ac


def _create_user_token(db: Session, role: str) -> str:
    username = f"test_{role}_{uuid.uuid4().hex[:8]}"
    user = User(
        id=str(uuid.uuid4()),
        username=username,
        email=f"{username}@awingi.edu.et",
        password_hash=get_password_hash("secret123"),
        role=role,
        is_active=True,
    )
    db.add(user)
    db.commit()
    return create_access_token({"sub": user.username, "role": user.role})


@pytest.mark.asyncio
async def test_check_duplicates_returns_geez_matches(client: AsyncClient, db: Session):
    """Verify POST /api/ingest/check-duplicates identifies existing Ge'ez sentences."""
    existing_geez = f"አዊ አገውኺ ቁትርስ {uuid.uuid4().hex[:6]}።"
    novel_geez = f"ጝና ቕርፅ ፅንስ {uuid.uuid4().hex[:6]}።"

    doc = Document(
        id=str(uuid.uuid4()),
        source_filename="seed_geez.pdf",
        doc_type="textbook",
        title="Seed Ge'ez Doc",
        batch_id=str(uuid.uuid4()),
    )
    db.add(doc)
    db.flush()

    db.add(
        Sentence(
            id=str(uuid.uuid4()),
            document_id=doc.id,
            raw_text=existing_geez,
            normalized_text=existing_geez,
            language="awn",
            char_count=len(existing_geez),
            word_count=len(existing_geez.split()),
            orthography_standard="geez_official",
            status="pending",
        )
    )
    db.commit()

    resp = await client.post(
        "/api/ingest/check-duplicates",
        json={"normalized_texts": [existing_geez, novel_geez]},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert existing_geez in data["existing_texts"]
    assert novel_geez not in data["existing_texts"]


@pytest.mark.asyncio
async def test_chunked_ingest_merges_by_batch_id(client: AsyncClient, db: Session):
    """Verify chunked POST /api/ingest calls sharing a batch_id create one Document row."""
    batch_id = f"pdf-batch-{uuid.uuid4().hex}"
    s1 = f"አንባጘ ብስታ ጝና {uuid.uuid4().hex[:5]}።"
    s2 = f"ድንኽዋ ክዳ አገውኺ {uuid.uuid4().hex[:5]}።"

    chunk_1 = {
        "document": {
            "source_filename": "agaw_textbook_ch1.pdf",
            "doc_type": "textbook",
            "title": "Agaw Studies Textbook",
            "total_characters": 4200,
            "total_raw_lines": 180,
            "extraction_status": "success",
        },
        "sentences": [
            {
                "raw_text": s1,
                "normalized_text": s1,
                "language": "awn",
                "char_count": len(s1),
                "word_count": len(s1.split()),
                "is_duplicate": False,
                "orthography_standard": "geez_official",
                "domain": "education",
            }
        ],
        "batch_id": batch_id,
        "pipeline_version": "pdf-client-0.2.0",
    }

    chunk_2 = {
        **chunk_1,
        "sentences": [
            # Intentionally repeat s1 (simulate retry) + add s2
            chunk_1["sentences"][0],
            {
                "raw_text": s2,
                "normalized_text": s2,
                "language": "awn",
                "char_count": len(s2),
                "word_count": len(s2.split()),
                "is_duplicate": False,
                "orthography_standard": "geez_official",
                "domain": "education",
            },
        ],
    }

    r1 = await client.post("/api/ingest", json=chunk_1)
    assert r1.status_code == 200
    d1 = r1.json()
    assert d1["sentences_added"] == 1

    r2 = await client.post("/api/ingest", json=chunk_2)
    assert r2.status_code == 200
    d2 = r2.json()
    assert d2["document_id"] == d1["document_id"]
    assert d2["sentences_added"] == 1
    assert d2["duplicates_skipped"] == 1

    db.expire_all()
    docs = db.query(Document).filter(Document.batch_id == batch_id).all()
    assert len(docs) == 1
    assert docs[0].total_sentences == 2

    sents = db.query(Sentence).filter(Sentence.document_id == docs[0].id).all()
    assert len(sents) == 2
    assert all(s.status == "pending" for s in sents)
    assert all(s.orthography_standard == "geez_official" for s in sents)


@pytest.mark.asyncio
async def test_admin_batch_rollback_rbac(client: AsyncClient, db: Session):
    """Verify only admins can trigger POST /documents/batch/{batch_id}/delete."""
    batch_id = f"rollback-{uuid.uuid4().hex}"
    doc = Document(
        id=str(uuid.uuid4()),
        source_filename="noisy_pdf.pdf",
        doc_type="textbook",
        title="Noisy PDF",
        batch_id=batch_id,
    )
    db.add(doc)
    db.flush()
    db.add(
        Sentence(
            id=str(uuid.uuid4()),
            document_id=doc.id,
            raw_text="ጝና ቕርፅ ፅንስ።",
            normalized_text="ጝና ቕርፅ ፅንስ።",
            language="awn",
            char_count=10,
            word_count=3,
            orthography_standard="geez_official",
            status="pending",
        )
    )
    db.commit()
    doc_id = doc.id

    # Unauthenticated -> 401
    unauth = await client.post(f"/documents/batch/{batch_id}/delete", follow_redirects=False)
    assert unauth.status_code == 401

    # Contributor -> 403
    contrib_token = _create_user_token(db, "contributor")
    contrib_resp = await client.post(
        f"/documents/batch/{batch_id}/delete",
        headers={"Authorization": f"Bearer {contrib_token}"},
        follow_redirects=False,
    )
    assert contrib_resp.status_code == 403

    # Admin -> 303 redirect and cascades delete
    admin_token = _create_user_token(db, "admin")
    admin_resp = await client.post(
        f"/documents/batch/{batch_id}/delete",
        headers={"Authorization": f"Bearer {admin_token}"},
        follow_redirects=False,
    )
    assert admin_resp.status_code == 303

    db.expire_all()
    assert db.query(Document).filter(Document.batch_id == batch_id).first() is None
    assert db.query(Sentence).filter(Sentence.document_id == doc_id).first() is None


@pytest.mark.asyncio
async def test_ingest_pdf_ui_and_vendor_assets_served(client: AsyncClient):
    """Verify /ingest shows multi-format upload tab and all static PDF/Word vendor assets load."""
    ingest_resp = await client.get("/ingest")
    assert ingest_resp.status_code == 200
    assert "Upload Textbook (.pdf, .docx, .doc)" in ingest_resp.text
    assert "Dry-Run Extraction Preview" in ingest_resp.text

    for asset_path in [
        "/static/vendor/pdfjs/pdf.worker.min.mjs",
        "/static/vendor/word/jszip.min.js",
        "/static/vendor/word/cfb.min.js",
        "/static/js/pdf-ingestion/index.mjs",
        "/static/js/pdf-ingestion/docx-extractor.mjs",
        "/static/js/pdf-ingestion/doc-extractor.mjs",
    ]:
        asset_resp = await client.get(asset_path)
        assert asset_resp.status_code == 200, f"Missing static asset: {asset_path}"
    assert "Auto-flag suspected Amharic" in ingest_resp.text
    assert "Filter TOC, cover credits" in ingest_resp.text
    assert "Require ending punctuation" in ingest_resp.text


@pytest.mark.asyncio
async def test_amharic_guard_auto_flags_without_losing_data_and_populates_text_hash(
    client: AsyncClient, db: Session
):
    """
    Verify /api/ingest populates SHA-256 text_hash via bulk insert and safely marks
    high-confidence Amharic prose as 'flagged' (not deleted) when auto_flag_amharic=True.
    """
    from src.platform.text_utils import compute_text_hash

    uid = uuid.uuid4().hex[:6]
    clean_awingi = f"አንባጘ ብስታ ጝና {uid}።"
    amharic_prose = f"ይህ ምሳሌ ስለዚህ ጥሩ ነው {uid}።"

    payload = {
        "document": {
            "source_filename": "mixed_linguistics_text.pdf",
            "doc_type": "textbook",
            "title": "Mixed Linguistics Reader",
            "total_characters": 100,
            "total_raw_lines": 4,
            "extraction_status": "success",
        },
        "sentences": [
            {
                "raw_text": clean_awingi,
                "normalized_text": clean_awingi,
                "language": "awn",
                "char_count": len(clean_awingi),
                "word_count": 4,
                "is_duplicate": False,
                "orthography_standard": "geez_official",
                "domain": "education",
            },
            {
                "raw_text": amharic_prose,
                "normalized_text": amharic_prose,
                "language": "awn",
                "char_count": len(amharic_prose),
                "word_count": 6,
                "is_duplicate": False,
                "orthography_standard": "geez_official",
                "domain": "education",
            },
        ],
        "batch_id": f"pdf-client-{uuid.uuid4().hex}",
        "pipeline_version": "pdf-client-0.2.0",
    }

    resp = await client.post("/api/ingest?auto_flag_amharic=true", json=payload)
    assert resp.status_code == 200
    data = resp.json()
    assert data["sentences_added"] == 2
    assert data["flagged_amharic"] == 1

    db.expire_all()
    clean_row = db.query(Sentence).filter(Sentence.normalized_text == clean_awingi).first()
    flagged_row = db.query(Sentence).filter(Sentence.normalized_text == amharic_prose).first()

    assert clean_row is not None
    assert clean_row.status == "pending"
    assert clean_row.text_hash == compute_text_hash(clean_awingi)

    assert flagged_row is not None
    assert flagged_row.status == "flagged"
    assert "Auto-flagged (suspect_amharic)" in (flagged_row.reviewer_note or "")
    assert flagged_row.text_hash == compute_text_hash(amharic_prose)

    # Confirm duplicate pre-check finds hashed records immediately
    dup_resp = await client.post(
        "/api/ingest/check-duplicates",
        json={"normalized_texts": [clean_awingi]},
    )
    assert dup_resp.status_code == 200
    assert clean_awingi in dup_resp.json()["existing_texts"]
