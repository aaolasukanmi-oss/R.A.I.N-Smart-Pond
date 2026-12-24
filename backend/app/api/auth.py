import hashlib
import secrets
from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordRequestForm
from sqlalchemy import func, text
from sqlalchemy.orm import Session
from app.core.database import get_db
from app.core.rate_limit import rate_limiter
from app.core.security import (
    get_password_hash,
    verify_password,
    create_access_token,
    get_current_user,
    require_admin
)
from app.models.user import User
from app.models.pond import Farm
from app.schemas.auth import (
    AdminRegisterRequest,
    StaffCreateRequest,
    ResetPasswordRequest,
    UserResponse,
    TokenResponse
)

router = APIRouter(prefix="/api/auth", tags=["Authentication & Role Management"])


def generate_recovery_code() -> str:
    part1 = secrets.token_hex(2).upper()
    part2 = secrets.token_hex(2).upper()
    return f"RAIN-{part1}-{part2}"


@router.post("/register-admin")
def register_admin(payload: AdminRegisterRequest, db: Session = Depends(get_db)):
    dialect = db.get_bind().dialect.name
    if dialect == "postgresql":
        db.execute(text("LOCK TABLE users IN EXCLUSIVE MODE"))
    elif dialect == "sqlite":
        db.execute(text("BEGIN IMMEDIATE"))

    if db.query(User.id).first() is not None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Admin registration is closed. Ask an existing administrator to create your account."
        )

    normalized_username = payload.username.strip().lower()
    existing_user = db.query(User).filter(func.lower(User.username) == normalized_username).first()
    if existing_user:
        raise HTTPException(status_code=400, detail="Username is already taken.")

    recovery_code = generate_recovery_code()

    # 1. Create the admin user first so we have new_admin.id
    new_admin = User(
        username=normalized_username,
        hashed_password=get_password_hash(payload.password),
        recovery_code_hash=get_password_hash(recovery_code.strip().upper()),
        role="admin",
        farm_id=None
    )
    db.add(new_admin)
    db.flush()  # Assigns new_admin.id before committing

    # 2. Create the farm with admin_id set
    new_farm = Farm(
        name=payload.farm_name,
        admin_id=new_admin.id
    )
    db.add(new_farm)
    db.flush()  # Assigns new_farm.id

    # 3. Link the admin back to the farm and commit both together
    new_admin.farm_id = new_farm.id
    db.commit()
    db.refresh(new_admin)

    access_token = create_access_token(data={"sub": new_admin.username, "role": new_admin.role})

    return {
        "access_token": access_token,
        "token_type": "bearer",
        "recovery_code": recovery_code,
        "user": new_admin
    }

@router.post("/reset-password")
def reset_password(
    payload: ResetPasswordRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    normalized_username = payload.username.strip().lower()
    client_ip = request.client.host if request.client else "unknown"
    username_hash = hashlib.sha256(normalized_username.encode("utf-8")).hexdigest()
    rate_keys = (f"reset:ip:{client_ip}", f"reset:username:{username_hash}")
    attempt_id = rate_limiter.check(
        rate_keys,
        limit=5,
        window_seconds=15 * 60,
        detail="Too many reset attempts. Try again in 15 minutes.",
    )
    user = db.query(User).filter(func.lower(User.username) == normalized_username).first()
    if not user or not user.recovery_code_hash:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid username or recovery code."
        )

    normalized_code = payload.recovery_code.strip().upper()
    if not verify_password(normalized_code, user.recovery_code_hash):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid username or recovery code."
        )

    new_recovery_code = generate_recovery_code()
    user.hashed_password = get_password_hash(payload.new_password)
    user.recovery_code_hash = get_password_hash(new_recovery_code)

    db.commit()
    db.refresh(user)
    rate_limiter.release(rate_keys, attempt_id)

    return {
        "message": "Password has been reset successfully.",
        "new_recovery_code": new_recovery_code
    }


@router.post("/login", response_model=TokenResponse)
def login(
    request: Request,
    form_data: OAuth2PasswordRequestForm = Depends(),
    db: Session = Depends(get_db),
):
    # Note: OAuth2PasswordRequestForm uses 'username' field for the user's username
    normalized_username = form_data.username.strip().lower()
    client_ip = request.client.host if request.client else "unknown"
    username_hash = hashlib.sha256(normalized_username.encode("utf-8")).hexdigest()
    rate_keys = (
        f"login:ip:{client_ip}",
        f"login:username:{username_hash}",
    )
    attempt_time = rate_limiter.check(
        rate_keys,
        limit=5,
        window_seconds=15 * 60,
        detail="Too many login attempts. Try again in 15 minutes.",
    )
    user = db.query(User).filter(func.lower(User.username) == normalized_username).first()
    if not user or not verify_password(form_data.password, user.hashed_password):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect username or password."
        )

    access_token = create_access_token(data={"sub": user.username, "role": user.role})
    rate_limiter.release(rate_keys, attempt_time)
    return {
        "access_token": access_token,
        "token_type": "bearer",
        "role": user.role,
        "username": user.username,
    }
    
@router.post("/create-staff", response_model=UserResponse, status_code=status.HTTP_201_CREATED)
def create_staff_account(
    payload: StaffCreateRequest,
    db: Session = Depends(get_db),
    current_admin: User = Depends(require_admin)
):
    full_name = payload.full_name.strip()
    if not full_name:
        raise HTTPException(status_code=400, detail="Full name is required.")

    if payload.role.lower() not in ["manager", "farmer"]:
        raise HTTPException(
            status_code=400,
            detail="Staff role must be either 'manager' or 'farmer'."
        )

    normalized_username = payload.username.strip().lower()
    existing_user = db.query(User).filter(func.lower(User.username) == normalized_username).first()
    if existing_user:
        raise HTTPException(status_code=400, detail="Username is already registered.")

    new_staff = User(
        full_name=payload.full_name,
        username=normalized_username,
        hashed_password=get_password_hash(payload.password),
        role=payload.role.lower(),
        farm_id=current_admin.farm_id,
    )
    db.add(new_staff)
    db.commit()
    db.refresh(new_staff)
    return new_staff


@router.get("/me", response_model=UserResponse)
def get_my_profile(current_user: User = Depends(get_current_user)):
    return current_user