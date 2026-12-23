import re
from datetime import datetime, timedelta, timezone
from math import isfinite
from typing import Optional

from sqlalchemy import desc, or_
from sqlalchemy.orm import Session

from app.models.devices import Device, DeviceReading
from app.models.monitoring import (
    HistoricalRecord,
    Notification,
    PondAssessment,
    SensorReading,
)
from app.models.pond import Farm, Pond
from app.models.species import SpeciesLimit, SpeciesParameter, SpeciesSource
from app.services.alert_dispatcher import dispatch_alert
from app.services.growth_stage_profiles import (
    GROWTH_STAGE_PROFILES,
    adjust_growth_stage_thresholds,
)
from app.services.species_database import load_species_database_file


TOTAL_AMMONIA_PARAMETER = "Ammonia, total"
SENSOR_READING_MAX_AGE = timedelta(minutes=5)
MANUAL_READING_MAX_AGE = timedelta(hours=24)
AMMONIA_INPUT_MAX_AGE = timedelta(hours=24)
READING_NAMES = {
    "temperature_c": "Temperature",
    "ph": "pH",
    "dissolved_oxygen_mg_l": "Dissolved oxygen",
    "ammonia_total_mg_l": TOTAL_AMMONIA_PARAMETER,
    "ammonia_nh3_mg_l": "Ammonia (un-ionized NH3, calculated)",
    "conductivity_us_cm": "Conductivity",
    "tds_ppm": "TDS (ppm)",
    "turbidity": "Turbidity",
}


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def _is_recent(timestamp: Optional[datetime], now: datetime, max_age: timedelta) -> bool:
    if timestamp is None:
        return False
    age = now - _utc(timestamp)
    return timedelta(0) <= age <= max_age


def _latest_readings(db: Session, pond_id: int, parameter_name: str, limit: int = 2):
    legacy = (
        db.query(SensorReading)
        .filter(
            SensorReading.pond_id == pond_id,
            SensorReading.parameter_name == parameter_name,
            or_(SensorReading.is_demo.is_(False), SensorReading.is_demo.is_(None)),
        )
        .order_by(desc(SensorReading.timestamp))
        .limit(limit)
        .all()
    )
    device = (
        db.query(DeviceReading)
        .join(Device, Device.device_id == DeviceReading.device_id)
        .filter(
            Device.pond_id == pond_id,
            Device.status == "paired",
            DeviceReading.parameter_name == parameter_name,
            or_(DeviceReading.is_demo.is_(False), DeviceReading.is_demo.is_(None)),
        )
        .order_by(desc(DeviceReading.timestamp))
        .limit(limit)
        .all()
    )
    return sorted(
        legacy + device,
        key=lambda item: _utc(item.timestamp),
        reverse=True,
    )[:limit]


def _reading_trend(current, previous) -> Optional[str]:
    if current is None or previous is None:
        return None
    if current.value > previous.value:
        return "Rising"
    if current.value < previous.value:
        return "Falling"
    return "Stable"


def _format_limit(minimum: Optional[float], maximum: Optional[float], unit: str) -> str:
    if minimum is None and maximum is None:
        return "No limits"
    if minimum is None:
        return f"≤ {maximum:g} {unit}".strip()
    if maximum is None:
        return f"≥ {minimum:g} {unit}".strip()
    return f"{minimum:g}–{maximum:g} {unit}".strip()


