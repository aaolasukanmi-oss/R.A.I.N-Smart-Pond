# Device API

This document describes the HTTP interface for ESP8266/NodeMCU and ESP32 sensor
devices.

## Sensor ingestion endpoint

| Item | Value |
| --- | --- |
| Method | `POST` |
| Path | `/api/monitoring/ingest/sensor` |
| Content type | `application/json` |

Required header for provisioned devices:
- **Method:** `POST`
- **Path:** `/api/monitoring/ingest/sensor`

| Header | Required | Purpose |
| --- | --- | --- |
| `Content-Type: application/json` | Yes | Indicates a JSON request body |
| `X-Device-Key: <device_key>` | Yes for provisioned devices | Authenticates the provisioned device |

The readings endpoint does not use a dashboard `Authorization` header. The
dashboard bearer token is used for device provisioning and pairing instead.

The JSON `system_id_code` must match the provisioned device's Device ID. The
server trims whitespace and compares the ID case-insensitively. The ID is in
the JSON body, not a separate header.

```http
X-Device-Key: <device-key>
```

There is no authorization header on the sensor-ingestion request. Device
authentication uses the JSON `system_id_code` plus the `X-Device-Key` header:

1. `system_id_code` is trimmed and uppercased, then matched to a provisioned
   `Device.device_id`.
2. The supplied key is SHA-256 hashed and compared with the stored device-key
   hash using a constant-time comparison. Only the hash is stored.
3. A revoked device or an invalid/missing key is rejected.

## Device connection status

`GET /api/devices/` and `GET /api/devices/status/{device_id}` require a dashboard
Bearer token. A device result contains:

- `status`: `Online`, `Offline`, or `Never connected`, based on `last_seen_at`.
- `pairing_status`: `unpaired`, `paired`, or `revoked`.
- `last_seen_at`: UTC time of the most recent valid, authenticated request.
- `last_reading_at`: most recent stored sensor reading; for a paired device,
  readings from before its current pairing are excluded.

The status lookup endpoint returns `404` with `Device ID not found` if the ID
does not identify a provisioned device. Every valid authenticated request from
a provisioned device updates `last_seen_at`, including requests from a device
that has not yet been paired.
An administrator provisions devices with `POST /api/devices/` using a dashboard
Bearer token (`Authorization: Bearer <dashboard_token>`) and a JSON body such
as `{"count": 1}`. `count` must be between 1 and 10; it defaults to 1. The
response includes each device's `device_id`, `device_key`, and `pairing_code`.
Save these credentials securely: the server stores a hash of the device key,
and the original key is only returned during provisioning.

Pair the device to a pond through `POST /api/devices/pair` using a dashboard
Bearer token and a JSON body such as
`{"device_id": "...", "pairing_code": "...", "pond_id": 1}`. The user must be
allowed to manage the pond. Pairing associates incoming readings with the pond;
the readings endpoint accepts a provisioned device before pairing as well.

After pairing, `last_reading_at` remains `null` until the device sends its first
reading for that pairing. The dashboard labels this state
`Paired, waiting for first reading`.

A pond with a paired device and no reading in the last five minutes has
`health_status: "Unavailable"` from the server, regardless of earlier safe
measurements. The pond detail endpoint includes `last_device_reading_at` so the
dashboard can show when data was last received. Device and pond statuses
refresh automatically while the dashboard is open.

## JSON fields and units
`system_id_code` is a required string. All sensor values are optional numbers;
omitted or `null` values are not recorded. `is_demo` is an optional boolean
that defaults to `false`.

The request body is a JSON object:

| Field | Required | JSON type | Unit | Recorded parameter name |
| --- | --- | --- | --- | --- |
| `system_id_code` | Yes | string | none | Identifies the provisioned Device ID |
| `temperature` | No | number | °C | `Temperature` |
| `ph` | No | number | pH | `pH` |
| `conductivity` | No | number | µS/cm | `Conductivity` |
| `turbidity` | No | number | sensor index | `Turbidity` |
| `tds_ppm` | No | number | ppm | `TDS (ppm)` |
| `is_demo` | No | boolean | none | Default is `false` |

The server validates these inclusive ranges:

| Field | Minimum | Maximum |
| --- | ---: | ---: |
| `temperature` | -5 | 60 |
| `ph` | 0 | 14 |
| `conductivity` | 0 | 20000 |
| `turbidity` | 0 | 5.1 |
| `tds_ppm` | 0 | 2000 |

