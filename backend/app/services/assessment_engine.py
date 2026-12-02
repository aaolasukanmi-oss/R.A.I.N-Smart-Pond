from datetime import datetime, timedelta, timezone
from math import isfinite
from typing import List, Optional

from sqlalchemy import desc
from sqlalchemy.orm import Session

from app.models.devices import Device, DeviceReading
from app.models.monitoring import (
    FishReferenceRange,
    HistoricalRecord,
    Notification,
    PondAssessment,
    SensorReading,
)
from app.models.pond import Pond
from app.services.device_status import DEVICE_ONLINE_WINDOW, pond_device_reading_state
from app.models.pond import MonitoringSystem, Pond


TOTAL_AMMONIA_PARAMETER = "Ammonia, total"
CALCULATED_AMMONIA_PARAMETER = "Ammonia (un-ionized NH3, calculated)"
AMMONIA_INPUT_MAX_AGE = timedelta(hours=24)
SENSOR_READING_MAX_AGE = timedelta(minutes=5)


def _is_recent(timestamp: Optional[datetime], now: datetime, max_age: timedelta) -> bool:
    if timestamp is None:
        return False
    timestamp = (
        timestamp.replace(tzinfo=timezone.utc)
        if timestamp.tzinfo is None
        else timestamp
    )
    age = now - timestamp
    return timedelta(0) <= age <= max_age


def _sensor_device_is_offline(db: Session, pond_id: int, now: datetime) -> bool:
    paired_devices = (
        db.query(Device)
        .filter(Device.pond_id == pond_id, Device.status == "paired")
        .all()
    )
    if paired_devices:
        return not any(
            _is_recent(device.last_seen_at, now, SENSOR_READING_MAX_AGE)
            for device in paired_devices
        )

    pond = db.query(Pond).filter(Pond.id == pond_id).first()
    if pond is not None and pond.monitoring_system_id is not None:
        system = (
            db.query(MonitoringSystem)
            .filter(MonitoringSystem.id == pond.monitoring_system_id)
            .first()
        )
        if system is not None:
            return not _is_recent(system.last_ping, now, SENSOR_READING_MAX_AGE)
    return False


def _format_limit(minimum: Optional[float], maximum: Optional[float], unit: str) -> str:
    if minimum is None and maximum is None:
        return "Not set"
    if minimum is None:
        return f"≤ {maximum:g} {unit}".strip()
    if maximum is None:
        return f"≥ {minimum:g} {unit}".strip()
    return f"{minimum:g}–{maximum:g} {unit}".strip()


def _format_warning_band(reference: FishReferenceRange) -> str:
    if (
        reference.warning_min is not None
        and reference.safe_min is not None
        and reference.warning_max is None
    ):
        return f"{reference.warning_min:g} to < {reference.safe_min:g} {reference.unit}".strip()
    if (
        reference.warning_max is not None
        and reference.safe_max is not None
        and reference.warning_min is None
    ):
        return f"> {reference.safe_max:g} to {reference.warning_max:g} {reference.unit}".strip()
    return _format_limit(reference.warning_min, reference.warning_max, reference.unit)


