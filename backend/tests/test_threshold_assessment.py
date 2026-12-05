import hashlib
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from sqlalchemy import create_engine, inspect
from sqlalchemy.orm import Session

from app.api.monitoring import HardwarePayload, get_my_notifications, ingest_sensor_data
from app.api.ponds import create_pond, update_pond_assignments
from app.core.database import Base
from app.core.schema_upgrade import upgrade_sqlite_schema
from app.models.devices import Device, DeviceReading
from app.models.monitoring import FishReferenceRange, Notification, SensorReading
from app.api.monitoring import (
    HardwarePayload,
    get_parameter_history,
    get_pond_latest_status,
    ingest_sensor_data,
)
from app.api.ponds import update_pond_assignments
from app.core.database import Base
from app.core.schema_upgrade import upgrade_sqlite_schema
from app.models.devices import Device, DeviceReading
from app.models.monitoring import FishReferenceRange, PondAssessment, SensorReading
from app.models.pond import Farm, Pond
from app.models.user import User
from app.schemas.pond import PondCreate, PondUpdate
from app.services.assessment_engine import (
    CALCULATED_AMMONIA_PARAMETER,
    evaluate_pond_health,
    latest_parameter_reading,
    parameter_assessment,
)
from app.services.device_status import (
    DEVICE_ONLINE_WINDOW,
    connection_status,
    latest_device_reading,
)
from app.services.reference_seed import seed_reference_ranges


def make_reference(**overrides):
    values = {
        "safe_min": 26.0,
        "safe_max": 30.0,
        "warning_min": 22.0,
        "warning_max": 36.0,
        "unit": "°C",
        "has_thresholds": True,
        "reference_values_pending": False,
        "reason_warning": "Outside the best range.",
        "reason_danger": "Outside the warning limits.",
    }
    values.update(overrides)
    return SimpleNamespace(**values)