All supplied sensor readings must be finite JSON numbers; numeric strings,
booleans, NaN, and infinity are rejected. Every supplied value must also be
within its listed physical range. Sensor fields may be omitted or `null`, and
the endpoint does not require at least one reading.

## Sensor anomaly alerts

For paired devices, the server creates pond alerts for a stuck sensor (30
consecutive identical readings), a sudden change above its configured delta,
missing readings (5 minutes after pairing or the last real reading), and
out-of-range values. These alerts appear in the existing Alerts & Notifications
list with severity and detection time. Only authenticated, paired-device
out-of-range requests create an alert; those requests still receive `422` and
are not stored as readings. Demo readings do not trigger anomaly alerts.

Each alert stays open until readings recover: a stuck value changes, a jump is
followed by a normal change, a valid reading resumes, or a sensor returns to
range. While an alert is open, repeated detections do not create another copy.
Missing-data checks run every 30 seconds in the backend.

Defaults are centralized in `backend/app/core/sensor_alert_config.py` and can
be adjusted there:

| Parameter | Physical range | Sudden-jump limit |
| --- | ---: | ---: |
| Temperature | -5 to 60 °C | 5 °C |
| pH | 0 to 14 | 2 |
| Conductivity | 0 to 20000 µS/cm | 1000 µS/cm |
| Turbidity | 0 to 5.1 | 1.0 |
| TDS (ppm) | 0 to 2000 ppm | 500 ppm |

Stuck detection uses 30 readings and missing-data detection uses 5 minutes.

## Pond explanation endpoint

Signed-in users who can access a pond can request a rule-based explanation with
`GET /api/ponds/{id}/explain` and the usual dashboard bearer token. The response
contains only `summary`, `issues`, and `suggestions`. It uses current readings,
the pond's configured species limits, and the existing rule-based status; it
does not call an external AI service. Values and ranges in the explanation come
from those readings and limits.

## Authentication and validation responses

- `401 Unauthorized` for a revoked Device or for a missing/incorrect
  `X-Device-Key`.
- `404 Not Found` with the generic message `Device not found.` if
  `system_id_code` does not identify a provisioned Device.
- `429 Too Many Requests` when the same device ID or client IP exceeds 30 sensor
  requests in a rolling minute.
- `422 Unprocessable Entity` for missing `system_id_code`, a non-numeric
  reading, or a listed measurement outside its range.

Do not use a dashboard password or bearer token as `X-Device-Key`.
The request model requires `system_id_code` and validates `is_demo` as a
boolean. Invalid or missing required body fields are rejected with `422`.
Unknown JSON fields are ignored. The API does not enforce a device-ID format;
the dashboard's device-ID entry validation is stricter.

`POST /api/auth/login` returns `429 Too Many Requests` after five failed
attempts in 15 minutes for either the client IP or normalized username. Sensor
ingestion is limited to 30 requests per rolling minute for either the device ID
or client IP. Those request-count limits are held in process memory and reset on
restart; separate application processes keep separate counters.

Unknown device IDs and invalid or revoked device keys are recorded in the
database as security events. Five or more such events associated with the same
IP address or device ID in 10 minutes create a high-severity alert in the
administrator's Alerts & Notifications list and temporarily block the source IP
from sensor ingestion for 15 minutes. Active IP blocks and event history are
database-backed. Administrators can review recent events in the Device Security
Events dashboard section; the corresponding endpoint is
`GET /api/monitoring/security-events`.

For a provisioned device, a missing or incorrect `X-Device-Key`, or a revoked
device returns `401` with a generic credentials message unless the request
reaches the suspicious-activity threshold, in which case it returns `429`.
Unknown IDs, including IDs registered only as legacy monitoring systems,
normally return `404 Device not found.`; requests from a temporarily blocked IP
return `429`. The endpoint returns `200` for a successfully recorded packet,
including a packet with no sensor values.

## Example request

Use placeholders in code and documentation; never embed a real provisioned key:

```http
POST /api/monitoring/ingest/sensor HTTP/1.1
Content-Type: application/json
X-Device-Key: <DEVICE_KEY>

{
  "system_id_code": "RAIN-EXAMPLE",
  "temperature": 28.5,
  "ph": 7.2,
  "conductivity": 420.0,
  "turbidity": 1.8,
  "tds_ppm": 260.0,
  "is_demo": false
}
```