def parameter_assessment(
    reference: FishReferenceRange,
    value: Optional[float],
    unavailable: bool = False,
) -> dict:
    safe_range = _format_limit(reference.safe_min, reference.safe_max, reference.unit)
    warning_range = _format_warning_band(reference)
    if reference.warning_min is None and reference.warning_max is None:
        danger_range = "No limits set"
    elif reference.warning_min is None:
        danger_range = f"> {reference.warning_max:g} {reference.unit}".strip()
    elif reference.warning_max is None:
        danger_range = f"< {reference.warning_min:g} {reference.unit}".strip()
    else:
        danger_range = (
            f"< {reference.warning_min:g} or > {reference.warning_max:g} {reference.unit}"
        ).strip()

    if value is None:
        return {
            "status": "Incomplete",
            "safe_range": safe_range if reference.has_thresholds else None,
            "warning_range": warning_range if reference.has_thresholds else None,
            "danger_range": danger_range if reference.has_thresholds else None,
            "range_used": None,
            "reason": None,
        }
    if reference.reference_values_pending:
    if not reference.has_thresholds:
        return {
            "status": "Not assessed",
            "safe_range": None,
            "warning_range": None,
            "danger_range": None,
            "range_used": None,
            "reason": None,
        }
    if unavailable:
        return {
            "status": "Unavailable",
            "safe_range": safe_range,
            "warning_range": warning_range,
            "danger_range": danger_range,
            "range_used": None,
            "reason": None,
        }
    safe = (
        (reference.safe_min is None or value >= reference.safe_min)
        and (reference.safe_max is None or value <= reference.safe_max)
    )
    warning = (
        (reference.warning_min is None or value >= reference.warning_min)
        and (reference.warning_max is None or value <= reference.warning_max)
    )
    if safe:
        return {
            "status": "Safe",
            "safe_range": safe_range,
            "warning_range": warning_range,
            "danger_range": danger_range,
            "range_used": safe_range,
            "reason": None,
        }
    if warning:
        if reference.safe_min is not None and value < reference.safe_min:
            low = reference.warning_min
            high_text = f"< {reference.safe_min:g}"
            range_used = (
                f"{low:g} to {high_text} {reference.unit}"
                if low is not None
                else f"< {reference.safe_min:g} {reference.unit}"
            ).strip()
        elif reference.safe_max is not None and value > reference.safe_max:
            high = reference.warning_max
            low_text = f"> {reference.safe_max:g}"
            range_used = (
                f"{low_text} to {high:g} {reference.unit}"
                if high is not None
                else f"> {reference.safe_max:g} {reference.unit}"
            ).strip()
        else:
            range_used = warning_range
        return {
            "status": "Warning",
            "safe_range": safe_range,
            "warning_range": warning_range,
            "danger_range": danger_range,
            "range_used": range_used,
            "reason": reference.reason_warning,
        }
    return {
        "status": "Danger",
        "safe_range": safe_range,
        "warning_range": warning_range,
        "danger_range": danger_range,
        "range_used": danger_range,
        "reason": reference.reason_danger,
    }


def overall_pond_health_status(statuses: List[str]) -> str:
    if "Danger" in statuses:
        return "ENDANGERED"
    if "Warning" in statuses:
        return "ALERT"
    if any(status in statuses for status in ("Incomplete", "Unavailable")):
        return "DATA UNAVAILABLE"
    if "Safe" in statuses:
        return "SAFE"
    return "DATA UNAVAILABLE"


def _latest_reading(db: Session, pond_id: int, parameter_name: str):
    legacy = (
        db.query(SensorReading)
        .filter(
            SensorReading.pond_id == pond_id,
            SensorReading.parameter_name == parameter_name,
        )
        .order_by(desc(SensorReading.timestamp))
        .first()
    )
    device = (
        db.query(DeviceReading)
        .join(Device, Device.device_id == DeviceReading.device_id)
        .filter(
            Device.pond_id == pond_id,
            Device.status == "paired",
            DeviceReading.parameter_name == parameter_name,
        )
        .order_by(desc(DeviceReading.timestamp))
        .first()
    )
    if legacy is None:
        return device
    if device is None:
        return legacy
    legacy_time = (
        legacy.timestamp.replace(tzinfo=timezone.utc)
        if legacy.timestamp.tzinfo is None
        else legacy.timestamp
    )
    device_time = (
        device.timestamp.replace(tzinfo=timezone.utc)
        if device.timestamp.tzinfo is None
        else device.timestamp
    )
    return device if device_time > legacy_time else legacy


def _is_fresh(
    reading,
    now: datetime,
    max_age: timedelta = AMMONIA_INPUT_MAX_AGE,
) -> bool:
    if reading is None or reading.timestamp is None:
        return False
    timestamp = (
        reading.timestamp.replace(tzinfo=timezone.utc)
        if reading.timestamp.tzinfo is None
        else reading.timestamp
    )
    age = now - timestamp
    return timedelta(0) <= age <= max_age
