import hashlib
import hmac
from fastapi import APIRouter, Depends, HTTPException, Header, Query, status
from sqlalchemy.orm import Session
from sqlalchemy import desc
from pydantic import BaseModel
from typing import Optional, Literal
from datetime import datetime, timedelta, timezone
from app.core.database import get_db
from app.core.security import get_current_user
from app.models.user import User
from app.models.pond import Pond, MonitoringSystem, Farm
from app.models.devices import Device, DeviceReading
from app.models.monitoring import (
    FishReferenceRange,
    SensorReading,
    PondAssessment,
    Notification,
    HistoricalRecord,
    FishGrowthRecord
)
from app.services.assessment_engine import (
    evaluate_pond_health,
    latest_parameter_reading,
    overall_pond_health_status,
    parameter_assessment,
)
from app.services.device_status import DEVICE_ONLINE_WINDOW, pond_device_reading_state

router = APIRouter(prefix="/api/monitoring", tags=["Water Quality Monitoring & Assessments"])

# --- SCHEMAS ---

class HardwarePayload(BaseModel):
    system_id_code: str
    temperature: Optional[float] = None
    ph: Optional[float] = None
    conductivity: Optional[float] = None
    turbidity: Optional[float] = None
    tds_ppm: Optional[float] = None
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
    db: Session = Depends(get_db),
    device_key: str = Header(default="", alias="X-Device-Key"),
):
    device = db.query(Device).filter(
        Device.device_id == payload.system_id_code.strip().upper()
    ).first()
    if device:
        supplied_hash = hashlib.sha256(device_key.encode("utf-8")).hexdigest()
        if (
            device.status == "revoked"
            or not hmac.compare_digest(supplied_hash, device.device_key_hash)
        ):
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
                ))
                recorded.append(name)

        now = datetime.now(timezone.utc)
        device.last_seen_at = now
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

    system = db.query(MonitoringSystem).filter(
        MonitoringSystem.system_id_code == payload.system_id_code.strip().upper()
    ).first()
    if not system:
        raise HTTPException(
            status_code=404,
            detail=f"ESP Device ID '{payload.system_id_code}' is not registered on the dashboard yet."
        )

    pond = db.query(Pond).filter(Pond.monitoring_system_id == system.id).first()
    if not pond:
        raise HTTPException(status_code=404, detail="Device is registered, but not linked to any pond yet.")

    sensor_entries = [
        ("Temperature", payload.temperature, "°C"),
        ("pH", payload.ph, "pH"),
        ("Conductivity", payload.conductivity, "µS/cm"),
        ("Turbidity", payload.turbidity, "sensor index"),
        ("TDS (ppm)", payload.tds_ppm, "ppm"),
    ]

    recorded = []
    for name, val, unit in sensor_entries:
        if val is not None:
            db.add(SensorReading(
                pond_id=pond.id,
                monitoring_system_id=system.id,
                parameter_name=name,
                value=val,
                unit=unit,
                source_type="sensor",
                is_demo=payload.is_demo
            ))
            recorded.append(name)

    system.last_ping = datetime.now(timezone.utc)
    db.commit()

    evaluate_pond_health(pond, db)
    return {"message": "Sensor readings recorded", "recorded_parameters": recorded, "pond_status": pond.health_status}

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
    has_paired_device, last_device_reading_at = pond_device_reading_state(db, pond.id)
    now = datetime.now(timezone.utc)
    normalized_device_reading_at = (
        last_device_reading_at.replace(tzinfo=timezone.utc)
        if last_device_reading_at is not None and last_device_reading_at.tzinfo is None
        else last_device_reading_at
    )
    device_is_quiet = has_paired_device and (
        normalized_device_reading_at is None
        or not timedelta(0) <= now - normalized_device_reading_at <= DEVICE_ONLINE_WINDOW
    )

    refs = db.query(FishReferenceRange).filter(FishReferenceRange.species == pond.fish_species).all()
    parameters_summary = []
    parameter_statuses = []
    current_time = datetime.now(timezone.utc)

    for ref in refs:
        latest = latest_parameter_reading(db, pond.id, ref)
        assessment = parameter_assessment(ref, latest["value"])
        if device_is_quiet and ref.input_method in {"sensor", "calculated"}:
            assessment = parameter_assessment(ref, None)
        latest = latest_parameter_reading(db, pond.id, ref, now=current_time)
        assessment = parameter_assessment(
            ref,
            latest["value"],
            unavailable=latest["unavailable"],
        )
        parameter_statuses.append(assessment["status"])

        parameters_summary.append({
            "parameter_name": ref.parameter_name,
            "unit": ref.unit,
            "input_method": ref.input_method,
            "has_thresholds": ref.has_thresholds,
            "calibration_note": None if ref.has_thresholds else (
                "Reference values pending" if ref.reference_values_pending
                else "Display only — no status limits set"
            ),
            "value": latest["value"],
            "is_demo": latest["is_demo"],
            "timestamp": latest["timestamp"],
            "reading_source": latest["source_type"],
            "approval_note": ref.approval_note,
            "parameter_approval_note": ref.parameter_approval_note,
            "source_type": latest["source_type"],
            "reference_values_pending": ref.reference_values_pending,
            "optimal_range": assessment["safe_range"],
            "status": assessment["status"],
            "safe_range": assessment["safe_range"],
            "warning_range": assessment["warning_range"],
            "danger_range": assessment["danger_range"],
            "range_used": assessment["range_used"],
            "reason": assessment["reason"],
            "suggested_action": ref.suggested_action,
            "reference_text": ref.reference_text,
            "design_note": ref.design_note,
            "sources": ref.sources or [],
            "profile_status": ref.profile_status,
        })

    latest_assessment = (
        db.query(PondAssessment)
        .filter(PondAssessment.pond_id == pond.id)
        .order_by(desc(PondAssessment.assessed_at))
        .first()
    )
    health_status = overall_pond_health_status(parameter_statuses)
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

    return {
        "pond_id": pond.id,
        "pond_id_code": pond.pond_id_code,
        "pond_name": pond.name,
        "fish_species": pond.fish_species,
        "health_status": pond.health_status,
        "last_device_reading_at": last_device_reading_at,
        "profile_status": refs[0].profile_status if refs else None,
        "health_status": health_status,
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
    current_user: User = Depends(get_current_user)
):
    pond = db.query(Pond).filter(Pond.id == pond_id).first()
    if pond is None or not _can_access_pond(db, current_user, pond):
        raise HTTPException(status_code=404, detail="Pond not found.")

    now = datetime.now(timezone.utc)
    if timeframe == "24h":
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
        SensorReading.timestamp >= since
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
        )
    )
    if timeframe == "custom" and end_date:
        device_readings = device_readings.filter(DeviceReading.timestamp <= end_date)

    combined = legacy_readings + device_readings.order_by(DeviceReading.timestamp.asc()).all()
    return sorted(combined, key=lambda reading: _timestamp_key(reading.timestamp))

