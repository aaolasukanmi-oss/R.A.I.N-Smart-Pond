from datetime import datetime, timezone

from sqlalchemy import Column, DateTime, ForeignKey, Integer, String, Text

from app.core.database import Base


class SecurityEvent(Base):
    __tablename__ = "security_events"

    id = Column(Integer, primary_key=True, index=True)
    time = Column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
        index=True,
    )
    event_type = Column(String, nullable=False, index=True)
    device_id_attempted = Column(String, nullable=True, index=True)
    source_ip = Column(String, nullable=True, index=True)
    # Farm the attempted device belongs to (None for unprovisioned IDs).
    farm_id = Column(Integer, ForeignKey("farms.id"), nullable=True, index=True)
    details = Column(Text, nullable=False)
