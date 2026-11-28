"""
Awingi NLP Platform — Authentication Web & API Routes
"""

import os
import re
from typing import Optional
from fastapi import APIRouter, Depends, Form, Request, status
from fastapi.responses import HTMLResponse, RedirectResponse
from sqlalchemy.orm import Session
from src.platform.database import get_db
from src.platform.models import User
from src.platform.templates import templates
from src.platform.auth.security import create_access_token, get_password_hash, verify_password
from src.platform.auth.dependencies import (
    bootstrap_default_admin,
    get_current_user_optional,
    safe_next_url,
)

router = APIRouter(prefix="/auth", tags=["auth"])

USERNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{3,50}$")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def _set_session_cookie(response: RedirectResponse, token: str) -> None:
    response.set_cookie(
        key="access_token",
        value=token,
        httponly=True,
        max_age=60 * 60 * 24,  # 24 hours
        samesite="lax",
        secure=bool(os.getenv("VERCEL")),
    )


@router.get("/login", response_class=HTMLResponse)
async def login_page(
    request: Request,
    next: str = "/",
    reason: Optional[str] = None,
    current_user: Optional[User] = Depends(get_current_user_optional),
):
    """Render login form. If already authenticated, redirect to safe next target."""
    target = safe_next_url(next)
    if current_user:
        return RedirectResponse(url=target, status_code=status.HTTP_303_SEE_OTHER)
    return templates.TemplateResponse(
        request=request,
        name="login.html",
        context={
            "next": target,
            "reason": reason,
            "username_value": "",
            "error": None,
            "user": None,
        },
    )


@router.post("/login")
async def login_submit(
    request: Request,
    username: str = Form(...),
    password: str = Form(...),
    next: str = Form("/"),
    db: Session = Depends(get_db),
):
    """Validate username or email + password and issue an HTTP-only JWT cookie."""
    target = safe_next_url(next)
    identifier = username.strip()

    # Lazy bootstrap if database has zero users yet (serverless cold start safety)
    if db.query(User).count() == 0:
        bootstrap_default_admin(db)

    user = (
        db.query(User)
        .filter((User.username == identifier) | (User.email == identifier.lower()))
        .first()
    )
    if not user or not verify_password(password, user.password_hash):
        return templates.TemplateResponse(
            request=request,
            name="login.html",
            context={
                "next": target,
                "reason": None,
                "username_value": identifier,
                "error": "Invalid username/email or password.",
                "user": None,
            },
            status_code=status.HTTP_400_BAD_REQUEST,
        )

    if not user.is_active:
        return templates.TemplateResponse(
            request=request,
            name="login.html",
            context={
                "next": target,
                "reason": None,
                "username_value": identifier,
                "error": "Account is inactive. Please contact an administrator.",
                "user": None,
            },
            status_code=status.HTTP_403_FORBIDDEN,
        )

    token = create_access_token(data={"sub": user.username, "role": user.role})
    response = RedirectResponse(url=target, status_code=status.HTTP_303_SEE_OTHER)
    _set_session_cookie(response, token)
    return response


@router.get("/register", response_class=HTMLResponse)
async def register_page(
    request: Request,
    next: str = "/",
    reason: Optional[str] = None,
    current_user: Optional[User] = Depends(get_current_user_optional),
):
    """Render registration form."""
    target = safe_next_url(next)
    if current_user:
        return RedirectResponse(url=target, status_code=status.HTTP_303_SEE_OTHER)
    return templates.TemplateResponse(
        request=request,
        name="register.html",
        context={
            "next": target,
            "reason": reason,
            "username_value": "",
            "email_value": "",
            "error": None,
            "user": None,
        },
    )


@router.post("/register")
async def register_submit(
    request: Request,
    username: str = Form(...),
    email: str = Form(...),
    password: str = Form(...),
    confirm_password: Optional[str] = Form(default=None),
    next: str = Form("/"),
    db: Session = Depends(get_db),
):
    """Create new reviewer account, authenticate immediately, and redirect to next."""
    clean_username = username.strip()
    clean_email = email.strip().lower()
    target = safe_next_url(next)

    def _error_response(msg: str):
        return templates.TemplateResponse(
            request=request,
            name="register.html",
            context={
                "next": target,
                "reason": None,
                "username_value": clean_username,
                "email_value": clean_email,
                "error": msg,
                "user": None,
            },
            status_code=status.HTTP_400_BAD_REQUEST,
        )

    if len(clean_username) < 3 or not USERNAME_RE.match(clean_username):
        return _error_response(
            "Username must be 3–50 characters and contain only letters, numbers, '.', '_', or '-'."
        )

    if not EMAIL_RE.match(clean_email) or len(clean_email) > 100:
        return _error_response("Please enter a valid email address.")

    if len(password) < 6:
        return _error_response("Password must be at least 6 characters long.")

    if confirm_password is not None and password != confirm_password:
        return _error_response("Passwords do not match. Please re-enter them carefully.")

    existing_username = db.query(User).filter(User.username == clean_username).first()
    if existing_username:
        return _error_response("Username is already registered. Please choose another or sign in.")

    existing_email = db.query(User).filter(User.email == clean_email).first()
    if existing_email:
        return _error_response("Email address is already registered. Please sign in instead.")

    # Ensure default admin exists; newly registered accounts start as authorized reviewers
    user_count = db.query(User).count()
    assigned_role = "admin" if user_count == 0 else "reviewer"

    new_user = User(
        username=clean_username,
        email=clean_email,
        password_hash=get_password_hash(password),
        role=assigned_role,
        is_active=True,
    )
    db.add(new_user)
    db.commit()
    db.refresh(new_user)

    token = create_access_token(data={"sub": new_user.username, "role": new_user.role})
    response = RedirectResponse(url=target, status_code=status.HTTP_303_SEE_OTHER)
    _set_session_cookie(response, token)
    return response


@router.get("/logout")
@router.post("/logout")
async def logout():
    """Clear session cookie and redirect to login."""
    response = RedirectResponse(url="/auth/login", status_code=status.HTTP_303_SEE_OTHER)
    response.delete_cookie(key="access_token")
    return response
