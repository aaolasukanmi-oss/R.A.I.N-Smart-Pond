import hashlib
import hmac
from fastapi import APIRouter, Depends, HTTPException, Header, Query, Request, status
from sqlalchemy.orm import Session
from sqlalchemy import desc, or_
from pydantic import BaseModel, Field
from typing import Optional, Literal
from datetime import datetime, timedelta, timezone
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
from app.services.assessment_engine import (
    evaluate_pond_health,
    overall_pond_health_status,
    pond_parameter_assessments,
)
from app.models.species import FishSpecies, SpeciesLimit, SpeciesParameter, SpeciesSource
from app.models.security_event import SecurityEvent
from app.models.sensor_alert import SensorAlert
from app.services.device_status import pond_device_reading_state
from app.services.device_security import is_ingest_ip_blocked, record_suspicious_attempt
from app.services.sensor_alerts import (
    evaluate_sensor_reading_alerts,
    out_of_physical_range,
    record_out_of_range_alerts,
)
from app.services.species_database import species_reference_catalog

router = APIRouter(prefix="/api/monitoring", tags=["Water Quality Monitoring & Assessments"])


@router.get("/references")
def get_species_references(db: Session = Depends(get_db)):
    species_rows = (
        db.query(FishSpecies)
        .filter(FishSpecies.is_active.is_(True))
        .order_by(FishSpecies.display_name)
        .all()
    )
    return [species_reference_catalog(db, species) for species in species_rows]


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
    ammonia_total: Optional[float] = None
    dissolved_oxygen: Optional[float] = None  # Optional: only submitted if tested with a kit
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

# --- 5. NOTIFICATIONS, HISTORICAL LOGS & GROWTH ---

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
            "device_id": alert.device_id,
        })
    if current_user.role == "admin":
        security_alerts = (
            db.query(SecurityEvent)
            .filter(SecurityEvent.event_type == "ip_blocked")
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
                "device_id_attempted": event.device_id_attempted,
            })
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
    events = (
        db.query(SecurityEvent)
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