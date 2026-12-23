"""Probe-calibration persistence: model columns, migration and pond-scoped API.

Run with:  set SECRET_KEY=... && set DASHBOARD_ORIGIN=http://localhost:8000
           cd backend && python -m unittest tests.test_pond_calibration -v

The routes are called directly with SimpleNamespace users, the same way
test_device_routes_regression.py does, so no HTTP client or live server is
needed. Everything runs on an in-memory SQLite database shared through
StaticPool, which is the local-development engine shape; the DDL the migration
emits is the subset Postgres also accepts.
"""

import unittest
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace

from fastapi import HTTPException
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.ponds import (
    get_pond_calibration,
    router,
    update_pond_calibration,
)
from app.core.database import Base
from app.core.schema_upgrade import upgrade_sqlite_schema
from app.models.pond import Farm, Pond
from app.models.user import User
from app.schemas.pond import PondCalibrationUpdate, PondResponse

CALIBRATION_COLUMNS = (
    "do_probe_calibrated_at",
    "kit_calibrated_at",
    "recalibrate_days",
    "calibration_updated_at",
)

LAST_YEAR = date(2024, 5, 1)
THIS_YEAR = date(2025, 1, 20)


class PondCalibrationTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        with Session(self.engine) as db:
            self.admin = User(
                username="calibration_admin",
                hashed_password="hash",
                role="admin",
            )
            other_admin = User(
                username="other_calibration_admin",
                hashed_password="hash",
                role="admin",
            )
            db.add_all([self.admin, other_admin])
            db.flush()
            farm = Farm(name="Calibration farm", admin_id=self.admin.id)
            other_farm = Farm(name="Other farm", admin_id=other_admin.id)
            db.add_all([farm, other_farm])
            db.flush()
            self.admin.farm_id = farm.id
            other_admin.farm_id = other_farm.id

            self.manager = User(
                username="calibration_manager",
                hashed_password="hash",
                role="manager",
                farm_id=farm.id,
            )
            self.stranger_manager = User(
                username="unassigned_manager",
                hashed_password="hash",
                role="manager",
                farm_id=farm.id,
            )
            db.add_all([self.manager, self.stranger_manager])
            db.flush()

            pond = Pond(
                pond_id_code="POND-CAL-1",
                name="Calibration pond",
                farm_id=farm.id,
                fish_species="",
                manager_id=self.manager.id,
            )
            db.add(pond)
            db.commit()

            self.admin_id = self.admin.id
            self.manager_id = self.manager.id
            self.stranger_manager_id = self.stranger_manager.id
            self.other_admin_id = other_admin.id
            self.other_farm_id = other_farm.id
            self.farm_id = farm.id
            self.pond_id = pond.id

    def tearDown(self):
        self.engine.dispose()

    def admin_user(self):
        return SimpleNamespace(id=self.admin_id, role="admin", farm_id=self.farm_id)

    def test_empty_calibration_read_reports_no_dates_and_the_default_interval(self):
        with Session(self.engine) as db:
            payload = get_pond_calibration(self.pond_id, db, self.admin_user())

        self.assertEqual(payload.pond_id, self.pond_id)
        self.assertIsNone(payload.do_probe_calibrated_at)
        self.assertIsNone(payload.kit_calibrated_at)
        self.assertIsNone(payload.do_probe_next_due)
        self.assertIsNone(payload.kit_next_due)
        self.assertIsNone(payload.calibration_updated_at)
        self.assertEqual(payload.recalibrate_days, 90)
        self.assertTrue(payload.is_persisted)

    def test_saved_calibration_is_stored_in_the_database_and_read_back_after_reload(self):
        with Session(self.engine) as db:
            saved = update_pond_calibration(
                self.pond_id,
                PondCalibrationUpdate(
                    do_probe_calibrated_at=LAST_YEAR,
                    kit_calibrated_at=THIS_YEAR,
                    recalibrate_days=60,
                ),
                db,
                self.admin_user(),
            )

        self.assertEqual(saved.do_probe_calibrated_at, LAST_YEAR)
        self.assertEqual(saved.kit_calibrated_at, THIS_YEAR)
        self.assertEqual(saved.recalibrate_days, 60)
        self.assertEqual(saved.do_probe_next_due, LAST_YEAR + timedelta(days=60))
        self.assertEqual(saved.kit_next_due, THIS_YEAR + timedelta(days=60))
        self.assertIsNotNone(saved.calibration_updated_at)

        # A brand-new session is the "reload / another browser" case.
        with Session(self.engine) as reloaded_db:
            pond = reloaded_db.get(Pond, self.pond_id)
            self.assertEqual(pond.do_probe_calibrated_at, LAST_YEAR)
            self.assertEqual(pond.kit_calibrated_at, THIS_YEAR)
            self.assertEqual(pond.recalibrate_days, 60)
            self.assertIsNotNone(pond.calibration_updated_at)

            reloaded = get_pond_calibration(self.pond_id, reloaded_db, self.admin_user())
        self.assertEqual(reloaded.do_probe_calibrated_at, LAST_YEAR)
        self.assertEqual(reloaded.recalibrate_days, 60)
        self.assertTrue(reloaded.is_persisted)

    def test_omitted_fields_keep_their_value_and_an_explicit_null_clears_one(self):
        with Session(self.engine) as db:
            update_pond_calibration(
                self.pond_id,
                PondCalibrationUpdate(
                    do_probe_calibrated_at=LAST_YEAR,
                    kit_calibrated_at=THIS_YEAR,
                ),
                db,
                self.admin_user(),
            )
            # Only the interval is sent: both dates must survive.
            partial = update_pond_calibration(
                self.pond_id,
                PondCalibrationUpdate(recalibrate_days=30),
                db,
                self.admin_user(),
            )
            self.assertEqual(partial.do_probe_calibrated_at, LAST_YEAR)
            self.assertEqual(partial.kit_calibrated_at, THIS_YEAR)
            self.assertEqual(partial.recalibrate_days, 30)

            # An explicit null is a deliberate clear, not an omission.
            cleared = update_pond_calibration(
                self.pond_id,
                PondCalibrationUpdate(kit_calibrated_at=None),
                db,
                self.admin_user(),
            )
            self.assertEqual(cleared.do_probe_calibrated_at, LAST_YEAR)
            self.assertIsNone(cleared.kit_calibrated_at)
            self.assertIsNone(cleared.kit_next_due)

        with Session(self.engine) as reloaded_db:
            pond = reloaded_db.get(Pond, self.pond_id)
            self.assertEqual(pond.do_probe_calibrated_at, LAST_YEAR)
            self.assertIsNone(pond.kit_calibrated_at)

    def test_empty_update_leaves_the_record_and_its_timestamp_alone(self):
        with Session(self.engine) as db:
            update_pond_calibration(
                self.pond_id,
                PondCalibrationUpdate(do_probe_calibrated_at=LAST_YEAR),
                db,
                self.admin_user(),
            )
            first_stamp = db.get(Pond, self.pond_id).calibration_updated_at
            unchanged = update_pond_calibration(
                self.pond_id,
                PondCalibrationUpdate(),
                db,
                self.admin_user(),
            )
            self.assertEqual(unchanged.do_probe_calibrated_at, LAST_YEAR)
            self.assertEqual(db.get(Pond, self.pond_id).calibration_updated_at, first_stamp)

    def test_future_calibration_dates_are_rejected(self):
        future = datetime.now(timezone.utc).date() + timedelta(days=30)
        with Session(self.engine) as db:
            with self.assertRaises(HTTPException) as raised:
                update_pond_calibration(
                    self.pond_id,
                    PondCalibrationUpdate(do_probe_calibrated_at=future),
                    db,
                    self.admin_user(),
                )
            self.assertEqual(raised.exception.status_code, 422)
            self.assertIsNone(db.get(Pond, self.pond_id).do_probe_calibrated_at)

    def test_recalibrate_days_is_bounded(self):
        for invalid in (0, -1, 366):
            with self.assertRaises(ValueError):
                PondCalibrationUpdate(recalibrate_days=invalid)

    def test_assigned_manager_can_read_and_record_but_an_unassigned_one_cannot(self):
        manager = SimpleNamespace(
            id=self.manager_id,
            role="manager",
            farm_id=self.farm_id,
        )
        stranger = SimpleNamespace(
            id=self.stranger_manager_id,
            role="manager",
            farm_id=self.farm_id,
        )
        with Session(self.engine) as db:
            saved = update_pond_calibration(
                self.pond_id,
                PondCalibrationUpdate(kit_calibrated_at=THIS_YEAR),
                db,
                manager,
            )
            self.assertEqual(saved.kit_calibrated_at, THIS_YEAR)

            for call in (
                lambda: get_pond_calibration(self.pond_id, db, stranger),
                lambda: update_pond_calibration(
                    self.pond_id,
                    PondCalibrationUpdate(kit_calibrated_at=LAST_YEAR),
                    db,
                    stranger,
                ),
            ):
                with self.assertRaises(HTTPException) as raised:
                    call()
                self.assertEqual(raised.exception.status_code, 404)

        with Session(self.engine) as db:
            self.assertEqual(db.get(Pond, self.pond_id).kit_calibrated_at, THIS_YEAR)

    def test_admin_from_another_farm_gets_the_same_404_as_a_missing_pond(self):
        other_admin = SimpleNamespace(
            id=self.other_admin_id,
            role="admin",
            farm_id=self.other_farm_id,
        )
        with Session(self.engine) as db:
            with self.assertRaises(HTTPException) as raised:
                get_pond_calibration(self.pond_id, db, other_admin)
            self.assertEqual(raised.exception.status_code, 404)
            self.assertEqual(raised.exception.detail, "Pond not found.")

            with self.assertRaises(HTTPException) as missing:
                get_pond_calibration(999999, db, self.admin_user())
            self.assertEqual(missing.exception.status_code, 404)
            self.assertEqual(missing.exception.detail, "Pond not found.")

    def test_calibration_routes_are_registered_for_get_and_put(self):
        matching = [
            route for route in router.routes
            if route.path == "/api/ponds/{pond_id}/calibration"
        ]
        self.assertEqual(len(matching), 2)
        self.assertEqual(
            sorted(method for route in matching for method in route.methods),
            ["GET", "PUT"],
        )

    def test_pond_response_carries_the_calibration_fields(self):
        with Session(self.engine) as db:
            update_pond_calibration(
                self.pond_id,
                PondCalibrationUpdate(do_probe_calibrated_at=LAST_YEAR),
                db,
                self.admin_user(),
            )
            response = PondResponse.model_validate(db.get(Pond, self.pond_id))
        self.assertEqual(response.do_probe_calibrated_at, LAST_YEAR)
        self.assertIsNone(response.kit_calibrated_at)
        self.assertEqual(response.recalibrate_days, 90)
        self.assertIsNotNone(response.calibration_updated_at)

    def test_startup_upgrade_adds_calibration_columns_to_an_existing_ponds_table(self):
        with self.engine.begin() as connection:
            for column in CALIBRATION_COLUMNS:
                connection.execute(text(f"ALTER TABLE ponds DROP COLUMN {column}"))

        upgrade_sqlite_schema(self.engine)
        # Running twice must stay a no-op; the app calls this on every boot.
        upgrade_sqlite_schema(self.engine)

        columns = {
            column["name"] for column in inspect(self.engine).get_columns("ponds")
        }
        for column in CALIBRATION_COLUMNS:
            self.assertIn(column, columns)

        with Session(self.engine) as db:
            pond = db.get(Pond, self.pond_id)
            self.assertIsNone(pond.do_probe_calibrated_at)
            self.assertIsNone(pond.kit_calibrated_at)
            self.assertEqual(pond.recalibrate_days, 90)
            self.assertIsNone(pond.calibration_updated_at)

            payload = get_pond_calibration(self.pond_id, db, self.admin_user())
        self.assertEqual(payload.recalibrate_days, 90)
        self.assertEqual(payload.pond_id, self.pond_id)


if __name__ == "__main__":
    unittest.main()
