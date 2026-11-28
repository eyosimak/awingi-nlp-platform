"""
Awingi NLP Platform — Authentication Dependencies & RBAC
"""

import os
from typing import List, Optional
from urllib.parse import urlparse
from fastapi import Depends, HTTPException, Request, status
from sqlalchemy.orm import Session
from src.platform.database import get_db
from src.platform.models import User
from src.platform.auth.security import decode_access_token, get_password_hash


class AuthRedirectException(Exception):
    """
    Raised by page-level RBAC dependencies when an unauthenticated user
    requests a protected page and should be redirected to /auth/login.
    """

    def __init__(self, next_url: str = "/"):
        self.next_url = safe_next_url(next_url)
        super().__init__(f"Authentication required for {self.next_url}")


def safe_next_url(next_url: Optional[str], fallback: str = "/") -> str:
    """
    Validate redirect target to allow only local relative paths (prevents open redirects).
    """
    if not next_url:
        return fallback
    candidate = next_url.strip()
    if not candidate.startswith("/") or candidate.startswith("//") or "\\" in candidate:
        return fallback
    parsed = urlparse(candidate)
    if parsed.scheme or parsed.netloc:
        return fallback
    return candidate


def _request_next_target(request: Request) -> str:
    path = request.url.path or "/"
    if request.url.query:
        return safe_next_url(f"{path}?{request.url.query}")
    return safe_next_url(path)


def get_token_from_request(request: Request) -> Optional[str]:
    """
    Extract JWT token from either HTTP-only cookie or Authorization: Bearer header.
    """
    token = request.cookies.get("access_token")
    if token:
        if token.startswith("Bearer "):
            token = token[7:]
        return token

    auth_header = request.headers.get("Authorization")
    if auth_header and auth_header.startswith("Bearer "):
        return auth_header[7:]

    return None


def get_current_user_optional(
    request: Request,
    db: Session = Depends(get_db),
) -> Optional[User]:
    """
    Extract and return authenticated User, or None if guest/unauthenticated.
    """
    token = get_token_from_request(request)
    if not token:
        return None

    payload = decode_access_token(token)
    if not payload:
        return None

    username: Optional[str] = payload.get("sub")
    if not username:
        return None

    return db.query(User).filter(User.username == username, User.is_active == True).first()


def get_current_user(
    request: Request,
    db: Session = Depends(get_db),
) -> User:
    """
    FastAPI dependency requiring an authenticated user.
    Raises HTTP 401 if token is missing or invalid.
    """
    user = get_current_user_optional(request, db)
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication credentials were not provided or have expired",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return user


def require_role(allowed_roles: List[str]):
    """
    Role-based authorization dependency factory for API endpoints.
    Admins automatically satisfy all role requirements.
    """
    def role_checker(user: User = Depends(get_current_user)) -> User:
        if user.role == "admin" or user.role in allowed_roles:
            return user
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Operation requires one of the following roles: {', '.join(allowed_roles)}",
        )
    return role_checker


def require_authorized_page(allowed_roles: List[str], redirect_unauthenticated: bool = True):
    """
    RBAC dependency for protected platform sections (Review Corpus, Export Dataset, API Docs).
    - If unauthenticated: redirects browser navigation to /auth/login?next=... (or raises 401 for non-HTML API callers when redirect_unauthenticated=False).
    - If authenticated without required role: raises HTTP 403.
    """
    def checker(
        request: Request,
        db: Session = Depends(get_db),
    ) -> User:
        user = get_current_user_optional(request, db)
        if not user:
            accept = request.headers.get("accept", "")
            if redirect_unauthenticated or "text/html" in accept:
                raise AuthRedirectException(next_url=_request_next_target(request))
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Authentication credentials were not provided or have expired",
                headers={"WWW-Authenticate": "Bearer"},
            )

        if user.role == "admin" or user.role in allowed_roles:
            return user

        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=f"Access restricted to authorized roles: {', '.join(allowed_roles)}",
        )

    return checker


def bootstrap_default_admin(db: Session) -> User:
    """
    Ensure an initial administrator exists for system administration.
    Supports ADMIN_USERNAME / ADMIN_PASSWORD environment overrides.
    """
    admin_username = os.getenv("ADMIN_USERNAME", "admin").strip() or "admin"
    admin_password = os.getenv("ADMIN_PASSWORD", "admin123")
    admin = db.query(User).filter(User.username == admin_username).first()
    if not admin:
        admin = User(
            username=admin_username,
            email=f"{admin_username}@awingi.edu.et",
            password_hash=get_password_hash(admin_password),
            role="admin",
            is_active=True,
        )
        db.add(admin)
        db.commit()
        db.refresh(admin)
    return admin