# --- 5. REFERENCE DATABASE, NOTIFICATIONS, HISTORICAL LOGS & GROWTH ---

@router.get("/references")
def get_fish_references(db: Session = Depends(get_db), current_user: User = Depends(get_current_user)):
    return db.query(FishReferenceRange).all()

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
        reference = None
        if pond is not None:
            reference = db.query(FishReferenceRange).filter(
                FishReferenceRange.species == pond.fish_species,
                FishReferenceRange.parameter_name == notification.affected_parameter,
            ).first()

        reading_source = notification.reading_source
        reading_timestamp = notification.reading_timestamp
        if reading_timestamp is None:
            legacy_reading = db.query(SensorReading).filter(
                SensorReading.pond_id == notification.pond_id,
                SensorReading.parameter_name == notification.affected_parameter,
                SensorReading.timestamp <= notification.created_at,
            ).order_by(desc(SensorReading.timestamp)).first()
            device_reading = (
                db.query(DeviceReading)
                .join(Device, Device.device_id == DeviceReading.device_id)
                .filter(
                    Device.pond_id == notification.pond_id,
                    Device.status == "paired",
                    DeviceReading.parameter_name == notification.affected_parameter,
                    DeviceReading.timestamp <= notification.created_at,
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
        if reading_source is None and reference is not None:
            reading_source = reference.input_method

        result = {
            column.name: getattr(notification, column.name)
            for column in Notification.__table__.columns
        }
        result.update({
            "unit": reference.unit if reference is not None else None,
            "reference_text": reference.reference_text if reference is not None else None,
            "sources": reference.sources if reference is not None else [],
            "reading_source": reading_source,
            "reading_timestamp": reading_timestamp,
            "approval_note": (
                reference.parameter_approval_note
                if reference is not None
                else None
            ),
        })
        results.append(result)
    return results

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
    record = FishGrowthRecord(
        pond_id=payload.pond_id,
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