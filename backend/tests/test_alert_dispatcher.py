"""Behaviour of the outbound alert dispatcher.

Run with:  cd backend && python -m unittest tests.test_alert_dispatcher -v

These tests never touch the network: ``_http_client`` is replaced with a fake
that records the requests it was asked to make. That is the point of the seam,
so the webhook signature and the cooldown can be asserted without a receiver.
"""

import hashlib
import hmac
import json
import os
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.monitoring import AlertDispatchTestPayload, dispatch_test_alert
from app.core.config import NotificationSettings, get_notification_settings
from app.core.database import Base
from app.models.pond import Farm, Pond
from app.models.user import User
from app.services import alert_dispatcher, assessment_engine
from app.services.assessment_engine import evaluate_pond_health
from app.services.alert_dispatcher import (
    OUTCOME_FAILED,
    OUTCOME_SENT,
    OUTCOME_SKIPPED_SEVERITY,
    OUTCOME_SKIPPED_UNCONFIGURED,
    OUTCOME_SUPPRESSED,
    dispatch_alert,
    reset_dispatch_cooldowns,
)


class FakeResponse:
    def __init__(self, status_code=200):
        self.status_code = status_code


class FakeClient:
    def __init__(self, status_code=200):
        self.status_code = status_code
        self.calls = []

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False

    def post(self, url, **kwargs):
        self.calls.append(SimpleNamespace(url=url, **kwargs))
        return FakeResponse(self.status_code)


WEBHOOK_SETTINGS = NotificationSettings(
    webhook_url="https://hooks.example.com/rain",
    webhook_signing_secret="test-signing-secret",
    alert_cooldown_minutes=30,
)

TERMII_SETTINGS = NotificationSettings(
    termii_api_key="test-termii-key",
    termii_sender_id="RAIN",
    sms_recipients=("+2348000000001",),
    alert_cooldown_minutes=30,
)


