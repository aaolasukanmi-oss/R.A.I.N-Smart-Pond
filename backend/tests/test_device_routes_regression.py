import unittest
import hashlib
import secrets
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.encoders import jsonable_encoder
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.devices import (
    DeviceBatchCreate,
    DevicePairRequest,
    create_devices,
    issue_pairing_code,
    list_devices,
    pair_device,
    router,
    unpair_device,
)
from app.api.monitoring import (
    HardwarePayload,
    get_parameter_history,
    get_my_notifications,
    get_pond_latest_status,
    get_security_events,
    ingest_sensor_data,
    router as monitoring_router,
)
from app.core.database import Base
from app.core.security import require_admin
from app.core.schema_upgrade import upgrade_sqlite_schema
from app.models.devices import Device, DeviceReading
from app.models.monitoring import SensorReading
from app.models.pond import Farm, MonitoringSystem, Pond
from app.models.security_event import SecurityEvent
from app.models.user import User
from app.services.device_security import is_ingest_ip_blocked, record_suspicious_attempt


class DeviceRoutesRegressionTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        with Session(self.engine) as db:
            self.admin = User(
                username="farm_admin",
                hashed_password="hash",
                role="admin",
            )
            device_creator = User(
                username="device_creator",
                hashed_password="hash",
                role="admin",
            )
            db.add_all([self.admin, device_creator])
            db.flush()
            farm = Farm(name="Test farm", admin_id=self.admin.id)
            db.add(farm)
            db.flush()
            self.admin.farm_id = farm.id
            device_creator.farm_id = farm.id
            pond = Pond(
                pond_id_code="POND-TEST",
                name="Test pond",
                farm_id=farm.id,
                fish_species="",
            )
            db.add(pond)
            db.flush()
            self.device = Device(
                device_id="RAIN-975C92",
                device_key_hash="device-key-hash",
                status="unpaired",
                created_by=device_creator.id,
            )
            db.add(self.device)
            db.add(DeviceReading(
                device_id=self.device.device_id,
                parameter_name="TDS (ppm)",
                value=125.5,
                unit="ppm",
                timestamp=datetime.now(timezone.utc),
            ))
            db.commit()
            self.admin_id = self.admin.id
            self.farm_id = farm.id
            self.pond_id = pond.id

    def tearDown(self):
        self.engine.dispose()

    def test_device_list_migrates_demo_column_and_keeps_existing_readings(self):
        with self.engine.begin() as connection:
            connection.execute(text("ALTER TABLE device_readings DROP COLUMN is_demo"))

        with Session(self.engine) as db:
            device = db.get(Device, "RAIN-975C92")
            device.status = "paired"
            device.pond_id = self.pond_id
            device.farm_id = self.farm_id
            device.paired_at = datetime(2000, 1, 1, tzinfo=timezone.utc)
            db.commit()

        upgrade_sqlite_schema(self.engine)
        self.assertIn(
            "is_demo",
            {column["name"] for column in inspect(self.engine).get_columns("device_readings")},
        )
        with Session(self.engine) as db:
            reading = db.query(DeviceReading).one()
            self.assertEqual(reading.value, 125.5)
            self.assertFalse(reading.is_demo)

        with Session(self.engine) as db:
            response = jsonable_encoder(list_devices(
                db,
                SimpleNamespace(id=self.admin_id, role="admin", farm_id=self.farm_id),
            ))
        self.assertEqual(response[0]["device_id"], "RAIN-975C92")
        self.assertTrue(response[0]["last_reading_at"])

        with Session(self.engine) as db:
            pond_status = jsonable_encoder(get_pond_latest_status(
                self.pond_id,
                db,
                SimpleNamespace(id=self.admin_id, role="admin", farm_id=self.farm_id),
            ))
        self.assertEqual(pond_status["pond_id"], self.pond_id)

    def test_valid_unpaired_sensor_packet_updates_device_last_seen(self):
        test_device_key = secrets.token_urlsafe(24)
        with Session(self.engine) as db:
            device = db.get(Device, "RAIN-975C92")
            device.device_key_hash = hashlib.sha256(test_device_key.encode("utf-8")).hexdigest()
            db.commit()

            result = ingest_sensor_data(
                HardwarePayload(system_id_code="RAIN-975C92", tds_ppm=125.5),
                SimpleNamespace(client=SimpleNamespace(host="127.0.0.1")),
                db,
                device_key=test_device_key,
            )
            self.assertEqual(result["pond_status"], None)
            devices = list_devices(
                db,
                SimpleNamespace(id=self.admin_id, role="admin", farm_id=self.farm_id),
            )

        self.assertEqual(devices[0]["status"], "Online")
        self.assertIsNotNone(devices[0]["last_seen_at"])
        self.assertEqual(devices[0]["pairing_status"], "unpaired")

        with Session(self.engine) as db:
            device = db.get(Device, "RAIN-975C92")
            device.status = "paired"
            device.pond_id = self.pond_id
            device.farm_id = self.farm_id
            device.paired_at = datetime(2000, 1, 1, tzinfo=timezone.utc)
            db.commit()
            pond_status = jsonable_encoder(get_pond_latest_status(
                self.pond_id,
                db,
                SimpleNamespace(id=self.admin_id, role="admin", farm_id=self.farm_id),
            ))
        self.assertEqual(pond_status["pond_id"], self.pond_id)

    def test_sensor_ingestion_rejects_wrong_device_key_generically(self):
        with Session(self.engine) as db:
            for key in ("wrong-key", ""):
                with self.assertRaises(HTTPException) as error:
                    ingest_sensor_data(
                        HardwarePayload(system_id_code="RAIN-975C92"),
                        SimpleNamespace(client=SimpleNamespace(host="127.0.0.2")),
                        db,
                        device_key=key,
                    )
                self.assertEqual(error.exception.status_code, 401)
                self.assertEqual(error.exception.detail, "Invalid device credentials.")
            events = db.query(SecurityEvent).filter(
                SecurityEvent.event_type == "invalid_device_key"
            ).all()
            self.assertEqual(len(events), 2)
            self.assertTrue(all("key" not in event.details.lower() for event in events))

    def test_ip_block_expires_after_15_minutes(self):
        source_ip = "198.51.100.40"
        started_at = datetime.now(timezone.utc)
        with Session(self.engine) as db:
            for attempt in range(5):
                record_suspicious_attempt(
                    db,
                    "unprovisioned_device",
                    "UNPROVISIONED-TIMED",
                    source_ip,
                    "Unprovisioned device ID was used.",
                    now=started_at + timedelta(seconds=attempt),
                )
            blocked_at = db.query(SecurityEvent).filter(
                SecurityEvent.event_type == "ip_blocked"
            ).one().time
            self.assertTrue(is_ingest_ip_blocked(
                db,
                source_ip,
                blocked_at + timedelta(minutes=15) - timedelta(microseconds=1),
            ))
            self.assertFalse(is_ingest_ip_blocked(
                db,
                source_ip,
                blocked_at + timedelta(minutes=15),
            ))

    def test_unknown_device_attempts_are_logged_alerted_and_blocked_by_ip(self):
        source_ip = "198.51.100.20"
        with Session(self.engine) as db:
            for attempt in range(5):
                with self.assertRaises(HTTPException) as error:
                    ingest_sensor_data(
                        HardwarePayload(system_id_code="UNPROVISIONED-1"),
                        SimpleNamespace(client=SimpleNamespace(host=source_ip)),
                        db,
                    )
                expected_status = 429 if attempt == 4 else 404
                self.assertEqual(error.exception.status_code, expected_status)

            attempts = db.query(SecurityEvent).filter(
                SecurityEvent.event_type == "unprovisioned_device"
            ).all()
            blocks = db.query(SecurityEvent).filter(
                SecurityEvent.event_type == "ip_blocked"
            ).all()
            self.assertEqual(len(attempts), 5)
            self.assertEqual(len(blocks), 1)

            with self.assertRaises(HTTPException) as error:
                ingest_sensor_data(
                    HardwarePayload(system_id_code="RAIN-975C92"),
                    SimpleNamespace(client=SimpleNamespace(host=source_ip)),
                    db,
                    device_key="any",
                )
            self.assertEqual(error.exception.status_code, 429)

            admin = db.get(User, self.admin_id)
            notifications = get_my_notifications(db, admin)
            security_alerts = [
                item for item in notifications
                if item["affected_parameter"] == "Suspicious device activity"
            ]
            self.assertEqual(len(security_alerts), 1)
            self.assertEqual(security_alerts[0]["severity"], "HIGH")
            self.assertIsNone(security_alerts[0]["pond_id"])

            events = get_security_events(100, db, admin)
            self.assertEqual(len(events), 6)
            self.assertEqual(events[0]["event_type"], "ip_blocked")

    def test_device_id_threshold_blocks_the_fifth_distinct_source_ip(self):
        with Session(self.engine) as db:
            for attempt in range(5):
                with self.assertRaises(HTTPException) as error:
                    ingest_sensor_data(
                        HardwarePayload(system_id_code="UNPROVISIONED-SHARED"),
                        SimpleNamespace(client=SimpleNamespace(
                            host=f"198.51.100.{30 + attempt}"
                        )),
                        db,
                    )
                self.assertEqual(
                    error.exception.status_code,
                    429 if attempt == 4 else 404,
                )

            blocked_event = db.query(SecurityEvent).filter(
                SecurityEvent.event_type == "ip_blocked"
            ).one()
            self.assertEqual(blocked_event.source_ip, "198.51.100.34")
            self.assertEqual(
                blocked_event.device_id_attempted,
                "UNPROVISIONED-SHARED",
            )

    def test_security_events_route_is_admin_only(self):
        route = next(
            route for route in monitoring_router.routes
            if route.path == "/api/monitoring/security-events"
        )
        self.assertTrue(any(
            dependency.call is require_admin
            for dependency in route.dependant.dependencies
        ))
        with self.assertRaises(HTTPException) as error:
            require_admin(SimpleNamespace(role="farmer"))
        self.assertEqual(error.exception.status_code, 403)

    def test_device_key_is_stored_as_a_hash(self):
        admin = SimpleNamespace(id=self.admin_id, farm_id=self.farm_id)
        with Session(self.engine) as db:
            result = create_devices(DeviceBatchCreate(count=1), db, admin)
            device_data = result["devices"][0]
            device = db.get(Device, device_data["device_id"])
            stored_key_hash = device.device_key_hash

        self.assertEqual(
            stored_key_hash,
            hashlib.sha256(device_data["device_key"].encode("utf-8")).hexdigest(),
        )
        self.assertNotEqual(stored_key_hash, device_data["device_key"])

    def test_sensor_ingestion_rejects_legacy_system_without_device_key(self):
        with Session(self.engine) as db:
            legacy_system = MonitoringSystem(
                system_id_code="SYS-LEGACY",
                api_key="legacy-api-key",
                farm_id=self.farm_id,
            )
            db.add(legacy_system)
            db.flush()
            db.get(Pond, self.pond_id).monitoring_system_id = legacy_system.id
            db.commit()

            with self.assertRaises(HTTPException) as error:
                ingest_sensor_data(
                    HardwarePayload(system_id_code="SYS-LEGACY", temperature=28.0),
                    SimpleNamespace(client=SimpleNamespace(host="127.0.0.3")),
                    db,
                    device_key="",
                )

        self.assertEqual(error.exception.status_code, 404)
        self.assertEqual(error.exception.detail, "Device not found.")

    def test_same_farm_admin_can_issue_pairing_code_for_unpaired_device(self):
        admin = SimpleNamespace(id=self.admin_id, role="admin", farm_id=self.farm_id)
        with Session(self.engine) as db:
            result = issue_pairing_code("RAIN-975C92", db, admin)
            paired = pair_device(
                DevicePairRequest(
                    device_id="RAIN-975C92",
                    pairing_code=result["pairing_code"],
                    pond_id=self.pond_id,
                ),
                db,
                admin,
            )
        self.assertEqual(result["device_id"], "RAIN-975C92")
        self.assertTrue(result["pairing_code"])
        self.assertEqual(paired["pairing_status"], "paired")

        with Session(self.engine) as db:
            device = db.get(Device, "RAIN-975C92")
            self.assertEqual(device.status, "paired")
            self.assertIsNone(device.pairing_code_hash)

    def test_pairing_route_limits_failed_attempts(self):
        admin = SimpleNamespace(id=self.admin_id, role="admin", farm_id=self.farm_id)
        payload = DevicePairRequest(
            device_id="UNKNOWN-DEVICE",
            pairing_code="invalid",
            pond_id=self.pond_id,
        )
        with Session(self.engine) as db:
            for _ in range(5):
                with self.assertRaises(HTTPException) as error:
                    pair_device(payload, db, admin)
                self.assertEqual(error.exception.status_code, 404)

            with self.assertRaises(HTTPException) as error:
                pair_device(payload, db, admin)
            self.assertEqual(error.exception.status_code, 429)

    def test_only_pairing_admin_can_unpair_and_repair_device(self):
        owner = SimpleNamespace(id=self.admin_id, role="admin", farm_id=self.farm_id)
        with Session(self.engine) as db:
            other_admin = User(
                username="other_farm_admin",
                hashed_password="hash",
                role="admin",
                farm_id=self.farm_id,
            )
            db.add(other_admin)
            db.flush()
            payload = DevicePairRequest(
                device_id="RAIN-975C92",
                pairing_code=issue_pairing_code("RAIN-975C92", db, owner)["pairing_code"],
                pond_id=self.pond_id,
            )
            pair_device(payload, db, owner)

            with self.assertRaises(HTTPException) as pair_error:
                pair_device(payload, db, other_admin)
            self.assertEqual(pair_error.exception.status_code, 409)
            self.assertIn("already paired to another admin", pair_error.exception.detail)

            owner_devices = list_devices(db, owner)
            other_admin_devices = list_devices(db, other_admin)
            self.assertTrue(owner_devices[0]["can_unpair_device"])
            self.assertFalse(other_admin_devices[0]["can_unpair_device"])

            with self.assertRaises(HTTPException) as unpair_error:
                unpair_device("RAIN-975C92", db, other_admin)
            self.assertEqual(unpair_error.exception.status_code, 403)

            unpair_device("RAIN-975C92", db, owner)
            next_code = issue_pairing_code("RAIN-975C92", db, owner)["pairing_code"]
            paired = pair_device(
                DevicePairRequest(
                    device_id="RAIN-975C92",
                    pairing_code=next_code,
                    pond_id=self.pond_id,
                ),
                db,
                other_admin,
            )
            self.assertEqual(paired["pairing_status"], "paired")
            self.assertEqual(db.get(Device, "RAIN-975C92").paired_by, other_admin.id)

    def test_pairing_code_route_has_expected_path_and_method(self):
        matching_routes = [
            route for route in router.routes
            if route.path == "/api/devices/{device_id}/pairing-code"
        ]
        self.assertEqual(len(matching_routes), 1)
        self.assertIn("POST", matching_routes[0].methods)

    def test_admin_from_another_farm_cannot_issue_pairing_code(self):
        with Session(self.engine) as db:
            other_admin = User(
                username="other_admin",
                hashed_password="hash",
                role="admin",
            )
            db.add(other_admin)
            db.flush()
            other_farm = Farm(name="Other farm", admin_id=other_admin.id)
            db.add(other_farm)
            db.commit()
            other_admin_id = other_admin.id

            with self.assertRaises(HTTPException) as raised:
                issue_pairing_code(
                    "RAIN-975C92",
                    db,
                    SimpleNamespace(id=other_admin_id, role="admin", farm_id=other_farm.id),
                )
        self.assertEqual(raised.exception.status_code, 404)

    def test_history_minutes_parameter_filters_and_enforces_bounds(self):
        now = datetime.now(timezone.utc)
        with Session(self.engine) as db:
            db.add_all([
                SensorReading(
                    pond_id=self.pond_id,
                    parameter_name="Temperature",
                    value=28,
                    unit="°C",
                    timestamp=now - timedelta(minutes=10),
                    is_demo=False,
                ),
                SensorReading(
                    pond_id=self.pond_id,
                    parameter_name="Temperature",
                    value=27,
                    unit="°C",
                    timestamp=now - timedelta(minutes=20),
                    is_demo=False,
                ),
            ])
            db.commit()
            readings = get_parameter_history(
                self.pond_id,
                "Temperature",
                "24h",
                None,
                None,
                db,
                SimpleNamespace(role="admin", farm_id=self.farm_id),
                minutes=15,
            )
            self.assertEqual([reading.value for reading in readings], [28])

        history_route = next(
            route for route in monitoring_router.routes
            if route.path == "/api/monitoring/pond/{pond_id}/history"
        )
        app = FastAPI()
        app.include_router(monitoring_router)
        minutes_schema = next(
            parameter["schema"]
            for parameter in app.openapi()["paths"][history_route.path]["get"]["parameters"]
            if parameter["name"] == "minutes"
        )
        integer_schema = next(
            schema for schema in minutes_schema["anyOf"]
            if schema.get("type") == "integer"
        )
        self.assertEqual(integer_schema["minimum"], 1)
        self.assertEqual(integer_schema["maximum"], 43200)
