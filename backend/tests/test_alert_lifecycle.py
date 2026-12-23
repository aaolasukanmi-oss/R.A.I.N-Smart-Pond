"""Alert lifecycle: acknowledge, snooze, the audit trail and the routing summary.

Run with:  set SECRET_KEY=... && set DASHBOARD_ORIGIN=http://localhost:8000
           cd backend && python -m unittest tests.test_alert_lifecycle -v

The routes are called directly with SimpleNamespace users, the same way
test_pond_calibration.py does, so no HTTP client or live server is needed.
Everything runs on an in-memory SQLite database shared through StaticPool.

These are the endpoints the dashboard's Pond Alerts and Alert Routing sections
call, so the request bodies and the response shape asserted here are the
frontend's contract: a field renamed on the server breaks the UI silently.
"""

import os
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

# Importing the routers pulls in app.core.security, which refuses to load
# without a signing key.
os.environ.setdefault("SECRET_KEY", "alert-lifecycle-test-secret")
os.environ.setdefault("DASHBOARD_ORIGIN", "http://localhost:8000")

from app.api.monitoring import (  # noqa: E402
    AlertAcknowledgePayload,
    AlertSnoozePayload,
    acknowledge_alert,
    get_alert_audit,
    router,
    snooze_alert,
)
from app.core.database import Base  # noqa: E402
from app.core.security import require_admin  # noqa: E402
from app.models.monitoring import Notification  # noqa: E402
from app.models.pond import Farm, Pond  # noqa: E402
from app.models.sensor_alert import SensorAlert  # noqa: E402
from app.models.user import User  # noqa: E402
from app.services.alert_lifecycle import (  # noqa: E402
    STATE_ACTIVE,
    STATE_ACKNOWLEDGED,
    STATE_RESOLVED,
    STATE_SNOOZED,
    alert_lifecycle,
    record_action,
)

AUDIT_LIMIT = 200
SNOOZE_MINUTES = 120
# A moment far enough ahead that any snooze created "now" has expired.
AFTER_EVERY_SNOOZE = datetime.now(timezone.utc) + timedelta(days=30)


class AlertLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)

        with Session(self.engine) as db:
            self.admin = User(
                username="lifecycle_admin",
                full_name="Lifecycle Admin",
                hashed_password="hash",
                role="admin",
            )
            other_admin = User(
                username="other_lifecycle_admin",
                full_name="Other Admin",
                hashed_password="hash",
                role="admin",
            )
            db.add_all([self.admin, other_admin])
            db.flush()
            farm = Farm(name="Lifecycle farm", admin_id=self.admin.id)
            other_farm = Farm(name="Other lifecycle farm", admin_id=other_admin.id)
            db.add_all([farm, other_farm])
            db.flush()
            self.admin.farm_id = farm.id
            other_admin.farm_id = other_farm.id

            self.manager = User(
                username="lifecycle_manager",
                full_name="Lifecycle Manager",
                hashed_password="hash",
                role="manager",
                farm_id=farm.id,
            )
            stranger_manager = User(
                username="unassigned_lifecycle_manager",
                full_name="Unassigned Manager",
                hashed_password="hash",
                role="manager",
                farm_id=farm.id,
            )
            db.add_all([self.manager, stranger_manager])
            db.flush()

            pond = Pond(
                pond_id_code="POND-ALERT-1",
                name="Alert lifecycle pond",
                farm_id=farm.id,
                fish_species="Catfish (Clarias)",
                manager_id=self.manager.id,
            )
            db.add(pond)
            db.flush()

            sensor_alert = SensorAlert(
                device_id="RAIN-LIFECYCLE",
                pond_id=pond.id,
                parameter_name="Dissolved oxygen",
                alert_type="out_of_range",
                severity="ALERT",
                details="Dissolved oxygen 4.4 mg/L is below the safe floor.",
                recommendation="Start the aerator and re-test in two hours.",
                observed_value=4.4,
            )
            notification = Notification(
                user_id=self.admin.id,
                pond_id=pond.id,
                severity="ALERT",
                affected_parameter="pH",
                actual_reading="6.4 pH",
                recommended_range="6.5–8 pH",
                possible_problem="pH drifted below the safe floor after heavy rain.",
                proposed_solution="Add agricultural lime and re-test the next morning.",
            )
            db.add_all([sensor_alert, notification])
            db.commit()

            self.admin_id = self.admin.id
            self.manager_id = self.manager.id
            self.stranger_manager_id = stranger_manager.id
            self.other_admin_id = other_admin.id
            self.other_farm_id = other_farm.id
            self.farm_id = farm.id
            self.pond_id = pond.id
            self.sensor_alert_id = sensor_alert.id
            self.notification_id = notification.id

    def tearDown(self):
        self.engine.dispose()

    def admin_user(self):
        return SimpleNamespace(
            id=self.admin_id,
            role="admin",
            farm_id=self.farm_id,
        )

    def test_acknowledge_records_the_actor_and_reports_the_state(self):
        with Session(self.engine) as db:
            result = acknowledge_alert(
                "sensor",
                str(self.sensor_alert_id),
                AlertAcknowledgePayload(reason="Aerator restarted."),
                db,
                self.admin_user(),
            )

        self.assertEqual(result["alert_kind"], "sensor")
        self.assertEqual(result["alert_id"], str(self.sensor_alert_id))
        self.assertEqual(result["pond_id"], self.pond_id)
        self.assertEqual(result["action"], "acknowledge")
        lifecycle = result["lifecycle"]
        self.assertEqual(lifecycle["state"], STATE_ACKNOWLEDGED)
        self.assertEqual(lifecycle["acknowledged_by"], "Lifecycle Admin")
        self.assertEqual(lifecycle["acknowledgement_reason"], "Aerator restarted.")
        self.assertIsNotNone(lifecycle["acknowledged_at"])

    def test_acknowledge_without_a_reason_is_still_a_recorded_action(self):
        # The note is optional; the audit row is not.
        with Session(self.engine) as db:
            result = acknowledge_alert(
                "sensor",
                str(self.sensor_alert_id),
                AlertAcknowledgePayload(),
                db,
                self.admin_user(),
            )
            audit = get_alert_audit(AUDIT_LIMIT, db, self.admin_user())

        self.assertEqual(result["lifecycle"]["state"], STATE_ACKNOWLEDGED)
        self.assertIsNone(result["lifecycle"]["acknowledgement_reason"])
        self.assertEqual(len(audit), 1)
        self.assertEqual(audit[0]["action"], "acknowledge")

    def test_snooze_sets_the_window_and_the_reason(self):
        with Session(self.engine) as db:
            result = snooze_alert(
                "sensor",
                str(self.sensor_alert_id),
                AlertSnoozePayload(reason="Lime added; re-testing tonight.", duration_minutes=SNOOZE_MINUTES),
                db,
                self.admin_user(),
            )

        lifecycle = result["lifecycle"]
        self.assertEqual(result["action"], "snooze")
        self.assertEqual(result["duration_minutes"], SNOOZE_MINUTES)
        self.assertEqual(lifecycle["state"], STATE_SNOOZED)
        self.assertEqual(lifecycle["snooze_duration_minutes"], SNOOZE_MINUTES)
        self.assertEqual(lifecycle["snooze_reason"], "Lime added; re-testing tonight.")
        self.assertEqual(lifecycle["snoozed_by"], "Lifecycle Admin")
        self.assertIsNotNone(lifecycle["snoozed_until"])
        self.assertGreater(lifecycle["snooze_remaining_seconds"], 0)

    def test_snooze_without_a_reason_is_refused_and_writes_nothing(self):
        # Silencing an alert is a decision that has to be explained.
        for blank in ("", "   "):
            with Session(self.engine) as db:
                with self.assertRaises(HTTPException) as raised:
                    snooze_alert(
                        "sensor",
                        str(self.sensor_alert_id),
                        AlertSnoozePayload(reason=blank),
                        db,
                        self.admin_user(),
                    )
                self.assertEqual(raised.exception.status_code, 422)
                self.assertEqual(get_alert_audit(AUDIT_LIMIT, db, self.admin_user()), [])

    def test_an_expired_snooze_reads_as_active_again_without_a_job(self):
        with Session(self.engine) as db:
            snooze_alert(
                "sensor",
                str(self.sensor_alert_id),
                AlertSnoozePayload(reason="Waiting on the evening re-test."),
                db,
                self.admin_user(),
            )
            # No scheduled task clears the snooze: the state is derived from
            # snoozed_until every time it is read.
            later = alert_lifecycle(
                db,
                "sensor",
                str(self.sensor_alert_id),
                now=AFTER_EVERY_SNOOZE,
            )
            audit = get_alert_audit(AUDIT_LIMIT, db, self.admin_user())

        self.assertEqual(later["state"], STATE_ACTIVE)
        self.assertIsNone(later["snooze_remaining_seconds"])
        # The reason survives the expiry, so the trail still says why.
        self.assertEqual(later["snooze_reason"], "Waiting on the evening re-test.")
        self.assertEqual(len(audit), 1)

    def test_a_snooze_outranks_an_earlier_acknowledgement(self):
        with Session(self.engine) as db:
            acknowledge_alert(
                "sensor",
                str(self.sensor_alert_id),
                AlertAcknowledgePayload(reason="Taking this one."),
                db,
                self.admin_user(),
            )
            result = snooze_alert(
                "sensor",
                str(self.sensor_alert_id),
                AlertSnoozePayload(reason="Quiet while the aerator runs."),
                db,
                self.admin_user(),
            )
            audit = get_alert_audit(AUDIT_LIMIT, db, self.admin_user())

        self.assertEqual(result["lifecycle"]["state"], STATE_SNOOZED)
        # Both actions are kept, newest first.
        self.assertEqual([row["action"] for row in audit], ["snooze", "acknowledge"])

    def test_a_resolved_sensor_alert_reports_resolved_even_after_acknowledgement(self):
        with Session(self.engine) as db:
            alert = db.get(SensorAlert, self.sensor_alert_id)
            alert.resolved_at = datetime.now(timezone.utc)
            db.commit()

            result = acknowledge_alert(
                "sensor",
                str(self.sensor_alert_id),
                AlertAcknowledgePayload(reason="Cleared after aeration."),
                db,
                self.admin_user(),
            )

        self.assertEqual(result["lifecycle"]["state"], STATE_RESOLVED)

    def test_a_prefixed_sensor_id_and_the_bare_id_name_the_same_alert(self):
        prefixed = f"sensor-alert-{self.sensor_alert_id}"
        with Session(self.engine) as db:
            first = acknowledge_alert(
                "sensor",
                prefixed,
                AlertAcknowledgePayload(reason="From the alert list."),
                db,
                self.admin_user(),
            )
            second = snooze_alert(
                "sensor",
                str(self.sensor_alert_id),
                AlertSnoozePayload(reason="From the detail view."),
                db,
                self.admin_user(),
            )
            audit = get_alert_audit(AUDIT_LIMIT, db, self.admin_user())

        self.assertEqual(first["alert_id"], str(self.sensor_alert_id))
        self.assertEqual(second["alert_id"], str(self.sensor_alert_id))
        # One alert, two actions, not four.
        self.assertEqual(len(audit), 2)
        self.assertEqual({row["alert_id"] for row in audit}, {str(self.sensor_alert_id)})

    def test_notification_alerts_are_acknowledged_the_same_way(self):
        with Session(self.engine) as db:
            result = acknowledge_alert(
                "notification",
                str(self.notification_id),
                AlertAcknowledgePayload(reason="Lime is on order."),
                db,
                self.admin_user(),
            )
            audit = get_alert_audit(AUDIT_LIMIT, db, self.admin_user())

        self.assertEqual(result["alert_kind"], "notification")
        self.assertEqual(result["lifecycle"]["state"], STATE_ACKNOWLEDGED)
        self.assertEqual(audit[0]["alert_kind"], "notification")

    def test_another_users_notification_is_not_reachable(self):
        manager = SimpleNamespace(
            id=self.manager_id,
            role="manager",
            farm_id=self.farm_id,
        )
        with Session(self.engine) as db:
            # The notification belongs to the admin, not the manager.
            with self.assertRaises(HTTPException) as raised:
                acknowledge_alert(
                    "notification",
                    str(self.notification_id),
                    AlertAcknowledgePayload(),
                    db,
                    manager,
                )
            self.assertEqual(raised.exception.status_code, 404)
            self.assertEqual(get_alert_audit(AUDIT_LIMIT, db, manager), [])

    def test_an_unknown_kind_or_a_non_numeric_id_is_a_404(self):
        cases = (
            ("security", str(self.sensor_alert_id)),
            ("bogus", str(self.sensor_alert_id)),
            ("sensor", "not-a-number"),
            ("sensor", "999999"),
        )
        with Session(self.engine) as db:
            for kind, alert_id in cases:
                with self.assertRaises(HTTPException) as raised:
                    acknowledge_alert(
                        kind,
                        alert_id,
                        AlertAcknowledgePayload(),
                        db,
                        self.admin_user(),
                    )
                self.assertEqual(
                    raised.exception.status_code,
                    404,
                    f"{kind}/{alert_id} should not be actionable",
                )
            self.assertEqual(get_alert_audit(AUDIT_LIMIT, db, self.admin_user()), [])

    def test_a_manager_from_another_farm_gets_the_same_404_as_a_missing_alert(self):
        stranger = SimpleNamespace(
            id=self.stranger_manager_id,
            role="manager",
            farm_id=self.farm_id,
        )
        with Session(self.engine) as db:
            with self.assertRaises(HTTPException) as raised:
                snooze_alert(
                    "sensor",
                    str(self.sensor_alert_id),
                    AlertSnoozePayload(reason="Should never land."),
                    db,
                    stranger,
                )
            self.assertEqual(raised.exception.status_code, 404)
            self.assertEqual(get_alert_audit(AUDIT_LIMIT, db, stranger), [])

    def test_the_assigned_manager_can_act_and_appears_in_the_audit(self):
        manager = SimpleNamespace(
            id=self.manager_id,
            role="manager",
            farm_id=self.farm_id,
        )
        with Session(self.engine) as db:
            acknowledge_alert(
                "sensor",
                str(self.sensor_alert_id),
                AlertAcknowledgePayload(reason="On it."),
                db,
                manager,
            )
            audit = get_alert_audit(AUDIT_LIMIT, db, manager)

        self.assertEqual(len(audit), 1)
        self.assertEqual(audit[0]["performed_by"], "Lifecycle Manager")
        self.assertEqual(audit[0]["pond_name"], "Alert lifecycle pond")
        self.assertEqual(audit[0]["pond_id_code"], "POND-ALERT-1")

    def test_the_audit_is_scoped_to_ponds_the_caller_may_see(self):
        other_admin = SimpleNamespace(
            id=self.other_admin_id,
            role="admin",
            farm_id=self.other_farm_id,
        )
        with Session(self.engine) as db:
            record_action(
                db,
                pond_id=self.pond_id,
                alert_kind="sensor",
                alert_id=str(self.sensor_alert_id),
                action="acknowledge",
                reason="Only this farm may see it.",
                performed_by_id=self.admin_id,
            )
            own = get_alert_audit(AUDIT_LIMIT, db, self.admin_user())
            # A real admin of a different farm sees nothing: rows are dropped
            # rather than rejected, so one farm's trail never leaks.
            foreign = get_alert_audit(AUDIT_LIMIT, db, other_admin)

        self.assertEqual(len(own), 1)
        self.assertEqual(foreign, [])

    def test_the_audit_respects_its_limit(self):
        with Session(self.engine) as db:
            for index in range(3):
                record_action(
                    db,
                    pond_id=self.pond_id,
                    alert_kind="sensor",
                    alert_id=str(self.sensor_alert_id),
                    action="acknowledge",
                    reason=f"pass {index}",
                    performed_by_id=self.admin_id,
                )
            self.assertEqual(len(get_alert_audit(2, db, self.admin_user())), 2)

    def test_lifecycle_routes_are_registered_with_the_paths_the_dashboard_calls(self):
        registered = {(route.path, tuple(sorted(route.methods))) for route in router.routes}
        for path, method in (
            ("/api/monitoring/alerts/{alert_kind}/{alert_id}/acknowledge", "POST"),
            ("/api/monitoring/alerts/{alert_kind}/{alert_id}/snooze", "POST"),
            ("/api/monitoring/alerts/audit", "GET"),
            ("/api/monitoring/alerts/channels", "GET"),
            ("/api/monitoring/alerts/test-dispatch", "POST"),
        ):
            self.assertIn((path, (method,)), registered, f"{method} {path} is missing")

    def test_the_routing_summary_is_admin_only(self):
        # get_alert_channels takes no database handle, so calling it directly
        # bypasses FastAPI's dependency. The guard is the router wiring, and that
        # is what this asserts.
        channels = [
            route for route in router.routes
            if route.path == "/api/monitoring/alerts/channels"
        ]
        self.assertEqual(len(channels), 1)
        guards = [
            dependency.call for dependency in channels[0].dependant.dependencies
        ]
        self.assertIn(require_admin, guards)


if __name__ == "__main__":
    unittest.main()
