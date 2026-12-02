"""
Unit & Integration Tests for Reviewer QA System (GET & POST /review)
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


@pytest.fixture
def reviewer_headers(db: Session) -> dict:
    uname = f"rev_{uuid.uuid4().hex[:8]}"
    user = User(
        id=str(uuid.uuid4()),
        username=uname,
        email=f"{uname}@injibara.edu.et",
        password_hash=get_password_hash("secret123"),
        role="reviewer",
        is_active=True,
    )
    db.add(user)
    db.commit()
    token = create_access_token({"sub": user.username, "role": user.role})
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
def sample_sentence(db: Session) -> Sentence:
    doc = Document(
        id=str(uuid.uuid4()),
        source_filename="test_reader.pdf",
        doc_type="textbook",
        title="Test Reader",
    )
    db.add(doc)

    sent = Sentence(
        id=str(uuid.uuid4()),
        document_id=doc.id,
        raw_text="Awi agawxi qutɨrsɨ.",
        normalized_text="Awi agawxi qutɨrsɨ.",
        language="awn",
        char_count=19,
        word_count=3,
        domain="education",
        status="pending",
    )
    db.add(sent)
    db.commit()
    db.refresh(sent)
    return sent


@pytest.mark.asyncio
async def test_review_redirects_when_unauthenticated(client: AsyncClient, sample_sentence: Sentence):
    """Unauthenticated users hitting /review must be redirected to /auth/login."""
    r_get = await client.get("/review?status=pending", follow_redirects=False)
    assert r_get.status_code == 303
    assert "/auth/login" in r_get.headers.get("location", "")

    r_post = await client.post(
        f"/review/{sample_sentence.id}/approve",
        data={"return_url": "/review"},
        follow_redirects=False,
    )
    assert r_post.status_code == 303
    assert "/auth/login" in r_post.headers.get("location", "")


@pytest.mark.asyncio
async def test_review_page_renders_html(
    client: AsyncClient, sample_sentence: Sentence, reviewer_headers: dict
):
    """Ensure the review dashboard HTML page renders for authorized reviewers."""
    response = await client.get("/review?status=pending", headers=reviewer_headers)
    assert response.status_code == 200
    assert "Awingi Corpus Review" in response.text
    assert sample_sentence.normalized_text in response.text


@pytest.mark.asyncio
async def test_approve_sentence(
    client: AsyncClient, sample_sentence: Sentence, db: Session, reviewer_headers: dict
):
    """Verify that approving a sentence updates its status in the database."""
    sent_id = sample_sentence.id
    response = await client.post(
        f"/review/{sent_id}/approve",
        data={"return_url": "/review"},
        headers=reviewer_headers,
        follow_redirects=False,
    )
    assert response.status_code == 303

    db.expire_all()
    updated = db.query(Sentence).filter(Sentence.id == sent_id).first()
    assert updated.status == "approved"
    assert updated.reviewed_at is not None


@pytest.mark.asyncio
async def test_flag_sentence_with_note(
    client: AsyncClient, sample_sentence: Sentence, db: Session, reviewer_headers: dict
):
    """Verify that flagging a sentence persists reviewer notes and flagged status."""
    sent_id = sample_sentence.id
    note_text = "Suspected orthographic inconsistency in barred-i."
    response = await client.post(
        f"/review/{sent_id}/flag",
        data={"note": note_text, "return_url": "/review"},
        headers=reviewer_headers,
        follow_redirects=False,
    )
    assert response.status_code == 303

    db.expire_all()
    updated = db.query(Sentence).filter(Sentence.id == sent_id).first()
    assert updated.status == "flagged"
    assert updated.reviewer_note == note_text


@pytest.mark.asyncio
async def test_edit_sentence_and_approve(
    client: AsyncClient, sample_sentence: Sentence, db: Session, reviewer_headers: dict
):
    """Verify that editing normalized text recalculates counts and approves sentence."""
    sent_id = sample_sentence.id
    corrected = "Awi agawxi qutɨrsɨ kɨda."
    response = await client.post(
        f"/review/{sent_id}/edit",
        data={"normalized_text": corrected, "return_url": "/review"},
        headers=reviewer_headers,
        follow_redirects=False,
    )
    assert response.status_code == 303

    db.expire_all()
    updated = db.query(Sentence).filter(Sentence.id == sent_id).first()
    assert updated.normalized_text == corrected
    assert updated.char_count == len(corrected)
    assert updated.word_count == 4
    assert updated.status == "approved"


@pytest.mark.asyncio
async def test_batch_approve_sentences(
    client: AsyncClient, sample_sentence: Sentence, db: Session, reviewer_headers: dict
):
    """Verify that batch approval updates multiple sentences at once."""
    sent2 = Sentence(
        id=str(uuid.uuid4()),
        document_id=sample_sentence.document_id,
        raw_text="Second pending sentence.",
        normalized_text="Second pending sentence.",
        language="awn",
        char_count=24,
        word_count=3,
        status="pending",
    )
    db.add(sent2)
    db.commit()

    id_list = f"{sample_sentence.id},{sent2.id}"
    response = await client.post(
        "/review/batch-approve",
        data={"sentence_ids": id_list, "return_url": "/review"},
        headers=reviewer_headers,
        follow_redirects=False,
    )
    assert response.status_code == 303

    db.expire_all()
    updated1 = db.query(Sentence).filter(Sentence.id == sample_sentence.id).first()
    updated2 = db.query(Sentence).filter(Sentence.id == sent2.id).first()
    assert updated1.status == "approved"
    assert updated2.status == "approved"


@pytest.mark.asyncio
async def test_review_document_batch_filters_and_geez_edit(
    client: AsyncClient, db: Session, reviewer_headers: dict
):
    """Verify document_id/batch_id filtering and Ge'ez wordspace/NFKC edit normalization."""
    batch_tag = f"batch-{uuid.uuid4().hex[:8]}"
    doc = Document(
        id=str(uuid.uuid4()),
        source_filename="agaw_poetry.pdf",
        doc_type="literature",
        title="Agaw Poetry Reader",
        batch_id=batch_tag,
    )
    db.add(doc)
    sent = Sentence(
        id=str(uuid.uuid4()),
        document_id=doc.id,
        raw_text='Quote "test" and ጝ/ቕ.',
        normalized_text='Quote "test" and ጝ/ቕ.',
        language="awn",
        char_count=22,
        word_count=4,
        domain="literature",
        status="pending",
    )
    db.add(sent)
    db.commit()

    resp = await client.get(
        f"/review?status=pending&document_id={doc.id}&batch_id={batch_tag}",
        headers=reviewer_headers,
    )
    assert resp.status_code == 200
    assert "Agaw Poetry Reader" in resp.text
    assert 'data-text="Quote &#34;test&#34; and ጝ/ቕ."' in resp.text

    geez_edit = "አዊ፡አጋውኺ   ቕትርስ።"
    edit_resp = await client.post(
        f"/review/{sent.id}/edit",
        data={"normalized_text": geez_edit, "return_url": "/review"},
        headers=reviewer_headers,
        follow_redirects=False,
    )
    assert edit_resp.status_code == 303

    db.expire_all()
    updated = db.query(Sentence).filter(Sentence.id == sent.id).first()
    assert updated.normalized_text == "አዊ፡አጋውኺ ቕትርስ።"
    assert updated.word_count == 3
    assert updated.status == "approved"


