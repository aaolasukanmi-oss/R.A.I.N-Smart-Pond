import hashlib
from datetime import datetime, timezone

from sqlalchemy import desc, or_, text
from sqlalchemy.orm import Session

from app.core.sensor_alert_config import (
    ALERT_SEVERITY,
    MISSING_DATA_AFTER,
    PHYSICAL_RANGES,
    SENSOR_UNITS,
    STUCK_CONSECUTIVE_READINGS,
    SUDDEN_JUMP_LIMITS,
)
from app.models.devices import Device, DeviceReading
from app.models.sensor_alert import SensorAlert


def _utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def _lock_alert_key(
    db: Session,
    device_id: str,
    pond_id: int,
    parameter_name: str,
    alert_type: str,
) -> None:
    if db.get_bind().dialect.name != "postgresql":
        return
    identity = f"{device_id}:{pond_id}:{parameter_name}:{alert_type}"
    digest = hashlib.sha256(identity.encode("utf-8")).digest()
    db.execute(
        text("SELECT pg_advisory_xact_lock(:key_one, :key_two)"),
        {
            "key_one": int.from_bytes(digest[:4], "big", signed=True),
            "key_two": int.from_bytes(digest[4:8], "big", signed=True),
        },
    )


def open_sensor_alert(
    db: Session,
    device: Device,
    parameter_name: str,
    alert_type: str,
    details: str,
    recommendation: str,
    detected_at: datetime,
    observed_value: float | None = None,
) -> SensorAlert | None:
    if device.status != "paired" or device.pond_id is None:
        return None

    _lock_alert_key(db, device.device_id, device.pond_id, parameter_name, alert_type)
    existing = db.query(SensorAlert).filter(
        SensorAlert.device_id == device.device_id,
        SensorAlert.pond_id == device.pond_id,
        SensorAlert.parameter_name == parameter_name,
        SensorAlert.alert_type == alert_type,
        SensorAlert.resolved_at.is_(None),
    ).first()
    if existing is not None:
        return existing

    alert = SensorAlert(
        device_id=device.device_id,
        pond_id=device.pond_id,
        parameter_name=parameter_name,
        alert_type=alert_type,
        severity=ALERT_SEVERITY[alert_type],
        details=details,
        recommendation=recommendation,
        observed_value=observed_value,
        detected_at=detected_at,
    )
    db.add(alert)
    db.flush()
    return alert


def close_sensor_alert(
    db: Session,
    device: Device,
    parameter_name: str,
    alert_type: str,
    resolved_at: datetime,
) -> None:
    if device.pond_id is None:
        return
    _lock_alert_key(db, device.device_id, device.pond_id, parameter_name, alert_type)
    alerts = db.query(SensorAlert).filter(
        SensorAlert.device_id == device.device_id,
        SensorAlert.pond_id == device.pond_id,
        SensorAlert.parameter_name == parameter_name,
        SensorAlert.alert_type == alert_type,
        SensorAlert.resolved_at.is_(None),
    ).all()
    for alert in alerts:
        alert.resolved_at = resolved_at


def out_of_physical_range(parameter_name: str, value: float) -> bool:
    minimum, maximum = PHYSICAL_RANGES[parameter_name]
    return value < minimum or value > maximum


def record_out_of_range_alerts(
    db: Session,
    device: Device,
    readings: list[tuple[str, float, str]],
    detected_at: datetime,
) -> None:
    for parameter_name, value, unit in readings:
        minimum, maximum = PHYSICAL_RANGES[parameter_name]
        open_sensor_alert(
            db,
            device,
            parameter_name,
            "OUT_OF_RANGE",
            (
                f"{parameter_name} reading {value:g} {unit} is outside the "
                f"physical range {minimum:g} to {maximum:g} {unit}."
            ),
            "Check the sensor, wiring, and pond conditions before resuming readings.",
            detected_at,
            observed_value=value,
        )
    db.commit()


