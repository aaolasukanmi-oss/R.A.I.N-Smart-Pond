import hashlib
import hmac
from fastapi import APIRouter, Depends, HTTPException, Header, Query, Request, status
from sqlalchemy.orm import Session
from sqlalchemy import desc, or_
from pydantic import BaseModel, Field
from typing import Optional, Literal
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit
from app.core.database import get_db
from app.core.rate_limit import rate_limiter
from app.core.security import get_current_user, require_admin
from app.core.sensor_alert_config import SENSOR_UNITS
from app.models.user import User
from app.models.pond import Pond, Farm
from app.models.devices import Device, DeviceReading
from app.models.monitoring import (
    SensorReading,
    PondAssessment,
    Notification,
    HistoricalRecord,
    FishGrowthRecord
)
from app.services.alert_dispatcher import dispatch_alert
from app.services.assessment_engine import (
    evaluate_pond_health,
    overall_pond_health_status,
    pond_parameter_assessments,
)
from app.models.species import FishSpecies, SpeciesLimit, SpeciesParameter, SpeciesSource
from app.models.security_event import SecurityEvent
from app.models.sensor_alert import SensorAlert
from app.services.device_status import pond_device_reading_state
from app.services.device_security import (
    farm_event_filter,
    is_ingest_ip_blocked,
    record_suspicious_attempt,
)
from app.services.sensor_alerts import (
    evaluate_sensor_reading_alerts,
    out_of_physical_range,
    record_out_of_range_alerts,
)
from app.services.species_database import species_reference_catalog
from app.core.config import get_notification_settings
from app.models.alert_action import AlertAction
from app.services.alert_lifecycle import (
    ACTION_ACKNOWLEDGE,
    ACTION_SNOOZE,
    ALERT_KINDS,
    MAX_REASON_LENGTH,
    MAX_SNOOZE_MINUTES,
    SNOOZE_PRESET_MINUTES,
    alert_lifecycle,
    actor_name_map,
    lifecycle_index,
    lifecycle_state,
    normalize_alert_id,
    record_action,
)
from app.services.growth_stage_profiles import GROWTH_STAGE_PROFILES

router = APIRouter(prefix="/api/monitoring", tags=["Water Quality Monitoring & Assessments"])


@router.get("/references")
def get_species_references(
    growth_stage: str = Query(default="fingerlings"),
    db: Session = Depends(get_db),
):
    """Species reference bands, adjusted for one growth stage.

    ``growth_stage`` defaults to fingerlings so existing callers keep their
    answer; the telemetry chart passes the selected pond's stage so its safe and
    warning corridors match the fish actually in that pond.
    """
    if growth_stage not in GROWTH_STAGE_PROFILES:
        raise HTTPException(status_code=422, detail="Unknown growth stage.")
    species_rows = (
        db.query(FishSpecies)
        .filter(FishSpecies.is_active.is_(True))
        .order_by(FishSpecies.display_name)
        .all()
    )
    return [
        species_reference_catalog(db, species, growth_stage)
        for species in species_rows
    ]


# --- SCHEMAS ---

class HardwarePayload(BaseModel):
    system_id_code: str
    temperature: Optional[float] = Field(
        default=None, strict=True, allow_inf_nan=False
    )
    ph: Optional[float] = Field(
        default=None, strict=True, allow_inf_nan=False
    )
    conductivity: Optional[float] = Field(
        default=None, strict=True, allow_inf_nan=False
    )
    turbidity: Optional[float] = Field(
        default=None, strict=True, allow_inf_nan=False
    )
    tds_ppm: Optional[float] = Field(
        default=None, strict=True, allow_inf_nan=False
    )
    is_demo: bool = False

class ManualReadingPayload(BaseModel):
    pond_id: int
    # Same physical limits as the dashboard (mg/L).
    ammonia_total: Optional[float] = Field(None, ge=0, le=50, allow_inf_nan=False)
    dissolved_oxygen: Optional[float] = Field(None, ge=0, le=20, allow_inf_nan=False)  # Optional: only submitted if tested with a kit
    is_demo: bool = False

class GrowthRecordPayload(BaseModel):
    pond_id: int
    average_weight_g: float
    estimated_count: Optional[int] = None
    feeding_rate_kg: Optional[float] = None
    species_id: Optional[str] = None
    notes: Optional[str] = None


def _can_access_pond(db: Session, user: User, pond: Pond) -> bool:
    if user.role == "admin":
        return user.farm_id == pond.farm_id or db.query(Farm.id).filter(
            Farm.id == pond.farm_id,
            Farm.admin_id == user.id,
        ).first() is not None
    if user.farm_id is not None and user.farm_id != pond.farm_id:
        return False
    if user.role == "farmer":
        return pond.farmer_id == user.id
    if user.role == "manager":
        return pond.manager_id == user.id
    return False


