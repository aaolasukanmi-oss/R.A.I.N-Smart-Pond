"""Append-only audit trail for alert acknowledgements and snoozes.

One row per operator action. Alert state is *derived* from the newest rows, so a
snooze needs no scheduled job to expire: once ``snoozed_until`` has passed the
alert reads as active again while the whole history stays available for the
audit CSV export.

The table is new, so ``Base.metadata.create_all`` creates it on both SQLite and
Postgres/Neon without an ``ALTER TABLE`` step. Alert targets are referenced by
(kind, id) rather than a foreign key because they span two tables: sensor alerts
(``sensor_alerts``) and pond notifications (``notifications``).
"""

from datetime import datetime, timezone

from sqlalchemy import Column, DateTime, ForeignKey, Index, Integer, String, Text

from app.core.database import Base


class AlertAction(Base):
    __tablename__ = "alert_actions"
    __table_args__ = (
        Index("ix_alert_actions_target", "alert_kind", "alert_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    pond_id = Column(Integer, ForeignKey("ponds.id"), nullable=True, index=True)
    # "sensor" (sensor_alerts) or "notification" (notifications)
    alert_kind = Column(String, nullable=False)
    # The alert's own identifier, as the API reports it (e.g. "3" or "sensor-alert-3").
    alert_id = Column(String, nullable=False)
    action = Column(String, nullable=False)  # "acknowledge" or "snooze"
    reason = Column(Text, nullable=True)
    duration_minutes = Column(Integer, nullable=True)  # snooze only
    snoozed_until = Column(DateTime(timezone=True), nullable=True)  # snooze only
    performed_by_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    performed_at = Column(
        DateTime(timezone=True),
        nullable=False,
        default=lambda: datetime.now(timezone.utc),
        index=True,
    )
