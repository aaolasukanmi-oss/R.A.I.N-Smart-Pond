import hashlib
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, or_, select, text
from sqlalchemy.orm import Session

from app.models.devices import Device
from app.models.security_event import SecurityEvent
from app.models.user import User

SUSPICIOUS_EVENT_TYPES = ("unprovisioned_device", "invalid_device_key")
EVENT_THRESHOLD = 5
EVENT_WINDOW = timedelta(minutes=10)
IP_BLOCK_DURATION = timedelta(minutes=15)


def is_ingest_ip_blocked(
    db: Session,
    source_ip: str,
    now: datetime | None = None,
) -> bool:
    now = now or datetime.now(timezone.utc)
    return db.query(SecurityEvent.id).filter(
        SecurityEvent.event_type == "ip_blocked",
        SecurityEvent.source_ip == source_ip,
        SecurityEvent.time > now - IP_BLOCK_DURATION,
    ).first() is not None


def record_suspicious_attempt(
    db: Session,
    event_type: str,
    device_id: str,
    source_ip: str,
    details: str,
    now: datetime | None = None,
    farm_id: int | None = None,
) -> bool:
    now = now or datetime.now(timezone.utc)
    # Attribute the attempt to the farm that owns this device ID, when one does.
    if farm_id is None:
        device = db.query(Device).filter(Device.device_id == device_id).first()
        farm_id = device.farm_id if device is not None else None
        if farm_id is None and device is not None and device.created_by is not None:
            creator = db.query(User).filter(User.id == device.created_by).first()
            farm_id = creator.farm_id if creator is not None else None
    if db.get_bind().dialect.name == "postgresql":
        # Serialize threshold checks across workers sharing the same database.
        for identity in sorted((f"ip:{source_ip}", f"device:{device_id}")):
            digest = hashlib.sha256(identity.encode("utf-8")).digest()
            db.execute(
                text("SELECT pg_advisory_xact_lock(:key_one, :key_two)"),
                {
                    "key_one": int.from_bytes(digest[:4], "big", signed=True),
                    "key_two": int.from_bytes(digest[4:8], "big", signed=True),
                },
            )

    db.add(SecurityEvent(
        time=now,
        event_type=event_type,
        device_id_attempted=device_id,
        source_ip=source_ip,
        details=details,
        farm_id=farm_id,
    ))
    db.flush()

    window_start = now - EVENT_WINDOW
    attempt_filter = (
        SecurityEvent.event_type.in_(SUSPICIOUS_EVENT_TYPES),
        SecurityEvent.time > window_start,
    )
    ip_count = db.query(func.count(SecurityEvent.id)).filter(
        *attempt_filter,
        SecurityEvent.source_ip == source_ip,
    ).scalar() or 0
    device_count = db.query(func.count(SecurityEvent.id)).filter(
        *attempt_filter,
        SecurityEvent.device_id_attempted == device_id,
    ).scalar() or 0

    threshold_reasons = []
    if ip_count >= EVENT_THRESHOLD:
        threshold_reasons.append("source IP")
    if device_count >= EVENT_THRESHOLD:
        threshold_reasons.append("device ID")

    if threshold_reasons:
        already_blocked = is_ingest_ip_blocked(db, source_ip, now)
        if not already_blocked:
            db.add(SecurityEvent(
                time=now,
                event_type="ip_blocked",
                device_id_attempted=device_id,
                source_ip=source_ip,
                details=(
                    f"Repeated suspicious activity by {', '.join(threshold_reasons)}; "
                    "ingest blocked for 15 minutes."
                ),
                farm_id=farm_id,
            ))
    db.commit()
    return bool(threshold_reasons)


def farm_event_filter(farm_id: int):
    """Security events belong to the farm that owns the device they mention."""
    if farm_id is None:
        return SecurityEvent.id.is_(None)
    device_ids = select(Device.device_id).where(Device.farm_id == farm_id)
    return or_(
        SecurityEvent.farm_id == farm_id,
        SecurityEvent.device_id_attempted.in_(device_ids),
    )
