from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy import desc, or_
from sqlalchemy.orm import Session

from app.models.devices import Device, DeviceReading


DEVICE_ONLINE_WINDOW = timedelta(minutes=5)


def connection_status(last_seen_at: Optional[datetime], now: Optional[datetime] = None) -> str:
    if last_seen_at is None:
        return "Never connected"

    current_time = now or datetime.now(timezone.utc)
    timestamp = (
        last_seen_at.replace(tzinfo=timezone.utc)
        if last_seen_at.tzinfo is None
        else last_seen_at
    )
    age = current_time - timestamp
    return "Online" if timedelta(0) <= age <= DEVICE_ONLINE_WINDOW else "Offline"


def latest_device_reading(
    db: Session,
    device_id: str,
    paired_at: Optional[datetime] = None,
) -> Optional[datetime]:
    query = db.query(DeviceReading.timestamp).filter(
        DeviceReading.device_id == device_id,
        or_(DeviceReading.is_demo.is_(False), DeviceReading.is_demo.is_(None)),
    )
    if paired_at is not None:
        query = query.filter(DeviceReading.timestamp >= paired_at)
    return query.order_by(desc(DeviceReading.timestamp)).limit(1).scalar()


def pond_device_reading_state(
    db: Session,
    pond_id: int,
) -> tuple[bool, Optional[datetime]]:
    devices = db.query(Device).filter(
        Device.pond_id == pond_id,
        Device.status == "paired",
    ).all()
    if not devices:
        return False, None

    timestamps = [
        latest_device_reading(db, device.device_id, device.paired_at)
        for device in devices
    ]
    timestamps = [timestamp for timestamp in timestamps if timestamp is not None]
    return True, max(timestamps) if timestamps else None