def _timestamp_key(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


# --- 1. HARDWARE SENSOR INGESTION ENDPOINT (ESP32 / ESP8266) ---

@router.post("/ingest/sensor")
def ingest_sensor_data(
    payload: HardwarePayload,
    request: Request,
    db: Session = Depends(get_db),
    device_key: str = Header(default="", alias="X-Device-Key"),
    declared_pond_id: Optional[int] = None,
    declared_device_id: Optional[str] = None,
):
    system_id_code = payload.system_id_code.strip().upper()
    client_ip = request.client.host if request.client else "unknown"
    if is_ingest_ip_blocked(db, client_ip):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Ingest temporarily blocked. Try again later.",
        )

    device_id_hash = hashlib.sha256(system_id_code.encode("utf-8")).hexdigest()
    rate_limiter.check(
        (
            f"sensor:ip:{client_ip}",
            f"sensor:device:{device_id_hash}",
        ),
        limit=30,
        window_seconds=60,
        detail="Too many sensor requests. Try again in 1 minute.",
    )
    device = db.query(Device).filter(
        Device.device_id == system_id_code
    ).first()
    if device is None:
        blocked = record_suspicious_attempt(
            db,
            "unprovisioned_device",
            system_id_code,
            client_ip,
            "Unprovisioned device ID was used.",
            farm_id=None,
        )
        if blocked:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Ingest temporarily blocked. Try again later.",
            )
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Device not found.",
        )

    supplied_hash = hashlib.sha256(device_key.encode("utf-8")).hexdigest()
    if (
        device.status == "revoked"
        or not hmac.compare_digest(supplied_hash, device.device_key_hash)
    ):
        blocked = record_suspicious_attempt(
            db,
            "invalid_device_key",
            system_id_code,
            client_ip,
            "Invalid or revoked device credentials were used.",
            farm_id=device.farm_id,
        )
        if blocked:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Ingest temporarily blocked. Try again later.",
            )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid device credentials.",
        )

    # Per-device / per-pond binding: a packet that names a device or pond other
    # than the one this key belongs to is rejected before any reading is stored.
    if declared_device_id is not None and declared_device_id.strip().upper() != device.device_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Device credentials do not match the declared device ID.",
        )
    if declared_pond_id is not None:
        if device.status != "paired" or device.pond_id is None:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Device is not paired to the declared pond.",
            )
        if int(device.pond_id) != int(declared_pond_id):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Device is not paired to the declared pond.",
            )

    sensor_entries = [
        ("Temperature", payload.temperature, "°C"),
        ("pH", payload.ph, "pH"),
        ("Conductivity", payload.conductivity, "µS/cm"),
        ("Turbidity", payload.turbidity, "sensor index"),
        ("TDS (ppm)", payload.tds_ppm, "ppm"),
    ]
    detected_at = datetime.now(timezone.utc)
    invalid_readings = [
        (name, value, unit)
        for name, value, unit in sensor_entries
        if value is not None and out_of_physical_range(name, value)
    ]
    if invalid_readings:
        if (
            device.status == "paired"
            and device.pond_id is not None
            and not payload.is_demo
        ):
            record_out_of_range_alerts(db, device, invalid_readings, detected_at)
        raise HTTPException(
            status_code=422,
            detail="Sensor value is outside the configured physical range.",
        )

    recorded = []
    for name, val, unit in sensor_entries:
        if val is not None:
            db.add(DeviceReading(
                device_id=device.device_id,
                parameter_name=name,
                value=val,
                unit=unit,
                source_type="sensor",
                is_demo=payload.is_demo,
                timestamp=detected_at,
            ))
            recorded.append(name)

    device.last_seen_at = detected_at
    if recorded and device.status == "paired" and not payload.is_demo:
        db.flush()
        for name, val, _ in sensor_entries:
            if val is not None:
                evaluate_sensor_reading_alerts(db, device, name, val, detected_at)
    db.commit()

    pond_status = None
    if device.status == "paired" and device.pond_id is not None:
        pond = db.query(Pond).filter(Pond.id == device.pond_id).first()
        if pond is not None:
            evaluate_pond_health(pond, db)
            pond_status = pond.health_status
    return {
        "message": "Sensor readings recorded",
        "recorded_parameters": recorded,
        "pond_status": pond_status,
    }

# --- 2. MANUAL TEST KIT ENTRY ENDPOINT (Ammonia & Optional Dissolved Oxygen) ---

