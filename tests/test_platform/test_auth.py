"""
Unit & Integration Tests for Authentication System (Login, Register, Logout, RBAC, Protected Routes)
"""

import uuid
import pytest
from httpx import AsyncClient, ASGITransport
from sqlalchemy.orm import Session
from src.platform.app import app
from src.platform.database import SessionLocal
from src.platform.models import User
from src.platform.auth.security import create_access_token, get_password_hash, verify_password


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


def _create_user_with_token(db: Session, role: str) -> str:
    suffix = uuid.uuid4().hex[:8]
    user = User(
        id=str(uuid.uuid4()),
        username=f"user_{role}_{suffix}",
        email=f"user_{role}_{suffix}@injibara.edu.et",
        password_hash=get_password_hash("password123"),
        role=role,
        is_active=True,
    )
    db.add(user)
    db.commit()
    return create_access_token({"sub": user.username, "role": user.role})


@pytest.mark.asyncio
async def test_auth_pages_render(client: AsyncClient):
    """Ensure login and register pages render properly without hardcoded credentials exposed."""
    login_resp = await client.get("/auth/login")
    assert login_resp.status_code == 200
    assert "Sign in to Awingi NLP" in login_resp.text
    assert "admin123" not in login_resp.text

    reg_resp = await client.get("/auth/register")
    assert reg_resp.status_code == 200
    assert "Create Contributor Account" in reg_resp.text
    assert "confirm_password" in reg_resp.text


@pytest.mark.asyncio
async def test_user_registration_and_login_flow(client: AsyncClient, db: Session):
    """Test full registration, cookie issuance, logout, username & email login, and next redirect."""
    suffix = uuid.uuid4().hex[:8]
    username = f"test_linguist_{suffix}"
    email = f"linguist_{suffix}@injibara.edu.et"
    password = "secure_password_123"

    # 1. Register new user preserving next target
    reg_resp = await client.post(
        "/auth/register",
        data={
            "username": username,
            "email": email,
            "password": password,
            "confirm_password": password,
            "next": "/review?status=pending",
        },
        follow_redirects=False,
    )
    assert reg_resp.status_code == 303
    assert reg_resp.headers.get("location") == "/review?status=pending"
    assert "access_token" in reg_resp.cookies

    # 2. Check DB record (defaults to contributor until promoted by admin)
    user = db.query(User).filter(User.username == username).first()
    assert user is not None
    assert user.role == "contributor"
    assert verify_password(password, user.password_hash)

    # 3. Logout
    logout_resp = await client.get("/auth/logout", follow_redirects=False)
    assert logout_resp.status_code == 303

    # 4. Successful login with username
    login_resp = await client.post(
        "/auth/login",
        data={"username": username, "password": password, "next": "/export"},
        follow_redirects=False,
    )
    assert login_resp.status_code == 303
    assert login_resp.headers.get("location") == "/export"
    assert "access_token" in login_resp.cookies

    # 5. Successful login with email address + open-redirect protection
    email_login = await client.post(
        "/auth/login",
        data={"username": email, "password": password, "next": "https://evil.example/phish"},
        follow_redirects=False,
    )
    assert email_login.status_code == 303
    assert email_login.headers.get("location") == "/"

    # 6. Failed login with invalid password retains username
    bad_login = await client.post(
        "/auth/login",
        data={"username": username, "password": "wrong_password", "next": "/"},
        follow_redirects=False,
    )
    assert bad_login.status_code == 400
    assert "Invalid username/email or password" in bad_login.text
    assert username in bad_login.text


@pytest.mark.asyncio
async def test_registration_validation_and_duplicate_rejected(client: AsyncClient):
    """Ensure password mismatch, bad email, and duplicate username/email are rejected cleanly."""
    suffix = uuid.uuid4().hex[:8]
    dup_name = f"dup_{suffix}"

    mismatch = await client.post(
        "/auth/register",
        data={
            "username": dup_name,
            "email": f"{dup_name}@injibara.edu.et",
            "password": "password123",
            "confirm_password": "different_password",
        },
        follow_redirects=False,
    )
    assert mismatch.status_code == 400
    assert "do not match" in mismatch.text

    data = {
        "username": dup_name,
        "email": f"{dup_name}@injibara.edu.et",
        "password": "password123",
        "confirm_password": "password123",
    }
    resp1 = await client.post("/auth/register", data=data, follow_redirects=False)
    assert resp1.status_code == 303

    resp2 = await client.post("/auth/register", data=data, follow_redirects=False)
    assert resp2.status_code == 400
    assert "already registered" in resp2.text