## Example response

For an unpaired provisioned device:

```json
{
  "message": "Sensor readings recorded",
  "recorded_parameters": [
    "Temperature",
    "pH",
    "Conductivity",
    "Turbidity",
    "TDS (ppm)"
  ],
  "pond_status": null
}
```

After the device is paired to a pond, `pond_status` is the pond's current
health status, such as `SAFE`, `ALERT`, `ENDANGERED`, or `DATA UNAVAILABLE`.
Only non-null sensor fields appear in `recorded_parameters`.

## Provisioning

Provisioning is an administrator operation. Obtain a dashboard bearer token
through `POST /api/auth/login`, then call:

```http
POST /api/devices/ HTTP/1.1
Authorization: Bearer <DASHBOARD_BEARER_TOKEN>
Content-Type: application/json

{"count": 1}
```

The count must be from 1 through 10. The response contains one credential set
per created device:

```json
{
  "devices": [
    {
      "device_id": "<DEVICE_ID>",
      "device_key": "<DEVICE_KEY>",
      "pairing_code": "<PAIRING_CODE>"
    }
  ]
}
```

Provisioned device IDs use the `RAIN-` prefix. Only the SHA-256 hash of the
device key is stored by the server; the original device key is returned only
in the provisioning response and must be stored securely on the device. Never
commit or print real device keys, pairing codes, passwords, bearer tokens, or
environment values.

## Pairing

Pairing requires a dashboard bearer token and a permitted admin, manager, or
farmer context for the target pond:

```http
POST /api/devices/pair HTTP/1.1
Authorization: Bearer <DASHBOARD_BEARER_TOKEN>
Content-Type: application/json

{
  "device_id": "<DEVICE_ID>",
  "pairing_code": "<PAIRING_CODE>",
  "pond_id": 1
}
```

Validation and behavior:

- `device_id` must contain 1 to 32 characters and is uppercased by the server.
- `pairing_code` must contain 1 to 32 characters. Letter case is ignored and
  separators are removed for matching.
- `pond_id` identifies an existing pond the dashboard user is allowed to
  manage.
- Successful pairing sets the device status to `paired`, associates it with the
  pond and farm, and removes the pairing-code hash.
- The pairing code is one-time: pairing success consumes it.
- Incorrect or invalid pairing attempts are recorded. Five incorrect attempts
  by one dashboard user within 15 minutes return `429 Too Many Requests`; the
  limit resets after that window.
- An already-paired device returns `409 Conflict`; a revoked device returns
  `400 Bad Request`.

An administrator can issue a new pairing code for an unpaired, previously
issued device:

```http
POST /api/devices/<DEVICE_ID>/pairing-code HTTP/1.1
Authorization: Bearer <DASHBOARD_BEARER_TOKEN>
```

The response contains `device_id` and the newly generated `pairing_code`.
Issuing a code replaces the previous code.

To remove a paired device from a pond, an authorized dashboard user calls:

```http
DELETE /api/devices/<DEVICE_ID> HTTP/1.1
Authorization: Bearer <DASHBOARD_BEARER_TOKEN>
```

Unpairing clears the pond and farm assignment. Because its pairing-code hash
is cleared, an administrator must issue a new pairing code before pairing the
device again.

## Migrating legacy devices

The sensor endpoint now accepts only IDs present in the `devices` table. Legacy
`MonitoringSystem` IDs and their API keys are not accepted for sensor ingestion.
To migrate a NodeMCU:

1. As an administrator, create a provisioned Device with `POST /api/devices/`
   and `{"count": 1}`. Save the returned `device_id`, `device_key`, and
   `pairing_code`; the raw device key is returned only during provisioning and
   the database stores its SHA-256 hash in `devices.device_key_hash`.
2. Update the NodeMCU firmware to use the returned `device_id` as
   `system_id_code` and send the returned key in the `X-Device-Key` header on
   every `POST /api/monitoring/ingest/sensor` request.
3. Pair the new Device to its pond using the returned pairing code and
   `POST /api/devices/pair` (or the dashboard's pairing flow).
4. Stop sending the legacy `MonitoringSystem` ID and retire its old API key.

Existing provisioned Device keys are already stored as hashes; no database
conversion is needed for those rows. If a device key has been lost, provision
a replacement Device and update the firmware rather than attempting to recover
the stored hash. Legacy sensor history remains associated with its old
monitoring-system records.
