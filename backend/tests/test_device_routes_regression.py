import unittest
import hashlib
import secrets
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from fastapi import HTTPException
from fastapi.encoders import jsonable_encoder
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.devices import issue_pairing_code, list_devices, router
from app.api.devices import DevicePairRequest, pair_device
from app.api.monitoring import HardwarePayload, get_pond_latest_status, ingest_sensor_data
from app.core.database import Base
from app.core.schema_upgrade import upgrade_sqlite_schema
from app.models.devices import Device, DeviceReading
from app.models.pond import Farm, Pond
from app.models.user import User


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