def parameter_assessment(
    limit: SpeciesLimit,
    value: Optional[float],
    unit: str,
    stale: bool = False,
    growth_stage: str = "fingerlings",
) -> dict:
    safe_min, safe_max, warn_min, warn_max = adjust_growth_stage_thresholds(
        limit.safe_min,
        limit.safe_max,
        limit.warn_min,
        limit.warn_max,
        growth_stage,
    )
    stage_adjusted = (
        safe_min != limit.safe_min
        or safe_max != limit.safe_max
        or warn_min != limit.warn_min
        or warn_max != limit.warn_max
    )
    warning_reason = limit.reason_warning
    danger_reason = limit.reason_danger
    if stage_adjusted:
        stage_note = (
            f"Thresholds are stage-adjusted for "
            f"{GROWTH_STAGE_PROFILES[growth_stage]['label']}."
        )
        warning_reason = f"{warning_reason} {stage_note}".strip()
        danger_reason = f"{danger_reason} {stage_note}".strip()
    safe_range = _format_limit(safe_min, safe_max, unit)
    warning_range = _format_limit(warn_min, warn_max, unit)
    if warn_min is None and warn_max is None:
        danger_range = "No limits"
    elif warn_min is None:
        danger_range = f"> {warn_max:g} {unit}".strip()
    elif warn_max is None:
        danger_range = f"< {warn_min:g} {unit}".strip()
    else:
        danger_range = f"< {warn_min:g} or > {warn_max:g} {unit}".strip()

    if all(bound is None for bound in (
        safe_min, safe_max, warn_min, warn_max
    )):
        return {
            "status": None,
            "safe_range": None,
            "warning_range": None,
            "danger_range": None,
            "range_used": None,
            "reason": None,
            "reason_warning": warning_reason,
            "reason_danger": danger_reason,
        }
    if value is None or stale:
        return {
            "status": "Incomplete",
            "safe_range": safe_range,
            "warning_range": warning_range,
            "danger_range": danger_range,
            "range_used": None,
            "reason": "A current reading is required.",
            "reason_warning": warning_reason,
            "reason_danger": danger_reason,
        }

    in_safe = (
        (safe_min is None or value >= safe_min)
        and (safe_max is None or value <= safe_max)
    )
    if in_safe:
        return {
            "status": "Safe",
            "safe_range": safe_range,
            "warning_range": warning_range,
            "danger_range": danger_range,
            "range_used": safe_range,
            "reason": None,
            "reason_warning": warning_reason,
            "reason_danger": danger_reason,
        }

    in_warning = (
        (warn_min is None or value >= warn_min)
        and (warn_max is None or value <= warn_max)
    )
    if in_warning:
        return {
            "status": "Warning",
            "safe_range": safe_range,
            "warning_range": warning_range,
            "danger_range": danger_range,
            "range_used": warning_range,
            "reason": warning_reason,
            "reason_warning": warning_reason,
            "reason_danger": danger_reason,
        }
    return {
        "status": "Danger",
        "safe_range": safe_range,
        "warning_range": warning_range,
        "danger_range": danger_range,
        "range_used": danger_range,
        "reason": danger_reason,
        "reason_warning": warning_reason,
        "reason_danger": danger_reason,
    }


def overall_pond_health_status(statuses: list[str]) -> str:
    if "Danger" in statuses:
        return "ENDANGERED"
    if "Warning" in statuses:
        return "ALERT"
    if "Incomplete" in statuses:
        return "DATA UNAVAILABLE"
    if "Safe" in statuses:
        return "SAFE"
    return "DATA UNAVAILABLE"


def _calculate_ammonia_nh3(total: float, ph: float, temperature_c: float) -> float:
    steps = load_species_database_file()["ammonia_calculation"]["steps"]
    temperature_offset = float(re.findall(r"\d+(?:\.\d+)?", steps[0])[0])
    pka_offset, pka_temperature_factor = (
        float(value) for value in re.findall(r"\d+(?:\.\d+)?", steps[1])
    )
    exponent_base = float(re.findall(r"\d+(?:\.\d+)?", steps[2])[0])

    temperature_kelvin = temperature_c + temperature_offset
    if temperature_kelvin <= 0:
        return float("nan")
    pka = pka_offset + pka_temperature_factor / temperature_kelvin
    exponent = pka - ph
    if exponent >= 300:
        fraction_nh3 = 0.0
    elif exponent <= -300:
        fraction_nh3 = 1.0
    else:
        fraction_nh3 = 1 / (1 + exponent_base ** exponent)
    return total * fraction_nh3


