"""
Awingi NLP Platform — Administrator User Management Routes
Allows admins to promote contributors to reviewers, manage roles, and toggle account status.
"""

from typing import Optional
from urllib.parse import quote_plus
from fastapi import APIRouter, Depends, Form, HTTPException, Request, status
from fastapi.responses import HTMLResponse, RedirectResponse
from sqlalchemy.orm import Session
from src.platform.database import get_db
from src.platform.models import User
from src.platform.templates import templates
from src.platform.auth.dependencies import require_authorized_page

router = APIRouter(prefix="/admin", tags=["admin"])

ALLOWED_ROLES = {"contributor", "reviewer", "admin"}


@router.get("/users", response_class=HTMLResponse)
async def list_users_page(
    request: Request,
    message: Optional[str] = None,
    error: Optional[str] = None,
    db: Session = Depends(get_db),
    user: User = Depends(require_authorized_page(["admin"])),
):
    """Render the administrator user and role promotion dashboard."""
    users = db.query(User).order_by(User.created_at.desc()).all()
    role_counts = {
        "total": len(users),
        "contributor": sum(1 for u in users if u.role == "contributor"),
        "reviewer": sum(1 for u in users if u.role == "reviewer"),
        "admin": sum(1 for u in users if u.role == "admin"),
    }

    return templates.TemplateResponse(
        request=request,
        name="admin_users.html",
        context={
            "users_list": users,
            "role_counts": role_counts,
            "message": message,
            "error": error,
            "user": user,
        },
    )


@router.post("/users/{user_id}/role")
async def update_user_role(
    user_id: str,
    role: str = Form(...),
    db: Session = Depends(get_db),
    current_admin: User = Depends(require_authorized_page(["admin"])),
):
    """Promote or assign a role (contributor, reviewer, admin) to an existing account."""
    clean_role = role.strip().lower()
    if clean_role not in ALLOWED_ROLES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid role '{role}'. Allowed roles: contributor, reviewer, admin.",
        )

    target_user = db.query(User).filter(User.id == user_id).first()
    if not target_user:
        raise HTTPException(status_code=404, detail="User not found")

    if target_user.id == current_admin.id and clean_role != "admin":
        err = quote_plus("You cannot demote your own active admin account.")
        return RedirectResponse(url=f"/admin/users?error={err}", status_code=status.HTTP_303_SEE_OTHER)

    previous_role = target_user.role
    target_user.role = clean_role
    db.commit()

    msg = quote_plus(
        f"Updated {target_user.username} role from {previous_role} to {clean_role}."
    )
    return RedirectResponse(url=f"/admin/users?message={msg}", status_code=status.HTTP_303_SEE_OTHER)


@router.post("/users/{user_id}/toggle-active")
async def toggle_user_active(
    user_id: str,
    db: Session = Depends(get_db),
    current_admin: User = Depends(require_authorized_page(["admin"])),
):
    """Activate or deactivate a platform user account."""
    target_user = db.query(User).filter(User.id == user_id).first()
    if not target_user:
        raise HTTPException(status_code=404, detail="User not found")

    if target_user.id == current_admin.id:
        err = quote_plus("You cannot deactivate your own admin session.")
        return RedirectResponse(url=f"/admin/users?error={err}", status_code=status.HTTP_303_SEE_OTHER)

    target_user.is_active = not bool(target_user.is_active)
    db.commit()

    state_label = "activated" if target_user.is_active else "deactivated"
    msg = quote_plus(f"Account {target_user.username} has been {state_label}.")
    return RedirectResponse(url=f"/admin/users?message={msg}", status_code=status.HTTP_303_SEE_OTHER)
