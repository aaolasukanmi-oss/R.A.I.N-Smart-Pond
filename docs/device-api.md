# Device readings API

## Endpoint

Send sensor readings with:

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

## Provisioning and pairing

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

For provisioned devices, the server hashes the supplied `X-Device-Key` and
compares it with the stored hash. Missing or incorrect keys, and revoked
devices, receive `401 Unauthorized`.

## JSON fields

`system_id_code` is a required string. All sensor values are optional numbers;
omitted or `null` values are not recorded. `is_demo` is an optional boolean
that defaults to `false`.

| Field | Unit | Meaning |
| --- | --- | --- |
| `system_id_code` | — | Device ID issued during provisioning |
| `temperature` | °C | Water temperature |
| `ph` | pH | Water pH |
| `conductivity` | µS/cm | Electrical conductivity |
| `turbidity` | sensor index | Turbidity sensor output; not calibrated NTU |
| `tds_ppm` | ppm | Total dissolved solids |
| `is_demo` | boolean | Marks readings as demo data |

The request model requires `system_id_code` and validates supplied sensor
values as numbers and `is_demo` as a boolean. Invalid or missing required body
fields are rejected with `422`. The API does not enforce physical ranges,
require at least one sensor value, or reject unknown JSON fields. It does not
enforce a device-ID format; the dashboard's device-ID entry validation is
stricter.

For a provisioned device, a missing or incorrect `X-Device-Key`, or a revoked
device, returns `401`. An ID not found as either a provisioned device or a
legacy monitoring-system ID returns `404`. The endpoint returns `200` for a
successfully recorded packet, including a packet with no sensor values.

## Example request

```http
POST /api/monitoring/ingest/sensor HTTP/1.1
Content-Type: application/json
X-Device-Key: <DEVICE_KEY_FROM_PROVISIONING>

{
  "system_id_code": "RAIN-A1B2C3",
  "temperature": 28.5,
  "ph": 7.2,
  "conductivity": 420,
  "turbidity": 18,
  "tds_ppm": 260,
  "is_demo": false
}
```

## Example response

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
  "pond_status": "DATA UNAVAILABLE"
}
```

`pond_status` is `null` while a provisioned device is not paired to a pond.
Once paired, the response contains the pond's current status.

## Legacy monitoring-system IDs

There is a compatibility fallback for IDs registered through
`POST /api/ponds/systems`. If no provisioned `Device` record matches
`system_id_code`, the endpoint looks up a legacy monitoring-system ID and
records readings for its linked pond. **That fallback currently does not
validate `X-Device-Key` or the legacy system API key.** Use provisioned device
credentials for authenticated device ingestion.
