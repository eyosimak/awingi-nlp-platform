"""
Unit & Integration Tests for Agronomic Fact Sheet & QA Curation (/agronomy & /api/export/agronomy)
"""

import json
import uuid
import pytest
from httpx import AsyncClient, ASGITransport
from sqlalchemy.orm import Session
from src.platform.app import app
from src.platform.auth.security import create_access_token, get_password_hash
from src.platform.database import SessionLocal
from src.platform.models import AgronomicEntry, Document, User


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


def _role_headers(db: Session, role: str) -> dict:
    uname = f"agro_{role}_{uuid.uuid4().hex[:8]}"
    user = User(
        id=str(uuid.uuid4()),
        username=uname,
        email=f"{uname}@injibara.edu.et",
        password_hash=get_password_hash("secret123"),
        role=role,
        is_active=True,
    )
    db.add(user)
    db.commit()
    token = create_access_token({"sub": user.username, "role": user.role})
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_agronomy_curation_verification_and_rag_export(client: AsyncClient, db: Session):
    """
    Verify:
    - /agronomy is publicly readable
    - Contributor can author QA entries, but cannot verify or delete
    - Reviewer can verify QA entries and export verified RAG JSONL
    - Admin can delete QA entries
    """
    public_resp = await client.get("/agronomy")
    assert public_resp.status_code == 200
    assert "Agronomic Fact Sheets" in public_resp.text

    # Unsigned creation redirects to login
    unauth_create = await client.post(
        "/agronomy",
        data={"crop_topic": "potato_late_blight", "question_geez": "ጥያቄ?", "answer_geez": "መልስ።"},
        follow_redirects=False,
    )
    assert unauth_create.status_code == 303
    assert "/auth/login" in unauth_create.headers.get("location", "")

    doc = Document(
        id=str(uuid.uuid4()),
        source_filename="awi_potato_bulletin.pdf",
        doc_type="agriculture",
        title="Awi Potato Extension Guide",
    )
    db.add(doc)
    db.commit()

    marker = uuid.uuid4().hex[:8]
    contrib_headers = _role_headers(db, "contributor")
    create_resp = await client.post(
        "/agronomy",
        data={
            "crop_topic": "potato_late_blight",
            "question_geez": f"ድንች ጝ{marker} ምች እንዴት ይከላከላል?",
            "answer_geez": f"በጊዜ ፀረ-ፈንገስ ቕ{marker} መርጨት ያስፈልጋል።",
            "fact_summary_en": "Apply preventative fungicide spray at early symptom onset",
            "source_document_id": doc.id,
            "source_reference": "Bulletin p. 12",
        },
        headers=contrib_headers,
        follow_redirects=False,
    )
    assert create_resp.status_code == 303

    entry = (
        db.query(AgronomicEntry)
        .filter(AgronomicEntry.question_geez.contains(marker))
        .first()
    )
    assert entry is not None
    entry_id = entry.id
    assert entry.verification_status == "unverified"
    assert entry.crop_topic == "potato_late_blight"

    # Contributor cannot verify
    contrib_verify = await client.post(
        f"/agronomy/{entry_id}/verify",
        data={"verification_status": "expert_verified"},
        headers=contrib_headers,
        follow_redirects=False,
    )
    assert contrib_verify.status_code == 403

    # Reviewer verifies QA entry
    reviewer_headers = _role_headers(db, "reviewer")
    verify_resp = await client.post(
        f"/agronomy/{entry_id}/verify",
        data={"verification_status": "expert_verified"},
        headers=reviewer_headers,
        follow_redirects=False,
    )
    assert verify_resp.status_code == 303

    db.expire_all()
    verified_entry = db.query(AgronomicEntry).filter(AgronomicEntry.id == entry_id).first()
    assert verified_entry.verification_status == "expert_verified"
    assert verified_entry.verified_by is not None

    # Export verified RAG JSONL
    rag_resp = await client.get(
        "/api/export/agronomy?status=expert_verified&topic=potato_late_blight",
        headers=reviewer_headers,
    )
    assert rag_resp.status_code == 200
    records = [json.loads(line) for line in rag_resp.text.splitlines() if line.strip()]
    matched = [r for r in records if r["id"] == entry_id]
    assert len(matched) == 1
    assert matched[0]["source_doc"] == "awi_potato_bulletin.pdf"
    assert matched[0]["crop_topic"] == "potato_late_blight"
    assert matched[0]["language"] == "awn"

    # Reviewer cannot delete; Admin can delete
    rev_del = await client.post(
        f"/agronomy/{entry_id}/delete",
        headers=reviewer_headers,
        follow_redirects=False,
    )
    assert rev_del.status_code == 403

    admin_del = await client.post(
        f"/agronomy/{entry_id}/delete",
        headers=_role_headers(db, "admin"),
        follow_redirects=False,
    )
    assert admin_del.status_code == 303
    db.expire_all()
    assert db.query(AgronomicEntry).filter(AgronomicEntry.id == entry_id).first() is None