@router.post("/ingest/manual")
def submit_manual_readings(
    payload: ManualReadingPayload,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    pond = db.query(Pond).filter(Pond.id == payload.pond_id).first()
    if not pond:
        raise HTTPException(status_code=404, detail="Pond not found.")
    if not _can_access_pond(db, current_user, pond):
        raise HTTPException(status_code=404, detail="Pond not found.")

    if payload.ammonia_total is None and payload.dissolved_oxygen is None:
        raise HTTPException(status_code=400, detail="Provide at least Ammonia or Dissolved Oxygen reading.")

    recorded = []
    if payload.ammonia_total is not None:
        db.add(SensorReading(
            pond_id=pond.id,
            parameter_name="Ammonia, total",
            value=payload.ammonia_total,
            unit="mg/L",
            source_type="manual",
            is_demo=payload.is_demo
        ))
        recorded.append("Ammonia, total")

    if payload.dissolved_oxygen is not None:
        db.add(SensorReading(
            pond_id=pond.id,
            parameter_name="Dissolved oxygen",
            value=payload.dissolved_oxygen,
            unit="mg/L",
            source_type="manual",
            is_demo=payload.is_demo
        ))
        recorded.append("Dissolved oxygen")

    db.commit()
    evaluate_pond_health(pond, db)
    return {"message": "Manual test kit readings saved", "recorded_parameters": recorded, "pond_status": pond.health_status}

# --- 3. LATEST POND READINGS & STATUS SUMMARY ---

@router.get("/pond/{pond_id}/latest")
def get_pond_latest_status(
    pond_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user)
):
    pond = db.query(Pond).filter(Pond.id == pond_id).first()
    if not pond:
        raise HTTPException(status_code=404, detail="Pond not found.")
    if not _can_access_pond(db, current_user, pond):
        raise HTTPException(status_code=404, detail="Pond not found.")

    evaluate_pond_health(pond, db, record_repeated_assessment=False)
    _, last_device_reading_at = pond_device_reading_state(db, pond.id)
    species = (
        db.query(FishSpecies).filter(FishSpecies.id == pond.species_id).first()
        if pond.species_id
        else None
    )
    parameters_summary = pond_parameter_assessments(
        db,
        pond.id,
        pond.species_id,
        now=datetime.now(timezone.utc),
        growth_stage=pond.growth_stage,
    )

    latest_assessment = (
        db.query(PondAssessment)
        .filter(PondAssessment.pond_id == pond.id)
        .order_by(desc(PondAssessment.assessed_at))
        .first()
    )
    health_status = overall_pond_health_status([
        parameter["status"]
        for parameter in parameters_summary
        if parameter["status"] is not None
    ])
    if latest_assessment is None or latest_assessment.status != health_status:
        current_status_messages = {
            "SAFE": "All current required readings are within their safe ranges.",
            "ALERT": "One or more current readings are outside their optimal ranges.",
            "ENDANGERED": "One or more current readings are outside critical limits.",
            "DATA UNAVAILABLE": "Required readings are missing, stale, or unavailable; status is not Safe.",
        }
        latest_assessment = {
            "status": health_status,
            "problem_description": current_status_messages[health_status],
            "possible_effect": None,
            "suggested_solution": None,
        }

    pond_stocking = list(pond.stocking)
    return {
        "pond_id": pond.id,
        "pond_id_code": pond.pond_id_code,
        "pond_name": pond.name,
        "fish_species": species.display_name if species else None,
        "species_id": pond.species_id,
        "growth_stage": pond.growth_stage,
        "species": ({
            "id": species.id,
            "display_name": species.display_name,
            "common_name": species.common_name,
            "scientific_name": species.scientific_name,
        } if species else None),
        "stocking": [
            {
                "id": entry.id,
                "species_id": entry.species_id,
                "species_name": entry.species_name,
                "quantity": entry.quantity,
                "average_weight_g": entry.average_weight_g,
                "stocking_date": entry.stocking_date,
            }
            for entry in pond_stocking
        ],
        "stocking_totals": {
            "quantity": sum(entry.quantity for entry in pond_stocking),
            "estimated_biomass_kg": round(sum(
                entry.quantity * entry.average_weight_g
                for entry in pond_stocking
                if entry.quantity > 0 and entry.average_weight_g > 0
            ) / 1000, 3),
            "complete": bool(pond_stocking) and all(
                entry.quantity > 0 and entry.average_weight_g > 0
                for entry in pond_stocking
            ),
        },
        "health_status": health_status,
        "last_device_reading_at": last_device_reading_at,
        "assessment": latest_assessment,
        "parameters": parameters_summary
    }

# --- 4. INTERACTIVE GRAPH HISTORY (24h, 7d, 30d, Custom) ---