def _is_fresh(reading, now: datetime) -> bool:
    return reading is not None and _is_recent(
        reading.timestamp,
        now,
        AMMONIA_INPUT_MAX_AGE,
    )


def latest_parameter_reading(
    db: Session,
    pond_id: int,
    reference: FishReferenceRange,
    now: Optional[datetime] = None,
) -> dict:
    if reference.parameter_name != CALCULATED_AMMONIA_PARAMETER:
        reading = _latest_reading(db, pond_id, reference.parameter_name)
        value = reading.value if reading else None
        if (
            isinstance(reading, DeviceReading)
            and not _is_fresh(reading, now or datetime.now(timezone.utc), DEVICE_ONLINE_WINDOW)
        ):
            value = None
        current_time = now or datetime.now(timezone.utc)
        unavailable = False
        if reference.input_method == "sensor":
            unavailable = (
                not _is_recent(
                    reading.timestamp if reading is not None else None,
                    current_time,
                    SENSOR_READING_MAX_AGE,
                )
                if reading is not None
                else _sensor_device_is_offline(db, pond_id, current_time)
            )
        return {
            "value": value,
            "timestamp": reading.timestamp if reading else None,
            "is_demo": reading.is_demo if reading else False,
            "source_type": reading.source_type if reading else reference.input_method,
            "unavailable": unavailable,
        }

    current_time = now or datetime.now(timezone.utc)
    total_ammonia = _latest_reading(db, pond_id, TOTAL_AMMONIA_PARAMETER)
    ph = _latest_reading(db, pond_id, "pH")
    temperature = _latest_reading(db, pond_id, "Temperature")
    inputs = (total_ammonia, ph, temperature)
    metadata = {
        "timestamp": total_ammonia.timestamp if total_ammonia else None,
        "is_demo": any(reading.is_demo for reading in inputs if reading is not None),
        "source_type": "calculated",
    }

    if not all(_is_fresh(reading, current_time) for reading in inputs):
        return {"value": None, "unavailable": False, **metadata}

    total_value = float(total_ammonia.value)
    ph_value = float(ph.value)
    temperature_kelvin = float(temperature.value) + 273.15
    if (
        not all(isfinite(value) for value in (total_value, ph_value, temperature_kelvin))
        or total_value < 0
        or temperature_kelvin <= 0
    ):
        return {"value": None, "unavailable": False, **metadata}

    pka = 0.09018 + 2729.92 / temperature_kelvin
    exponent = pka - ph_value
    if exponent >= 300:
        fraction_nh3 = 0.0
    elif exponent <= -300:
        fraction_nh3 = 1.0
    else:
        fraction_nh3 = 1 / (1 + 10 ** exponent)
    value = total_value * fraction_nh3
    return {
        "value": value if isfinite(value) else None,
        "unavailable": False,
        **metadata,
    }