@pytest.mark.asyncio
async def test_review_actions_return_json_for_in_place_updates(
    client: AsyncClient, db: Session, reviewer_headers: dict
):
    """POST actions with Accept: application/json return structured JSON for in-place queue advance."""
    doc = Document(
        id=str(uuid.uuid4()),
        source_filename="json_review.pdf",
        doc_type="grammar",
        title="JSON Review Doc",
    )
    db.add(doc)

    sentences = []
    for idx in range(4):
        s = Sentence(
            id=str(uuid.uuid4()),
            document_id=doc.id,
            raw_text=f"Sample sentence {idx} text.",
            normalized_text=f"Sample sentence {idx} text.",
            language="awn",
            char_count=24,
            word_count=4,
            domain="grammar",
            status="pending",
        )
        db.add(s)
        sentences.append(s)
    db.commit()

    json_headers = {**reviewer_headers, "Accept": "application/json"}

    # 1. Approve
    resp_approve = await client.post(
        f"/review/{sentences[0].id}/approve",
        data={"return_url": "/review?status=pending"},
        headers=json_headers,
    )
    assert resp_approve.status_code == 200
    payload_approve = resp_approve.json()
    assert payload_approve["ok"] is True
    assert payload_approve["sentence_id"] == sentences[0].id
    assert payload_approve["previous_status"] == "pending"
    assert payload_approve["new_status"] == "approved"

    # 2. Flag
    resp_flag = await client.post(
        f"/review/{sentences[1].id}/flag",
        data={"note": "orthography check", "return_url": "/review?status=pending"},
        headers=json_headers,
    )
    assert resp_flag.status_code == 200
    payload_flag = resp_flag.json()
    assert payload_flag["ok"] is True
    assert payload_flag["previous_status"] == "pending"
    assert payload_flag["new_status"] == "flagged"
    assert payload_flag["reviewer_note"] == "orthography check"

    # 3. Edit & Approve
    resp_edit = await client.post(
        f"/review/{sentences[2].id}/edit",
        data={
            "normalized_text": "Edited  አዊ፡ቃል   text.",
            "return_url": "/review?status=pending",
        },
        headers=json_headers,
    )
    assert resp_edit.status_code == 200
    payload_edit = resp_edit.json()
    assert payload_edit["ok"] is True
    assert payload_edit["previous_status"] == "pending"
    assert payload_edit["new_status"] == "approved"
    assert payload_edit["normalized_text"] == "Edited አዊ፡ቃል text."
    assert payload_edit["word_count"] == 4
    assert payload_edit["char_count"] == len("Edited አዊ፡ቃል text.")

    # 4. Reject
    resp_reject = await client.post(
        f"/review/{sentences[3].id}/reject",
        data={"return_url": "/review?status=pending"},
        headers=json_headers,
    )
    assert resp_reject.status_code == 200
    payload_reject = resp_reject.json()
    assert payload_reject["ok"] is True
    assert payload_reject["previous_status"] == "pending"
    assert payload_reject["new_status"] == "rejected"


@pytest.mark.asyncio
async def test_theme_toggle_and_light_default_present(
    client: AsyncClient, reviewer_headers: dict
):
    """Pages default to light mode and expose darkMode class config + header toggle."""
    login_resp = await client.get("/auth/login")
    assert login_resp.status_code == 200
    assert "awingi_theme" in login_resp.text
    assert "darkMode: 'class'" in login_resp.text

    dash_resp = await client.get("/", headers=reviewer_headers)
    assert dash_resp.status_code == 200
    assert "toggleAwingiTheme" in dash_resp.text
    assert 'id="theme-toggle-btn"' in dash_resp.text

    review_resp = await client.get("/review?status=pending", headers=reviewer_headers)
    assert review_resp.status_code == 200
    assert "toggleAwingiTheme" in review_resp.text
    assert 'id="theme-toggle-btn"' in review_resp.text