def evaluate_sensor_reading_alerts(
    db: Session,
    device: Device,
    parameter_name: str,
    value: float,
    detected_at: datetime,
) -> None:
    if device.status != "paired" or device.pond_id is None:
        return

    _lock_alert_key(
        db, device.device_id, device.pond_id, parameter_name, "STUCK_SENSOR"
    )
    _lock_alert_key(
        db, device.device_id, device.pond_id, parameter_name, "SUDDEN_JUMP"
    )
    close_sensor_alert(db, device, "Device data", "MISSING_DATA", detected_at)
    close_sensor_alert(db, device, parameter_name, "OUT_OF_RANGE", detected_at)
    readings = db.query(DeviceReading).filter(
        DeviceReading.device_id == device.device_id,
        DeviceReading.parameter_name == parameter_name,
        or_(DeviceReading.is_demo.is_(False), DeviceReading.is_demo.is_(None)),
    )
    if device.paired_at is not None:
        readings = readings.filter(DeviceReading.timestamp >= device.paired_at)
    readings = (
        readings.order_by(desc(DeviceReading.timestamp), desc(DeviceReading.id))
        .limit(STUCK_CONSECUTIVE_READINGS)
        .all()
    )

    stuck = (
        len(readings) >= STUCK_CONSECUTIVE_READINGS
        and all(reading.value == value for reading in readings)
    )
    if stuck:
        open_sensor_alert(
            db,
            device,
            parameter_name,
            "STUCK_SENSOR",
            (
                f"{parameter_name} repeated {value:g} {SENSOR_UNITS[parameter_name]} "
                f"for at least "
                f"{STUCK_CONSECUTIVE_READINGS} consecutive readings."
            ),
            "Inspect the sensor and its connections.",
            detected_at,
            observed_value=value,
        )
    else:
        close_sensor_alert(
            db, device, parameter_name, "STUCK_SENSOR", detected_at
        )

    if len(readings) >= 2:
        previous_value = readings[1].value
        jump_limit = SUDDEN_JUMP_LIMITS[parameter_name]
        change = abs(value - previous_value)
        if change > jump_limit:
            open_sensor_alert(
                db,
                device,
                parameter_name,
                "SUDDEN_JUMP",
                (
                    f"{parameter_name} changed by {change:g} "
                    f"{SENSOR_UNITS[parameter_name]}, exceeding the configured "
                    f"limit of {jump_limit:g} {SENSOR_UNITS[parameter_name]}."
                ),
                "Verify the reading with a fresh measurement and inspect the sensor.",
                detected_at,
                observed_value=value,
            )
        else:
            close_sensor_alert(
                db, device, parameter_name, "SUDDEN_JUMP", detected_at
            )


def check_missing_sensor_data(
    db: Session,
    now: datetime | None = None,
) -> None:
    now = _utc(now or datetime.now(timezone.utc))
    devices = db.query(Device).filter(
        Device.status == "paired",
        Device.pond_id.is_not(None),
    ).all()
    for device in devices:
        _lock_alert_key(
            db, device.device_id, device.pond_id, "Device data", "MISSING_DATA"
        )
        readings = db.query(DeviceReading.timestamp).filter(
            DeviceReading.device_id == device.device_id,
            or_(DeviceReading.is_demo.is_(False), DeviceReading.is_demo.is_(None)),
        )
        if device.paired_at is not None:
            readings = readings.filter(DeviceReading.timestamp >= device.paired_at)
        last_reading_at = readings.order_by(
            desc(DeviceReading.timestamp),
            desc(DeviceReading.id),
        ).limit(1).scalar()
        reference_time = last_reading_at or device.paired_at or device.created_at
        if reference_time is None:
            continue

        reference_time = _utc(reference_time)
        if now - reference_time >= MISSING_DATA_AFTER:
            open_sensor_alert(
                db,
                device,
                "Device data",
                "MISSING_DATA",
                "No valid sensor reading has been received for at least 5 minutes.",
                "Check the device power, network connection, and sensor transmission.",
                now,
            )
        else:
            close_sensor_alert(
                db, device, "Device data", "MISSING_DATA", now
            )
    db.commit()
