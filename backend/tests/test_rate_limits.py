import unittest
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException

from app.api.auth import login
from app.api.monitoring import HardwarePayload, ingest_sensor_data
from app.core.rate_limit import InMemoryRateLimiter


class MissingUserQuery:
    def filter(self, *args):
        return self

    def first(self):
        return None


class MissingDeviceQuery:
    def filter(self, *args):
        return self

    def first(self):
        return None


class MissingUserDatabase:
    def query(self, model):
        return MissingUserQuery()


class MissingDeviceDatabase:
    def query(self, model):
        return MissingDeviceQuery()


class RateLimitTests(unittest.TestCase):
    def test_limit_expires_after_its_window(self):
        with patch(
            "app.core.rate_limit.monotonic",
            side_effect=[1000, 1000, 1001, 1060],
        ):
            limiter = InMemoryRateLimiter()
            limiter.check(("client",), 1, 60, "too many")
            with self.assertRaises(HTTPException):
                limiter.check(("client",), 1, 60, "too many")
            limiter.check(("client",), 1, 60, "too many")

    def _login_status(self, username, ip):
        request = SimpleNamespace(client=SimpleNamespace(host=ip))
        form_data = SimpleNamespace(username=username, password="invalid")
        try:
            login(request, form_data, MissingUserDatabase())
        except HTTPException as error:
            return error.status_code
        self.fail("Login unexpectedly succeeded")

    def _ingest_status(self, device_id, ip):
        request = SimpleNamespace(client=SimpleNamespace(host=ip))
        try:
            ingest_sensor_data(
                HardwarePayload(system_id_code=device_id),
                request,
                MissingDeviceDatabase(),
            )
        except HTTPException as error:
            return error.status_code
        self.fail("Unknown device unexpectedly succeeded")

    def test_login_limits_failed_attempts_per_ip(self):
        with patch("app.api.auth.rate_limiter", InMemoryRateLimiter()):
            for attempt in range(5):
                self.assertEqual(self._login_status(f"user-{attempt}", "192.0.2.1"), 401)
            self.assertEqual(self._login_status("another-user", "192.0.2.1"), 429)

    def test_login_limits_failed_attempts_per_username(self):
        with patch("app.api.auth.rate_limiter", InMemoryRateLimiter()):
            for attempt in range(5):
                self.assertEqual(
                    self._login_status("same-user", f"192.0.2.{attempt + 1}"),
                    401,
                )
            self.assertEqual(self._login_status("same-user", "192.0.2.10"), 429)

    def test_ingest_limits_requests_per_device(self):
        with (
            patch("app.api.monitoring.rate_limiter", InMemoryRateLimiter()),
            patch("app.api.monitoring.is_ingest_ip_blocked", return_value=False),
            patch("app.api.monitoring.record_suspicious_attempt", return_value=False),
        ):
            for attempt in range(30):
                self.assertEqual(
                    self._ingest_status("RAIN-DEVICE-1", f"192.0.2.{attempt + 1}"),
                    404,
                )
            self.assertEqual(self._ingest_status("RAIN-DEVICE-1", "198.51.100.1"), 429)

    def test_ingest_limits_requests_per_ip(self):
        with (
            patch("app.api.monitoring.rate_limiter", InMemoryRateLimiter()),
            patch("app.api.monitoring.is_ingest_ip_blocked", return_value=False),
            patch("app.api.monitoring.record_suspicious_attempt", return_value=False),
        ):
            for attempt in range(30):
                self.assertEqual(
                    self._ingest_status(f"RAIN-DEVICE-{attempt}", "192.0.2.1"),
                    404,
                )
            self.assertEqual(self._ingest_status("RAIN-DEVICE-31", "192.0.2.1"), 429)


if __name__ == "__main__":
    unittest.main()
