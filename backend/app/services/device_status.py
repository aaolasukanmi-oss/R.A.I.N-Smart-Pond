from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy import desc
from sqlalchemy.orm import Session

from app.models.devices import DeviceReading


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
    query = db.query(DeviceReading.timestamp).filter(DeviceReading.device_id == device_id)
    if paired_at is not None:
        query = query.filter(DeviceReading.timestamp >= paired_at)
    return query.order_by(desc(DeviceReading.timestamp)).scalar()