def latest_parameter_reading(
    db: Session,
    pond_id: int,
    parameter_id: str,
    now: Optional[datetime] = None,
) -> dict:
    current_time = now or datetime.now(timezone.utc)
    if parameter_id == "ammonia_nh3_mg_l":
        total = _latest_readings(db, pond_id, TOTAL_AMMONIA_PARAMETER, limit=1)
        ph = _latest_readings(db, pond_id, "pH", limit=1)
        temperature = _latest_readings(db, pond_id, "Temperature", limit=1)
        inputs = [items[0] if items else None for items in (total, ph, temperature)]
        if not all(
            reading is not None
            and _is_recent(reading.timestamp, current_time, AMMONIA_INPUT_MAX_AGE)
            for reading in inputs
        ):
            return {
                "value": None,
                "timestamp": inputs[0].timestamp if inputs[0] else None,
                "is_demo": any(item.is_demo for item in inputs if item is not None),
                "source_type": "calculated",
                "stale": True,
                "trend": None,
            }

        total_reading, ph_reading, temperature_reading = inputs
        values = (
            float(total_reading.value),
            float(ph_reading.value),
            float(temperature_reading.value),
        )
        if not all(isfinite(value) for value in values) or values[0] < 0:
            calculated = None
        else:
            calculated = _calculate_ammonia_nh3(values[0], values[1], values[2])
            if not isfinite(calculated):
                calculated = None
        return {
            "value": calculated,
            "timestamp": total_reading.timestamp,
            "is_demo": any(item.is_demo for item in inputs),
            "source_type": "calculated",
            "stale": calculated is None,
            "trend": None,
        }

    reading_name = READING_NAMES[parameter_id]
    readings = _latest_readings(db, pond_id, reading_name)
    reading = readings[0] if readings else None
    if reading is None:
        return {
            "value": None,
            "timestamp": None,
            "is_demo": False,
            "source_type": "sensor",
            "stale": True,
            "trend": None,
        }

    max_age = (
        MANUAL_READING_MAX_AGE
        if reading.source_type == "manual"
        else SENSOR_READING_MAX_AGE
    )
    return {
        "value": reading.value,
        "timestamp": reading.timestamp,
        "is_demo": reading.is_demo,
        "source_type": reading.source_type,
        "stale": not _is_recent(reading.timestamp, current_time, max_age),
        "trend": _reading_trend(reading, readings[1] if len(readings) > 1 else None),
    }


def pond_parameter_assessments(
    db: Session,
    pond_id: int,
    species_id: Optional[str],
    now: Optional[datetime] = None,
    growth_stage: str = "fingerlings",
) -> list[dict]:
    if species_id is None:
        return []

    current_time = now or datetime.now(timezone.utc)
    rows = (
        db.query(SpeciesLimit, SpeciesParameter)
        .join(SpeciesParameter, SpeciesParameter.id == SpeciesLimit.parameter_id)
        .filter(SpeciesLimit.species_id == species_id)
        .order_by(SpeciesParameter.id)
        .all()
    )
    results = []
    for limit, parameter in rows:
        reading = latest_parameter_reading(db, pond_id, parameter.id, current_time)
        assessment = parameter_assessment(
            limit,
            reading["value"],
            parameter.unit,
            stale=reading["stale"],
            growth_stage=growth_stage,
        )
        input_method = reading["source_type"]
        if reading["timestamp"] is None:
            input_method = (
                "calculated" if parameter.input_source == "calculated"
                else "manual" if "manual" in parameter.input_source.lower()
                else "sensor"
            )
        sources = (
            db.query(SpeciesSource)
            .filter(
                SpeciesSource.species_id == species_id,
                SpeciesSource.id.in_(limit.source_ids or []),
            )
            .order_by(SpeciesSource.id)
            .all()
        )
        results.append({
            "parameter_id": parameter.id,
            "parameter_name": parameter.label,
            "label": parameter.label,
            "unit": parameter.unit,
            "input_source": parameter.input_source,
            "input_method": input_method,
            "value": reading["value"],
            "timestamp": reading["timestamp"],
            "reading_source": input_method,
            "trend": reading["trend"],
            "stale": reading["stale"],
            "status": assessment["status"],
            "safe_range": assessment["safe_range"],
            "warning_range": assessment["warning_range"],
            "danger_range": assessment["danger_range"],
            "range_used": assessment["range_used"],
            "reason": assessment["reason"],
            "growth_stage": growth_stage,
            "growth_stage_label": GROWTH_STAGE_PROFILES[growth_stage]["label"],
            "reason_warning": assessment["reason_warning"],
            "reason_danger": assessment["reason_danger"],
            "suggested_action": limit.suggested_action,
            "reference_text": limit.reference,
            "design_note": limit.design_note,
            "sources": [
                {"id": source.id, "title": source.title, "url": source.url, "note": source.note}
                for source in sources
            ],
        })
    return results