class ThresholdAssessmentTests(unittest.TestCase):
    def test_device_connection_status_uses_five_minute_window(self):
        now = datetime(2026, 12, 2, 12, 0, tzinfo=timezone.utc)
        self.assertEqual(connection_status(None, now), "Never connected")
        self.assertEqual(connection_status(now, now), "Online")
        self.assertEqual(
            connection_status(now - DEVICE_ONLINE_WINDOW, now),
            "Online",
        )
        self.assertEqual(
            connection_status(now - DEVICE_ONLINE_WINDOW - timedelta(seconds=1), now),
            "Offline",
        )

    def test_device_waiting_state_ignores_readings_before_pairing(self):
        engine = create_engine("sqlite:///:memory:")
        Device.__table__.create(bind=engine)
        DeviceReading.__table__.create(bind=engine)
        paired_at = datetime(2026, 12, 2, 12, 0, tzinfo=timezone.utc)
        with Session(engine) as db:
            db.add(Device(
                device_id="RAIN-123456",
                device_key_hash="hash",
                status="paired",
                paired_at=paired_at,
                created_by=1,
            ))
            db.add(DeviceReading(
                device_id="RAIN-123456",
                parameter_name="Temperature",
                value=28,
                unit="°C",
                timestamp=paired_at - timedelta(seconds=1),
            ))
            db.commit()
            self.assertIsNone(latest_device_reading(db, "RAIN-123456", paired_at))

            db.add(DeviceReading(
                device_id="RAIN-123456",
                parameter_name="Temperature",
                value=28,
                unit="°C",
                timestamp=paired_at + timedelta(seconds=1),
            ))
            db.commit()
            self.assertIsNotNone(latest_device_reading(db, "RAIN-123456", paired_at))
        engine.dispose()

    def test_paired_pond_becomes_unavailable_when_device_reading_is_stale(self):
        engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(bind=engine)
        with Session(engine) as db:
            admin = User(username="admin", hashed_password="hash", role="admin")
            db.add(admin)
            db.commit()
            farm = Farm(name="Test farm", admin_id=admin.id)
            db.add(farm)
            db.commit()
            pond = Pond(
                pond_id_code="POND-001",
                name="North pond",
                farm_id=farm.id,
                fish_species="Catfish",
                health_status="SAFE",
            )
            db.add(pond)
            db.commit()
            paired_at = datetime.now(timezone.utc) - timedelta(hours=1)
            device = Device(
                device_id="RAIN-123456",
                device_key_hash="hash",
                status="paired",
                pond_id=pond.id,
                paired_at=paired_at,
                created_by=admin.id,
            )
            db.add(device)
            db.add(DeviceReading(
                device_id=device.device_id,
                parameter_name="Temperature",
                value=28,
                unit="°C",
                timestamp=datetime.now(timezone.utc) - timedelta(minutes=6),
            ))
            db.commit()

            evaluate_pond_health(pond, db)
            self.assertEqual(pond.health_status, "Unavailable")
            stale_temperature = latest_parameter_reading(
                db,
                pond.id,
                SimpleNamespace(parameter_name="Temperature"),
            )
            self.assertIsNone(stale_temperature["value"])

            db.query(DeviceReading).filter_by(device_id=device.device_id).one().timestamp = (
                datetime.now(timezone.utc)
            )
            db.commit()
            evaluate_pond_health(pond, db)
            self.assertNotEqual(pond.health_status, "Unavailable")
        engine.dispose()

    def test_catfish_temperature_boundaries(self):
        reference = make_reference()
        self.assertEqual(parameter_assessment(reference, 26)["status"], "Safe")
        warning = parameter_assessment(reference, 25.9)
        self.assertEqual(warning["status"], "Warning")
        self.assertEqual(warning["range_used"], "22 to < 26 °C")
        self.assertEqual(parameter_assessment(reference, 22)["status"], "Warning")
        danger = parameter_assessment(reference, 21.99)
        self.assertEqual(danger["status"], "Danger")
        self.assertEqual(danger["range_used"], "< 22 or > 36 °C")
        self.assertEqual(parameter_assessment(reference, 36)["status"], "Warning")
        self.assertEqual(parameter_assessment(reference, 36.01)["status"], "Danger")

    def test_one_sided_thresholds_and_missing_values(self):
        oxygen = make_reference(
            safe_min=5.0,
            safe_max=None,
            warning_min=3.0,
            warning_max=None,
            unit="mg/L",
        )
        self.assertEqual(parameter_assessment(oxygen, 5)["status"], "Safe")
        self.assertEqual(parameter_assessment(oxygen, 4)["range_used"], "3 to < 5 mg/L")
        self.assertEqual(parameter_assessment(oxygen, 3)["status"], "Warning")
        self.assertEqual(parameter_assessment(oxygen, 2.99)["status"], "Danger")
        self.assertEqual(parameter_assessment(oxygen, None)["status"], "Incomplete")

        ammonia = make_reference(
            safe_min=None,
            safe_max=0.1,
            warning_min=None,
            warning_max=1.0,
            unit="mg/L",
        )
        self.assertEqual(parameter_assessment(ammonia, 0.1)["status"], "Safe")
        self.assertEqual(parameter_assessment(ammonia, 0.5)["status"], "Warning")
        self.assertEqual(parameter_assessment(ammonia, 1.01)["status"], "Danger")
        uncalibrated = make_reference(has_thresholds=False)
        self.assertEqual(parameter_assessment(uncalibrated, None)["status"], "Incomplete")
        self.assertEqual(parameter_assessment(uncalibrated, 12)["status"], "Not assessed")


    def test_optional_tds_request_field(self):
        payload = HardwarePayload(system_id_code="RAIN-123456", tds_ppm=125.5)
        self.assertEqual(payload.tds_ppm, 125.5)
        self.assertIsNone(HardwarePayload(system_id_code="RAIN-123456").tds_ppm)

    def test_ingestion_stores_tds_and_skips_missing_sensor_values(self):
        engine = create_engine("sqlite:///:memory:")
        Device.__table__.create(bind=engine)
        DeviceReading.__table__.create(bind=engine)
        device_key = "test-device-key"
        with Session(engine) as db:
            db.add(Device(
                device_id="RAIN-123456",
                device_key_hash=hashlib.sha256(device_key.encode("utf-8")).hexdigest(),
                status="unpaired",
                created_by=1,
            ))
            db.commit()

            response = ingest_sensor_data(
                HardwarePayload(system_id_code="RAIN-123456", tds_ppm=0.0),
                db,
                device_key=device_key,
            )
            self.assertEqual(response["recorded_parameters"], ["TDS (ppm)"])
            readings = db.query(DeviceReading).all()
            self.assertEqual(len(readings), 1)
            self.assertEqual(readings[0].parameter_name, "TDS (ppm)")
            self.assertEqual(readings[0].value, 0)
            self.assertIsNotNone(db.get(Device, "RAIN-123456").last_seen_at)

            missing_tds = ingest_sensor_data(
                HardwarePayload(system_id_code="RAIN-123456"),
                db,
                device_key=device_key,
            )
            self.assertEqual(missing_tds["recorded_parameters"], [])
            self.assertEqual(db.query(DeviceReading).count(), 1)
        engine.dispose()

    def test_seed_upserts_approved_species_profiles(self):
        engine = create_engine("sqlite:///:memory:")
        FishReferenceRange.__table__.create(bind=engine)
        with Session(engine) as db:
            seed_reference_ranges(db)
            seed_reference_ranges(db)
            self.assertEqual(db.query(FishReferenceRange).count(), 16)

            temperature = db.query(FishReferenceRange).filter_by(
                species="Catfish",
                parameter_name="Temperature",
            ).one()
            self.assertEqual((temperature.safe_min, temperature.safe_max), (26, 30))
            self.assertEqual((temperature.warning_min, temperature.warning_max), (22, 36))
            self.assertTrue(temperature.sources)
            self.assertFalse(temperature.reference_values_pending)
            self.assertEqual(temperature.profile_status, "APPROVED")

            tilapia_temperature = db.query(FishReferenceRange).filter_by(
                species="Tilapia",
                parameter_name="Temperature",
            ).one()
            self.assertFalse(tilapia_temperature.reference_values_pending)
            self.assertTrue(tilapia_temperature.has_thresholds)
            self.assertEqual(tilapia_temperature.profile_status, "APPROVED")
            self.assertEqual((tilapia_temperature.safe_min, tilapia_temperature.safe_max), (27, 30))
            self.assertEqual((tilapia_temperature.warning_min, tilapia_temperature.warning_max), (24, 35))
            self.assertEqual(
                tilapia_temperature.profile_status,
                "DRAFT - must be approved by the supervisor before the dashboard uses it",
            )

            calculated_ammonia = db.query(FishReferenceRange).filter_by(
                species="Catfish",
                parameter_name=CALCULATED_AMMONIA_PARAMETER,
            ).one()
            self.assertEqual(calculated_ammonia.input_method, "calculated")
            self.assertTrue(calculated_ammonia.has_thresholds)
            self.assertFalse(calculated_ammonia.reference_values_pending)
            self.assertEqual(calculated_ammonia.safe_max, 0.05)
            self.assertEqual(calculated_ammonia.warning_max, 0.2)
            self.assertEqual(
                calculated_ammonia.parameter_approval_note,
                "Ammonia limits awaiting confirmation",
            )
            self.assertEqual(calculated_ammonia.profile_status, "APPROVED")
            self.assertTrue(calculated_ammonia.reference_values_pending)
            self.assertEqual((calculated_ammonia.safe_max, calculated_ammonia.warning_max), (0.05, 0.2))

            catfish_temperature = db.query(FishReferenceRange).filter_by(
                species="Catfish",
                parameter_name="Temperature",
            ).one()
            self.assertEqual(parameter_assessment(catfish_temperature, 35.5)["status"], "Warning")
            self.assertEqual(parameter_assessment(tilapia_temperature, 35.5)["status"], "Danger")

            total_ammonia = db.query(FishReferenceRange).filter_by(
                species="Catfish",
                parameter_name="Ammonia, total",
            ).one()
            self.assertFalse(total_ammonia.has_thresholds)
            self.assertFalse(total_ammonia.reference_values_pending)
            self.assertIsNone(total_ammonia.safe_max)

            tds = db.query(FishReferenceRange).filter_by(
                species="Catfish",
                parameter_name="TDS (ppm)",
            ).one()
            self.assertFalse(tds.has_thresholds)
            self.assertIsNone(tds.safe_min)
        engine.dispose()

    def test_seed_updates_existing_rows_without_duplicates(self):
        engine = create_engine("sqlite:///:memory:")
        FishReferenceRange.__table__.create(bind=engine)
        with Session(engine) as db:
            seed_reference_ranges(db)
            seed_reference_ranges(db)
            self.assertEqual(db.query(FishReferenceRange).count(), 16)
            tilapia = db.query(FishReferenceRange).filter_by(
                species="Tilapia",
                parameter_name="Temperature",
            ).one()
            tilapia.safe_min = -1
            db.commit()
            seed_reference_ranges(db)
            self.assertEqual(tilapia.safe_min, 27)
            self.assertEqual(db.query(FishReferenceRange).count(), 16)
    def test_demo_packet_applies_draft_species_thresholds_and_returns_reasons(self):
        engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(bind=engine)
        with Session(engine) as db:
            seed_reference_ranges(db)
            ponds = [
                Pond(
                    id=index,
                    pond_id_code=f"POND-{index:03d}",
                    name=f"{species} pond",
                    farm_id=1,
                    fish_species=species,
                )
                for index, species in enumerate(("Catfish", "Tilapia"), start=1)
            ]
            keys = {pond.fish_species: f"demo-{pond.fish_species.lower()}-key" for pond in ponds}
            devices = [
                Device(
                    device_id=f"RAIN-ABC00{index}",
                    device_key_hash=hashlib.sha256(keys[pond.fish_species].encode()).hexdigest(),
                    status="paired",
                    pond_id=pond.id,
                    created_by=1,
                )
                for index, pond in enumerate(ponds, start=1)
            ]
            db.add_all([*ponds, *devices])
            db.commit()

            for pond, device in zip(ponds, devices):
                ingest_sensor_data(
                    HardwarePayload(
                        system_id_code=device.device_id,
                        temperature=41,
                        ph=9.2,
                        tds_ppm=148.5,
                        is_demo=True,
                    ),
                    SimpleNamespace(client=SimpleNamespace(host="127.0.0.1")),
                    db,
                    device_key=keys[pond.fish_species],
                )
                result = get_pond_latest_status(
                    pond.id,
                    db,
                    SimpleNamespace(id=1, role="admin", farm_id=1),
                )
                by_name = {
                    parameter["parameter_name"]: parameter
                    for parameter in result["parameters"]
                }
                for parameter_name in ("Temperature", "pH"):
                    parameter = by_name[parameter_name]
                    reference = db.query(FishReferenceRange).filter_by(
                        species=pond.fish_species,
                        parameter_name=parameter_name,
                    ).one()
                    self.assertEqual(parameter["status"], "Danger")
                    self.assertEqual(parameter["reason"], reference.reason_danger)
                    self.assertEqual(parameter["suggested_action"], reference.suggested_action)
                    self.assertTrue(parameter["reference_text"])
                    self.assertTrue(parameter["sources"])
                    self.assertTrue(parameter["timestamp"])
                    self.assertEqual(parameter["source_type"], "sensor")
                tds = by_name["TDS (ppm)"]
                self.assertEqual(tds["value"], 148.5)
                self.assertEqual(tds["status"], "Not assessed")
                history = get_parameter_history(
                    pond.id,
                    "TDS (ppm)",
                    "24h",
                    None,
                    None,
                    db,
                    SimpleNamespace(id=1, role="admin", farm_id=1),
                )
                self.assertEqual([reading.value for reading in history], [148.5])
        engine.dispose()

    def test_old_sensor_reading_and_offline_device_are_unavailable(self):
        engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(bind=engine)
        now = datetime.now(timezone.utc)
        with Session(engine) as db:
            seed_reference_ranges(db)
            db.add_all([
                Pond(
                    id=pond_id,
                    pond_id_code=f"POND-{pond_id:03d}",
                    name=f"Test pond {pond_id}",
                    farm_id=1,
                    fish_species="Catfish",
                )
                for pond_id in (1, 2, 3)
            ])
            temperature = db.query(FishReferenceRange).filter_by(
                species="Catfish",
                parameter_name="Temperature",
            ).one()
            db.add(SensorReading(
                pond_id=1,
                parameter_name="Temperature",
                value=28,
                unit="°C",
                timestamp=now - timedelta(minutes=6),
            ))
            db.add(Device(
                device_id="RAIN-ABC123",
                device_key_hash=hashlib.sha256(b"test-device-key").hexdigest(),
                status="paired",
                pond_id=2,
                created_by=1,
                last_seen_at=now - timedelta(minutes=6),
            ))
            db.add(PondAssessment(
                pond_id=1,
                status="SAFE",
                problem_description="All required readings are within safe ranges.",
            ))
            db.commit()

            stale_reading = latest_parameter_reading(db, 1, temperature, now=now)
            self.assertTrue(stale_reading["unavailable"])
            self.assertEqual(
                parameter_assessment(
                    temperature,
                    stale_reading["value"],
                    unavailable=stale_reading["unavailable"],
                )["status"],
                "Unavailable",
            )
            latest_status = get_pond_latest_status(
                1,
                db,
                SimpleNamespace(id=1, role="admin", farm_id=1),
            )
            self.assertEqual(latest_status["health_status"], "DATA UNAVAILABLE")
            self.assertEqual(latest_status["assessment"]["status"], "DATA UNAVAILABLE")
            self.assertIn("not Safe", latest_status["assessment"]["problem_description"])

            offline_reading = latest_parameter_reading(db, 2, temperature, now=now)
            self.assertTrue(offline_reading["unavailable"])

            missing_reading = latest_parameter_reading(db, 3, temperature, now=now)
            self.assertFalse(missing_reading["unavailable"])
            self.assertEqual(
                parameter_assessment(temperature, missing_reading["value"])["status"],
                "Incomplete",
            )
        engine.dispose()

    def test_pond_species_update_is_persisted_in_database(self):
        engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(bind=engine)
        with Session(engine) as db:
            admin = User(
                username="admin",
                hashed_password="test-hash",
                role="admin",
            )
            db.add(admin)
            db.commit()
            farm = Farm(name="Test farm", admin_id=admin.id)
            db.add(farm)
            db.commit()
            admin.farm_id = farm.id
            pond = Pond(
                pond_id_code="POND-001",
                name="North pond",
                farm_id=farm.id,
                fish_species="Catfish",
            )
            db.add(pond)
            db.commit()

            updated = update_pond_assignments(
                pond.id,
                PondUpdate(fish_species="Tilapia"),
                db,
                admin,
            )

            self.assertEqual(updated.fish_species, "Tilapia")
            pond_id = pond.id
        with Session(engine) as reloaded_db:
            self.assertEqual(reloaded_db.get(Pond, pond_id).fish_species, "Tilapia")
        engine.dispose()

    def test_pond_can_be_registered_without_staff_assignments(self):
        engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(bind=engine)
        with Session(engine) as db:
            admin = User(
                username="admin",
                hashed_password="test-hash",
                role="admin",
            )
            db.add(admin)
            db.commit()
            farm = Farm(name="Test farm", admin_id=admin.id)
            db.add(farm)
            db.commit()
            admin.farm_id = farm.id
            db.commit()

            pond = create_pond(
                PondCreate(
                    pond_id_code="POND-001",
                    name="North pond",
                    fish_species="Catfish",
                ),
                db,
                admin,
            )

            self.assertIsNone(pond.manager_id)
            self.assertIsNone(pond.farmer_id)
        engine.dispose()

    def test_notifications_include_reading_and_loaded_threshold_details(self):
        engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(bind=engine)
        with Session(engine) as db:
            user = User(username="farmer", hashed_password="hash", role="farmer")
            db.add(user)
            db.commit()
            farm = Farm(name="Test farm", admin_id=user.id)
            db.add(farm)
            db.commit()
            pond = Pond(
                pond_id_code="POND-001",
                name="North pond",
                farm_id=farm.id,
                fish_species="Catfish",
                farmer_id=user.id,
            )
            db.add(pond)
            db.commit()
            seed_reference_ranges(db)
            reading_time = datetime.now(timezone.utc)
            db.add(Notification(
                user_id=user.id,
                pond_id=pond.id,
                severity="ALERT",
                affected_parameter="Temperature",
                actual_reading="25.9 °C",
                recommended_range="22 to < 26 °C",
                possible_problem="Temperature is outside the best range.",
                proposed_solution="Check shade and water depth.",
                reading_source="sensor",
                reading_timestamp=reading_time,
            ))
            db.commit()

            result = get_my_notifications(db, user)[0]
            self.assertEqual(result["actual_reading"], "25.9 °C")
            self.assertEqual(result["reading_source"], "sensor")
            saved_reading_time = result["reading_timestamp"]
            if saved_reading_time.tzinfo is None:
                saved_reading_time = saved_reading_time.replace(tzinfo=timezone.utc)
            self.assertEqual(saved_reading_time, reading_time)
            self.assertTrue(result["reference_text"])
            self.assertTrue(result["sources"])
        engine.dispose()

    def test_calculated_ammonia_uses_fresh_inputs_and_nh3_formula(self):
        engine = create_engine("sqlite:///:memory:")
        Device.__table__.create(bind=engine)
        DeviceReading.__table__.create(bind=engine)
        SensorReading.__table__.create(bind=engine)
        now = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)
        with Session(engine) as db:
            db.add_all([
                SensorReading(
                    pond_id=1,
                    parameter_name="Ammonia, total",
                    value=1.0,
                    unit="mg/L",
                    source_type="manual",
                    timestamp=now,
                ),
                SensorReading(
                    pond_id=1,
                    parameter_name="pH",
                    value=8.5,
                    unit="pH",
                    timestamp=now,
                ),
                SensorReading(
                    pond_id=1,
                    parameter_name="Temperature",
                    value=28.0,
                    unit="°C",
                    timestamp=now,
                ),
            ])
            reference = SimpleNamespace(parameter_name=CALCULATED_AMMONIA_PARAMETER)
            reading = latest_parameter_reading(db, 1, reference, now=now)
            self.assertAlmostEqual(reading["value"], 0.18, places=2)
            ammonia_limits = make_reference(
                safe_min=None,
                safe_max=0.05,
                warning_min=None,
                warning_max=0.2,
                unit="mg/L",
            )
            self.assertEqual(
                parameter_assessment(ammonia_limits, reading["value"])["status"],
                "Warning",
            )

            db.query(SensorReading).filter_by(
                pond_id=1,
                parameter_name="pH",
            ).one().value = 7.0
            db.flush()
            low_ph_reading = latest_parameter_reading(db, 1, reference, now=now)
            self.assertAlmostEqual(low_ph_reading["value"], 0.007, places=3)
            self.assertEqual(
                parameter_assessment(ammonia_limits, low_ph_reading["value"])["status"],
                "Safe",
            )

            db.query(SensorReading).filter_by(
                pond_id=1,
                parameter_name="pH",
            ).one().timestamp = now - timedelta(hours=25)
            db.flush()
            stale_reading = latest_parameter_reading(db, 1, reference, now=now)
            self.assertIsNone(stale_reading["value"])
            self.assertEqual(
                parameter_assessment(ammonia_limits, stale_reading["value"])["status"],
                "Incomplete",
            )

            db.query(SensorReading).filter_by(
                pond_id=1,
                parameter_name="pH",
            ).delete()
            db.flush()
            missing_reading = latest_parameter_reading(db, 1, reference, now=now)
            self.assertIsNone(missing_reading["value"])
            self.assertEqual(
                parameter_assessment(ammonia_limits, missing_reading["value"])["status"],
                "Incomplete",
            )

            db.add(SensorReading(
                pond_id=1,
                parameter_name="pH",
                value=7.0,
                unit="pH",
                timestamp=now,
            ))
            db.query(SensorReading).filter_by(
                pond_id=1,
                parameter_name="Ammonia, total",
            ).one().timestamp = now - timedelta(hours=25)
            db.flush()
            stale_kit_reading = latest_parameter_reading(db, 1, reference, now=now)
            self.assertIsNone(stale_kit_reading["value"])
            self.assertEqual(
                parameter_assessment(ammonia_limits, stale_kit_reading["value"])["status"],
                "Incomplete",
            )
        engine.dispose()

    def test_existing_reference_table_schema_upgrades_idempotently(self):
        engine = create_engine("sqlite:///:memory:")
        with engine.begin() as connection:
            connection.exec_driver_sql(
                "CREATE TABLE fish_reference_ranges (id INTEGER PRIMARY KEY)"
            )
            connection.exec_driver_sql(
                "CREATE TABLE notifications (id INTEGER PRIMARY KEY)"
            )
        upgrade_sqlite_schema(engine)
        upgrade_sqlite_schema(engine)
        columns = {
            column["name"]
            for column in inspect(engine).get_columns("fish_reference_ranges")
        }
        self.assertIn("safe_min", columns)
        self.assertIn("sources", columns)
        self.assertIn("reference_values_pending", columns)
        self.assertIn("approval_note", columns)
        self.assertIn("parameter_approval_note", columns)
        notification_columns = {
            column["name"]
            for column in inspect(engine).get_columns("notifications")
        }
        self.assertIn("reading_source", notification_columns)
        self.assertIn("reading_timestamp", notification_columns)
        engine.dispose()


if __name__ == "__main__":
    unittest.main()
