import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from app.core.database import get_db
from app.core.security import get_current_user, require_admin
from app.models.devices import Device, PairingAttempt
from app.models.pond import Farm, Pond
from app.models.user import User
from app.services.assessment_engine import evaluate_pond_health
from app.services.device_status import connection_status, latest_device_reading

router = APIRouter(prefix="/api/devices", tags=["Device Pairing"])

PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
PAIRING_WINDOW = timedelta(minutes=15)
PAIRING_ATTEMPT_LIMIT = 5


class DeviceBatchCreate(BaseModel):
    count: int = Field(default=1, ge=1, le=10)


class DevicePairRequest(BaseModel):
    device_id: str = Field(min_length=1, max_length=32)
    pairing_code: str = Field(min_length=1, max_length=32)
    pond_id: int


def _hash_secret(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _new_pairing_code() -> str:
    chars = "".join(secrets.choice(PAIRING_ALPHABET) for _ in range(16))
    return "-".join(chars[index:index + 4] for index in range(0, 16, 4))


def _normalize_pairing_code(value: str) -> str:
    return "".join(char for char in value.upper() if char.isalnum())


def _admin_owns_farm(db: Session, user: User, farm_id: int) -> bool:
    return user.role == "admin" and (
        user.farm_id == farm_id
        or db.query(Farm.id).filter(Farm.id == farm_id, Farm.admin_id == user.id).first() is not None
    )


def _user_can_manage_pond(db: Session, user: User, pond: Pond) -> bool:
    if _admin_owns_farm(db, user, pond.farm_id):
        return True
    if user.farm_id is not None and user.farm_id != pond.farm_id:
        return False
    if user.role == "farmer":
        return pond.farmer_id == user.id
    if user.role == "manager":
        return pond.manager_id == user.id
    return False


def _admin_can_manage_device(db: Session, admin: User, device: Device) -> bool:
    if device.created_by == admin.id:
        return True
    if admin.farm_id is None:
        return False
    if device.farm_id == admin.farm_id:
        return True
    return db.query(User.id).filter(
        User.id == device.created_by,
        User.farm_id == admin.farm_id,
    ).first() is not None


def _device_pairing_owner_admin_id(db: Session, device: Device) -> int:
    paired_admin_id = db.query(User.id).filter(
        User.id == device.paired_by,
        User.role == "admin",
    ).scalar()
    return paired_admin_id if paired_admin_id is not None else device.created_by


def _device_result(device: Device, db: Session) -> dict:
    return {
        "device_id": device.device_id,
        "status": connection_status(device.last_seen_at),
        "pairing_status": device.status,
        "pond_id": device.pond_id,
        "farm_id": device.farm_id,
        "paired_at": device.paired_at,
        "last_seen_at": device.last_seen_at,
        "last_reading_at": latest_device_reading(
            db,
            device.device_id,
            device.paired_at if device.status == "paired" else None,
        ),
    }


@router.post("/", status_code=status.HTTP_201_CREATED)
def create_devices(
    payload: DeviceBatchCreate,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    created = []
    for _ in range(payload.count):
        while True:
            device_id = f"RAIN-{secrets.token_hex(3).upper()}"
            if db.query(Device.device_id).filter(Device.device_id == device_id).first() is None:
                break

        device_key = secrets.token_urlsafe(32)
        pairing_code = _new_pairing_code()
        db.add(Device(
            device_id=device_id,
            device_key_hash=_hash_secret(device_key),
            pairing_code_hash=_hash_secret(_normalize_pairing_code(pairing_code)),
            status="unpaired",
            farm_id=admin.farm_id,
            created_by=admin.id,
        ))
        created.append({
            "device_id": device_id,
            "device_key": device_key,
            "pairing_code": pairing_code,
        })

    db.commit()
    return {"devices": created}


@router.get("/")
def list_devices(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if current_user.role == "admin":
        ownership_filters = [Device.created_by == current_user.id]
        if current_user.farm_id is not None:
            ownership_filters.append(Device.farm_id == current_user.farm_id)
            ownership_filters.append(Device.created_by.in_(
                select(User.id).where(User.farm_id == current_user.farm_id)
            ))
        devices = db.query(Device).filter(
            or_(*ownership_filters)
        ).order_by(Device.created_at.desc()).all()
    elif current_user.role in {"farmer", "manager"}:
        assignment_column = Pond.farmer_id if current_user.role == "farmer" else Pond.manager_id
        pond_filters = [assignment_column == current_user.id]
        if current_user.farm_id is not None:
            pond_filters.append(Pond.farm_id == current_user.farm_id)
        accessible_ponds = select(Pond.id).where(*pond_filters)
        devices = db.query(Device).filter(
            Device.status == "paired",
            Device.pond_id.in_(accessible_ponds),
        ).order_by(Device.created_at.desc()).all()
    else:
        devices = []

    pond_ids = {device.pond_id for device in devices if device.pond_id is not None}
    ponds = {
        pond.id: pond
        for pond in db.query(Pond).filter(Pond.id.in_(pond_ids)).all()
    } if pond_ids else {}
    return [
        {
            **_device_result(device, db),
            "pond_name": ponds[device.pond_id].name if device.pond_id in ponds else None,
            "pond_code": ponds[device.pond_id].pond_id_code if device.pond_id in ponds else None,
            "pairing_code_available": device.pairing_code_hash is not None,
            "can_issue_pairing_code": (
                current_user.role == "admin"
                and _admin_can_manage_device(db, current_user, device)
            ),
            "can_unpair_device": (
                current_user.role == "admin"
                and device.status == "paired"
                and _device_pairing_owner_admin_id(db, device) == current_user.id
            ),
        }
        for device in devices
    ]


def _user_can_read_device(db: Session, user: User, device: Device) -> bool:
    """Read access mirrors list_devices: the owning farm's admins, the admin
    who created the device, and the manager / farmer assigned to its pond."""
    if user.role == "admin":
        return _admin_can_manage_device(db, user, device)
    if user.role not in {"farmer", "manager"} or device.pond_id is None or device.status != "paired":
        return False
    pond = db.query(Pond).filter(Pond.id == device.pond_id).first()
    if pond is None:
        return False
    if user.farm_id is not None and user.farm_id != pond.farm_id:
        return False
    if user.role == "farmer":
        return pond.farmer_id == user.id
    return pond.manager_id == user.id


@router.get("/status/{device_id}")
def get_device_status(
    device_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    device = db.query(Device).filter(
        Device.device_id == device_id.strip().upper()
    ).first()
    # Missing and not-yours answer alike, so a device id cannot be probed.
    if device is None or not _user_can_read_device(db, current_user, device):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Device ID not found.")
    return _device_result(device, db)


@router.post("/pair")
def pair_device(
    payload: DevicePairRequest,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    pond = db.query(Pond).filter(Pond.id == payload.pond_id).first()
    if pond is None or not _user_can_manage_pond(db, admin, pond):
        raise HTTPException(status_code=404, detail="Pond not found or unavailable.")

    now = datetime.now(timezone.utc)
    window_start = now - PAIRING_WINDOW
    db.query(User.id).filter(User.id == admin.id).with_for_update().first()
    db.query(PairingAttempt).filter(
        PairingAttempt.user_id == admin.id,
        PairingAttempt.attempted_at < now - timedelta(days=1),
    ).delete(synchronize_session=False)
    recent_attempts = db.query(PairingAttempt).filter(
        PairingAttempt.user_id == admin.id,
        PairingAttempt.attempted_at >= window_start,
    ).count()
    if recent_attempts >= PAIRING_ATTEMPT_LIMIT:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many incorrect pairing attempts. Try again in 15 minutes.",
        )

    device_id = payload.device_id.strip().upper()
    device = db.query(Device).filter(Device.device_id == device_id).with_for_update().first()
    if device is None:
        db.add(PairingAttempt(user_id=admin.id, attempted_at=now))
        db.commit()
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Device ID not found.",
        )
    if device.status == "paired":
        detail = (
            "Device is already paired to another admin. The admin who paired it must "
            "unpair it before it can be paired again."
            if device.paired_by is not None and device.paired_by != admin.id
            else "Device is already paired. Unpair it before pairing it again."
        )
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)
    if device.status == "revoked":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid device ID or pairing code.")

    submitted_code_hash = _hash_secret(_normalize_pairing_code(payload.pairing_code))
    valid_code = (
        device.pairing_code_hash is not None
        and hmac.compare_digest(submitted_code_hash, device.pairing_code_hash)
    )
    if not valid_code:
        db.add(PairingAttempt(user_id=admin.id, attempted_at=now))
        db.commit()
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Wrong pairing code.")

    result = db.query(Device).filter(
        Device.device_id == device.device_id,
        Device.status == "unpaired",
        Device.pairing_code_hash == device.pairing_code_hash,
    ).update({
        Device.status: "paired",
        Device.pond_id: pond.id,
        Device.farm_id: pond.farm_id,
        Device.paired_by: admin.id,
        Device.paired_at: now,
        Device.pairing_code_hash: None,
    }, synchronize_session=False)
    if result != 1:
        db.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Device is already paired.")

    db.commit()
    device = db.query(Device).filter(Device.device_id == device.device_id).first()
    evaluate_pond_health(pond, db)
    db.refresh(device)
    return _device_result(device, db)


@router.delete("/{device_id}")
def unpair_device(
    device_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    # Unpairing is destructive: only an admin bound to the device's farm, and
    # only when they are the admin who paired it, may remove it.
    device = db.query(Device).filter(Device.device_id == device_id.strip().upper()).with_for_update().first()
    if device is None or device.status != "paired" or device.pond_id is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Paired device not found.")

    pond = db.query(Pond).filter(Pond.id == device.pond_id).first()
    if pond is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Paired device not found.")
    if (
        current_user.role != "admin"
        or not _admin_owns_farm(db, current_user, device.farm_id)
        or _device_pairing_owner_admin_id(db, device) != current_user.id
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only the admin who paired this device can unpair it.",
        )

    device.status = "unpaired"
    device.pond_id = None
    device.farm_id = None
    device.paired_by = None
    device.paired_at = None
    device.pairing_code_hash = None
    db.commit()
    evaluate_pond_health(pond, db)
    return {"message": "Device removed from pond. An administrator must issue a new pairing code before it can be paired again."}


@router.post("/{device_id}/pairing-code")
def issue_pairing_code(
    device_id: str,
    db: Session = Depends(get_db),
    admin: User = Depends(require_admin),
):
    device = db.query(Device).filter(Device.device_id == device_id.strip().upper()).with_for_update().first()
    if (
        device is None
        or not _admin_can_manage_device(db, admin, device)
        or device.status != "unpaired"
    ):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unpaired device not found.")

    pairing_code = _new_pairing_code()
    device.pairing_code_hash = _hash_secret(_normalize_pairing_code(pairing_code))
    db.commit()
    return {"device_id": device.device_id, "pairing_code": pairing_code}