def evaluate_pond_health(
    pond: Pond,
    db: Session,
    record_repeated_assessment: bool = True,
) -> None:
    has_paired_device, last_device_reading_at = pond_device_reading_state(db, pond.id)
    if has_paired_device:
        now = datetime.now(timezone.utc)
        reading_time = (
            last_device_reading_at.replace(tzinfo=timezone.utc)
            if last_device_reading_at is not None and last_device_reading_at.tzinfo is None
            else last_device_reading_at
        )
        reading_age = now - reading_time if reading_time is not None else None
        if (
            reading_age is None
            or reading_age < timedelta(0)
            or reading_age > DEVICE_ONLINE_WINDOW
        ):
            previous_status = pond.health_status
            pond.health_status = "Unavailable"
            last_reading_label = (
                reading_time.isoformat() if reading_time is not None else "none"
            )
            if previous_status != "Unavailable":
                db.add(PondAssessment(
                    pond_id=pond.id,
                    status="Unavailable",
                    problem_description=(
                        "No paired-device reading was received in the last five minutes. "
                        f"Last reading: {last_reading_label}."
                    ),
                ))
                db.add(HistoricalRecord(
                    pond_id=pond.id,
                    previous_status=previous_status,
                    new_status="Unavailable",
                    abnormal_parameters="Paired device has no recent reading",
                ))
            db.commit()
            return

    references = (
        db.query(FishReferenceRange)
        .filter(FishReferenceRange.species == pond.fish_species)
        .all()
    )
    threshold_references = [reference for reference in references if reference.has_thresholds]
    if not threshold_references:
        previous_status = pond.health_status
        pond.health_status = "DATA UNAVAILABLE"
        if previous_status != "DATA UNAVAILABLE":
            db.add(PondAssessment(
                pond_id=pond.id,
                status="DATA UNAVAILABLE",
                problem_description="Reference values pending or no approved limits are available.",
            ))
        db.commit()
        return

    findings = []
    statuses = []
    current_time = datetime.now(timezone.utc)
    for reference in threshold_references:
        reading = latest_parameter_reading(db, pond.id, reference, now=current_time)
        assessment = parameter_assessment(
            reference,
            reading["value"],
            unavailable=reading["unavailable"],
        )
        statuses.append(assessment["status"])
        if assessment["status"] in {"Warning", "Danger"}:
            findings.append({
                "status": assessment["status"],
                "parameter": reference.parameter_name,
                "value": reading["value"],
                "unit": reference.unit,
                "range": assessment["range_used"],
                "reason": assessment["reason"],
                "solution": reference.suggested_action,
                "reading_source": reading["source_type"],
                "reading_timestamp": reading["timestamp"],
            })

    health_status = overall_pond_health_status(statuses)

    previous_status = pond.health_status
    if not record_repeated_assessment and previous_status == health_status:
        return
    pond.health_status = health_status
    if health_status == "SAFE":
        db.add(PondAssessment(
            pond_id=pond.id,
            status="SAFE",
            problem_description=f"All required readings for {pond.fish_species} are within the safe ranges.",
        ))
        db.commit()
        return

    if findings:
        findings.sort(key=lambda finding: 0 if finding["status"] == "Danger" else 1)
        primary = findings[0]
        assessment = PondAssessment(
            pond_id=pond.id,
            status=health_status,
            affected_parameter=primary["parameter"],
            measured_value=primary["value"],
            problem_description=primary["reason"],
            possible_effect="Fish may be stressed if this condition persists.",
            suggested_solution=primary["solution"],
        )
    else:
        primary = None
        assessment = PondAssessment(
            pond_id=pond.id,
            status="DATA UNAVAILABLE",
            problem_description="Required water-quality readings are missing; status is Incomplete.",
        )
    db.add(assessment)

    if previous_status != health_status and primary is not None:
        recipients = set()
        if pond.farm_id:
            from app.models.pond import Farm

            farm = db.query(Farm).filter(Farm.id == pond.farm_id).first()
            if farm:
                recipients.add(farm.admin_id)
        if pond.manager_id:
            recipients.add(pond.manager_id)
        if pond.farmer_id:
            recipients.add(pond.farmer_id)

        for user_id in recipients:
            db.add(Notification(
                user_id=user_id,
                pond_id=pond.id,
                severity=health_status,
                affected_parameter=primary["parameter"],
                actual_reading=f"{primary['value']} {primary['unit']}".strip(),
                recommended_range=primary["range"],
                possible_problem=primary["reason"],
                proposed_solution=primary["solution"],
                reading_source=primary["reading_source"],
                reading_timestamp=primary["reading_timestamp"],
            ))

        db.add(HistoricalRecord(
            pond_id=pond.id,
            previous_status=previous_status,
            new_status=health_status,
            abnormal_parameters=", ".join(
                f"{finding['parameter']} ({finding['value']} {finding['unit']})"
                for finding in findings
            ),
            proposed_solutions=primary["solution"],
        ))

    db.commit()