@router.get("/pond/{pond_id}/history")
def get_parameter_history(
    pond_id: int,
    parameter_name: str,
    timeframe: Literal["24h", "7d", "30d", "custom"] = Query("24h"),
    start_date: Optional[datetime] = None,
    end_date: Optional[datetime] = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    minutes: Optional[int] = Query(None, ge=1, le=43200),
):
    pond = db.query(Pond).filter(Pond.id == pond_id).first()
    if pond is None or not _can_access_pond(db, current_user, pond):
        raise HTTPException(status_code=404, detail="Pond not found.")

    now = datetime.now(timezone.utc)
    if minutes is not None:
        since = now - timedelta(minutes=minutes)
    elif timeframe == "24h":
        since = now - timedelta(hours=24)
    elif timeframe == "7d":
        since = now - timedelta(days=7)
    elif timeframe == "30d":
        since = now - timedelta(days=30)
    else:
        since = start_date or (now - timedelta(days=7))

    query = db.query(SensorReading).filter(
        SensorReading.pond_id == pond_id,
        SensorReading.parameter_name == parameter_name,
        SensorReading.timestamp >= since,
        or_(SensorReading.is_demo.is_(False), SensorReading.is_demo.is_(None)),
    )
    if timeframe == "custom" and end_date:
        query = query.filter(SensorReading.timestamp <= end_date)

    legacy_readings = query.order_by(SensorReading.timestamp.asc()).all()
    device_readings = (
        db.query(DeviceReading)
        .join(Device, Device.device_id == DeviceReading.device_id)
        .filter(
            Device.pond_id == pond_id,
            Device.status == "paired",
            DeviceReading.parameter_name == parameter_name,
            DeviceReading.timestamp >= since,
            or_(DeviceReading.is_demo.is_(False), DeviceReading.is_demo.is_(None)),
        )
    )
    if timeframe == "custom" and end_date:
        device_readings = device_readings.filter(DeviceReading.timestamp <= end_date)

    combined = legacy_readings + device_readings.order_by(DeviceReading.timestamp.asc()).all()
    return sorted(combined, key=lambda reading: _timestamp_key(reading.timestamp))

# --- 5. WHOLE-POND READING LOG (CSV EXPORT) ---