class AlertDispatcherTests(unittest.TestCase):
    def setUp(self):
        reset_dispatch_cooldowns()
        self.now = datetime(2026, 1, 1, 12, 0, tzinfo=timezone.utc)

    def tearDown(self):
        reset_dispatch_cooldowns()

    def dispatch(self, client, **overrides):
        arguments = {
            "pond_id": 7,
            "alert_type": "pond_health_alert",
            "severity": "ALERT",
            "message": "Dissolved oxygen fell below the safe floor.",
            "metadata": {"parameter": "Dissolved oxygen", "value": 3.1},
            "settings": WEBHOOK_SETTINGS,
            "now": self.now,
        }
        arguments.update(overrides)
        with patch.object(alert_dispatcher, "_http_client", lambda _settings: client):
            return dispatch_alert(**arguments)

    # --- severity gate ------------------------------------------------------

    def test_safe_and_warning_severities_never_leave_the_building(self):
        for severity in ("SAFE", "WARNING", "INFO", "", "DATA UNAVAILABLE"):
            with self.subTest(severity=severity):
                client = FakeClient()
                result = self.dispatch(client, severity=severity)
                self.assertEqual(result.outcome, OUTCOME_SKIPPED_SEVERITY)
                self.assertEqual(client.calls, [])

    def test_endangered_is_dispatched(self):
        client = FakeClient()
        result = self.dispatch(client, severity="ENDANGERED")
        self.assertEqual(result.outcome, OUTCOME_SENT)
        self.assertEqual(len(client.calls), 1)

    # --- configuration gate -------------------------------------------------

    def test_unconfigured_channels_skip_without_sending(self):
        client = FakeClient()
        result = self.dispatch(client, settings=NotificationSettings())
        self.assertEqual(result.outcome, OUTCOME_SKIPPED_UNCONFIGURED)
        self.assertEqual(client.calls, [])

    def test_webhook_without_signing_secret_stays_unconfigured(self):
        settings = NotificationSettings(webhook_url="https://hooks.example.com/rain")
        client = FakeClient()
        result = self.dispatch(client, settings=settings)
        self.assertEqual(result.outcome, OUTCOME_SKIPPED_UNCONFIGURED)
        self.assertIn("WEBHOOK_SIGNING_SECRET", result.reason)
        self.assertEqual(client.calls, [])

    def test_env_defaults_keep_every_channel_off(self):
        with patch.dict(os.environ, {}, clear=True):
            settings = get_notification_settings()
        self.assertEqual(settings.alert_cooldown_minutes, 30)
        self.assertEqual(settings.webhook_url, "")
        self.assertEqual(settings.termii_api_key, "")
        self.assertFalse(settings.any_channel_ready)

    # --- webhook ------------------------------------------------------------

    def test_webhook_payload_is_signed_with_hmac_sha256(self):
        client = FakeClient()
        result = self.dispatch(client)
        self.assertEqual(result.outcome, OUTCOME_SENT)
        self.assertEqual(result.channels_sent, ("webhook",))

        call = client.calls[0]
        self.assertEqual(call.url, WEBHOOK_SETTINGS.webhook_url)
        expected = hmac.new(
            WEBHOOK_SETTINGS.webhook_signing_secret.encode("utf-8"),
            call.content,
            hashlib.sha256,
        ).hexdigest()
        self.assertEqual(call.headers["X-Signature"], expected)

        payload = json.loads(call.content)
        self.assertEqual(payload["pond_id"], "7")
        self.assertEqual(payload["severity"], "ALERT")
        self.assertEqual(payload["metadata"]["parameter"], "Dissolved oxygen")

    def test_http_error_is_reported_as_failed(self):
        result = self.dispatch(FakeClient(status_code=500))
        self.assertEqual(result.outcome, OUTCOME_FAILED)
        self.assertIn("HTTP 500", result.reason)

    # --- cooldown -----------------------------------------------------------

    def test_repeat_alert_inside_the_window_is_suppressed(self):
        first = self.dispatch(FakeClient())
        self.assertEqual(first.outcome, OUTCOME_SENT)

        client = FakeClient()
        second = self.dispatch(client, now=self.now + timedelta(minutes=5))
        self.assertEqual(second.outcome, OUTCOME_SUPPRESSED)
        self.assertEqual(client.calls, [])

    def test_cooldown_is_per_pond_and_alert_type(self):
        self.assertEqual(self.dispatch(FakeClient()).outcome, OUTCOME_SENT)
        self.assertEqual(
            self.dispatch(FakeClient(), pond_id=8).outcome, OUTCOME_SENT
        )
        self.assertEqual(
            self.dispatch(FakeClient(), alert_type="pond_health_endangered").outcome,
            OUTCOME_SENT,
        )

    def test_alert_after_the_window_is_sent_again(self):
        self.assertEqual(self.dispatch(FakeClient()).outcome, OUTCOME_SENT)
        later = self.now + timedelta(minutes=31)
        self.assertEqual(
            self.dispatch(FakeClient(), now=later).outcome, OUTCOME_SENT
        )

    def test_failed_send_does_not_arm_the_cooldown(self):
        self.assertEqual(
            self.dispatch(FakeClient(status_code=500)).outcome, OUTCOME_FAILED
        )
        self.assertEqual(self.dispatch(FakeClient()).outcome, OUTCOME_SENT)

    # --- sms / whatsapp -----------------------------------------------------

    def test_sms_provider_is_called_only_when_configured(self):
        client = FakeClient()
        result = self.dispatch(client, settings=TERMII_SETTINGS)
        self.assertEqual(result.outcome, OUTCOME_SENT)
        self.assertEqual(result.channels_sent, ("sms",))

        call = client.calls[0]
        self.assertEqual(call.url, "https://api.ng.termii.com/api/sms/send")
        self.assertEqual(call.json["to"], "+2348000000001")
        self.assertEqual(call.json["from"], "RAIN")
        self.assertEqual(call.json["channel"], "generic")
        self.assertIn("Dissolved oxygen", call.json["sms"])

    def test_whatsapp_channel_stays_off_without_recipients(self):
        self.assertFalse(TERMII_SETTINGS.whatsapp_ready)
        client = FakeClient()
        self.dispatch(client, settings=TERMII_SETTINGS)
        self.assertEqual(len(client.calls), 1)

    # --- debug trigger ------------------------------------------------------

    def test_debug_endpoint_returns_the_outcome(self):
        with patch.dict(os.environ, {}, clear=True):
            result = dispatch_test_alert(
                AlertDispatchTestPayload(pond_id=3, severity="ENDANGERED"),
                current_admin=SimpleNamespace(role="admin"),
            )
        self.assertEqual(result["outcome"], OUTCOME_SKIPPED_UNCONFIGURED)
        self.assertEqual(result["pond_id"], "3")
        self.assertEqual(result["severity"], "ENDANGERED")
        self.assertEqual(result["channels_sent"], [])


