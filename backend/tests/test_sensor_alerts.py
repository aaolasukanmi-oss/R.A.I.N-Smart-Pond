import hashlib
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.monitoring import (
    HardwarePayload,
    get_my_notifications,
    ingest_sensor_data,
)
from app.core.database import Base
from app.models.devices import Device, DeviceReading
from app.models.pond import Farm, Pond
from app.models.sensor_alert import SensorAlert
from app.models.user import User
from app.services.sensor_alerts import (
    check_missing_sensor_data,
    evaluate_sensor_reading_alerts,
)


class SensorAlertTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        self.device_key = "sensor-alert-test-key"
        self.started_at = datetime.now(timezone.utc)
        with Session(self.engine) as db:
            admin = User(
                username="sensor_alert_admin",
                hashed_password="hash",
                role="admin",
            )
            db.add(admin)
            db.flush()
            farm = Farm(name="Sensor alert farm", admin_id=admin.id)
            db.add(farm)
            db.flush()
            admin.farm_id = farm.id
            pond = Pond(
                pond_id_code="POND-ALERT",
                name="Alert pond",
                farm_id=farm.id,
                fish_species="",
            )
            db.add(pond)
            db.flush()
            device = Device(
                device_id="RAIN-ALERT",
                device_key_hash=hashlib.sha256(
                    self.device_key.encode("utf-8")
                ).hexdigest(),
                status="paired",
                pond_id=pond.id,
                farm_id=farm.id,
                paired_at=self.started_at - timedelta(minutes=6),
                created_by=admin.id,
            )
            db.add(device)
            db.commit()
            self.admin_id = admin.id
            self.pond_id = pond.id
            self.device_id = device.device_id

    def tearDown(self):
        self.engine.dispose()

    def _add_reading(self, db, value, timestamp, parameter="Temperature"):
        db.add(DeviceReading(
            device_id=self.device_id,
            parameter_name=parameter,
            value=value,
            unit="°C" if parameter == "Temperature" else "pH",
            source_type="sensor",
            is_demo=False,
            timestamp=timestamp,
        ))
        db.flush()

    def test_stuck_alert_opens_once_and_resolves_after_value_changes(self):
        with Session(self.engine) as db:
            device = db.get(Device, self.device_id)
            for index in range(30):
                self._add_reading(
                    db,
                    27.0,
                    self.started_at + timedelta(seconds=index),
                )
            detected_at = self.started_at + timedelta(seconds=30)
            evaluate_sensor_reading_alerts(
                db, device, "Temperature", 27.0, detected_at
            )
            db.commit()

            self._add_reading(db, 27.0, detected_at + timedelta(seconds=1))
            evaluate_sensor_reading_alerts(
                db, device, "Temperature", 27.0, detected_at + timedelta(seconds=1)
            )
            db.commit()
            alerts = db.query(SensorAlert).filter(
                SensorAlert.alert_type == "STUCK_SENSOR"
            ).all()
            self.assertEqual(len(alerts), 1)
            self.assertEqual(alerts[0].severity, "ALERT")

            self._add_reading(db, 28.0, detected_at + timedelta(seconds=2))
            evaluate_sensor_reading_alerts(
                db, device, "Temperature", 28.0, detected_at + timedelta(seconds=2)
            )
            db.commit()
            self.assertIsNotNone(alerts[0].resolved_at)

    def test_sudden_jump_alert_uses_configured_limit_and_closes_on_normal_change(self):
        with Session(self.engine) as db:
            device = db.get(Device, self.device_id)
            self._add_reading(db, 24.0, self.started_at)
            self._add_reading(db, 30.0, self.started_at + timedelta(seconds=1))
            detected_at = self.started_at + timedelta(seconds=1)
            evaluate_sensor_reading_alerts(
                db, device, "Temperature", 30.0, detected_at
            )
            db.commit()
            alert = db.query(SensorAlert).filter(
                SensorAlert.alert_type == "SUDDEN_JUMP"
            ).one()
            self.assertEqual(alert.severity, "ALERT")
            self.assertEqual(
                alert.detected_at.replace(tzinfo=timezone.utc),
                detected_at,
            )

            second_jump_at = detected_at + timedelta(seconds=1)
            self._add_reading(db, 36.0, second_jump_at)
            evaluate_sensor_reading_alerts(
                db, device, "Temperature", 36.0, second_jump_at
            )
            db.commit()
            self.assertEqual(
                db.query(SensorAlert)
                .filter(SensorAlert.alert_type == "SUDDEN_JUMP")
                .count(),
                1,
            )

            self._add_reading(db, 36.5, detected_at + timedelta(seconds=2))
            evaluate_sensor_reading_alerts(
                db, device, "Temperature", 36.5, detected_at + timedelta(seconds=2)
            )
            db.commit()
            self.assertIsNotNone(alert.resolved_at)

    def test_missing_data_alert_opens_once_and_resolves_when_reading_returns(self):
        with Session(self.engine) as db:
            device = db.get(Device, self.device_id)
            detected_at = self.started_at
            device.paired_at = detected_at - timedelta(minutes=20)
            self._add_reading(
                db,
                24.0,
                detected_at - timedelta(minutes=5),
            )
            db.commit()
            check_missing_sensor_data(db, detected_at - timedelta(seconds=1))
            self.assertEqual(db.query(SensorAlert).count(), 0)

            check_missing_sensor_data(db, detected_at)
            alert = db.query(SensorAlert).filter(
                SensorAlert.alert_type == "MISSING_DATA"
            ).one()
            self.assertEqual(alert.severity, "ENDANGERED")
            self.assertEqual(
                alert.detected_at.replace(tzinfo=timezone.utc),
                detected_at,
            )

            check_missing_sensor_data(db, detected_at + timedelta(seconds=30))
            self.assertEqual(
                db.query(SensorAlert)
                .filter(SensorAlert.alert_type == "MISSING_DATA")
                .count(),
                1,
            )

            self._add_reading(db, 25.0, detected_at + timedelta(seconds=31))
            evaluate_sensor_reading_alerts(
                db,
                device,
                "Temperature",
                25.0,
                detected_at + timedelta(seconds=31),
            )
            db.commit()
            self.assertIsNotNone(alert.resolved_at)

    def test_out_of_range_value_returns_422_and_alert_appears_for_pond_admin(self):
        with Session(self.engine) as db:
            request = SimpleNamespace(client=SimpleNamespace(host="192.0.2.40"))
            with patch("app.api.monitoring.rate_limiter.check"):
                with self.assertRaises(HTTPException) as error:
                    ingest_sensor_data(
                        HardwarePayload(
                            system_id_code=self.device_id,
                            temperature=60.1,
                        ),
                        request,
                        db,
                        device_key=self.device_key,
                    )
            self.assertEqual(error.exception.status_code, 422)

            with patch("app.api.monitoring.rate_limiter.check"):
                with self.assertRaises(HTTPException) as duplicate_error:
                    ingest_sensor_data(
                        HardwarePayload(
                            system_id_code=self.device_id,
                            temperature=60.1,
                        ),
                        request,
                        db,
                        device_key=self.device_key,
                    )
            self.assertEqual(duplicate_error.exception.status_code, 422)
            self.assertEqual(
                db.query(SensorAlert)
                .filter(SensorAlert.alert_type == "OUT_OF_RANGE")
                .count(),
                1,
            )

            admin = db.get(User, self.admin_id)
            notifications = get_my_notifications(db, admin)
            alerts = [
                item for item in notifications
                if item.get("alert_status") == "open"
            ]
            self.assertEqual(len(alerts), 1)
            self.assertEqual(alerts[0]["severity"], "ENDANGERED")
            self.assertEqual(alerts[0]["pond_id"], self.pond_id)
            self.assertEqual(alerts[0]["reading_timestamp"], alerts[0]["created_at"])

            alert = db.query(SensorAlert).filter(
                SensorAlert.alert_type == "OUT_OF_RANGE"
            ).one()
            device = db.get(Device, self.device_id)
            resolved_at = self.started_at + timedelta(seconds=1)
            self._add_reading(db, 25.0, resolved_at)
            evaluate_sensor_reading_alerts(
                db, device, "Temperature", 25.0, resolved_at
            )
            db.commit()
            self.assertIsNotNone(alert.resolved_at)


if __name__ == "__main__":
    unittest.main()