@router.get("/pond/{pond_id}/readings")
def get_pond_reading_log(
    pond_id: int,
    timeframe: Literal["24h", "7d", "30d"] = Query("24h"),
    limit: int = Query(default=5000, ge=1, le=20000),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Every stored reading for one pond inside a window, newest first.

    The trend chart asks for a single parameter at a time; a water-quality log
    export needs all of them (ammonia included), so this answers the whole
    window in one request. Demo rows are excluded exactly as in /history.
    """
    pond = db.query(Pond).filter(Pond.id == pond_id).first()
    if pond is None or not _can_access_pond(db, current_user, pond):
        raise HTTPException(status_code=404, detail="Pond not found.")

    window = {
        "24h": timedelta(hours=24),
        "7d": timedelta(days=7),
        "30d": timedelta(days=30),
    }[timeframe]
    since = datetime.now(timezone.utc) - window

    legacy_rows = (
        db.query(SensorReading)
        .filter(
            SensorReading.pond_id == pond_id,
            SensorReading.timestamp >= since,
            or_(SensorReading.is_demo.is_(False), SensorReading.is_demo.is_(None)),
        )
        .all()
    )
    device_rows = (
        db.query(DeviceReading)
        .join(Device, Device.device_id == DeviceReading.device_id)
        .filter(
            Device.pond_id == pond_id,
            Device.status == "paired",
            DeviceReading.timestamp >= since,
            or_(DeviceReading.is_demo.is_(False), DeviceReading.is_demo.is_(None)),
        )
        .all()
    )
    readings = [
        {
            "parameter_name": reading.parameter_name,
            "value": reading.value,
            "unit": reading.unit,
            "source_type": reading.source_type or "sensor",
            "timestamp": reading.timestamp,
        }
        for reading in list(legacy_rows) + list(device_rows)
    ]
    readings.sort(key=lambda row: _timestamp_key(row["timestamp"]), reverse=True)

    return {
        "pond_id": pond.id,
        "pond_id_code": pond.pond_id_code,
        "pond_name": pond.name,
        "growth_stage": pond.growth_stage,
        "timeframe": timeframe,
        "since": since,
        "count": len(readings),
        "truncated": len(readings) > limit,
        "readings": readings[:limit],
    }

# --- 5. NOTIFICATIONS, HISTORICAL LOGS & GROWTH ---

def _annotate_alert_lifecycles(db: Session, results: list[dict]) -> None:
    """Attach the derived Active / Acknowledged / Snoozed state to every row.

    Security events are an immutable ingest log with no operator workflow, so
    they carry the plain active state and offer no actions.
    """
    now = datetime.now(timezone.utc)
    targets: dict[str, tuple[list[str], set[str]]] = {
        "sensor": ([], set()),
        "notification": ([], set()),
    }
    for result in results:
        kind = result.get("alert_kind")
        if kind not in targets:
            continue
        raw_id = normalize_alert_id(kind, result.get("id"))
        if not raw_id:
            continue
        ids, resolved_ids = targets[kind]
        ids.append(raw_id)
        if str(result.get("alert_status") or "").lower() == "resolved":
            resolved_ids.add(raw_id)

    indexes = {
        kind: lifecycle_index(db, kind, ids, resolved_ids=resolved_ids, now=now)
        for kind, (ids, resolved_ids) in targets.items()
        if ids
    }
    for result in results:
        kind = result.get("alert_kind")
        index = indexes.get(kind) or {}
        result["lifecycle"] = index.get(
            normalize_alert_id(kind, result.get("id"))
        ) or lifecycle_state(now=now)


@router.get("/notifications")
def get_my_notifications(db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    notifications = (
        db.query(Notification)
        .filter(Notification.user_id == current_user.id)
        .order_by(desc(Notification.created_at))
        .all()
    )
    results = []
    for notification in notifications:
        pond = db.query(Pond).filter(Pond.id == notification.pond_id).first()
        limit = None
        parameter = None
        sources = []
        if pond is not None and pond.species_id:
            row = (
                db.query(SpeciesLimit, SpeciesParameter)
                .join(SpeciesParameter, SpeciesParameter.id == SpeciesLimit.parameter_id)
                .filter(
                    SpeciesLimit.species_id == pond.species_id,
                    SpeciesParameter.label == notification.affected_parameter,
                )
                .first()
            )
            if row is not None:
                limit, parameter = row
                sources = (
                    db.query(SpeciesSource)
                    .filter(
                        SpeciesSource.species_id == pond.species_id,
                        SpeciesSource.id.in_(limit.source_ids or []),
                    )
                    .order_by(SpeciesSource.id)
                    .all()
                )

        reading_source = notification.reading_source
        reading_timestamp = notification.reading_timestamp
        if reading_timestamp is None:
            legacy_reading = db.query(SensorReading).filter(
                SensorReading.pond_id == notification.pond_id,
                SensorReading.parameter_name == notification.affected_parameter,
                SensorReading.timestamp <= notification.created_at,
                or_(SensorReading.is_demo.is_(False), SensorReading.is_demo.is_(None)),
            ).order_by(desc(SensorReading.timestamp)).first()
            device_reading = (
                db.query(DeviceReading)
                .join(Device, Device.device_id == DeviceReading.device_id)
                .filter(
                    Device.pond_id == notification.pond_id,
                    Device.status == "paired",
                    DeviceReading.parameter_name == notification.affected_parameter,
                    DeviceReading.timestamp <= notification.created_at,
                    or_(DeviceReading.is_demo.is_(False), DeviceReading.is_demo.is_(None)),
                )
                .order_by(desc(DeviceReading.timestamp))
                .first()
            )
            candidates = [
                reading for reading in (legacy_reading, device_reading)
                if reading is not None
            ]
            if candidates:
                reading = max(candidates, key=lambda item: _timestamp_key(item.timestamp))
                reading_source = reading.source_type
                reading_timestamp = reading.timestamp
        if reading_source is None and parameter is not None:
            reading_source = parameter.input_source

        result = {
            column.name: getattr(notification, column.name)
            for column in Notification.__table__.columns
        }
        result.update({
            "alert_kind": "notification",
            "unit": parameter.unit if parameter is not None else None,
            "reference_text": limit.reference if limit is not None else None,
            "reason_warning": limit.reason_warning if limit is not None else None,
            "reason_danger": limit.reason_danger if limit is not None else None,
            "suggested_action": limit.suggested_action if limit is not None else None,
            "sources": [
                {"id": source.id, "title": source.title, "url": source.url, "note": source.note}
                for source in sources
            ],
            "reading_source": reading_source,
            "reading_timestamp": reading_timestamp,
        })
        results.append(result)
    sensor_alerts = (
        db.query(SensorAlert, Pond)
        .join(Pond, Pond.id == SensorAlert.pond_id)
        .order_by(desc(SensorAlert.detected_at))
        .limit(100)
        .all()
    )
    for alert, pond in sensor_alerts:
        if not _can_access_pond(db, current_user, pond):
            continue
        is_open = alert.resolved_at is None
        results.append({
            "id": f"sensor-alert-{alert.id}",
            "user_id": current_user.id,
            "pond_id": alert.pond_id,
            "severity": alert.severity,
            "affected_parameter": (
                f"{alert.alert_type.replace('_', ' ')}: {alert.parameter_name}"
            ),
            "actual_reading": (
                (
                    f"{alert.observed_value:g} "
                    f"{SENSOR_UNITS.get(alert.parameter_name, '')}"
                ).strip()
                if alert.observed_value is not None
                else "No reading"
            ),
            "recommended_range": "Configured sensor alert limit",
            "possible_problem": (
                f"{alert.details} Alert status: {'open' if is_open else 'resolved'}."
            ),
            "proposed_solution": alert.recommendation,
            "reading_source": "Device sensor",
            "reading_timestamp": alert.detected_at,
            "is_read": not is_open,
            "created_at": alert.detected_at,
            "unit": None,
            "reference_text": None,
            "reason_warning": None,
            "reason_danger": None,
            "suggested_action": alert.recommendation,
            "sources": [],
            "alert_status": "open" if is_open else "resolved",
            "alert_kind": "sensor",
            "device_id": alert.device_id,
        })
    # Only suspicious-ingest alerts that involve this admin's own farm are shown.
    # Ingest events carry no pond id, so the farm is matched from the farm_id
    # stamped on the event (or the farm that owns the device ID).
    if current_user.role == "admin":
        security_alerts = (
            db.query(SecurityEvent)
            .filter(
                SecurityEvent.event_type == "ip_blocked",
                farm_event_filter(current_user.farm_id),
            )
            .order_by(desc(SecurityEvent.time))
            .limit(100)
            .all()
        )
        for event in security_alerts:
            results.append({
                "id": -event.id,
                "user_id": current_user.id,
                "pond_id": None,
                "severity": "HIGH",
                "affected_parameter": "Suspicious device activity",
                "actual_reading": "5 or more suspicious requests",
                "recommended_range": "Fewer than 5 events within 10 minutes",
                "possible_problem": (
                    f"{event.details} Source IP: {event.source_ip or 'unknown'}; "
                    f"device ID: {event.device_id_attempted or 'unknown'}."
                ),
                "proposed_solution": (
                    "Review the attempted device ID and source IP. "
                    "The source IP is blocked for 15 minutes."
                ),
                "reading_source": "Security monitoring",
                "reading_timestamp": event.time,
                "is_read": False,
                "created_at": event.time,
                "unit": None,
                "reference_text": None,
                "reason_warning": None,
                "reason_danger": None,
                "suggested_action": None,
                "sources": [],
                "source_ip": event.source_ip,
                "alert_kind": "security",
                "device_id_attempted": event.device_id_attempted,
            })
    _annotate_alert_lifecycles(db, results)

    results.sort(
        key=lambda result: _timestamp_key(result["created_at"]),
        reverse=True,
    )
    return results


@router.get("/security-events")
def get_security_events(
    limit: int = Query(default=100, ge=1, le=500),
    db: Session = Depends(get_db),
    current_admin: User = Depends(require_admin),
):
    # Scoped to this admin's farm: another farm's device IDs, credentials and
    # source IPs must not be readable from here.
    events = (
        db.query(SecurityEvent)
        .filter(farm_event_filter(current_admin.farm_id))
        .order_by(desc(SecurityEvent.time))
        .limit(limit)
        .all()
    )
    return [
        {
            "id": event.id,
            "time": event.time,
            "event_type": event.event_type,
            "device_id_attempted": event.device_id_attempted,
            "source_ip": event.source_ip,
            "details": event.details,
        }
        for event in events
    ]


# --- 6. OUTBOUND ALERT DISPATCH ---

class AlertDispatchTestPayload(BaseModel):
    pond_id: int
    alert_type: str = Field(default="manual_test", max_length=120)
    severity: str = Field(default="ALERT", max_length=32)
    message: str = Field(
        default="Test alert from the R.A.I.N. Smart Pond dispatcher.",
        max_length=500,
    )
    metadata: Optional[dict] = None


@router.post("/alerts/test-dispatch")
def dispatch_test_alert(
    payload: AlertDispatchTestPayload,
    current_admin: User = Depends(require_admin),
    db: Optional[Session] = Depends(get_db),
):
    """Admin-only smoke test for the configured webhook / SMS / WhatsApp channels.

    It runs the real rules, so a second call inside ALERT_COOLDOWN_MINUTES
    answers ``suppressed_cooldown``. That is the cooldown working, not a bug.
    With no channel configured it answers ``skipped_unconfigured`` and sends
    nothing.
    """
    # The test must target a pond the admin can actually see; an arbitrary id
    # would let one farm probe or trigger dispatch for another farm's pond.
    if isinstance(db, Session) or hasattr(db, "query"):
        pond = db.query(Pond).filter(Pond.id == payload.pond_id).first()
        # A synthetic test has no real business probing another farm's pond id.
        if pond is not None and not _can_access_pond(db, current_admin, pond):
            raise HTTPException(status_code=404, detail="Pond not found.")
    return dispatch_alert(
        payload.pond_id,
        payload.alert_type,
        payload.severity,
        payload.message,
        metadata=payload.metadata,
    ).as_dict()

# --- 7. ALERT LIFECYCLE: ACKNOWLEDGE, SNOOZE AND THE AUDIT TRAIL ---

class AlertAcknowledgePayload(BaseModel):
    reason: Optional[str] = Field(default=None, max_length=MAX_REASON_LENGTH)


class AlertSnoozePayload(BaseModel):
    # A snooze must say why: silencing an alert without a reason is exactly the
    # behaviour that lets a real breach be forgotten.
    reason: str = Field(default="", max_length=MAX_REASON_LENGTH)
    duration_minutes: int = Field(default=120, ge=1, le=MAX_SNOOZE_MINUTES)


def _resolve_alert_target(
    db: Session,
    user: User,
    alert_kind: str,
    alert_id: str,
):
    """(kind, normalized id, pond, resolved) for an alert this user may act on."""
    kind = str(alert_kind or "").strip().lower()
    if kind not in ALERT_KINDS:
        raise HTTPException(status_code=404, detail="Alert not found.")
    raw_id = normalize_alert_id(kind, alert_id)
    try:
        numeric_id = int(raw_id)
    except (TypeError, ValueError):
        raise HTTPException(status_code=404, detail="Alert not found.")

    if kind == "sensor":
        alert = db.query(SensorAlert).filter(SensorAlert.id == numeric_id).first()
        resolved = alert is not None and alert.resolved_at is not None
    else:
        alert = db.query(Notification).filter(
            Notification.id == numeric_id,
            Notification.user_id == user.id,
        ).first()
        resolved = False
    if alert is None:
        raise HTTPException(status_code=404, detail="Alert not found.")

    pond = db.query(Pond).filter(Pond.id == alert.pond_id).first()
    if pond is None or not _can_access_pond(db, user, pond):
        raise HTTPException(status_code=404, detail="Alert not found.")
    return kind, raw_id, pond, resolved


@router.post("/alerts/{alert_kind}/{alert_id}/acknowledge")
def acknowledge_alert(
    alert_kind: str,
    alert_id: str,
    payload: AlertAcknowledgePayload,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Take ownership of one alert. The note is optional; the audit row is not."""
    kind, raw_id, pond, resolved = _resolve_alert_target(
        db, current_user, alert_kind, alert_id
    )
    record_action(
        db,
        pond_id=pond.id,
        alert_kind=kind,
        alert_id=raw_id,
        action=ACTION_ACKNOWLEDGE,
        reason=payload.reason,
        performed_by_id=current_user.id,
    )
    return {
        "alert_kind": kind,
        "alert_id": raw_id,
        "pond_id": pond.id,
        "action": ACTION_ACKNOWLEDGE,
        "lifecycle": alert_lifecycle(db, kind, raw_id, resolved=resolved),
    }


@router.post("/alerts/{alert_kind}/{alert_id}/snooze")
def snooze_alert(
    alert_kind: str,
    alert_id: str,
    payload: AlertSnoozePayload,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Silence one alert for a bounded window. A non-empty reason is required."""
    reason = (payload.reason or "").strip()
    if not reason:
        raise HTTPException(
            status_code=422,
            detail="A snooze reason is required.",
        )
    kind, raw_id, pond, resolved = _resolve_alert_target(
        db, current_user, alert_kind, alert_id
    )
    record_action(
        db,
        pond_id=pond.id,
        alert_kind=kind,
        alert_id=raw_id,
        action=ACTION_SNOOZE,
        reason=reason,
        duration_minutes=payload.duration_minutes,
        performed_by_id=current_user.id,
    )
    return {
        "alert_kind": kind,
        "alert_id": raw_id,
        "pond_id": pond.id,
        "action": ACTION_SNOOZE,
        "duration_minutes": payload.duration_minutes,
        "lifecycle": alert_lifecycle(db, kind, raw_id, resolved=resolved),
    }


@router.get("/alerts/audit")
def get_alert_audit(
    limit: int = Query(default=200, ge=1, le=1000),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Acknowledgement / snooze history for the ponds this user may see.

    Rows for other farms are dropped rather than rejected: one farm's trail must
    never leak into another farm's export.
    """
    accessible_ids = [
        pond.id
        for pond in db.query(Pond).all()
        if _can_access_pond(db, current_user, pond)
    ]
    if not accessible_ids:
        return []

    rows = (
        db.query(AlertAction)
        .filter(AlertAction.pond_id.in_(accessible_ids))
        .order_by(desc(AlertAction.performed_at), desc(AlertAction.id))
        .limit(limit)
        .all()
    )
    names = actor_name_map(db, rows)
    ponds = {
        pond.id: pond
        for pond in db.query(Pond).filter(Pond.id.in_(accessible_ids)).all()
    }
    payload = []
    for row in rows:
        pond = ponds.get(row.pond_id)
        payload.append({
            "id": row.id,
            "pond_id": row.pond_id,
            "pond_id_code": pond.pond_id_code if pond else None,
            "pond_name": pond.name if pond else None,
            "alert_kind": row.alert_kind,
            "alert_id": row.alert_id,
            "action": row.action,
            "reason": row.reason,
            "duration_minutes": row.duration_minutes,
            "snoozed_until": row.snoozed_until,
            "performed_at": row.performed_at,
            "performed_by": names.get(row.performed_by_id),
        })
    return payload


@router.get("/alerts/channels")
def get_alert_channels(current_admin: User = Depends(require_admin)):
    """Routing state of the outbound dispatcher, with no secrets in it.

    Credentials, tokens and recipient numbers stay on the server. What leaves is
    booleans, counts, the webhook *host* only (a webhook path is frequently the
    secret), and the routing rules ``alert_dispatcher.dispatch_alert`` applies.
    """
    settings = get_notification_settings()
    webhook_host = ""
    if settings.webhook_url:
        try:
            webhook_host = urlsplit(settings.webhook_url).hostname or ""
        except ValueError:
            webhook_host = ""
    provider = (
        "Termii" if settings.termii_ready
        else "Twilio" if settings.twilio_ready
        else ""
    )
    return {
        "cooldown_minutes": settings.alert_cooldown_minutes,
        "dispatch_severities": sorted(settings.dispatch_severities),
        "extra_severities": sorted(settings.extra_severities),
        "any_channel_ready": settings.any_channel_ready,
        "timeout_seconds": settings.request_timeout_seconds,
        "snooze_presets_minutes": list(SNOOZE_PRESET_MINUTES),
        "channels": [
            {
                "id": "webhook",
                "label": "Signed webhook",
                "optional": False,
                "enabled_by_default": True,
                "configured": settings.webhook_ready,
                "signing": (
                    "enabled" if settings.webhook_signing_secret else "missing"
                ),
                "target": webhook_host,
                "detail": (
                    f"POSTing to {webhook_host} with an HMAC-SHA256 X-Signature."
                    if settings.webhook_ready
                    else "Not configured. Set WEBHOOK_URL and "
                    "WEBHOOK_SIGNING_SECRET to deliver alerts."
                ),
            },
            {
                "id": "sms",
                "label": "SMS",
                "optional": True,
                "enabled_by_default": False,
                "configured": settings.sms_ready,
                "signing": "not_applicable",
                "target": provider,
                "recipient_count": len(settings.sms_recipients),
                "detail": (
                    f"Optional. {provider} sends to "
                    f"{len(settings.sms_recipients)} recipient(s)."
                    if settings.sms_ready
                    else "Optional and off by default. No SMS provider or "
                    "recipient list is configured."
                ),
            },
            {
                "id": "whatsapp",
                "label": "WhatsApp",
                "optional": True,
                "enabled_by_default": False,
                "configured": settings.whatsapp_ready,
                "signing": "not_applicable",
                "target": provider,
                "recipient_count": len(settings.whatsapp_recipients),
                "detail": (
                    f"Optional. {provider} sends to "
                    f"{len(settings.whatsapp_recipients)} recipient(s)."
                    if settings.whatsapp_ready
                    else "Optional and off by default. No WhatsApp provider or "
                    "recipient list is configured."
                ),
            },
        ],
    }

@router.get("/historical-records/{pond_id}")
def get_pond_historical_records(pond_id: int, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    pond = db.query(Pond).filter(Pond.id == pond_id).first()
    if pond is None or not _can_access_pond(db, current_user, pond):
        raise HTTPException(status_code=404, detail="Pond not found.")
    return (
        db.query(HistoricalRecord)
        .filter(HistoricalRecord.pond_id == pond_id)
        .order_by(desc(HistoricalRecord.detected_at))
        .all()
    )

@router.post("/growth")
def add_fish_growth_record(payload: GrowthRecordPayload, db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    pond = db.query(Pond).filter(Pond.id == payload.pond_id).first()
    if pond is None or not _can_access_pond(db, current_user, pond):
        raise HTTPException(status_code=404, detail="Pond not found.")
    stocking_species_ids = {entry.species_id for entry in pond.stocking}
    if not stocking_species_ids and pond.species_id:
        stocking_species_ids.add(pond.species_id)
    species_id = payload.species_id
    if species_id is not None and species_id not in stocking_species_ids:
        raise HTTPException(status_code=400, detail="Species is not stocked in this pond.")
    if species_id is None:
        if len(stocking_species_ids) > 1:
            raise HTTPException(
                status_code=422,
                detail="Choose a species for this growth and feeding record.",
            )
        species_id = next(iter(stocking_species_ids), pond.species_id)
    record = FishGrowthRecord(
        pond_id=payload.pond_id,
        species_id=species_id,
        recorded_by_id=current_user.id,
        average_weight_g=payload.average_weight_g,
        estimated_count=payload.estimated_count,
        feeding_rate_kg=payload.feeding_rate_kg,
        notes=payload.notes
    )
    db.add(record)
    db.commit()
    db.refresh(record)
    return record
@router.get("/growth/{pond_id}")
def list_fish_growth_records(
    pond_id: int,
    limit: int = Query(default=500, ge=1, le=2000),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Growth / harvest records for one pond, newest first.

    The POST above is write-only, so the harvest CSV export and the Growth &
    History review need this read side to exist at all.
    """
    pond = db.query(Pond).filter(Pond.id == pond_id).first()
    if pond is None or not _can_access_pond(db, current_user, pond):
        raise HTTPException(status_code=404, detail="Pond not found.")
    rows = (
        db.query(FishGrowthRecord)
        .filter(FishGrowthRecord.pond_id == pond_id)
        .order_by(desc(FishGrowthRecord.recorded_at))
        .limit(limit)
        .all()
    )
    return {
        "pond_id": pond.id,
        "pond_id_code": pond.pond_id_code,
        "pond_name": pond.name,
        "growth_stage": pond.growth_stage,
        "count": len(rows),
        "records": [
            {
                "id": row.id,
                "species_id": row.species_id,
                "average_weight_g": row.average_weight_g,
                "estimated_count": row.estimated_count,
                "feeding_rate_kg": row.feeding_rate_kg,
                "notes": row.notes,
                "recorded_at": row.recorded_at,
            }
            for row in rows
        ],
    }