def evaluate_pond_health(
    pond: Pond,
    db: Session,
    record_repeated_assessment: bool = True,
) -> None:
    parameters = pond_parameter_assessments(
        db,
        pond.id,
        pond.species_id,
        growth_stage=pond.growth_stage,
    )
    statuses = [
        parameter["status"]
        for parameter in parameters
        if parameter["status"] is not None
    ]
    health_status = overall_pond_health_status(statuses)
    previous_status = pond.health_status
    if not record_repeated_assessment and previous_status == health_status:
        return
    pond.health_status = health_status

    findings = [
        parameter
        for parameter in parameters
        if parameter["status"] in {"Warning", "Danger"}
    ]
    findings.sort(key=lambda item: 0 if item["status"] == "Danger" else 1)

    if health_status == "SAFE":
        db.add(PondAssessment(
            pond_id=pond.id,
            status="SAFE",
            problem_description="All current required readings are within their safe ranges.",
        ))
        db.commit()
        return

    primary = findings[0] if findings else None
    if primary is not None:
        assessment = PondAssessment(
            pond_id=pond.id,
            status=health_status,
            affected_parameter=primary["parameter_name"],
            measured_value=primary["value"],
            problem_description=primary["reason"] or "Reading is outside its safe range.",
            possible_effect="Fish may be stressed if this condition persists.",
            suggested_solution=primary["suggested_action"],
        )
    else:
        assessment = PondAssessment(
            pond_id=pond.id,
            status="DATA UNAVAILABLE",
            problem_description=(
                "Choose a species and record current readings before assessing this pond."
                if pond.species_id is None
                else "Required water-quality readings are missing or old; status is Incomplete."
            ),
        )
    db.add(assessment)

    pending_alert = None
    if previous_status != health_status and primary is not None:
        recipients = set()
        if pond.farm_id:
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
                affected_parameter=primary["parameter_name"],
                actual_reading=f"{primary['value']} {primary['unit']}".strip(),
                recommended_range=primary["range_used"] or "Unavailable",
                possible_problem=primary["reason"] or "",
                proposed_solution=primary["suggested_action"] or "",
                reading_source=primary["reading_source"],
                reading_timestamp=primary["timestamp"],
            ))

        db.add(HistoricalRecord(
            pond_id=pond.id,
            previous_status=previous_status,
            new_status=health_status,
            abnormal_parameters=", ".join(
                f"{item['parameter_name']} ({item['value']} {item['unit']})"
                for item in findings
            ),
            proposed_solutions=primary["suggested_action"],
        ))

        # Outbound channels hear about the transition, not about every
        # assessment: the dispatcher drops anything below ALERT and applies its
        # own per-(pond, alert type) cooldown.
        pond_label = pond.name or f"pond {pond.id}"
        pending_alert = {
            "alert_type": f"pond_health_{health_status.lower()}",
            "severity": health_status,
            "message": (
                f"{pond_label} moved from {previous_status} to {health_status}. "
                f"{primary['parameter_name']} read {primary['value']} "
                f"{primary['unit']} against a safe range of "
                f"{primary['range_used'] or 'unknown'}. "
                f"{primary['suggested_action'] or ''}"
            ).strip(),
            "metadata": {
                "pond_name": pond.name,
                "pond_id_code": getattr(pond, "pond_id_code", None),
                "previous_status": previous_status,
                "status": health_status,
                "parameter": primary["parameter_name"],
                "value": primary["value"],
                "unit": primary["unit"],
                "range_used": primary["range_used"],
                "reading_source": primary["reading_source"],
                "reading_timestamp": primary["timestamp"],
            },
        }

    db.commit()

    # After the commit, so a slow channel never holds the transaction open.
    # dispatch_alert never raises: a dead channel is logged, not propagated.
    if pending_alert is not None:
        dispatch_alert(pond.id, **pending_alert)
