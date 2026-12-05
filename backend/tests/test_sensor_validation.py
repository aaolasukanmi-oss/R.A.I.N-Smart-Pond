import asyncio
import json
import unittest

from fastapi import FastAPI
from pydantic import ValidationError

from app.api.monitoring import HardwarePayload, router


class SensorValidationTests(unittest.TestCase):
    def setUp(self):
        self.app = FastAPI()
        self.app.include_router(router)

    def _post_sensor_payload(self, body):
        body_bytes = json.dumps(body).encode("utf-8")
        messages = []
        request_sent = False

        async def receive():
            nonlocal request_sent
            if not request_sent:
                request_sent = True
                return {
                    "type": "http.request",
                    "body": body_bytes,
                    "more_body": False,
                }
            return {"type": "http.disconnect"}

        async def send(message):
            messages.append(message)

        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/api/monitoring/ingest/sensor",
            "raw_path": b"/api/monitoring/ingest/sensor",
            "query_string": b"",
            "headers": [
                (b"host", b"testserver"),
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body_bytes)).encode("ascii")),
            ],
            "client": ("127.0.0.1", 12345),
            "server": ("testserver", 80),
        }
        asyncio.run(self.app(scope, receive, send))
        return next(
            message["status"]
            for message in messages
            if message["type"] == "http.response.start"
        )

    def test_inclusive_measurement_boundaries_are_accepted(self):
        boundaries = {
            "temperature": (-5, 60),
            "ph": (0, 14),
            "conductivity": (0, 20000),
            "turbidity": (0, 5.1),
            "tds_ppm": (0, 2000),
        }
        for field, values in boundaries.items():
            for value in values:
                with self.subTest(field=field, value=value):
                    payload = HardwarePayload(
                        system_id_code="RAIN-TEST",
                        **{field: value},
                    )
                    self.assertEqual(getattr(payload, field), value)

    def test_out_of_range_numbers_reach_authenticated_ingest_validation(self):
        invalid_values = {
            "temperature": (-5.01, 60.01),
            "ph": (-0.01, 14.01),
            "conductivity": (-0.01, 20000.01),
            "turbidity": (-0.01, 5.11),
            "tds_ppm": (-0.01, 2000.01),
        }
        for field, values in invalid_values.items():
            for value in values:
                with self.subTest(field=field, value=value):
                    payload = HardwarePayload(
                        system_id_code="RAIN-TEST",
                        **{field: value},
                    )
                    self.assertEqual(getattr(payload, field), value)

    def test_non_numeric_measurements_are_rejected(self):
        for field in ("temperature", "ph", "conductivity", "turbidity", "tds_ppm"):
            for value in ("not-a-number", "25", True, float("nan"), float("inf")):
                with self.subTest(field=field, value=value):
                    with self.assertRaises(ValidationError):
                        HardwarePayload(
                            system_id_code="RAIN-TEST",
                            **{field: value},
                        )

    def test_http_endpoint_returns_422_for_invalid_measurements(self):
        invalid_values = {
            "tds_ppm": "not-a-number",
            "conductivity": "not-a-number",
        }
        for field, value in invalid_values.items():
            with self.subTest(field=field, value=value):
                status_code = self._post_sensor_payload({
                    "system_id_code": "RAIN-TEST",
                    field: value,
                })
                self.assertEqual(status_code, 422)


if __name__ == "__main__":
    unittest.main()