@pytest.mark.asyncio
async def test_public_vs_protected_routes_and_api_docs_rbac(client: AsyncClient, db: Session):
    """
    Verify:
    - Public routes (/, /story, /documents, /ingest) remain open to unsigned users
    - Protected routes (/review, /export, /docs, /redoc) redirect unsigned users to /auth/login
    - Contributor role gets 403 on protected routes
    - Reviewer / Admin roles succeed with 200
    """
    for public_path in ["/", "/story", "/documents", "/ingest"]:
        resp = await client.get(public_path, follow_redirects=False)
        assert resp.status_code == 200, f"Expected public access to {public_path}"

    for protected_path in ["/review", "/export", "/docs", "/redoc"]:
        resp = await client.get(protected_path, follow_redirects=False)
        assert resp.status_code == 303, f"Expected redirect for unsigned {protected_path}"
        assert "/auth/login" in resp.headers.get("location", "")

    # Browser hitting /openapi.json redirects; API client without Accept:text/html gets 401
    api_unauth = await client.get("/openapi.json", follow_redirects=False)
    assert api_unauth.status_code == 401
    browser_unauth = await client.get(
        "/openapi.json", headers={"Accept": "text/html"}, follow_redirects=False
    )
    assert browser_unauth.status_code == 303
    assert "/auth/login" in browser_unauth.headers.get("location", "")

    # Contributor role -> 403 Forbidden
    contrib_token = _create_user_with_token(db, "contributor")
    for protected_path in ["/review", "/export", "/docs", "/openapi.json"]:
        resp = await client.get(
            protected_path,
            headers={"Authorization": f"Bearer {contrib_token}"},
            follow_redirects=False,
        )
        assert resp.status_code == 403

    # Reviewer role -> 200 OK
    reviewer_token = _create_user_with_token(db, "reviewer")
    for protected_path in ["/review", "/export", "/docs", "/redoc", "/openapi.json"]:
        resp = await client.get(
            protected_path,
            headers={"Authorization": f"Bearer {reviewer_token}"},
            follow_redirects=False,
        )
        assert resp.status_code == 200


@pytest.mark.asyncio
async def test_admin_promotes_contributor_to_reviewer(client: AsyncClient, db: Session):
    """Verify /admin/users is admin-only and promotes contributors cleanly to reviewers."""
    suffix = uuid.uuid4().hex[:8]
    contrib_name = f"promote_cand_{suffix}"
    await client.post(
        "/auth/register",
        data={
            "username": contrib_name,
            "email": f"{contrib_name}@injibara.edu.et",
            "password": "password123",
            "confirm_password": "password123",
        },
        follow_redirects=False,
    )
    cand = db.query(User).filter(User.username == contrib_name).first()
    assert cand is not None
    assert cand.role == "contributor"

    # Clear registration session cookie so unauthenticated & Bearer-header requests are isolated
    client.cookies.clear()

    # Unauthenticated -> 303 redirect to login; contributor/reviewer -> 403
    unauth_resp = await client.get("/admin/users", follow_redirects=False)
    assert unauth_resp.status_code == 303

    contrib_token = create_access_token({"sub": cand.username, "role": cand.role})
    forbidden_resp = await client.get(
        "/admin/users",
        headers={"Authorization": f"Bearer {contrib_token}"},
        follow_redirects=False,
    )
    assert forbidden_resp.status_code == 403

    # Admin accesses /admin/users and promotes contributor to reviewer
    admin_token = _create_user_with_token(db, "admin")
    admin_headers = {"Authorization": f"Bearer {admin_token}"}
    page_resp = await client.get("/admin/users", headers=admin_headers)
    assert page_resp.status_code == 200
    assert contrib_name in page_resp.text

    promote_resp = await client.post(
        f"/admin/users/{cand.id}/role",
        data={"role": "reviewer"},
        headers=admin_headers,
        follow_redirects=False,
    )
    assert promote_resp.status_code == 303

    db.expire_all()
    promoted = db.query(User).filter(User.id == cand.id).first()
    assert promoted.role == "reviewer"

    # Promoted user can now access /review
    new_token = create_access_token({"sub": promoted.username, "role": promoted.role})
    rev_resp = await client.get(
        "/review",
        headers={"Authorization": f"Bearer {new_token}"},
        follow_redirects=False,
    )
    assert rev_resp.status_code == 200
