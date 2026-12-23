"""Alert lifecycle rules shared by the monitoring API and its tests.

An alert is always in exactly one of four states:

    active        nobody owns it yet, and it is not silenced
    acknowledged  an operator took ownership (still unresolved)
    snoozed       deliberately silenced until ``snoozed_until``
    resolved      the underlying condition cleared (sensor alerts only)

State is derived from ``alert_actions``, never stored twice: the newest
acknowledgement and the newest snooze are read together, so a snooze that has
run out reports ``active`` again with the original reason still in the audit
trail. Nothing here writes to the dispatcher, so outbound delivery behaviour is
unchanged.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Iterable, Mapping, Optional

from sqlalchemy.orm import Session

from app.models.alert_action import AlertAction

STATE_ACTIVE = "active"
STATE_ACKNOWLEDGED = "acknowledged"
STATE_SNOOZED = "snoozed"
STATE_RESOLVED = "resolved"

ACTION_ACKNOWLEDGE = "acknowledge"
ACTION_SNOOZE = "snooze"

ALERT_KINDS = ("sensor", "notification")

#: Durations the dashboard offers; the API accepts any 1..1440 minute window.
SNOOZE_PRESET_MINUTES = (30, 120, 720, 1440)
MAX_SNOOZE_MINUTES = 1440
MAX_REASON_LENGTH = 500

SENSOR_ALERT_PREFIX = "sensor-alert-"


def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def _iso(value: Optional[datetime]) -> Optional[str]:
    return _as_utc(value).isoformat() if value is not None else None


def normalize_alert_id(alert_kind: str, alert_id: object) -> str:
    """Accept ``3`` and ``sensor-alert-3`` for the same sensor alert."""
    text = str(alert_id if alert_id is not None else "").strip()
    if alert_kind == "sensor" and text.startswith(SENSOR_ALERT_PREFIX):
        return text[len(SENSOR_ALERT_PREFIX):]
    return text


def lifecycle_state(
    *,
    acknowledge: Optional[AlertAction] = None,
    snooze: Optional[AlertAction] = None,
    resolved: bool = False,
    now: Optional[datetime] = None,
    actor_names: Optional[Mapping[int, str]] = None,
) -> dict:
    """The one payload the dashboard renders for an alert's lifecycle."""
    moment = _as_utc(now or datetime.now(timezone.utc))
    names = actor_names or {}

    state = STATE_ACTIVE
    snoozed_until = _as_utc(snooze.snoozed_until) if snooze and snooze.snoozed_until else None
    remaining = None
    if snoozed_until is not None:
        seconds = int((snoozed_until - moment).total_seconds())
        remaining = seconds if seconds > 0 else None

    if resolved:
        state = STATE_RESOLVED
    elif remaining is not None:
        state = STATE_SNOOZED
    elif acknowledge is not None:
        state = STATE_ACKNOWLEDGED

    last = _newest(acknowledge, snooze)
    return {
        "state": state,
        "acknowledged_at": _iso(acknowledge.performed_at) if acknowledge else None,
        "acknowledged_by": names.get(acknowledge.performed_by_id) if acknowledge else None,
        "acknowledgement_reason": acknowledge.reason if acknowledge else None,
        "snoozed_at": _iso(snooze.performed_at) if snooze else None,
        "snoozed_until": _iso(snoozed_until),
        "snooze_remaining_seconds": remaining,
        "snooze_duration_minutes": snooze.duration_minutes if snooze else None,
        "snooze_reason": snooze.reason if snooze else None,
        "snoozed_by": names.get(snooze.performed_by_id) if snooze else None,
        "last_action_at": _iso(last.performed_at) if last else None,
    }


def _newest(*actions: Optional[AlertAction]) -> Optional[AlertAction]:
    present = [action for action in actions if action is not None]
    if not present:
        return None
    return max(present, key=lambda action: (_as_utc(action.performed_at), action.id or 0))


def _action_query(db: Session, alert_kind: str, alert_ids: Iterable[str]):
    ids = [str(alert_id) for alert_id in alert_ids]
    if not ids:
        return None
    return (
        db.query(AlertAction)
        .filter(
            AlertAction.alert_kind == alert_kind,
            AlertAction.alert_id.in_(ids),
        )
        .order_by(AlertAction.performed_at.asc(), AlertAction.id.asc())
    )


def actor_name_map(db: Session, actions: Iterable[AlertAction]) -> dict[int, str]:
    """``{user_id: display name}`` for the people behind a batch of actions."""
    ids = {action.performed_by_id for action in actions if action.performed_by_id}
    if not ids:
        return {}
    from app.models.user import User  # local import keeps this module import-light

    return {
        user.id: (user.full_name or user.username)
        for user in db.query(User).filter(User.id.in_(ids)).all()
    }


def lifecycle_index(
    db: Session,
    alert_kind: str,
    alert_ids: Iterable[str],
    *,
    resolved_ids: Optional[set[str]] = None,
    now: Optional[datetime] = None,
) -> dict[str, dict]:
    """``{alert_id: lifecycle}`` for a whole alert list in two queries."""
    query = _action_query(db, alert_kind, alert_ids)
    if query is None:
        return {}
    rows = query.all()
    names = actor_name_map(db, rows)
    resolved = {str(value) for value in (resolved_ids or set())}

    newest_ack: dict[str, AlertAction] = {}
    newest_snooze: dict[str, AlertAction] = {}
    for row in rows:
        bucket = newest_snooze if row.action == ACTION_SNOOZE else newest_ack
        bucket[row.alert_id] = row  # rows are ordered oldest -> newest

    keys = set(newest_ack) | set(newest_snooze) | {str(value) for value in alert_ids}
    return {
        key: lifecycle_state(
            acknowledge=newest_ack.get(key),
            snooze=newest_snooze.get(key),
            resolved=key in resolved,
            now=now,
            actor_names=names,
        )
        for key in keys
    }


def alert_lifecycle(
    db: Session,
    alert_kind: str,
    alert_id: str,
    *,
    resolved: bool = False,
    now: Optional[datetime] = None,
) -> dict:
    """The lifecycle for a single alert, read back after a write."""
    return lifecycle_index(
        db,
        alert_kind,
        [normalize_alert_id(alert_kind, alert_id)],
        resolved_ids={normalize_alert_id(alert_kind, alert_id)} if resolved else set(),
        now=now,
    ).get(normalize_alert_id(alert_kind, alert_id)) or lifecycle_state(
        resolved=resolved, now=now
    )


def record_action(
    db: Session,
    *,
    pond_id: Optional[int],
    alert_kind: str,
    alert_id: str,
    action: str,
    performed_by_id: Optional[int],
    reason: Optional[str] = None,
    duration_minutes: Optional[int] = None,
    now: Optional[datetime] = None,
) -> AlertAction:
    """Append one action. A snooze always carries its own expiry stamp."""
    moment = _as_utc(now or datetime.now(timezone.utc))
    entry = AlertAction(
        pond_id=pond_id,
        alert_kind=alert_kind,
        alert_id=normalize_alert_id(alert_kind, alert_id),
        action=action,
        reason=(reason or "").strip() or None,
        duration_minutes=duration_minutes,
        snoozed_until=(
            moment + timedelta(minutes=duration_minutes)
            if duration_minutes is not None
            else None
        ),
        performed_by_id=performed_by_id,
        performed_at=moment,
    )
    db.add(entry)
    db.commit()
    db.refresh(entry)
    return entry
