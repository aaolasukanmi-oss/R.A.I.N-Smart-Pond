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
from app.api.ponds import create_pond, update_pond_assignments
from app.api.species import get_species_limits
from app.api.monitoring import (
    GrowthRecordPayload,
    HardwarePayload,
    add_fish_growth_record,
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
from app.models.monitoring import FishGrowthRecord, SensorReading
from app.models.pond import Farm, MonitoringSystem, Pond, PondStocking
from app.models.security_event import SecurityEvent
from app.models.user import User
from app.schemas.pond import PondCreate, PondResponse, PondStockingInput, PondUpdate
from app.services.species_database import seed_fish_species_database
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
            connection.execute(text("ALTER TABLE ponds DROP COLUMN growth_stage"))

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
            self.assertEqual(db.get(Pond, self.pond_id).growth_stage, "fingerlings")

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

    def test_pond_growth_stage_persists_and_adjusts_species_assessment(self):
        admin = SimpleNamespace(id=self.admin_id, role="admin", farm_id=self.farm_id)
        with Session(self.engine) as db:
            seed_fish_species_database(db)
            default_pond = create_pond(
                PondCreate(
                    pond_id_code="POND-DEFAULT-STAGE",
                    name="Default stage pond",
                ),
                db,
                admin,
            )
            self.assertEqual(default_pond.growth_stage, "fingerlings")

            fry_catalog = get_species_limits("catfish", db, growth_stage="fry")
            fry_temperature_limit = next(
                item for item in fry_catalog["limits"]
                if item["parameter_id"] == "temperature_c"
            )
            self.assertGreater(fry_temperature_limit["safe_min"], 26)
            for parameter_id in ("tds_ppm", "turbidity"):
                uncalibrated_limit = next(
                    item for item in fry_catalog["limits"]
                    if item["parameter_id"] == parameter_id
                )
                self.assertFalse(uncalibrated_limit["stage_adjusted"])
                self.assertIsNone(uncalibrated_limit["safe_min"])

            pond = create_pond(
                PondCreate(
                    pond_id_code="POND-STAGE",
                    name="Stage test pond",
                    species_id="catfish",
                    growth_stage="fry",
                ),
                db,
                admin,
            )
            pond_id = pond.id
            db.add(SensorReading(
                pond_id=pond_id,
                parameter_name="Temperature",
                value=26.5,
                unit="°C",
                timestamp=datetime.now(timezone.utc),
                is_demo=False,
            ))
            db.commit()
            update_pond_assignments(
                pond_id,
                PondUpdate(growth_stage="fry"),
                db,
                admin,
            )
            fry_status = get_pond_latest_status(pond_id, db, admin)
            temperature = next(
                item for item in fry_status["parameters"]
                if item["parameter_id"] == "temperature_c"
            )
            self.assertEqual(temperature["status"], "Warning")
            self.assertEqual(temperature["growth_stage"], "fry")
            self.assertIn("Fry", temperature["reason"])

            update_pond_assignments(
                pond_id,
                PondUpdate(growth_stage="table_size"),
                db,
                admin,
            )
            table_size_status = get_pond_latest_status(pond_id, db, admin)
            temperature = next(
                item for item in table_size_status["parameters"]
                if item["parameter_id"] == "temperature_c"
            )
            self.assertEqual(temperature["status"], "Safe")

        with Session(self.engine) as reloaded_db:
            self.assertEqual(reloaded_db.get(Pond, pond_id).growth_stage, "table_size")

    def test_pond_supports_multiple_stocking_species_and_combined_totals(self):
        admin = SimpleNamespace(id=self.admin_id, role="admin", farm_id=self.farm_id)
        with Session(self.engine) as db:
            seed_fish_species_database(db)
            pond = create_pond(
                PondCreate(
                    pond_id_code="POND-POLYCULTURE",
                    name="Polyculture pond",
                    stocking=[
                        PondStockingInput(
                            species_id="catfish",
                            quantity=100,
                            average_weight_g=80,
                        ),
                        PondStockingInput(
                            species_id="tilapia",
                            quantity=300,
                            average_weight_g=20,
                        ),
                    ],
                ),
                db,
                admin,
            )
            pond_id = pond.id
            response = PondResponse.model_validate(pond)
            self.assertEqual(pond.species_id, "catfish")
            self.assertEqual(
                {entry.species_id for entry in response.stocking},
                {"catfish", "tilapia"},
            )
            self.assertEqual(
                sum(entry.quantity for entry in response.stocking),
                400,
            )

            status_response = get_pond_latest_status(pond_id, db, admin)
            self.assertEqual(status_response["stocking_totals"]["quantity"], 400)
            self.assertEqual(
                status_response["stocking_totals"]["estimated_biomass_kg"],
                14.0,
            )

            update_pond_assignments(
                pond_id,
                PondUpdate(stocking=[
                    PondStockingInput(
                        species_id="catfish",
                        quantity=200,
                        average_weight_g=100,
                    ),
                    PondStockingInput(
                        species_id="tilapia",
                        quantity=600,
                        average_weight_g=25,
                    ),
                ]),
                db,
                admin,
            )
            db.refresh(pond)
            self.assertEqual(
                {entry.species_id: entry.quantity for entry in pond.stocking},
                {"catfish": 200, "tilapia": 600},
            )

    def test_stocking_migration_backfills_legacy_single_species_ponds(self):
        with Session(self.engine) as db:
            seed_fish_species_database(db)
            pond = Pond(
                pond_id_code="POND-LEGACY-STOCK",
                name="Legacy catfish pond",
                farm_id=self.farm_id,
                fish_species="Catfish",
                species_id="catfish",
            )
            db.add(pond)
            db.commit()
            pond_id = pond.id

        with self.engine.begin() as connection:
            connection.execute(text("DROP TABLE pond_stockings"))
            connection.execute(text("DROP TABLE fish_growth_records"))
            connection.execute(text("""
                CREATE TABLE fish_growth_records (
                    id INTEGER PRIMARY KEY,
                    pond_id INTEGER NOT NULL,
                    recorded_by_id INTEGER NOT NULL,
                    average_weight_g FLOAT NOT NULL,
                    estimated_count INTEGER,
                    feeding_rate_kg FLOAT,
                    notes TEXT,
                    recorded_at DATETIME
                )
            """))

        upgrade_sqlite_schema(self.engine)
        upgrade_sqlite_schema(self.engine)
        self.assertIn(
            "species_id",
            {column["name"] for column in inspect(self.engine).get_columns("fish_growth_records")},
        )
        with Session(self.engine) as db:
            entries = db.query(PondStocking).filter_by(pond_id=pond_id).all()
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0].species_id, "catfish")
            self.assertEqual(entries[0].quantity, 0)
            self.assertEqual(entries[0].average_weight_g, 0)

    def test_stocking_input_rejects_nonpositive_quantity_or_weight(self):
        with self.assertRaises(ValueError):
            PondStockingInput(
                species_id="catfish",
                quantity=0,
                average_weight_g=25,
            )
        with self.assertRaises(ValueError):
            PondStockingInput(
                species_id="tilapia",
                quantity=10,
                average_weight_g=0,
            )

    def test_growth_and_feeding_records_require_species_for_polyclulture(self):
        admin = SimpleNamespace(id=self.admin_id, role="admin", farm_id=self.farm_id)
        with Session(self.engine) as db:
            seed_fish_species_database(db)
            pond = create_pond(
                PondCreate(
                    pond_id_code="POND-GROWTH-STOCK",
                    name="Growth test pond",
                    stocking=[
                        PondStockingInput(
                            species_id="catfish",
                            quantity=100,
                            average_weight_g=80,
                        ),
                        PondStockingInput(
                            species_id="tilapia",
                            quantity=300,
                            average_weight_g=20,
                        ),
                    ],
                ),
                db,
                admin,
            )
            with self.assertRaises(HTTPException) as error:
                add_fish_growth_record(
                    GrowthRecordPayload(
                        pond_id=pond.id,
                        average_weight_g=100,
                        estimated_count=100,
                        feeding_rate_kg=2,
                    ),
                    db,
                    admin,
                )
            self.assertEqual(error.exception.status_code, 422)

            record = add_fish_growth_record(
                GrowthRecordPayload(
                    pond_id=pond.id,
                    species_id="tilapia",
                    average_weight_g=30,
                    estimated_count=300,
                    feeding_rate_kg=1.5,
                ),
                db,
                admin,
            )
            self.assertEqual(record.species_id, "tilapia")
            self.assertEqual(
                db.query(FishGrowthRecord).filter_by(pond_id=pond.id).count(),
                1,
            )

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
            # Ingest events are farm-scoped now. An unprovisioned ID belongs to
            # no farm, so neither the notifications list nor the security-event
            # log exposes it to this admin (the previous cross-farm leak).
            self.assertEqual(security_alerts, [])
            self.assertEqual(get_security_events(100, db, admin), [])
            # A provisioned device in this farm still surfaces on both surfaces.
            with self.assertRaises(HTTPException):
                ingest_sensor_data(
                    HardwarePayload(system_id_code="RAIN-975C92"),
                    SimpleNamespace(client=SimpleNamespace(host="198.51.100.21")),
                    db,
                    device_key="wrong",
                )
            own_events = get_security_events(100, db, admin)
            self.assertEqual(len(own_events), 1)
            self.assertEqual(own_events[0]["event_type"], "invalid_device_key")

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

    def test_ingest_rejects_mismatched_declared_device_or_pond(self):
        test_device_key = secrets.token_urlsafe(24)
        with Session(self.engine) as db:
            device = db.get(Device, "RAIN-975C92")
            device.device_key_hash = hashlib.sha256(test_device_key.encode("utf-8")).hexdigest()
            device.status = "paired"
            device.pond_id = self.pond_id
            device.farm_id = self.farm_id
            device.paired_at = datetime.now(timezone.utc)
            db.commit()

            with self.assertRaises(HTTPException) as wrong_device:
                ingest_sensor_data(
                    HardwarePayload(system_id_code="RAIN-975C92", temperature=28.0),
                    SimpleNamespace(client=SimpleNamespace(host="127.0.0.9")),
                    db,
                    device_key=test_device_key,
                    declared_pond_id=self.pond_id,
                    declared_device_id="RAIN-OTHER",
                )
            self.assertEqual(wrong_device.exception.status_code, 403)

            with self.assertRaises(HTTPException) as wrong_pond:
                ingest_sensor_data(
                    HardwarePayload(system_id_code="RAIN-975C92", temperature=28.0),
                    SimpleNamespace(client=SimpleNamespace(host="127.0.0.10")),
                    db,
                    device_key=test_device_key,
                    declared_pond_id=self.pond_id + 999,
                    declared_device_id="RAIN-975C92",
                )
            self.assertEqual(wrong_pond.exception.status_code, 403)

            db.add(DeviceReading(
                device_id="RAIN-975C92", parameter_name="Temperature", value=27,
                unit="°C", timestamp=datetime.now(timezone.utc),
            ))
            db.commit()
            matched = ingest_sensor_data(
                HardwarePayload(system_id_code="RAIN-975C92", temperature=28.0),
                SimpleNamespace(client=SimpleNamespace(host="127.0.0.11")),
                db,
                device_key=test_device_key,
                declared_pond_id=self.pond_id,
                declared_device_id="RAIN-975C92",
            )
            self.assertEqual(matched["recorded_parameters"], ["Temperature"])

    def test_device_status_route_hides_other_farms_devices(self):
        with Session(self.engine) as db:
            other_admin = User(username="other_status_admin", hashed_password="h", role="admin")
            db.add(other_admin)
            db.flush()
            other_farm = Farm(name="Other status farm", admin_id=other_admin.id)
            db.add(other_farm)
            db.flush()
            other_admin.farm_id = other_farm.id
            db.commit()

            device = db.get(Device, "RAIN-975C92")
            device.status = "paired"
            device.pond_id = self.pond_id
            device.farm_id = self.farm_id
            db.commit()

            from app.api.devices import get_device_status

            # The owning farm's admin still reads it...
            owner_view = get_device_status(
                "RAIN-975C92", db,
                SimpleNamespace(id=self.admin_id, role="admin", farm_id=self.farm_id),
            )
            self.assertEqual(owner_view["device_id"], "RAIN-975C92")

            # ...while another farm's admin gets the same 404 as a missing ID.
            with self.assertRaises(HTTPException) as hidden:
                get_device_status(
                    "RAIN-975C92", db,
                    SimpleNamespace(id=other_admin.id, role="admin", farm_id=other_farm.id),
                )
            self.assertEqual(hidden.exception.status_code, 404)

    def test_security_events_are_scoped_to_the_admins_own_farm(self):
        with Session(self.engine) as db:
            other_admin = User(username="other_sec_admin", hashed_password="h", role="admin")
            db.add(other_admin)
            db.flush()
            other_farm = Farm(name="Other security farm", admin_id=other_admin.id)
            db.add(other_farm)
            db.flush()
            other_admin.farm_id = other_farm.id
            other_device = Device(
                device_id="RAIN-OTHERFARM",
                device_key_hash="hash",
                status="unpaired",
                farm_id=other_farm.id,
                created_by=other_admin.id,
            )
            db.add(other_device)
            db.commit()

            other_admin_id = other_admin.id
            other_farm_id = other_farm.id

        with Session(self.engine) as db:
            wrong_key = hashlib.sha256(b"wrong-key").hexdigest()
            other_device = db.get(Device, "RAIN-OTHERFARM")
            other_device.device_key_hash = wrong_key.replace("wrong-key", "some-other-hash")
            db.commit()

            with self.assertRaises(HTTPException):
                ingest_sensor_data(
                    HardwarePayload(system_id_code="RAIN-OTHERFARM"),
                    SimpleNamespace(client=SimpleNamespace(host="198.51.100.77")),
                    db,
                    device_key="not-the-key",
                )

            admin = db.get(User, self.admin_id)
            other_admin = db.get(User, other_admin_id)
            self.assertEqual(get_security_events(100, db, admin), [])
            other_events = get_security_events(100, db, other_admin)
            self.assertEqual(len(other_events), 1)
            self.assertEqual(other_events[0]["device_id_attempted"], "RAIN-OTHERFARM")