if __name__ == "__main__":
    unittest.main()


class AssessmentWiringTests(unittest.TestCase):
    """The hook that turns a pond status transition into an outbound alert."""

    def setUp(self):
        reset_dispatch_cooldowns()
        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        self.db = Session(self.engine)
        admin = User(
            username="dispatch_admin",
            hashed_password="not-used-here",
            role="admin",
        )
        self.db.add(admin)
        self.db.flush()
        farm = Farm(name="Dispatch Farm", admin_id=admin.id)
        self.db.add(farm)
        self.db.flush()
        self.pond = Pond(
            pond_id_code="POND-DISPATCH",
            name="Dispatch Pond",
            farm_id=farm.id,
            fish_species="Catfish (Clarias)",
            health_status="SAFE",
        )
        self.db.add(self.pond)
        self.db.commit()

    def tearDown(self):
        self.db.close()
        # The engine is an in-memory SQLite database, so it dies with the
        # session; dropping tables here only provokes a FK-cycle warning.
        reset_dispatch_cooldowns()

    def test_health_transition_reaches_the_dispatcher(self):
        finding = {
            "parameter_name": "Dissolved oxygen",
            "status": "Danger",
            "value": 3.1,
            "unit": "mg/L",
            "range_used": "5-8.5 mg/L",
            "reason": "Oxygen fell below the safe floor.",
            "suggested_action": "Start the aerator.",
            "reading_source": "Device sensor",
            "timestamp": datetime.now(timezone.utc),
        }
        with patch.object(
            assessment_engine,
            "pond_parameter_assessments",
            return_value=[finding],
        ), patch.object(assessment_engine, "dispatch_alert") as dispatch:
            evaluate_pond_health(self.pond, self.db)

        dispatch.assert_called_once()
        args, kwargs = dispatch.call_args
        self.assertEqual(args[0], self.pond.id)
        self.assertEqual(kwargs["alert_type"], "pond_health_endangered")
        self.assertEqual(kwargs["severity"], "ENDANGERED")
        self.assertEqual(kwargs["metadata"]["parameter"], "Dissolved oxygen")
        self.assertIn("Start the aerator.", kwargs["message"])

    def test_repeated_assessment_without_a_transition_does_not_dispatch(self):
        self.pond.health_status = "ENDANGERED"
        self.db.commit()
        finding = {
            "parameter_name": "Dissolved oxygen",
            "status": "Danger",
            "value": 3.1,
            "unit": "mg/L",
            "range_used": "5-8.5 mg/L",
            "reason": "Oxygen fell below the safe floor.",
            "suggested_action": "Start the aerator.",
            "reading_source": "Device sensor",
            "timestamp": datetime.now(timezone.utc),
        }
        with patch.object(
            assessment_engine,
            "pond_parameter_assessments",
            return_value=[finding],
        ), patch.object(assessment_engine, "dispatch_alert") as dispatch:
            evaluate_pond_health(self.pond, self.db)

        dispatch.assert_not_called()
