"""
Unit & Integration Tests for Document Management & Deduplication (GET & POST /documents)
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


def _role_headers(db: Session, role: str) -> dict:
    uname = f"doc_{role}_{uuid.uuid4().hex[:8]}"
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
async def test_documents_page_renders_html_without_emojis(client: AsyncClient, db: Session):
    """Ensure /documents renders publicly, links per-document review, and hides Delete from guests."""
    doc = Document(
        id=str(uuid.uuid4()),
        source_filename="agew_sample_doc.pdf",
        doc_type="textbook",
        title="Agew Sample Document",
    )
    db.add(doc)
    db.commit()

    response = await client.get("/documents")
    assert response.status_code == 200
    assert "Source Document Catalog" in response.text
    assert "agew_sample_doc.pdf" in response.text
    assert f"/review?document_id={doc.id}&status=pending" in response.text
    for emoji in ("✓", "⏳", "⚑"):
        assert emoji not in response.text
    assert f"/documents/{doc.id}/delete" not in response.text


@pytest.mark.asyncio
async def test_delete_document_requires_admin_and_cascades(client: AsyncClient, db: Session):
    """Ensure only admins can delete a document and attached sentences cascade."""
    doc_id = str(uuid.uuid4())
    doc = Document(
        id=doc_id,
        source_filename="to_delete.txt",
        doc_type="other",
        title="To Delete",
    )
    db.add(doc)

    sent = Sentence(
        id=str(uuid.uuid4()),
        document_id=doc_id,
        raw_text="Sent to be deleted.",
        normalized_text="Sent to be deleted.",
        language="awn",
        char_count=19,
        word_count=4,
        status="pending",
    )
    db.add(sent)
    db.commit()

    # Unsigned -> 303 redirect to login; contributor & reviewer -> 403 Forbidden
    unauth = await client.post(f"/documents/{doc_id}/delete", follow_redirects=False)
    assert unauth.status_code == 303
    assert "/auth/login" in unauth.headers.get("location", "")

    contrib = await client.post(
        f"/documents/{doc_id}/delete",
        headers=_role_headers(db, "contributor"),
        follow_redirects=False,
    )
    assert contrib.status_code == 403

    rev = await client.post(
        f"/documents/{doc_id}/delete",
        headers=_role_headers(db, "reviewer"),
        follow_redirects=False,
    )
    assert rev.status_code == 403

    # Admin succeeds and cascades
    admin_resp = await client.post(
        f"/documents/{doc_id}/delete",
        headers=_role_headers(db, "admin"),
        follow_redirects=False,
    )
    assert admin_resp.status_code == 303

    db.expire_all()
    assert db.query(Document).filter(Document.id == doc_id).first() is None
    assert db.query(Sentence).filter(Sentence.document_id == doc_id).first() is None


@pytest.mark.asyncio
async def test_deduplicate_documents_rbac_and_behavior(client: AsyncClient, db: Session):
    """Ensure reviewer/admin can deduplicate documents while guests and contributors are blocked."""
    shared_filename = f"duplicate_reader_{uuid.uuid4().hex[:8]}.txt"

    doc1 = Document(
        id=str(uuid.uuid4()),
        source_filename=shared_filename,
        doc_type="reader",
        title="Reader Copy 1",
    )
    db.add(doc1)
    sent1 = Sentence(
        id=str(uuid.uuid4()),
        document_id=doc1.id,
        raw_text="Approved sentence.",
        normalized_text="Approved sentence.",
        language="awn",
        char_count=18,
        word_count=2,
        status="approved",
    )
    db.add(sent1)

    doc2 = Document(
        id=str(uuid.uuid4()),
        source_filename=shared_filename,
        doc_type="reader",
        title="Reader Copy 2",
    )
    db.add(doc2)
    sent2 = Sentence(
        id=str(uuid.uuid4()),
        document_id=doc2.id,
        raw_text="Pending sentence.",
        normalized_text="Pending sentence.",
        language="awn",
        char_count=17,
        word_count=2,
        status="pending",
    )
    db.add(sent2)
    db.commit()

    doc1_id = doc1.id

    unauth = await client.post("/documents/deduplicate", follow_redirects=False)
    assert unauth.status_code == 303

    contrib = await client.post(
        "/documents/deduplicate",
        headers=_role_headers(db, "contributor"),
        follow_redirects=False,
    )
    assert contrib.status_code == 403

    response = await client.post(
        "/documents/deduplicate",
        headers=_role_headers(db, "reviewer"),
        follow_redirects=False,
    )
    assert response.status_code == 303

    db.expire_all()
    remaining = db.query(Document).filter(Document.source_filename == shared_filename).all()
    assert len(remaining) == 1
    assert remaining[0].id == doc1_id
