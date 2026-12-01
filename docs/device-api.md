# Device readings API

## Endpoint

Send sensor readings with:

- **Method:** `POST`
- **Path:** `/api/monitoring/ingest/sensor`
- **Content-Type:** `application/json`
- **Device authentication header:** `X-Device-Key: <device_key>`

The JSON `system_id_code` must match the provisioned device's Device ID. The
server trims whitespace and compares the ID case-insensitively.

## Provisioning and pairing

An administrator provisions devices with `POST /api/devices/` using a dashboard
Bearer token and a JSON body such as `{"count": 1}`. The response includes a
`device_id`, `device_key`, and `pairing_code`. Save these credentials securely:
the server stores a hash of the device key, and the original key is only
returned during provisioning.

Pair the device to a pond through `POST /api/devices/pair` using a dashboard
Bearer token and `{"device_id": "...", "pairing_code": "...", "pond_id": 1}`.
Pairing associates incoming readings with the pond; the readings endpoint
accepts provisioned devices before pairing as well.

For provisioned devices, the server hashes the supplied `X-Device-Key` and
compares it with the stored hash. Missing or incorrect keys, and revoked
devices, receive `401 Unauthorized`.

## JSON fields

`system_id_code` is required. All sensor values are optional numbers; omitted
or `null` values are not recorded. `is_demo` is optional and defaults to
`false`.

| Field | Unit | Meaning |
| --- | --- | --- |
| `system_id_code` | — | Device ID issued during provisioning |
| `temperature` | °C | Water temperature |
| `ph` | pH | Water pH |
| `conductivity` | µS/cm | Electrical conductivity |
| `turbidity` | sensor index | Turbidity sensor output; not calibrated NTU |
| `tds_ppm` | ppm | Total dissolved solids |
| `is_demo` | boolean | Marks readings as demo data |

The API currently checks that `system_id_code` is present and that sensor
values can be parsed as numbers. It does not enforce physical ranges, require
at least one sensor value, or reject unknown JSON fields. The dashboard's
device-ID entry validation is stricter than the API's ID validation.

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

`pond_status` is `null` until a provisioned device is paired to a pond. Once
paired, the response contains the pond's current status.

## Legacy monitoring-system IDs

There is a compatibility fallback for IDs registered through
`POST /api/ponds/systems`. If no provisioned `Device` record matches
`system_id_code`, the endpoint looks up a legacy monitoring-system ID and
records readings for its linked pond. **That fallback currently does not
validate `X-Device-Key` or the legacy system API key.** Use provisioned device
credentials for authenticated device ingestion.
