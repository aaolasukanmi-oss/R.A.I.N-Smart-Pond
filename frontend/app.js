/* R.A.I.N. Smart Pond — dashboard controller.
 *
 * Every URL in the API map below exists in backend/app/api/*.py. The contract
 * test in backend/tests/test_frontend_contract.py fails if a fetch target, an
 * inline handler or a getElementById() target drifts away from the routers or
 * from index.html, so this file stays the single source of truth.
 */

const API_BASE = window.API_BASE || "";

/* Render cold starts: a sleeping instance answers 502/503/504 (or the TCP
   connection fails) for a few seconds while it boots. Only 503 and network
   errors are retried, so a genuine 500 still fails fast. */
const API_TIMEOUT_MS = 20000;
const API_MAX_ATTEMPTS = 4;
const API_BACKOFF_BASE_MS = 600;
const API_BACKOFF_MAX_MS = 8000;
/* Retry delay is 0 in tests (test harness sets window.RAIN_TESTING = true) so
   backoff never slows the suite down. */
function backoffBaseMs() {
  return window.RAIN_TESTING ? 0 : API_BACKOFF_BASE_MS;
}
const WAKE_STATUSES = new Set([502, 503, 504]);
const WAKE_RETRY_STATUSES = [502, 503, 504];
/* The last known snapshot of a pond is cached per account scope, and never in
   demo mode or for an anonymous visitor. */
const SNAPSHOT_CACHE_KEY = "rain_pond_snapshot_v1";
const SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * @typedef {Object} ApiResponse
 * @property {string} [detail]
 * @property {string} [message]
 * @property {string} [access_token]
 * @property {string} [token]
 * @property {string} [pond_id_code]
 * @property {string} [growth_stage]
 * @property {string} [device_id]
 * @property {any} [data]
 * @property {Record<string, any>} [payload]
 */
/**
 * @typedef {Object} PondSummary
 * @property {string|number} id
 * @property {string} [pond_id_code]
 * @property {string} [name]
 * @property {string} [fish_species]
 * @property {string} [growth_stage]
 * @property {{ readings?: Record<string, number>, minutes?: number }} [demo]
 */
/**
 * @typedef {Object} PondReading
 * @property {string} parameter_name
 * @property {number} value
 * @property {string} [unit]
 * @property {string} [source_type]
 * @property {string} [timestamp]
 */
/**
 * @typedef {Object} GrowthRecord
 * @property {string} [species_id]
 * @property {number} average_weight_g
 * @property {number|null} [estimated_count]
 * @property {number|null} [feeding_rate_kg]
 * @property {string|null} [notes]
 * @property {string} [recorded_at]
 */
/**
 * @typedef {Object} AlertAuditEntry
 * @property {string|number} alert_id
 * @property {string} alert_kind
 * @property {string} action
 * @property {string} [pond_name]
 * @property {string} [reason]
 * @property {number} [duration_minutes]
 * @property {string} [snoozed_until]
 * @property {string} [performed_by]
 * @property {string} [performed_at]
 */
/**
 * @typedef {{
 *   readings?: PondReading[],
 *   records?: GrowthRecord[],
 *   outcomes?: string[],
 *   channels_sent?: string[]
 * }} ExportCollectionResponse
 */
/**
 * @typedef {"GET"|"POST"|"PATCH"|"PUT"|"DELETE"} ApiMethod
 */
/**
 * @typedef {Object} ApiEndpoints
 * @property {string} login
 * @property {string} registerAdmin
 * @property {string} resetPassword
 * @property {string} createStaff
 * @property {string} me
 * @property {string} ponds
 * @property {string} staff
 * @property {string} species
 * @property {(pondId: string | number) => string} explainPond
 * @property {(pondId: string | number) => string} pondLatest
 * @property {(pondId: string | number, parameter: string, range: string) => string} pondHistory
 * @property {string} devices
 * @property {string} pairDevice
 * @property {(deviceId: string | number) => string} device
 * @property {(deviceId: string | number) => string} pairingCode
 * @property {(pondId: string | number) => string} pond
 * @property {(pondId: string | number) => string} pondCalibration
 * @property {string} manualIngest
 * @property {string} growth
 * @property {string} notifications
 * @property {string} securityEvents
 * @property {(pondId: string | number) => string} historicalRecords
 * @property {string} references
 * @property {(growthStage: string) => string} referencesForStage
 * @property {(pondId: string | number, range: string) => string} pondReadings
 * @property {(pondId: string | number) => string} growthRecords
 * @property {(alertKind: string, alertId: string) => string} acknowledgeAlert
 * @property {(alertKind: string, alertId: string) => string} snoozeAlert
 * @property {string} alertAudit
 * @property {string} alertChannels
 * @property {string} testDispatch
 */

/** @type {ApiEndpoints} */
const API = {
  login: "/api/auth/login",
  registerAdmin: "/api/auth/register-admin",
  resetPassword: "/api/auth/reset-password",
  createStaff: "/api/auth/create-staff",
  me: "/api/auth/me",
  ponds: "/api/ponds/",
  staff: "/api/ponds/staff",
  species: "/api/species",
  explainPond: (pondId) => `/api/ponds/${encodeURIComponent(pondId)}/explain`,
  pondLatest: (pondId) => `/api/monitoring/pond/${encodeURIComponent(pondId)}/latest`,
  pondHistory: (pondId, parameter, range) => `/api/monitoring/pond/${encodeURIComponent(pondId)}/history?parameter_name=${encodeURIComponent(parameter)}&timeframe=${encodeURIComponent(range)}`,
  devices: "/api/devices/",
  pairDevice: "/api/devices/pair",
  device: (deviceId) => `/api/devices/${encodeURIComponent(deviceId)}`,
  pairingCode: (deviceId) => `/api/devices/${encodeURIComponent(deviceId)}/pairing-code`,
  pond: (pondId) => `/api/ponds/${encodeURIComponent(pondId)}`,
  pondCalibration: (pondId) => `/api/ponds/${encodeURIComponent(pondId)}/calibration`,
  manualIngest: "/api/monitoring/ingest/manual",
  growth: "/api/monitoring/growth",
  notifications: "/api/monitoring/notifications",
  securityEvents: "/api/monitoring/security-events?limit=100",
  historicalRecords: (pondId) => `/api/monitoring/historical-records/${encodeURIComponent(pondId)}`,
  references: "/api/monitoring/references",
  referencesForStage: (growthStage) => `/api/monitoring/references?growth_stage=${encodeURIComponent(growthStage)}`,
  pondReadings: (pondId, range) => `/api/monitoring/pond/${encodeURIComponent(pondId)}/readings?timeframe=${encodeURIComponent(range)}`,
  growthRecords: (pondId) => `/api/monitoring/growth/${encodeURIComponent(pondId)}`,
  acknowledgeAlert: (alertKind, alertId) => `/api/monitoring/alerts/${encodeURIComponent(alertKind)}/${encodeURIComponent(alertId)}/acknowledge`,
  snoozeAlert: (alertKind, alertId) => `/api/monitoring/alerts/${encodeURIComponent(alertKind)}/${encodeURIComponent(alertId)}/snooze`,
  alertAudit: "/api/monitoring/alerts/audit?limit=500",
  alertChannels: "/api/monitoring/alerts/channels",
  testDispatch: "/api/monitoring/alerts/test-dispatch"
};

/**
 * @param {string} path
 * @param {ApiMethod} [method]
 * @param {Record<string, any>|FormData} [payload]
 * @param {string} [feedbackId]
 * @param {string} [errorPrefix]
 * @returns {Promise<ApiResponse|null>}
 */
async function requestJsonWithFeedback(path, method = "GET", payload, feedbackId = "", errorPrefix = "Request") {
  try {
    const { res, data } = await apiFetch(path, { method, payload, retry: true });
    if (!res.ok) {
      if (feedbackId) setFeedback(feedbackId, data.detail || `${errorPrefix} failed (${res.status}).`, "error");
      return null;
    }
    return data;
  } catch (error) {
    if (feedbackId) setFeedback(feedbackId, apiErrorMessage(error, errorPrefix), "error");
    return null;
  }
}

/* Single entry point for every backend call. Handles the abort timeout, the
   exponential backoff + jitter for a waking instance, and the "Waking" banner.
   A 429 (rate limited) or 401 is never retried. */
async function apiFetch(path, options = {}) {
  const {
    method = "GET",
    payload,
    retry = method === "GET",
    timeoutMs = API_TIMEOUT_MS,
    form = false,
    headers: extraHeaders
  } = options;
  const maxAttempts = window.API_MAX_ATTEMPTS || API_MAX_ATTEMPTS;
  const retryStatuses = window.WAKE_RETRY_STATUSES || WAKE_RETRY_STATUSES;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const headers = { ...authHeaders(), ...(extraHeaders || {}) };
    if (!(payload instanceof FormData) && !form) headers["Content-Type"] = "application/json";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const body = payload instanceof FormData
        ? payload
        : payload == null
          ? undefined
          : form
            ? payload.toString()
            : JSON.stringify(payload);
      const res = await fetch(`${API_BASE}${path}`, {
        method,
        headers,
        body,
        signal: controller.signal
      });
      const data = await res.json().catch(() => ({}));
      if (WAKE_STATUSES.has(res.status)) {
        if (!retry || !retryStatuses.includes(res.status) || attempt === maxAttempts) {
          setWakeBanner(`Backend is still waking (${res.status}). Refresh will retry when you ask.`);
          return { res, data, attempts: attempt };
        }
        setWakeBanner("Waking backend… retrying automatically.");
        lastError = new ApiWakeError(res.status);
      } else {
        clearWakeBanner();
        return { res, data, attempts: attempt };
      }
    } catch (error) {
      const aborted = error?.name === "AbortError";
      lastError = aborted
        ? new ApiWakeError(0, "timeout")
        : new ApiWakeError(0, "network");
      if (!retry || attempt === maxAttempts) {
        setWakeBanner("Waking backend… the connection is not ready yet. Retry in a moment.");
        throw lastError;
      }
      setWakeBanner("Waking backend… retrying automatically.");
    } finally {
      clearTimeout(timer);
    }
    const delay = Math.min(API_BACKOFF_MAX_MS, backoffBaseMs() * 2 ** (attempt - 1));
    await sleepWithJitter(delay);
  }
  clearWakeBanner();
  throw lastError || new ApiWakeError(503);
}

/** @param {number} status @param {string} [kind] */
class ApiWakeError extends Error {
  constructor(status, kind = "server") {
    super(`Backend unavailable (${status || kind}).`);
    this.name = "ApiWakeError";
    this.status = status;
    this.kind = kind;
  }
}

function sleepWithJitter(baseMs) {
  const maxMs = window.API_BACKOFF_MAX_MS || API_BACKOFF_MAX_MS;
  const capped = Math.min(baseMs, maxMs);
  const jitter = Math.random() * 0.5 * capped;
  return new Promise((resolve) => setTimeout(resolve, capped + jitter));
}

function apiErrorMessage(error, prefix = "Request") {
  if (error instanceof ApiWakeError) {
    return error.kind === "timeout"
      ? `${prefix} timed out. The backend is slow to respond; try again.`
      : `${prefix} failed. The backend is unreachable; check your connection.`;
  }
  return `${prefix} failed.`;
}

/* Status banner shown during cold starts instead of an alarming red error. */
function setWakeBanner(message) {
  const el = document.getElementById("wake-banner");
  if (!el) return;
  el.textContent = message || "";
  el.classList.toggle("hidden", !message);
}

function clearWakeBanner() {
  const el = document.getElementById("wake-banner");
  if (!el) return;
  el.textContent = "";
  el.classList.add("hidden");
}

const TOKEN_KEY = "sr_token";
const SECTION_IDS = [
  "overview",
  "monitoring",
  "manual-entry",
  "pond-records",
  "ponds-manage",
  "staff-manage",
  "references",
  "notifications",
  "security-events",
  "alert-channels"
];

/* Freshness windows mirror backend/app/services/assessment_engine.py:
   sensor and heartbeat data stay current for 5 minutes, manual test-kit
   readings for 24 hours. Past its window a reading describes the past, not the
   pond in front of you. */
const SENSOR_MAX_AGE_MS = 5 * 60 * 1000;        // SENSOR_READING_MAX_AGE
const MANUAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;  // MANUAL_READING_MAX_AGE
/* A source silent this long is offline, not merely late. */
const SENSOR_OFFLINE_AFTER_MS = 60 * 60 * 1000;
const MANUAL_OFFLINE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_PONDS_FOR_LATEST = 12;

/* Fallback bands, used only until /api/monitoring/references answers. */
const PARAMETER_BANDS = {
  "Dissolved oxygen": { unit: "mg/L", safe: [5, 8.5], warn: [3, 10] },
  "pH": { unit: "pH", safe: [6.5, 8], warn: [5.5, 9] },
  "Temperature": { unit: "°C", safe: [26, 31], warn: [22, 35] }
};

/* Client-side physical bounds. Sensor parameters mirror
   backend/app/core/sensor_alert_config.py PHYSICAL_RANGES; the manual test-kit
   parameters are bounded here as well because POST /api/monitoring/ingest/manual
   does not validate them server-side. */
const PHYSICAL_BOUNDS = {
  "Dissolved oxygen": { min: 0, max: 20, unit: "mg/L", zeroDropout: true },
  "Ammonia, total": { min: 0, max: 50, unit: "mg/L" },
  "pH": { min: 0, max: 14, unit: "pH", zeroDropout: true },
  "Temperature": { min: -5, max: 60, unit: "°C", zeroDropout: true },
  "Conductivity": { min: 0, max: 20000, unit: "µS/cm" },
  "Turbidity": { min: 0, max: 5.1, unit: "sensor index" },
  "TDS (ppm)": { min: 0, max: 2000, unit: "ppm" }
};

/* A sanity warning is a data-quality verdict. It ranks below a water-quality
   one and must never be rendered as ENDANGERED. */
const SANITY_RANK = { ok: 0, suspect: 1, impossible: 2 };
const SANITY_LABEL = "Sensor connection lost";
const SANITY_ALERT_PATTERN = /stuck|dropout|physical|fault|missing data/i;

/* Calibration dates are persisted per pond by the API
   (GET / PUT /api/ponds/{id}/calibration). This browser copy is only a labelled
   fallback for a failed write, and it is shown as unverified until the server
   confirms it. */
const CALIBRATION_KEY = "rain_probe_calibration_v1";
const CALIBRATION_DEFAULT_DAYS = 90;

/* Step 3 waits for a packet, but only for about a minute before it stops. */
const PACKET_WATCH_INTERVAL_MS = 5000;
const PACKET_WATCH_MAX_CHECKS = 12;

let currentUser = null;
let isDemoMode = false;
let selectedPondId = "";
let ponds = [];
let devices = [];
let notifications = [];
let referenceCatalog = [];
let speciesCatalog = [];
let staffMembers = [];
let notificationFilter = "all";
let chartTab = "trend";
let timeframe = "24h";
let wqChart = null;
let correlationChart = null;
const latestPondCache = new Map();
const historyCache = new Map();
let provisionDrafts = [];
/* Snooze countdown ticker; cleared on logout so it never mutates a signed-out DOM. */
let snoozeTickTimer = null;
let wizardPondId = "";
let wizardStep = 1;
let packetWatchTimer = null;
let packetWatchChecks = 0;
let calibrationStore = {};
let calibrationFormPondId = "";
let toastTimer = null;
/* Chart corridors are drawn from the species reference table; the toggle lets an
   operator clear them to read the raw trace. */
let showChartBands = true;
const bandCatalogCache = new Map();
/* One snooze form at a time: which alert it belongs to, its duration and text. */
let snoozeDraft = null;
let alertAuditCache = [];
let alertChannelsCache = null;
/* The last snapshot rendered, for the cache indicator and its disclaimers. */
let snapshotCacheInfo = null;
/* Last successful live sync timestamp and chart error tracking. */
let lastSyncAt = null;
let lastHistoryError = false;

/* /api/auth/me is the only source of currentUser. The demo preview borrows this
   read-only stand-in instead, so demo fixtures never reach auth state. */
const DEMO_USER = { username: "demo_user", full_name: "Demo Operator", role: "admin", demo: true };

/* ------------------------------ demo farm ------------------------------ */

function minutesAgo(minutes) {
  return new Date(Date.now() - minutes * 60000).toISOString();
}

const demoPonds = [
  {
    id: "demo-1",
    pond_id_code: "POND-01",
    name: "North Growout Pond",
    fish_species: "Catfish (Clarias)",
    growth_stage: "juveniles",
    pond_status: "Active",
    health_status: "SAFE",
    stocking: [{ species_name: "Catfish (Clarias)", quantity: 1450, average_weight_g: 210 }],
    demo: { readings: { "Dissolved oxygen": 6.8, "pH": 7.4, "Temperature": 27.5 }, minutes: 2, note: "Well mixed, no action needed." }
  },
  {
    id: "demo-2",
    pond_id_code: "POND-02",
    name: "Fingerling Nursery A",
    fish_species: "Tilapia (Oreochromis)",
    growth_stage: "fingerlings",
    pond_status: "Active",
    health_status: "ALERT",
    stocking: [{ species_name: "Tilapia (Oreochromis)", quantity: 3200, average_weight_g: 18 }],
    demo: { readings: { "Dissolved oxygen": 4.4, "pH": 6.9, "Temperature": 28.4 }, minutes: 3, note: "Oxygen below the safe floor; aerate before evening." }
  },
  {
    id: "demo-3",
    pond_id_code: "POND-03",
    name: "Riverside Nursery B",
    fish_species: "Catfish (Clarias)",
    growth_stage: "post_fingerlings",
    pond_status: "Active",
    health_status: "DATA UNAVAILABLE",
    stocking: [{ species_name: "Catfish (Clarias)", quantity: 900, average_weight_g: 65 }],
    demo: { readings: { "Dissolved oxygen": 5.9, "pH": 7.1, "Temperature": 26.8 }, minutes: 360, note: "Sensor silent since this morning; treat the pond as unverified." }
  },
  {
    id: "demo-4",
    pond_id_code: "POND-04",
    name: "Harvest Pond",
    fish_species: "Tilapia (Oreochromis)",
    growth_stage: "table_size",
    pond_status: "Active",
    health_status: "SAFE",
    stocking: [{ species_name: "Tilapia (Oreochromis)", quantity: 2100, average_weight_g: 320 }],
    demo: { readings: { "Dissolved oxygen": 6.2, "pH": 7.6, "Temperature": 29.1 }, minutes: 1, note: "Stable; next scheduled test kit reading tomorrow." }
  }
];

const demoDevices = [
  { device_id: "RAIN-DEMO01", status: "Online", pairing_status: "paired", pond_name: "North Growout Pond", pond_code: "POND-01", last_seen_at: minutesAgo(2) },
  { device_id: "RAIN-DEMO02", status: "Online", pairing_status: "paired", pond_name: "Fingerling Nursery A", pond_code: "POND-02", last_seen_at: minutesAgo(3) },
  { device_id: "RAIN-DEMO03", status: "Offline", pairing_status: "paired", pond_name: "Riverside Nursery B", pond_code: "POND-03", last_seen_at: minutesAgo(360) },
  { device_id: "RAIN-DEMO04", status: "Never connected", pairing_status: "unpaired", pond_name: null, pond_code: null, last_seen_at: null }
];

/* Pond notifications, sensor alerts and one security alert, in the same shape
   GET /api/monitoring/notifications returns. */
const demoNotifications = [
  {
    id: "sensor-alert-1",
    severity: "ALERT",
    affected_parameter: "out of range: Dissolved oxygen",
    actual_reading: "4.4 mg/L",
    recommended_range: "5–8.5 mg/L",
    possible_problem: "Oxygen fell below the species safe floor.",
    proposed_solution: "Start the aerator and re-test before the evening feeding.",
    suggested_action: "Start the aerator and re-test in 2 hours.",
    reading_source: "Device sensor",
    reading_timestamp: minutesAgo(12),
    created_at: minutesAgo(12),
    alert_status: "open",
    device_id: "RAIN-DEMO02",
    lifecycle: {
      state: "acknowledged",
      acknowledged_at: minutesAgo(8),
      acknowledged_by: "Demo Operator",
      acknowledgement_reason: "Aerator already restarted; watching the next reading."
    },
    is_read: false
  },
  {
    id: "sensor-alert-2",
    severity: "ALERT",
    affected_parameter: "stuck sensor: Temperature",
    actual_reading: "27.5 °C repeated 6 times",
    recommended_range: "26–31 °C",
    possible_problem: "The probe returns an identical value on every reading.",
    proposed_solution: "Clean or reseat the temperature probe, then confirm it moves.",
    suggested_action: "Inspect the probe wiring at the next farm visit.",
    reading_source: "Device sensor",
    reading_timestamp: minutesAgo(95),
    created_at: minutesAgo(95),
    alert_status: "resolved",
    device_id: "RAIN-DEMO01",
    is_read: true
  },
  {
    id: "n-3",
    severity: "ALERT",
    affected_parameter: "pH",
    actual_reading: "6.4 pH",
    recommended_range: "6.5–8 pH",
    possible_problem: "pH drifted below the safe floor after heavy rain.",
    proposed_solution: "Add agricultural lime and re-test the next morning.",
    suggested_action: "Re-test pH tomorrow morning.",
    reading_source: "Manual test kit",
    reading_timestamp: minutesAgo(40),
    created_at: minutesAgo(40),
    lifecycle: {
      state: "snoozed",
      snoozed_at: minutesAgo(15),
      snoozed_until: new Date(Date.now() + 90 * 60000).toISOString(),
      snooze_duration_minutes: 120,
      snooze_reason: "Lime was added at noon; re-testing this evening.",
      snoozed_by: "Demo Operator"
    },
    is_read: false
  },
  {
    id: -7,
    severity: "HIGH",
    affected_parameter: "Suspicious device activity",
    actual_reading: "5 or more suspicious requests",
    recommended_range: "Fewer than 5 events within 10 minutes",
    possible_problem: "An unknown device ID was used repeatedly.",
    proposed_solution: "Review the attempted device ID and source IP; the IP is blocked for 15 minutes.",
    reading_source: "Security monitoring",
    reading_timestamp: minutesAgo(360),
    created_at: minutesAgo(360),
    source_ip: "203.0.113.9",
    device_id_attempted: "RAIN-UNKNOWN",
    is_read: false
  }
];

const demoHistoricalRecords = [
  { id: 2, detected_at: minutesAgo(12), previous_status: "SAFE", new_status: "ALERT", abnormal_parameters: "Dissolved oxygen 4.4 mg/L (safe 5–8.5 mg/L)", corrective_action_taken: null },
  { id: 1, detected_at: minutesAgo(360), previous_status: "SAFE", new_status: "DATA UNAVAILABLE", abnormal_parameters: "No device reading for 6 hours", corrective_action_taken: "Replaced the sensor battery." }
];

/* Sample growth / harvest rows so the CSV export has something to write in the
   read-only preview. They are never sent to the API. */
const demoGrowthRecords = [
  { id: 2, pond_id: "demo-1", species_id: "catfish", average_weight_g: 210, estimated_count: 1450, feeding_rate_kg: 12.5, notes: "Sample weight after 6 weeks.", recorded_at: minutesAgo(60 * 24 * 3) },
  { id: 1, pond_id: "demo-1", species_id: "catfish", average_weight_g: 168, estimated_count: 1500, feeding_rate_kg: 10.2, notes: "Baseline sample.", recorded_at: minutesAgo(60 * 24 * 24) }
];

const fallbackReferenceRows = [
  { species: "Catfish (Clarias)", param: "Dissolved oxygen", safe: "5–8.5 mg/L" },
  { species: "Catfish (Clarias)", param: "pH", safe: "6.5–8 pH" },
  { species: "Tilapia (Oreochromis)", param: "Dissolved oxygen", safe: "4.5–8 mg/L" },
  { species: "Tilapia (Oreochromis)", param: "Temperature", safe: "26–31 °C" }
];

/* ------------------------------ helpers ------------------------------ */

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function authHeaders() {
  const token = localStorage.getItem(TOKEN_KEY);
  return token
    ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
    : { "Content-Type": "application/json" };
}

/* The signed-in identity, or the read-only demo stand-in while previewing. */
function activeUser() {
  return isDemoMode ? DEMO_USER : currentUser;
}

function isAdmin() {
  return activeUser()?.role === "admin";
}

function setText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

function setHidden(id, hidden) {
  const el = document.getElementById(id);
  if (el) el.classList.toggle("hidden", Boolean(hidden));
}

function setFeedback(id, message = "", tone = "ok") {
  const el = document.getElementById(id);
  if (!el) return;
  if (tone === "error" && (/backend (?:is )?still waking|waking backend|backend is unreachable/i.test(message) || /failed \((?:502|503|504)\)/i.test(message))) return;
  el.textContent = message;
  el.classList.remove("is-ok", "is-error");
  el.classList.toggle("hidden", !message);
  if (message) el.classList.add(tone === "error" ? "is-error" : "is-ok");
}

function showAuthError(message = "") {
  const el = document.getElementById("auth-error");
  if (!el) return;
  el.textContent = message;
  el.classList.toggle("hidden", !message);
}

/* Reserved for failures that block the whole dashboard (session, network). */
function showDashboardError(message = "") {
  const el = document.getElementById("dashboard-error");
  if (!el) return;
  const textEl = typeof el.querySelector === "function" ? el.querySelector("#dashboard-error-text") : null;
  if (textEl) textEl.textContent = message;
  else el.textContent = message;
  el.classList.toggle("hidden", !message);
  const retry = typeof el.querySelector === "function" ? el.querySelector("#dashboard-error-retry") : null;
  if (retry) retry.classList.toggle("hidden", !message);
}

function setOfflineState(isOffline) {
  const banner = document.getElementById("offline-banner");
  if (!banner) return;
  banner.classList.toggle("hidden", !isOffline);
  if (isOffline) {
    const syncText = lastSyncAt
      ? `Last synced ${formatFreshness(lastSyncAt)} (${formatTimestamp(lastSyncAt)}). Readings below are cached and may not reflect current pond conditions.`
      : "Live pond readings cannot be updated until your connection returns. Do not rely on outdated data to judge pond safety.";
    setText("offline-banner-detail", syncText);
  }
}

function updateLastSyncLabel() {
  if (isDemoMode) {
    setText("last-sync-label", "Demo preview · simulated data");
    return;
  }
  setText("last-sync-label", lastSyncAt
    ? `Synced ${formatFreshness(lastSyncAt)} (${formatTimestamp(lastSyncAt)})`
    : "Not synced yet");
}

function emptyStateHtml(icon, title, body, actionHtml = "") {
  return `
    <div class="empty-state" role="status">
      <div class="empty-state-icon" aria-hidden="true">${escapeHtml(icon)}</div>
      <p class="empty-state-title">${escapeHtml(title)}</p>
      <p class="empty-state-body">${escapeHtml(body)}</p>
      ${actionHtml ? `<div class="flex flex-wrap justify-center gap-2 mt-2">${actionHtml}</div>` : ""}
    </div>`;
}

function formatParameterLabel(name) {
  const text = String(name || "");
  if (/^ammonia,\s*total$/i.test(text)) return "Ammonia, total (NH₃ + NH₄⁺)";
  return text;
}

function trendIndicator(trend) {
  const raw = String(trend || "").toLowerCase();
  if (raw === "rising") return `<span class="trend-pill" aria-label="Trend rising">↗ Rising</span>`;
  if (raw === "falling") return `<span class="trend-pill" aria-label="Trend falling">↘ Falling</span>`;
  if (raw === "stable") return `<span class="trend-pill" aria-label="Trend stable">→ Stable</span>`;
  return "";
}

function buildSparklineSvg(points, status = "") {
  const valid = (Array.isArray(points) ? points : [])
    .map((p) => Number(p?.value))
    .filter((v) => Number.isFinite(v));
  if (valid.length < 2) return "";
  const min = Math.min(...valid);
  const max = Math.max(...valid);
  const span = max - min || 1;
  const w = 160;
  const h = 32;
  const pad = 3;
  const coords = valid.map((val, idx) => {
    const x = pad + (idx / (valid.length - 1)) * (w - pad * 2);
    const y = h - pad - ((val - min) / span) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  const upper = String(status || "").toUpperCase();
  const stroke = upper === "DANGER" || upper === "ENDANGERED" || upper === "CRITICAL"
    ? "#B91C1C"
    : upper === "WARNING" || upper === "ALERT"
      ? "#D97706"
      : upper === "SAFE"
        ? "#15803D"
        : "#0D9488";
  return `<div class="sparkline-wrap" aria-hidden="true"><svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline fill="none" stroke="${stroke}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${coords}" /></svg></div>`;
}

function showDevicesError(message = "") {
  const el = document.getElementById("devices-error");
  if (!el) return;
  el.textContent = message;
  el.classList.toggle("hidden", !message);
}

/* Read-only backstop for every mutating action. Hiding UI is only UX; the API's
   own auth and role checks stay the real boundary. */
function guardDemoWrite(actionLabel = "modify data", feedbackId = "device-feedback") {
  if (!isDemoMode) return false;
  setFeedback(
    feedbackId,
    `Demo preview is read-only, so you cannot ${actionLabel} here. Use "Exit Demo / Sign In", then try again on your own farm.`,
    "error"
  );
  return true;
}

function formatFreshness(iso) {
  if (!iso) return "Offline";
  const stamp = new Date(iso).getTime();
  if (!Number.isFinite(stamp)) return "Offline";
  const minutes = Math.max(0, Math.round((Date.now() - stamp) / 60000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/* Absolute stamp to sit beside a relative age; .tnum keeps the digits aligned. */
function formatTimestamp(iso) {
  if (!iso) return "—";
  const stamp = new Date(iso);
  if (Number.isNaN(stamp.getTime())) return "—";
  return stamp.toLocaleString(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
}

/* Manual test-kit readings are allowed to be a day old; sensor and heartbeat
   data are not. Anything that does not say "manual" is treated as sensor-grade. */
function freshnessSourceType(source) {
  return /manual|test\s*kit/i.test(String(source || "")) ? "manual" : "sensor";
}

/* The single freshness verdict for a timestamp, shared by every card, row and
   device. LIVE = inside its window; STALE = late but still worth reading;
   OFFLINE = silent long enough that it cannot describe the pond now; NO_DATA =
   nothing was ever recorded. Safety status is a separate axis. */
function getFreshnessMeta(timestamp, { sourceType = "sensor", maxAgeMs } = {}) {
  const manual = String(sourceType).toLowerCase() === "manual";
  const maxAge = Number.isFinite(maxAgeMs)
    ? maxAgeMs
    : (manual ? MANUAL_MAX_AGE_MS : SENSOR_MAX_AGE_MS);
  const offlineAfter = Number.isFinite(maxAgeMs)
    ? maxAgeMs * 12
    : (manual ? MANUAL_OFFLINE_AFTER_MS : SENSOR_OFFLINE_AFTER_MS);
  const stamp = timestamp ? new Date(timestamp).getTime() : NaN;
  if (!Number.isFinite(stamp)) {
    return { state: "NO_DATA", label: "No data", badgeClass: "freshness-badge--offline", isFresh: false };
  }
  const ageMs = Math.max(0, Date.now() - stamp);
  if (ageMs <= maxAge) {
    return { state: "LIVE", label: `Live · ${formatFreshness(timestamp)}`, badgeClass: "freshness-badge--live", isFresh: true };
  }
  if (ageMs <= offlineAfter) {
    return { state: "STALE", label: `Stale · ${formatFreshness(timestamp)}`, badgeClass: "freshness-badge--stale", isFresh: false };
  }
  return { state: "OFFLINE", label: `Offline · ${formatFreshness(timestamp)}`, badgeClass: "freshness-badge--offline", isFresh: false };
}

function freshnessBadge(meta) {
  if (!meta) return "";
  return `<span class="freshness-badge ${meta.badgeClass}">${escapeHtml(meta.label)}</span>`;
}

/* Same chip, painted onto a fixed element that index.html already renders. */
function setFreshnessChip(id, meta) {
  const el = document.getElementById(id);
  if (!el) return;
  el.textContent = meta ? meta.label : "No data";
  el.className = `freshness-badge ${meta ? meta.badgeClass : "freshness-badge--offline"}`;
}

/* A SAFE badge only ever describes the last reading. When that reading is stale
   or missing the warning rides beside the safety badge, so "safe" can never be
   read as "current". */
function freshnessNote(meta) {
  if (!meta || meta.isFresh) return "";
  const text = meta.state === "STALE" ? "STALE READING" : "DATA UNAVAILABLE";
  return `<span class="freshness-note freshness-note--${meta.state.toLowerCase()}">${text}</span>`;
}

/* ------------------------- sanity & calibration ------------------------- */

function boundsForParameter(parameterName) {
  const name = String(parameterName || "").trim().toLowerCase();
  if (!name) return null;
  const key = Object.keys(PHYSICAL_BOUNDS).find((candidate) => {
    const lower = candidate.toLowerCase();
    return name === lower || name.includes(lower);
  });
  return key ? PHYSICAL_BOUNDS[key] : null;
}

/* Client-side sanity check. It runs before a manual reading is submitted and
   before sensor telemetry is drawn or badged as a live alert: a physically
   impossible number is a probe problem, not a pond problem. */
function evaluateSanity(parameterName, value) {
  const numeric = value === null || value === undefined || value === "" ? NaN : Number(value);
  if (!Number.isFinite(numeric)) return { level: "ok", label: "", detail: "" };
  const bounds = boundsForParameter(parameterName);
  if (!bounds) return { level: "ok", label: "", detail: "" };
  const unit = bounds.unit ? ` ${bounds.unit}` : "";
  if (numeric < bounds.min || numeric > bounds.max) {
    return {
      level: "impossible",
      label: SANITY_LABEL,
      detail: `${parameterName} ${numeric}${unit} is outside the physically possible range ${bounds.min}–${bounds.max}${unit}. Check the probe or kit before acting on this number.`
    };
  }
  if (bounds.zeroDropout && numeric === 0) {
    return {
      level: "suspect",
      label: SANITY_LABEL,
      detail: `${parameterName} reads exactly 0${unit}, which usually means a disconnected probe or a dropout rather than a pond measurement.`
    };
  }
  return { level: "ok", label: "", detail: "" };
}

function sanityBadge(sanity) {
  if (!sanity || sanity.level === "ok") return "";
  return `<span class="sanity-badge sanity-badge--${sanity.level}" title="${escapeHtml(sanity.detail)}">${escapeHtml(sanity.label)}</span>`;
}

function sanityNote(sanity, extra = "") {
  if (!sanity || sanity.level === "ok") return "";
  return `<p class="sanity-note${extra ? ` ${extra}` : ""}">${escapeHtml(sanity.detail)}</p>`;
}

/* The worst verdict across a pond's current readings. */
function pondSanity(pond) {
  const readings = latestFor(pond)?.parameters || [];
  let worst = { level: "ok", label: "", detail: "" };
  readings.forEach((param) => {
    const verdict = evaluateSanity(param.parameter_name || param.label, param.value);
    if (SANITY_RANK[verdict.level] > SANITY_RANK[worst.level]) worst = verdict;
  });
  return worst;
}

/* Alert rows carry both the value and the backend's own sensor diagnosis
   (stuck sensor, out of range), so one verdict covers both paths. */
function sanityForAlert(parameter, actual) {
  const text = `${parameter || ""} ${actual || ""}`;
  const numeric = String(actual || "").match(/-?\d+(?:\.\d+)?/);
  if (numeric) {
    const byValue = evaluateSanity(parameter, Number(numeric[0]));
    if (byValue.level !== "ok") return byValue;
  }
  if (SANITY_ALERT_PATTERN.test(text)) {
    return {
      level: "suspect",
      label: SANITY_LABEL,
      detail: "The device reported a data-quality problem, so this is not a confirmed water-quality result."
    };
  }
  return { level: "ok", label: "", detail: "" };
}

function loadCalibrationStore() {
  try {
    const parsed = JSON.parse(localStorage.getItem(CALIBRATION_KEY) || "{}");
    calibrationStore = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    calibrationStore = {};
  }
  return calibrationStore;
}

function persistCalibrationStore() {
  try {
    localStorage.setItem(CALIBRATION_KEY, JSON.stringify(calibrationStore));
    return true;
  } catch {
    return false;
  }
}

function calibrationRecordFor(pondId) {
  return calibrationStore[String(pondId ?? "")] || null;
}

/* Calendar arithmetic in local time. Adding milliseconds and returning an ISO
   string would shift the day by the UTC offset (and again across DST), so a
   user east of UTC would be shown the wrong next-due date. */
function calibrationNextDue(lastDate, intervalDays) {
  if (!lastDate) return null;
  const due = new Date(`${lastDate}T00:00:00`);
  if (Number.isNaN(due.getTime())) return null;
  const days = Number(intervalDays) > 0 ? Number(intervalDays) : CALIBRATION_DEFAULT_DAYS;
  due.setDate(due.getDate() + days);
  const pad = (value) => String(value).padStart(2, "0");
  return `${due.getFullYear()}-${pad(due.getMonth() + 1)}-${pad(due.getDate())}`;
}

/* A due date lies in the future, so the backwards-looking freshness windows do
   not apply here; this is a countdown to the next calibration. */
function calibrationDue(entry) {
  const due = entry?.next_due ? new Date(entry.next_due).getTime() : NaN;
  if (!Number.isFinite(due)) {
    return { state: "UNKNOWN", label: "No calibration date recorded", badgeClass: "freshness-badge--offline" };
  }
  const days = Math.round((due - Date.now()) / 86400000);
  if (days < 0) return { state: "OVERDUE", label: `Calibration overdue by ${Math.abs(days)} d`, badgeClass: "freshness-badge--stale" };
  if (days <= 7) return { state: "DUE_SOON", label: `Calibration due in ${days} d`, badgeClass: "freshness-badge--stale" };
  return { state: "OK", label: `Calibrated · next due in ${days} d`, badgeClass: "freshness-badge--live" };
}

function calibrationChip(entry) {
  const due = calibrationDue(entry);
  return `<span class="freshness-badge ${due.badgeClass}">${escapeHtml(due.label)}</span>`;
}

function calibrationSourceLabel(record) {
  if (!record) return "no server record yet";
  return record.persisted ? "saved to server" : "local only · unverified";
}

function renderCalibrationReadout() {
  const pondSelect = document.getElementById("calib-pond-id");
  const pondId = pondSelect?.value || selectedPondId;
  const record = calibrationRecordFor(pondId);
  const doInput = document.getElementById("calib-do-last");
  const phInput = document.getElementById("calib-ph-last");
  const intervalInput = document.getElementById("calib-interval-days");
  const pondChanged = String(pondId ?? "") !== calibrationFormPondId;

  /* Only refill the inputs when the pond changes, so a date the user is typing
     is never wiped by an unrelated re-render. */
  if (pondChanged) {
    if (doInput) doInput.value = record?.dissolved_oxygen?.last || "";
    if (phInput) phInput.value = record?.ph_ammonia?.last || "";
    if (intervalInput) intervalInput.value = String(record?.interval_days || CALIBRATION_DEFAULT_DAYS);
    calibrationFormPondId = String(pondId ?? "");
  }

  /* The standing panel copy follows the record's real source: a server-backed
     record drops the unverified warning, everything else keeps it. */
  const sourceNote = document.getElementById("calibration-source-note");
  if (sourceNote) {
    sourceNote.textContent = isDemoMode
      ? "Demo preview · calibration dates are read-only here."
      : record?.persisted
        ? "Saved on the server for this pond. Every signed-in session reads the same dates."
        : record
          ? "This record exists only in this browser and is unverified. Save again while the API is reachable to persist it."
          : "No calibration record yet. Saving stores these dates on the server against this pond.";
  }

  const readout = document.getElementById("calibration-readout");
  if (!readout) return;
  if (!pondId) {
    readout.innerHTML = `<p class="section-note">Register a pond to record probe calibration.</p>`;
    return;
  }
  const pond = findPond(pondId);
  const rows = [
    { key: "DO probe", entry: record?.dissolved_oxygen || null },
    { key: "pH / ammonia kit", entry: record?.ph_ammonia || null }
  ];
  const sourceChip = record?.persisted
    ? `<span class="freshness-badge freshness-badge--live">Saved to server</span>`
    : record
      ? `<span class="freshness-badge freshness-badge--stale">Local only · unverified</span>`
      : `<span class="freshness-badge freshness-badge--offline">No record</span>`;
  readout.innerHTML = `
    <p class="section-note">${escapeHtml(pond?.name || "Selected pond")} · ${escapeHtml(calibrationSourceLabel(record))}${record?.saved_at ? ` · updated <span class="tnum">${escapeHtml(formatTimestamp(record.saved_at))}</span>` : ""}</p>
    <p>${sourceChip}</p>
    ${rows.map((row) => `
      <div class="calibration-row">
        <span class="calibration-label">${escapeHtml(row.key)}</span>
        <span class="calibration-dates">${row.entry?.last ? `last ${escapeHtml(row.entry.last)} · next ${escapeHtml(String(row.entry.next_due || "").slice(0, 10) || "—")}` : "no date recorded"}</span>
        ${calibrationChip(row.entry)}
      </div>
    `).join("")}
  `;
}

/* GET /api/ponds/{id}/calibration -> the shape the readout and the device rows
   already render. is_persisted decides whether the unverified warning is shown. */
function calibrationFromServer(payload) {
  if (!payload || typeof payload !== "object") return null;
  const interval = Number(payload.recalibrate_days) > 0
    ? Number(payload.recalibrate_days)
    : CALIBRATION_DEFAULT_DAYS;
  const entry = (last, nextDue) => (last ? {
    last: String(last).slice(0, 10),
    next_due: String(nextDue || "").slice(0, 10)
      || calibrationNextDue(String(last).slice(0, 10), interval)
  } : null);
  return {
    pond_id: payload.pond_id,
    interval_days: interval,
    dissolved_oxygen: entry(payload.do_probe_calibrated_at, payload.do_probe_next_due),
    ph_ammonia: entry(payload.kit_calibrated_at, payload.kit_next_due),
    saved_at: payload.calibration_updated_at || null,
    persisted: payload.is_persisted === true
  };
}

/* The server owns calibration dates; this browser copy is only a fallback. A
   failed read leaves the local copy alone rather than blanking the panel. */
async function loadPondCalibration(pondId) {
  const id = String(pondId || "");
  if (!id || isDemoMode || !currentUser) return null;
  try {
    const { res, data } = await apiFetch(API.pondCalibration(id));
    if (!res.ok) return null;
    const record = calibrationFromServer(data);
    if (!record) return null;
    calibrationStore[id] = record;
    persistCalibrationStore();
    return record;
  } catch {
    return null;
  }
}

/* Paint from the cache, then confirm against the server and repaint. */
async function syncCalibrationReadout() {
  renderCalibrationReadout();
  const pondId = document.getElementById("calib-pond-id")?.value || selectedPondId;
  if (!pondId) return;
  if (await loadPondCalibration(pondId)) {
    calibrationFormPondId = "";  // refill the date inputs from the server record
    renderCalibrationReadout();
  }
}

/* Server-first save. localStorage is kept only as a clearly labelled fallback,
   so a network failure can never be mistaken for a persisted record. */
async function saveCalibrationRecord() {
  if (guardDemoWrite("save calibration dates", "calib-feedback")) return;
  const pondId = document.getElementById("calib-pond-id")?.value || selectedPondId;
  if (!pondId) {
    setFeedback("calib-feedback", "Register a pond before recording calibration.", "error");
    return;
  }
  const interval = Number(document.getElementById("calib-interval-days")?.value) || CALIBRATION_DEFAULT_DAYS;
  const doLast = document.getElementById("calib-do-last")?.value || null;
  const phLast = document.getElementById("calib-ph-last")?.value || null;
  if (!doLast && !phLast) {
    setFeedback("calib-feedback", "Enter at least one calibration date.", "error");
    return;
  }

  setFeedback("calib-feedback", "Saving to the server…");
  let saved = null;
  let failure = "";
  try {
    const { res, data } = await apiFetch(API.pondCalibration(pondId), {
      method: "PUT",
      payload: {
        do_probe_calibrated_at: doLast,
        kit_calibrated_at: phLast,
        recalibrate_days: interval
      }
    });
    if (res.ok) {
      saved = calibrationFromServer(data);
    } else {
      failure = typeof data.detail === "string" ? data.detail : `Save failed (${res.status}).`;
    }
  } catch {
    failure = "The API could not be reached.";
  }

  if (saved) {
    calibrationStore[String(pondId)] = saved;
    persistCalibrationStore();
    calibrationFormPondId = "";
    renderCalibrationReadout();
    renderDevices();
    setFeedback(
      "calib-feedback",
      `Saved to the server · ${formatTimestamp(saved.saved_at)}. Every signed-in session for this pond now reads these dates.`,
      "ok"
    );
    return;
  }

  // Server refused or unreachable: keep the value, but never call it saved.
  calibrationStore[String(pondId)] = {
    pond_id: pondId,
    interval_days: interval,
    dissolved_oxygen: doLast ? { last: doLast, next_due: calibrationNextDue(doLast, interval) } : null,
    ph_ammonia: phLast ? { last: phLast, next_due: calibrationNextDue(phLast, interval) } : null,
    saved_at: new Date().toISOString(),
    persisted: false
  };
  const stored = persistCalibrationStore();
  calibrationFormPondId = "";
  renderCalibrationReadout();
  renderDevices();
  setFeedback(
    "calib-feedback",
    stored
      ? `${failure} Kept in this browser only as an unverified local record — it is not on the server, and other sessions will not see it.`
      : `${failure} Browser storage is unavailable too, so this record will not survive a reload.`,
    "error"
  );
}

/* Live sanity readout under the test-kit form. Out-of-bounds values need an
   explicit confirmation, and the warning is never styled like a pond alert. */
function previewManualSanity() {
  const findings = [];
  [
    ["Ammonia, total", document.getElementById("manual-ammonia")?.value ?? ""],
    ["Dissolved oxygen", document.getElementById("manual-do")?.value ?? ""]
  ].forEach(([name, raw]) => {
    if (String(raw).trim() === "") return;
    const verdict = evaluateSanity(name, raw);
    if (verdict.level === "ok") return;
    findings.push({ name, ...verdict });
  });

  const warning = document.getElementById("manual-sanity-warning");
  if (warning) {
    warning.innerHTML = findings.map((finding) => `
      <div class="sanity-warning-row">
        ${sanityBadge(finding)}
        <span>${escapeHtml(finding.detail)}</span>
      </div>
    `).join("");
  }
  setHidden("manual-sanity-warning", !findings.length);
  return findings;
}

/* Non-color status labels and icons: backend enum values stay untouched. */
function displayStatusLabel(status = "") {
  const upper = String(status || "").trim().toUpperCase();
  if (upper === "ENDANGERED" || upper === "CRITICAL" || upper === "DANGER") return "CRITICAL";
  if (upper === "ALERT" || upper === "WARNING" || upper === "WATCH") return "WARNING";
  if (upper === "STALE") return "STALE DATA";
  if (upper === "DATA UNAVAILABLE" || upper === "NO_DATA" || upper === "NO DATA" || upper === "INCOMPLETE") return "NO DATA";
  if (upper === "SAFE" || upper === "HEALTHY") return "SAFE";
  return upper || "UNKNOWN";
}

function displayStatusIcon(status = "") {
  const label = displayStatusLabel(status);
  if (label === "SAFE") return "✓";
  if (label === "WARNING") return "⚠";
  if (label === "CRITICAL") return "✕";
  if (label === "STALE DATA") return "◷";
  return "⊘";
}

function statusStateClass(status = "") {
  const upper = String(status).toUpperCase();
  if (upper === "SAFE" || upper === "HEALTHY") return "rsr-state--safe";
  if (upper === "ALERT" || upper === "WATCH" || upper === "WARNING") return "rsr-state--warning";
  if (upper === "ENDANGERED" || upper === "CRITICAL" || upper === "DANGER") return "rsr-state--danger";
  if (upper === "STALE") return "rsr-state--stale";
  return "rsr-state--unavailable";
}

function paramStatusClass(status = "") {
  const upper = String(status).toUpperCase();
  if (upper === "SAFE") return "rsr-state--safe";
  if (upper === "WARNING") return "rsr-state--warning";
  if (upper === "DANGER") return "rsr-state--danger";
  return "rsr-state--stale";
}

function statusBadge(status, extra = "") {
  const label = displayStatusLabel(status);
  const icon = displayStatusIcon(status);
  return `<span class="rsr-badge ${statusStateClass(status)}${extra ? ` ${extra}` : ""}"><span aria-hidden="true">${icon}</span> ${escapeHtml(label)}</span>`;
}

/* Alert severities arrive as ALERT / HIGH / ENDANGERED / CRITICAL. */
function severityStateClass(severity = "") {
  const upper = String(severity).toUpperCase();
  if (upper === "HIGH" || upper === "CRITICAL" || upper === "ENDANGERED" || upper === "DANGER") return "rsr-state--danger";
  if (upper === "ALERT" || upper === "WARNING" || upper === "MEDIUM") return "rsr-state--warning";
  return "rsr-state--stale";
}

function displaySeverityLabel(severity = "") {
  const upper = String(severity).toUpperCase();
  if (upper === "ENDANGERED" || upper === "CRITICAL" || upper === "DANGER") return "CRITICAL";
  if (upper === "HIGH") return "HIGH";
  if (upper === "ALERT" || upper === "WARNING") return "WARNING";
  if (upper === "INFO") return "INFO";
  return upper || "INFO";
}

/* Transient confirmation for writes; the section feedback line stays put. */
function showToast(message, tone = "ok") {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = message;
  el.classList.remove("toast--ok", "toast--error");
  el.classList.add(tone === "error" ? "toast--error" : "toast--ok");
  el.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.add("hidden");
    toastTimer = null;
  }, 4200);
}

/* --------------------------- auth & navigation --------------------------- */

function switchAuthTab(tab) {
  const map = { login: "login-form", register: "register-form", forgot: "forgot-password-form" };
  Object.entries(map).forEach(([key, id]) => setHidden(id, key !== tab));
  document.getElementById("tab-login")?.classList.toggle("is-active", tab === "login");
  document.getElementById("tab-register")?.classList.toggle("is-active", tab === "register");
  showAuthError("");
}

function togglePassword(inputId, btn) {
  const input = document.getElementById(inputId);
  if (!input) return;
  const showing = input.type !== "password";
  input.type = showing ? "password" : "text";
  if (btn) {
    btn.textContent = showing ? "Show" : "Hide";
    btn.setAttribute("aria-pressed", String(!showing));
    btn.setAttribute("aria-label", showing ? "Show password" : "Hide password");
  }
}

/* Drawer state lives on the drawer itself (.is-open), so the open transform
   never has to out-rank Tailwind's -translate-x-full utility. */
function setSidebarOpen(open) {
  const screen = document.getElementById("dashboard-screen");
  if (!screen) return;
  screen.classList.toggle("sidebar-open", open);
  document.getElementById("sidebar-drawer")?.classList.toggle("is-open", open);
  document.getElementById("sidebar-overlay")?.classList.toggle("hidden", !open);
  document.getElementById("mobile-drawer-toggle")?.setAttribute("aria-expanded", String(open));
}

function toggleSidebarMenu() {
  const screen = document.getElementById("dashboard-screen");
  if (!screen) return;
  setSidebarOpen(!screen.classList.contains("sidebar-open"));
}

function closeSidebarMenu() {
  setSidebarOpen(false);
}

function toggleAdminGroup() {
  const group = document.getElementById("admin-nav-group");
  const chevron = document.getElementById("admin-group-chevron");
  const toggle = document.getElementById("admin-group-toggle");
  if (!group) return;
  const collapsed = group.classList.toggle("hidden");
  if (chevron) chevron.textContent = collapsed ? "▸" : "▾";
  if (toggle) toggle.setAttribute("aria-expanded", String(!collapsed));
}

function showSection(sectionKey) {
  SECTION_IDS.forEach((key) => setHidden(`sec-${key}`, key !== sectionKey));
  setHidden("sec-scale-ripple-hero", sectionKey !== "overview");
  showDashboardError("");

  document.querySelectorAll("#sidebar-nav .nav-btn").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.nav === sectionKey);
  });

  if (sectionKey === "monitoring") {
    renderParameterCards();
    loadParameterChart();
  }
  if (sectionKey === "ponds-manage") {
    renderWizardPondChoice();
    syncCalibrationReadout();
    syncWizardReadOnly();
    if (isAdmin()) {
      fetchDevices();
      loadPondAssignmentForm(selectedPondId);
    }
  }
  if (sectionKey === "pond-records") fetchHistoricalRecords();
  if (sectionKey === "alert-channels") loadAlertChannels();

  // Navigating from the drawer always closes it, whatever opened it.
  closeSidebarMenu();
}

function syncUserHud() {
  const user = activeUser();
  const role = isDemoMode ? "DEMO" : (user?.role || "viewer").toUpperCase();
  const name = user?.full_name || user?.username || "";
  setText("user-role-badge-top", role);
  setText("user-display-name-sidebar", name);
  // Say why a section is locked, rather than only hiding it.
  setText("user-role-note", isDemoMode
    ? "Demo preview · read-only"
    : isAdmin()
      ? "R.A.I.N. Operator · full access"
      : "Read-only · admin required for setup");
  setHidden("admin-existing-management", !isAdmin());
  setHidden("pond-assignment-panel", !isAdmin());
  syncWizardReadOnly();
}

/* Demo chrome is a single banner: it states the read-only lock, carries the exit
   action, and stays sticky rather than modal so navigation keeps working. */
function setDemoChrome() {
  syncDemoEntryPoints();
}

/* Demo entry points follow auth and pond state, never a permanent toggle:
   - signed out: the landing "View Demo Farm" CTA,
   - signed in with ponds: none at all, live triage is the priority,
   - signed in with no ponds: the quiet preview inside the onboarding banner,
   - demo running: the banner alone, which is where the exit action lives. */
function demoEntryState() {
  if (isDemoMode) return "active";
  if (!currentUser) return "signed-out";
  return ponds.length ? "live" : "empty-farm";
}

function syncDemoEntryPoints() {
  const state = demoEntryState();
  const screen = document.getElementById("dashboard-screen");
  if (screen) screen.dataset.demoState = state;
  setHidden("landing-demo-cta", state !== "signed-out");
  setHidden("onboarding-demo-cta", state !== "empty-farm");
  setHidden("demo-overlay-banner", state !== "active");
}

async function enableDemoMode() {
  isDemoMode = true;
  // Fixtures are in-memory only: clear live rows first so the two cannot mix.
  ponds = [];
  devices = [];
  notifications = [];
  staffMembers = [];
  selectedPondId = "";
  latestPondCache.clear();
  historyCache.clear();
  setDemoChrome();
  syncUserHud();
  setHidden("auth-screen", true);
  setHidden("dashboard-screen", false);
  showSection("overview");
  await refreshAllData();
}

function toggleDemoMode() {
  if (isDemoMode) {
    exitDemoMode();
    return;
  }
  enableDemoMode();
}

function exitDemoMode() {
  isDemoMode = false;
  /* Demo fixtures never enter the snapshot cache, so the indicator starts clean. */
  snapshotCacheInfo = null;
  renderSnapshotCacheIndicator();
  // Drop every fixture and cache entry so nothing demo-shaped survives into live state.
  ponds = [];
  devices = [];
  notifications = [];
  staffMembers = [];
  selectedPondId = "";
  latestPondCache.clear();
  historyCache.clear();
  if (!localStorage.getItem(TOKEN_KEY)) {
    currentUser = null;
    syncUserHud();
    setDemoChrome();
    setHidden("dashboard-screen", true);
    setHidden("auth-screen", false);
    return;
  }
  setDemoChrome();
  syncUserHud();
  loadCurrentUser()
    .then(refreshAllData)
    .catch(() => logout());
}

/* The drawer is a mobile affordance; at desktop width it is a static rail with
   no collapse and no overlay. Re-apply that state on every resize in both
   directions so a resize back down reintroduces exactly the closed rail. */
function syncSidebarForViewport() {
  const isDesktop = window.innerWidth >= 768;
  const toggle = document.getElementById("mobile-drawer-toggle");
  const overlay = document.getElementById("sidebar-overlay");
  if (isDesktop) {
    closeSidebarMenu();
    toggle?.setAttribute("aria-expanded", "false");
    overlay?.classList.add("hidden");
    return;
  }
  // Leaving desktop: start collapsed on mobile rather than inheriting a
  // lingering sidebar-open class from the desktop rail.
  if (document.getElementById("dashboard-screen")?.classList.contains("sidebar-open")) {
    closeSidebarMenu();
  }
  toggle?.setAttribute("aria-expanded", "false");
  overlay?.classList.add("hidden");
}

function snapshotScope() {
  if (isDemoMode || !currentUser?.username) return "";
  const raw = String(currentUser.username).trim().toLowerCase();
  return raw ? `snap:${raw}` : "";
}

function snapshotStorageKey() {
  const scope = snapshotScope();
  return scope ? `${SNAPSHOT_CACHE_KEY}:${scope}` : "";
}

/* One last-known snapshot per account, so a cold start can still show the
   operator what the pond looked like when they left. Never written in demo
   mode or before sign-in, and the scope check makes cross-account reuse
   impossible even on a shared browser. */
function saveSnapshotCache() {
  const key = snapshotStorageKey();
  if (!key || !ponds.length) return;
  try {
    const snapshot = {
      scope: snapshotScope(),
      savedAt: new Date().toISOString(),
      selectedPondId,
      ponds: ponds.map((pond) => ({ ...pond })),
      readings: Object.fromEntries(latestPondCache)
    };
    localStorage.setItem(key, JSON.stringify(snapshot));
  } catch {
    /* Quota or private mode: the live view still works, only the cache is skipped. */
  }
}

function readSnapshotCache() {
  const key = snapshotStorageKey();
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.scope !== snapshotScope()) return null;
    const savedAt = Date.parse(parsed.savedAt || "");
    if (!Number.isFinite(savedAt) || Date.now() - savedAt > SNAPSHOT_MAX_AGE_MS) return null;
    if (!Array.isArray(parsed.ponds) || !parsed.ponds.length) return null;
    return parsed;
  } catch {
    return null;
  }
}

function clearSnapshotCache() {
  const key = snapshotStorageKey();
  snapshotCacheInfo = null;
  if (!key) return;
  try { localStorage.removeItem(key); } catch { /* ignore */ }
}

function setSnapshotCacheInfo(savedAt) {
  const stamp = Date.parse(savedAt || "");
  if (!Number.isFinite(stamp)) {
    snapshotCacheInfo = null;
  } else {
    snapshotCacheInfo = {
      savedAt,
      ageLabel: formatFreshness(new Date(stamp).toISOString()),
      recordedAt: formatTimestamp(new Date(stamp).toISOString())
    };
  }
  renderSnapshotCacheIndicator();
}

function renderSnapshotCacheIndicator() {
  const bar = document.getElementById("cached-snapshot-banner");
  if (!bar) return;
  const active = Boolean(snapshotCacheInfo) && !isDemoMode;
  bar.classList.toggle("hidden", !active);
  if (!active) return;
  setText("cached-snapshot-age", `Cached snapshot (${snapshotCacheInfo.ageLabel})`);
  setText(
    "cached-snapshot-copy",
    `Saved ${snapshotCacheInfo.recordedAt}. This is a cached observation, not a live measurement. `
      + "It may be stale or incomplete: do not use it to judge current pond safety or delay checking the pond. "
      + "Confirm conditions with fresh readings when the backend is available."
  );
}

function logout() {
  clearSnapshotCache();
  if (snoozeTickTimer) {
    clearInterval(snoozeTickTimer);
    snoozeTickTimer = null;
  }
  localStorage.removeItem(TOKEN_KEY);
  currentUser = null;
  isDemoMode = false;
  ponds = [];
  devices = [];
  notifications = [];
  staffMembers = [];
  selectedPondId = "";
  latestPondCache.clear();
  historyCache.clear();
  setDemoChrome();
  syncUserHud();
  setHidden("dashboard-screen", true);
  setHidden("auth-screen", false);
}

/* The only writer of currentUser: /api/auth/me answers, or nothing. It never
   returns demo fixtures, so a preview can never masquerade as auth state. */
async function loadCurrentUser() {
  const { res, data } = await apiFetch(API.me, { retry: true });
  if (res.status === 401 || res.status === 403) {
    const error = new Error("Unauthorized");
    error.isAuthError = true;
    throw error;
  }
  if (!res.ok) throw new Error(`Unable to verify session (${res.status})`);
  const previousScope = snapshotScope();
  currentUser = data;
  if (previousScope && previousScope !== snapshotScope()) {
    ponds = [];
    devices = [];
    notifications = [];
    staffMembers = [];
    selectedPondId = "";
    latestPondCache.clear();
    historyCache.clear();
  }
  syncUserHud();
  setHidden("auth-screen", true);
  setHidden("dashboard-screen", false);
  return currentUser;
}

async function handleLogin(event) {
  event.preventDefault();
  const username = document.getElementById("login-username")?.value?.trim() || "";
  const password = document.getElementById("login-password")?.value || "";

  try {
    // FastAPI's OAuth2PasswordRequestForm only accepts form-encoded bodies.
    const { res, data } = await apiFetch(API.login, {
      method: "POST",
      retry: true,
      payload: new URLSearchParams({ username, password }),
      form: true,
      headers: { "Content-Type": "application/x-www-form-urlencoded" }
    });

    if (!res.ok) {
      const detail = Array.isArray(data.detail)
        ? data.detail.map((item) => `${item.loc?.slice(-1)[0] || "field"}: ${item.msg}`).join("; ")
        : data.detail || data.message || `Login failed (${res.status})`;
      throw new Error(detail);
    }

    const token = data.access_token || data.token;
    if (token) localStorage.setItem(TOKEN_KEY, token);
    isDemoMode = false;
    setDemoChrome();
    showAuthError("");
    await loadCurrentUser();
    // A freshly authenticated account starts from live data only.
    snapshotCacheInfo = null;
    renderSnapshotCacheIndicator();
    await refreshAllData();
    showSection("overview");
  } catch (err) {
    showAuthError(err instanceof ApiWakeError
      ? apiErrorMessage(err, "Sign in")
      : (err.message || "Sign in failed"));
  }
}

async function handleAdminRegister(event) {
  event.preventDefault();
  const payload = {
    username: document.getElementById("reg-username")?.value?.trim().toLowerCase(),
    farm_name: document.getElementById("reg-farm")?.value?.trim(),
    password: document.getElementById("reg-password")?.value
  };
  let res;
  let data;
  try {
    ({ res, data } = await apiFetch(API.registerAdmin, { method: "POST", payload }));
  } catch (error) {
    showAuthError(apiErrorMessage(error, "Admin setup"));
    return;
  }
  if (!res.ok) {
    showAuthError(data.detail || `Admin setup failed (${res.status}).`);
    return;
  }
  if (data.access_token) localStorage.setItem(TOKEN_KEY, data.access_token);
  switchAuthTab("login");
  showAuthError(
    data.recovery_code
      ? `Admin created. Save this recovery code now: ${data.recovery_code}`
      : "Admin created. Sign in to continue."
  );
}

async function handleResetPassword(event) {
  event.preventDefault();
  const payload = {
    username: document.getElementById("reset-username")?.value?.trim(),
    recovery_code: document.getElementById("reset-recovery-code")?.value?.trim(),
    new_password: document.getElementById("reset-new-password")?.value
  };
  let res;
  let data;
  try {
    ({ res, data } = await apiFetch(API.resetPassword, { method: "POST", payload }));
  } catch (error) {
    showAuthError(apiErrorMessage(error, "Password reset"));
    return;
  }
  if (!res.ok) {
    showAuthError(data.detail || "Password reset failed.");
    return;
  }
  switchAuthTab("login");
  showAuthError(
    data.new_recovery_code
      ? `Password reset. New recovery code: ${data.new_recovery_code}`
      : "Password reset. Sign in with your new password."
  );
}

/* --------------------------- pond state helpers --------------------------- */

function findPond(pondId) {
  return ponds.find((pond) => String(pond.id) === String(pondId)) || null;
}

function selectedPond() {
  return findPond(selectedPondId) || ponds[0] || null;
}

function latestFor(pond) {
  if (!pond) return null;
  return latestPondCache.get(String(pond.id)) || null;
}

function pondFreshness(pond) {
  if (!pond) return null;
  if (isDemoMode && pond.demo) return minutesAgo(pond.demo.minutes);
  const latest = latestFor(pond);
  const stamps = (latest?.parameters || [])
    .map((param) => param.timestamp)
    .filter(Boolean)
    .sort();
  return stamps.length ? stamps[stamps.length - 1] : null;
}

/* Pond-level freshness follows the newest reading's own source type, so a pond
   fed only by test-kit readings gets the 24 hour window, not the sensor one. */
function pondFreshnessMeta(pond) {
  if (!pond) return getFreshnessMeta(null);
  if (isDemoMode && pond.demo) return getFreshnessMeta(minutesAgo(pond.demo.minutes));
  const readings = (latestFor(pond)?.parameters || []).filter((param) => param.timestamp);
  if (!readings.length) return getFreshnessMeta(null);
  const newest = readings.reduce((a, b) => (new Date(a.timestamp) >= new Date(b.timestamp) ? a : b));
  return getFreshnessMeta(newest.timestamp, {
    sourceType: freshnessSourceType(newest.reading_source || newest.input_method)
  });
}

/* Device heartbeat, deliberately separate from reading freshness: a pond can
   hold current test-kit readings while its sensor is dark, and vice versa. */
function pondHeartbeat(pond) {
  if (!pond) return null;
  if (isDemoMode && pond.demo) return minutesAgo(pond.demo.minutes);
  return latestFor(pond)?.last_device_reading_at || null;
}

function pondIsStale(pond) {
  if (!pond) return true;
  const latest = latestFor(pond);
  const hasValue = (latest?.parameters || []).some((param) => param.value !== null && param.value !== undefined);
  if (!hasValue) return true;
  return !pondFreshnessMeta(pond).isFresh;
}

/* One display status per pond: SAFE / ALERT / ENDANGERED / STALE. */
function pondStatus(pond) {
  const raw = String(pond?.health_status || "").toUpperCase();
  if (raw === "ENDANGERED") return "ENDANGERED";
  if (raw === "ALERT") return "ALERT";
  if (raw === "SAFE") return pondIsStale(pond) ? "STALE" : "SAFE";
  return "STALE";
}

function latestReadingSummary(pond) {
  const latest = latestFor(pond);
  const readings = latest?.parameters || [];
  if (isDemoMode && pond?.demo && !readings.length) {
    return `DO ${pond.demo.readings["Dissolved oxygen"]} mg/L`;
  }
  const oxygen = readings.find((param) => /dissolved oxygen/i.test(param.parameter_name || ""));
  if (oxygen && oxygen.value !== null && oxygen.value !== undefined) {
    return `DO ${oxygen.value} ${oxygen.unit || "mg/L"}`;
  }
  const measured = readings.find((param) => param.value !== null && param.value !== undefined);
  if (measured) return `${measured.label || measured.parameter_name} ${measured.value}`;
  return "No readings";
}

function stockSummary(pond) {
  const stocking = pond?.stocking || [];
  const fish = stocking.reduce((total, entry) => total + (Number(entry.quantity) || 0), 0);
  const biomass = stocking.reduce(
    (total, entry) => total + (Number(entry.quantity) || 0) * (Number(entry.average_weight_g) || 0),
    0
  ) / 1000;
  if (!fish) return "Stocking not recorded";
  return `${fish.toLocaleString()} fish · ${biomass.toFixed(1)} kg est.`;
}

/* ------------------------------- fetchers ------------------------------- */

function safeId(value) {
  return String(value ?? "").replace(/[^A-Za-z0-9_-]/g, "");
}

function buildDemoLatest(pond) {
  const demo = pond.demo;
  const timestamp = minutesAgo(demo.minutes);
  const stale = !getFreshnessMeta(timestamp).isFresh;
  const parameters = Object.entries(demo.readings).map(([name, value]) => {
    const bands = PARAMETER_BANDS[name];
    let status = "Safe";
    if (stale) {
      status = "Incomplete";
    } else if (bands && (value < bands.safe[0] || value > bands.safe[1])) {
      status = (value < bands.warn[0] || value > bands.warn[1]) ? "Danger" : "Warning";
    }
    return {
      parameter_id: name.toLowerCase().replace(/[^a-z]+/g, "_"),
      parameter_name: name,
      label: name,
      unit: bands?.unit || "",
      value,
      timestamp,
      reading_source: "demo",
      stale,
      status,
      safe_range: bands ? `${bands.safe[0]}–${bands.safe[1]} ${bands.unit}`.trim() : null,
      warning_range: bands ? `${bands.warn[0]}–${bands.warn[1]} ${bands.unit}`.trim() : null
    };
  });
  return {
    pond_id: pond.id,
    pond_name: pond.name,
    fish_species: pond.fish_species,
    growth_stage: pond.growth_stage,
    health_status: pond.health_status,
    last_device_reading_at: timestamp,
    assessment: {
      status: pond.health_status,
      problem_description: demo.note,
      possible_effect: null,
      suggested_solution: null
    },
    parameters
  };
}

async function fetchPonds() {
  if (isDemoMode) {
    ponds = structuredClone(demoPonds);
  } else {
    let data;
    try {
      const result = await apiFetch(API.ponds);
      if (!result.res.ok) throw new Error(`Failed to load ponds (${result.res.status}).`);
      data = result.data;
    } catch (error) {
      // A cold start or outage still leaves the operator the last known snapshot.
      const cached = readSnapshotCache();
      if (cached) {
        ponds = cached.ponds;
        latestPondCache.clear();
        Object.entries(cached.readings || {}).forEach(([key, value]) => latestPondCache.set(key, value));
        setSnapshotCacheInfo(cached.savedAt);
        if (cached.selectedPondId) selectedPondId = cached.selectedPondId;
        if (!ponds.some((pond) => String(pond.id) === String(selectedPondId))) {
          selectedPondId = ponds.length ? String(ponds[0].id) : "";
        }
        populatePondSelectors();
        return;
      }
      throw error;
    }
    // The API never sends demo fixtures; filtering keeps a stray clone out of live state.
    ponds = (Array.isArray(data) ? data : []).filter((pond) => pond && !pond.demo);
  }
  if (!ponds.some((pond) => String(pond.id) === String(selectedPondId))) {
    selectedPondId = ponds.length ? String(ponds[0].id) : "";
  }
  populatePondSelectors();
}

/* One bounded request per pond, so triage can show freshness without N+1 spam. */
async function refreshPondLatest() {
  latestPondCache.clear();
  historyCache.clear();
  if (isDemoMode) {
    ponds.forEach((pond) => latestPondCache.set(String(pond.id), buildDemoLatest(pond)));
    return;
  }
  let succeeded = 0;
  await Promise.allSettled(ponds.slice(0, MAX_PONDS_FOR_LATEST).map(async (pond) => {
    try {
      const { res, data } = await apiFetch(API.pondLatest(pond.id));
      if (!res.ok) return;
      latestPondCache.set(String(pond.id), data);
      succeeded += 1;
    } catch {
      /* One pond failing must not blank the others. */
    }
  }));
  // Keep the last known values if the live endpoints are still waking; only
  // label them as cached while that fallback is what the operator is seeing.
  if (succeeded) {
    saveSnapshotCache();
    snapshotCacheInfo = null;
    renderSnapshotCacheIndicator();
  } else if (ponds.length) {
    const cached = readSnapshotCache();
    if (cached) {
      for (const [pondId, reading] of Object.entries(cached.readings || {})) {
        if (ponds.some((pond) => String(pond.id) === String(pondId))) {
          latestPondCache.set(String(pondId), reading);
        }
      }
      setSnapshotCacheInfo(cached.savedAt);
    }
  }
}

async function fetchDevices() {
  showDevicesError("");
  if (isDemoMode) {
    devices = structuredClone(demoDevices);
    renderDevices();
    return;
  }
  try {
    const { res, data } = await apiFetch(API.devices);
    if (!res.ok) {
      devices = [];
      renderDevices();
      if (!WAKE_STATUSES.has(res.status)) showDevicesError(`Devices could not be loaded (${res.status}).`);
      return;
    }
    // GET /api/devices/ answers with a bare list; tolerate a { devices } envelope.
    devices = Array.isArray(data) ? data : (Array.isArray(data?.devices) ? data.devices : []);
    renderDevices();
  } catch (error) {
    devices = [];
    renderDevices();
    if (!(error instanceof ApiWakeError)) showDevicesError("Devices could not be loaded. Check your connection.");
  }
}

async function fetchNotifications() {
  if (isDemoMode) {
    notifications = structuredClone(demoNotifications);
    renderNotifications();
    return;
  }
  try {
    const { res, data } = await apiFetch(API.notifications);
    if (!res.ok) {
      notifications = [];
      renderNotifications();
      return;
    }
    notifications = Array.isArray(data) ? data : [];
  } catch {
    notifications = [];
  }
  renderNotifications();
}

async function fetchStaff() {
  if (isDemoMode) {
    staffMembers = [
      { id: 1, full_name: "Demo Manager", username: "demo_manager", role: "manager" },
      { id: 2, full_name: "Demo Farmer", username: "demo_farmer", role: "farmer" }
    ];
    renderStaff(staffMembers);
    renderStaffOptions();
    return;
  }
  if (!isAdmin()) {
    staffMembers = [];
    renderStaff([]);
    renderStaffOptions();
    return;
  }
  try {
    const { res, data } = await apiFetch(API.staff);
    if (!res.ok) {
      staffMembers = [];
    } else {
      staffMembers = Array.isArray(data) ? data : [];
    }
  } catch {
    staffMembers = [];
  }
  renderStaff(staffMembers);
  renderStaffOptions();
}

async function fetchSecurityEvents() {
  const list = document.getElementById("security-events-list");
  if (!list) return;
  if (isDemoMode) {
    list.innerHTML = `<p class="text-sm opacity-75">Demo mode shows no ingest security events.</p>`;
    return;
  }
  if (!isAdmin()) {
    list.innerHTML = `<p class="text-sm opacity-75">Admin privileges are required to view security events.</p>`;
    return;
  }
  try {
    const { res, data: events } = await apiFetch(API.securityEvents);
    if (!res.ok) {
      list.innerHTML = `<p class="text-sm opacity-75">Security events are unavailable right now (${res.status}).</p>`;
      return;
    }
    list.innerHTML = (Array.isArray(events) ? events : []).map((event) => `
      <article class="notification-card" data-severity="ENDANGERED">
        <div class="flex items-center justify-between gap-2">
          <span class="font-bold text-sm font-mono">${escapeHtml(event.event_type)}</span>
          <span class="freshness">${event.time ? escapeHtml(formatFreshness(event.time)) : ""}</span>
        </div>
        <p class="text-xs opacity-85 mt-1">${escapeHtml(event.details || "")}</p>
        <p class="text-xs font-mono opacity-75 mt-1">Device: ${escapeHtml(event.device_id_attempted || "—")} · IP: ${escapeHtml(event.source_ip || "—")}</p>
      </article>
    `).join("") || `<p class="text-sm opacity-75">No device security events recorded.</p>`;
  } catch {
    list.innerHTML = `<p class="text-sm opacity-75">Security events could not be loaded. Check your connection.</p>`;
  }
}

async function fetchReferences() {
  const note = document.getElementById("references-note");
  if (isDemoMode) {
    referenceCatalog = [];
    renderReferences();
    if (note) note.textContent = "Demo mode uses the built-in Catfish and Tilapia reference ranges.";
    return;
  }
  try {
    const { res, data: catalog } = await apiFetch(API.references);
    if (!res.ok) throw new Error(`References unavailable (${res.status})`);
    referenceCatalog = Array.isArray(catalog) ? catalog : [];
    renderReferences();
    if (note) {
      note.textContent = referenceCatalog.length
        ? "Reference ranges are read from the fish species database."
        : "The species database returned no limits; built-in ranges are shown instead.";
    }
  } catch {
    referenceCatalog = [];
    renderReferences();
    if (note) note.textContent = "Live reference data is unavailable; built-in Catfish and Tilapia ranges are shown instead.";
  }
}

function renderSpeciesOptions(selectedId = "") {
  const catalog = speciesCatalog
    .map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.display_name)}</option>`)
    .join("");
  const registerSelect = document.getElementById("wizard-pond-species");
  if (registerSelect) {
    registerSelect.innerHTML = `<option value="">Species: assign after saving</option>${catalog}`;
  }
  const assignSelect = document.getElementById("assign-species");
  if (assignSelect) {
    assignSelect.innerHTML = `<option value="">Species: keep current</option>${catalog}`;
    if (selectedId) assignSelect.value = selectedId;
  }
}

async function fetchSpecies() {
  if (isDemoMode) {
    speciesCatalog = [];
    renderSpeciesOptions();
    return;
  }
  try {
    const { res, data: species } = await apiFetch(API.species);
    if (!res.ok) return;
    speciesCatalog = Array.isArray(species) ? species : [];
    renderSpeciesOptions();
  } catch {
    /* The pond form still works without a species; assignment can follow later. */
  }
}

/* ------------------------------- renderers ------------------------------- */

function populatePondSelectors() {
  const targets = [
    "overview-pond-select",
    "monitor-pond-select",
    "manual-pond-id",
    "device-pond-id",
    "provision-pond-id",
    "records-pond-id",
    "assign-pond-id",
    "calib-pond-id"
  ];
  targets.forEach((id) => {
    const select = document.getElementById(id);
    if (!select) return;
    select.innerHTML = ponds.length
      ? ponds.map((pond) => `<option value="${escapeHtml(safeId(pond.id))}">${escapeHtml(pond.name)}</option>`).join("")
      : `<option value="">No ponds registered</option>`;
    if (selectedPondId) select.value = safeId(selectedPondId);
  });
  renderWizardPondChoice();
  renderCalibrationReadout();
}

/* Empty-farm onboarding leads with Create pond / Pair device; the sample preview
   is the quiet secondary and only appears while there is nothing live to triage. */
function updateTopbarPondPill() {
  const pill = document.getElementById("topbar-selected-pond");
  if (!pill) return;
  const pond = selectedPond();
  if (!pond) {
    pill.textContent = "No pond selected";
    return;
  }
  const code = pond.pond_id_code || pond.id;
  pill.textContent = `${code} · ${pond.name}`;
}

function renderOnboarding() {
  const empty = ponds.length === 0;
  setHidden("onboarding-banner", !empty);
  if (!empty) return;
  setText("onboarding-title", isDemoMode ? "Demo farm is empty" : "No ponds registered yet");
  setText("onboarding-copy", isDemoMode
    ? "Exit the demo to create a pond or pair a sensor."
    : "Create your first pond or pair a sensor to start live monitoring. Sample data stays a read-only preview.");
}

function renderAttentionAlerts() {
  const container = document.getElementById("attention-alerts-strip");
  if (!container) return;
  if (!ponds.length && !notifications.length) {
    container.innerHTML = "";
    return;
  }
  const openAlerts = notifications
    .map(normalizeNotification)
    .filter((alert) => alert.isOpen && alert.lifecycleState !== "resolved");

  const severityOrder = (alert) => {
    if (alert.sanity?.level !== "ok") return 2;
    if (HIGH_SEVERITIES.has(alert.severity)) return 0;
    if (alert.severity === "ALERT" || alert.severity === "WARNING") return 1;
    return 3;
  };
  openAlerts.sort((a, b) => severityOrder(a) - severityOrder(b));

  const criticalOrWarning = openAlerts.slice(0, 4);
  if (!criticalOrWarning.length) {
    const stalePonds = ponds.filter((pond) => pondStatus(pond) === "STALE");
    if (stalePonds.length) {
      container.innerHTML = stalePonds.slice(0, 3).map((pond) => `
        <article class="attention-card attention-card--stale">
          <div class="attention-card-head">
            <span class="attention-card-title">${escapeHtml(pond.name)}</span>
            ${statusBadge("STALE")}
          </div>
          <p class="attention-card-meta">${escapeHtml(pond.fish_species || "Species unassigned")} · Current pond conditions cannot be confirmed because readings are old or missing.</p>
          <div class="attention-card-rec"><strong>Recommended action:</strong> Check sensor power/connectivity or record a manual test-kit reading.</div>
          <div class="attention-card-actions">
            <button type="button" onclick="handlePondSelectorChange('${safeId(pond.id)}'); showSection('monitoring');" class="cta-primary btn-sm">View Pond</button>
            <button type="button" onclick="handlePondSelectorChange('${safeId(pond.id)}'); showSection('manual-entry');" class="btn-secondary btn-sm">Log Manual Test</button>
          </div>
        </article>`).join("");
      return;
    }
    container.innerHTML = `
      <div class="attention-card" style="border-left-color:var(--safe);background:var(--safe-bg);border-color:var(--safe-border);">
        <div class="attention-card-head">
          <span class="attention-card-title">✓ No urgent alerts right now</span>
          <span class="rsr-badge rsr-state--safe">✓ All clear</span>
        </div>
        <p class="attention-card-meta">Continue routine monitoring and keep sensors online to verify pond safety.</p>
      </div>`;
    return;
  }

  container.innerHTML = criticalOrWarning.map((alert) => {
    const isSanity = alert.sanity?.level !== "ok";
    const cardTone = isSanity ? "stale" : HIGH_SEVERITIES.has(alert.severity) ? "critical" : "warning";
    const sevBadge = isSanity
      ? sanityBadge(alert.sanity)
      : statusBadge(HIGH_SEVERITIES.has(alert.severity) ? "CRITICAL" : "WARNING");
    const pondObj = alert.pondId ? findPond(alert.pondId) : null;
    const speciesLabel = pondObj?.fish_species || "";
    const meta = getFreshnessMeta(alert.timestamp, { sourceType: freshnessSourceType(alert.source) });
    const ackLabel = alert.lifecycleState === "acknowledged"
      ? `Acknowledged${alert.acknowledgedBy ? ` by ${alert.acknowledgedBy}` : ""}`
      : alert.lifecycleState === "snoozed"
        ? "Snoozed"
        : "Needs acknowledgement";
    return `
      <article class="attention-card attention-card--${cardTone}">
        <div class="attention-card-head">
          <span class="attention-card-title">${escapeHtml(alert.pondName || "Farm Alert")}${speciesLabel ? ` · ${escapeHtml(speciesLabel)}` : ""}</span>
          ${sevBadge}
        </div>
        <p class="attention-card-meta">
          <strong>${escapeHtml(formatParameterLabel(alert.parameter))}</strong>
          ${alert.actual ? ` · Reading: <strong class="tnum">${escapeHtml(alert.actual)}</strong>` : ""}
          ${alert.recommended ? ` · Limit: <span class="tnum">${escapeHtml(alert.recommended)}</span>` : ""}
        </p>
        <p class="attention-card-meta tnum">
          ${escapeHtml(formatFreshness(alert.timestamp))} (${escapeHtml(formatTimestamp(alert.timestamp))}) · ${escapeHtml(meta.state === "NO_DATA" ? "No timestamp" : meta.label)} · <strong>${escapeHtml(ackLabel)}</strong>
        </p>
        ${alert.action ? `<div class="attention-card-rec"><strong>Recommended action:</strong> ${escapeHtml(alert.action)}</div>` : ""}
        <div class="attention-card-actions">
          ${alert.pondId ? `<button type="button" onclick="handlePondSelectorChange('${safeId(alert.pondId)}'); showSection('monitoring');" class="cta-primary btn-sm">View Pond</button>` : ""}
          ${alert.canAct && alert.lifecycleState !== "acknowledged" ? `<button type="button" onclick="acknowledgeAlert('${alert.alertKind}','${safeId(alert.id)}')" class="btn-secondary btn-sm">Acknowledge</button>` : ""}
          ${alert.pondId ? `<button type="button" onclick="handlePondSelectorChange('${safeId(alert.pondId)}'); showSection('pond-records');" class="btn-secondary btn-sm">View History</button>` : `<button type="button" onclick="showSection('notifications')" class="btn-secondary btn-sm">View All Alerts</button>`}
        </div>
      </article>`;
  }).join("");
}

function renderTriage() {
  renderAttentionAlerts();
  const strip = document.getElementById("triage-strip");
  if (!strip) return;
  if (!ponds.length) {
    strip.innerHTML = emptyStateHtml(
      "≈",
      "No ponds registered yet",
      "Add your first pond to begin monitoring water quality and sensor freshness.",
      `<button type="button" onclick="showSection('ponds-manage')" class="cta-primary btn-sm">Create First Pond</button>`
    );
    setText("triage-headline", "Nothing to review yet");
    return;
  }

  const rank = { ENDANGERED: 0, ALERT: 1, STALE: 2, SAFE: 3 };
  const ranked = [...ponds].sort((a, b) => rank[pondStatus(a)] - rank[pondStatus(b)]);
  const counts = ranked.reduce((acc, pond) => {
    const status = pondStatus(pond);
    acc[status] = (acc[status] || 0) + 1;
    return acc;
  }, {});
  const summary = [
    ["ENDANGERED", "critical"],
    ["ALERT", "warning"],
    ["STALE", "stale data"],
    ["SAFE", "safe"]
  ]
    .filter(([status]) => counts[status])
    .map(([status, label]) => `${counts[status]} ${label}`);
  setText("triage-headline", summary.length ? summary.join(" · ") : "No ponds registered yet");

  strip.innerHTML = ranked.map((pond) => {
    const status = pondStatus(pond);
    const selected = String(pond.id) === String(selectedPondId);
    const meta = pondFreshnessMeta(pond);
    const heartbeat = getFreshnessMeta(pondHeartbeat(pond), { sourceType: "heartbeat" });
    const latest = latestFor(pond);
    const note = latest?.assessment?.problem_description
      || (meta.isFresh ? "Conditions are monitored normally." : "Current pond conditions cannot be confirmed.");
    const spark = isDemoMode && pond.demo
      ? buildSparklineSvg(demoHistorySeries(pond, "Dissolved oxygen"), status)
      : buildSparklineSvg(historyCache.get(`${pond.id}|Dissolved oxygen|${timeframe}`), status);
    return `
      <button type="button"
              class="triage-card triage-card--${status.toLowerCase()}${selected ? " is-selected" : ""}"
              onclick="handlePondSelectorChange('${safeId(pond.id)}')"
              aria-pressed="${selected}">
        <span class="triage-card-top">
          <span>
            <span class="triage-card-name block">${escapeHtml(pond.name)}</span>
            <span class="triage-card-meta">${escapeHtml(pond.pond_id_code || pond.id)} · ${escapeHtml(pond.fish_species || "Species unassigned")}</span>
          </span>
          <span class="triage-card-flags">${statusBadge(status)}</span>
        </span>
        <span class="pond-card-hero">
          <span class="pond-card-value${meta.isFresh ? "" : " reading--stale"}">${escapeHtml(latestReadingSummary(pond))}</span>
          <span style="width:92px;flex-shrink:0">${spark}</span>
        </span>
        <span class="pond-card-note">${escapeHtml(note)}</span>
        <span class="triage-card-top">
          ${freshnessBadge(meta)}
          <span class="triage-card-meta">Sensor ${escapeHtml(heartbeat.state === "NO_DATA" ? "never connected" : formatFreshness(pondHeartbeat(pond)))}</span>
        </span>
      </button>`;
  }).join("");
}

function renderOverviewSnapshot() {
  const pond = selectedPond();
  const inspectBtn = document.getElementById("overview-inspect-button");
  if (!pond) {
    setText("overview-pond-title", "No pond selected");
    setText("overview-pond-code", "NO POND SELECTED");
    setText("overview-pond-species", "Species unassigned");
    setText("overview-latest-value", "No readings yet");
    setText("overview-latest-meta", "Register a pond to start tracking readings.");
    setText("overview-pond-status-note", "Triage appears here once a pond reports a reading.");
    const emptyStatus = document.getElementById("overview-pond-status");
    if (emptyStatus) {
      emptyStatus.textContent = "⊘ NO POND";
      emptyStatus.className = "rsr-badge rsr-state--unavailable";
    }
    if (inspectBtn) inspectBtn.disabled = true;
    setFreshnessChip("overview-latest-freshness", null);
    setText("overview-last-seen", "Last reading — · Last sensor connection: never");
    updateTopbarPondPill();
    return;
  }

  const status = pondStatus(pond);
  const latest = latestFor(pond);
  const readings = latest?.parameters || [];
  const oxygen = readings.find((param) => /dissolved oxygen/i.test(param.parameter_name || ""));
  const ph = readings.find((param) => /^ph$/i.test(param.parameter_name || ""));
  const temp = readings.find((param) => /temperature/i.test(param.parameter_name || ""));
  const meta = pondFreshnessMeta(pond);
  const heartbeat = getFreshnessMeta(pondHeartbeat(pond), { sourceType: "heartbeat" });

  setText("overview-pond-title", pond.name);
  setText("overview-pond-code", pond.pond_id_code || pond.id);
  setText("overview-pond-species", pond.fish_species || "Species unassigned");
  setText("overview-latest-value", oxygen && oxygen.value !== null && oxygen.value !== undefined
    ? `${oxygen.value} ${oxygen.unit || "mg/L"} DO`
    : latestReadingSummary(pond));
  setText("overview-latest-meta", [
    ph ? `pH ${ph.value}` : null,
    temp ? `Temp ${temp.value} ${temp.unit || "°C"}` : null,
    meta.isFresh ? `Updated ${formatFreshness(pondFreshness(pond))}` : "Reading is outdated — verify pond directly"
  ].filter(Boolean).join(" · ") || "No sensor or test-kit reading available.");
  const latestValueEl = document.getElementById("overview-latest-value");
  if (latestValueEl) latestValueEl.classList.toggle("reading--stale", !meta.isFresh);
  setFreshnessChip("overview-latest-freshness", meta);
  setText("overview-last-seen", `Updated ${formatTimestamp(pondFreshness(pond))} · Last sensor connection: ${heartbeat.state === "NO_DATA" ? "never" : formatFreshness(pondHeartbeat(pond))}`);

  const statusEl = document.getElementById("overview-pond-status");
  if (statusEl) {
    statusEl.textContent = `${displayStatusIcon(status)} ${displayStatusLabel(status)}`;
    statusEl.className = `rsr-badge ${statusStateClass(status)}`;
  }
  setText("overview-pond-status-note",
    (pondSanity(pond).level !== "ok"
      ? "SENSOR DATA ISSUE — "
      : meta.isFresh
        ? ""
        : meta.state === "STALE"
          ? "Stale data — current conditions cannot be confirmed. "
          : "No current data — ")
    + (latest?.assessment?.problem_description
      || `${pond.growth_stage || "unassigned"} stage · ${stockSummary(pond)}`));
  if (inspectBtn) inspectBtn.disabled = false;
  updateTopbarPondPill();
  renderExplainHint();
}

function renderScaleAndRippleHero() {
  const container = document.getElementById("rsr-hero-container");
  if (!container) return;
  const pond = selectedPond();
  if (!pond) {
    container.innerHTML = `<div class="rsr-hero-panel"><p class="text-sm opacity-75">Select a pond, or enable Demo Mode, to inspect the living pond instrument.</p></div>`;
    return;
  }
  const latest = latestFor(pond);
  const readings = latest?.parameters || [];
  const oxygen = readings.find((param) => /dissolved oxygen/i.test(param.parameter_name || ""));
  const doValue = oxygen && oxygen.value !== null && oxygen.value !== undefined ? oxygen.value : null;
  const status = pondStatus(pond);
  const meta = pondFreshnessMeta(pond);
  const heartbeat = getFreshnessMeta(pondHeartbeat(pond), { sourceType: "heartbeat" });
  const lastSeen = formatTimestamp(pondFreshness(pond));

  /* The instrument may only look live when it IS live: never in demo mode, and
     never on a reading outside its freshness window. Everything else falls back
     to a static panel that says exactly why. */
  const doSanity = evaluateSanity("Dissolved oxygen", doValue);
  const liveTelemetry = !isDemoMode && readings.length > 0 && meta.isFresh && doValue !== null && doSanity.level === "ok";
  if (!liveTelemetry) {
    const preview = isDemoMode;
    const reason = preview
      ? "Sample values from the read-only demo farm. Nothing here was measured, so this is not live telemetry."
      : doSanity.level !== "ok"
        ? "The newest dissolved-oxygen reading failed a sanity check, so a column profile drawn from it would be misleading."
        : meta.state === "STALE"
          ? "The last reading is past its freshness window, so any column profile would be a guess."
          : "There is no current dissolved-oxygen reading, so there is no column profile to draw.";
    const previewValues = preview
      ? `DO ${pond.demo?.readings?.["Dissolved oxygen"] ?? "—"} mg/L · pH ${pond.demo?.readings?.pH ?? "—"} · temp ${pond.demo?.readings?.Temperature ?? "—"} °C. ${pond.demo?.note || ""}`
      : "Record a test-kit reading or check the sensor; this panel returns to live column telemetry once a current reading lands.";
    container.innerHTML = `
      <div class="rsr-hero-panel rsr-hero-panel--static">
        <div class="rsr-hero-card">
          <div class="flex items-center justify-between gap-2">
            <div class="text-xs font-bold uppercase tracking-widest opacity-75">${preview ? "Simulated Preview" : "No recent sensor readings"}</div>
            ${freshnessBadge(meta)}
          </div>
          <h4 class="text-xl font-bold mt-3">${preview ? "Simulated Preview" : "Waiting for current readings"}</h4>
          <p class="text-sm mt-2 leading-relaxed">${escapeHtml(reason)}</p>
          <div class="text-xs font-mono mt-3 opacity-80 tnum">Last known reading ${escapeHtml(lastSeen)} · heartbeat ${escapeHtml(heartbeat.state === "NO_DATA" ? "never" : heartbeat.label)}</div>
        </div>
        <div class="rsr-hero-card">
          <div class="text-xs font-bold uppercase tracking-widest opacity-75">${preview ? "Sample values (not measured)" : "How to restore live telemetry"}</div>
          <p class="text-sm mt-2 leading-relaxed">${escapeHtml(previewValues)}</p>
          <div class="flex flex-wrap gap-2 mt-4">
            <button type="button" onclick="showSection('manual-entry')" class="cta-primary px-4 py-2 rounded-full text-xs font-bold">Manual Test Entry</button>
            <button type="button" onclick="showSection('ponds-manage')" class="px-4 py-2 rounded-full text-xs font-bold border">Pond &amp; Devices</button>
          </div>
        </div>
      </div>`;
    return;
  }

  const stratNote = doValue >= 6
    ? "Well-mixed column; surface and mid-depth oxygen remain supportive."
    : "Watch stratification; verify aeration before evening.";

    container.innerHTML = `
      <div class="rsr-hero-panel">
        <div class="rsr-hero-card">
          <div class="text-xs font-bold uppercase tracking-widest" style="color:var(--muted)">Dissolved oxygen</div>
          <div class="text-4xl font-mono font-bold mt-2">${escapeHtml(doValue)} <span class="text-base" style="color:var(--muted)">mg/L</span></div>
          <div class="mt-3">${statusBadge(status)}</div>
        </div>
        <div class="rsr-hero-card">
          <div class="text-xs font-bold uppercase tracking-widest" style="color:var(--muted)">Column condition note</div>
          <p class="text-sm mt-2 leading-relaxed">${escapeHtml(stratNote)}</p>
          <div class="text-xs font-mono mt-3 tnum" style="color:var(--muted)">${escapeHtml(pond.fish_species || "Species unassigned")} · ${escapeHtml(pond.growth_stage || "stage unassigned")} · updated <span class="freshness">${escapeHtml(formatFreshness(pondFreshness(pond)))}</span> (${escapeHtml(lastSeen)})</div>
        </div>
      </div>`;
}

function renderParameterCards() {
  const grid = document.getElementById("parameter-cards-grid");
  if (!grid) return;
  const pond = selectedPond();
  if (!pond) {
    grid.innerHTML = `<div class="col-span-full">${emptyStateHtml("≈", "No pond selected", "Select a pond above to inspect its water-quality readings and configured limits.")}</div>`;
    return;
  }
  const latest = latestFor(pond);
  const readings = latest?.parameters || [];
  if (!readings.length) {
    grid.innerHTML = `<div class="col-span-full">${emptyStateHtml("⊘", `No readings received from ${pond.name} yet`, "Check that the sensor is powered on and connected. Pond health cannot be confirmed until valid data arrives.", `<button type="button" onclick="showSection('manual-entry')" class="cta-primary btn-sm">Log Manual Test</button><button type="button" onclick="showSection('ponds-manage')" class="btn-secondary btn-sm">Check Sensors</button>`)}</div>`;
    return;
  }
  grid.innerHTML = readings.map((param) => {
    const rawName = param.label || param.parameter_name;
    const displayName = formatParameterLabel(rawName);
    const meta = getFreshnessMeta(param.timestamp, {
      sourceType: freshnessSourceType(param.reading_source || param.input_method)
    });
    const sanity = evaluateSanity(rawName, param.value);
    const flagged = sanity.level !== "ok";
    const cardState = flagged || !meta.isFresh
      ? "stale"
      : String(param.status || "").toUpperCase() === "DANGER"
        ? "danger"
        : String(param.status || "").toUpperCase() === "WARNING"
          ? "warning"
          : String(param.status || "").toUpperCase() === "SAFE"
            ? "safe"
            : "stale";
    const badgeHtml = flagged
      ? sanityBadge(sanity)
      : !meta.isFresh && param.value !== null && param.value !== undefined
        ? statusBadge(meta.state === "STALE" ? "STALE" : "NO_DATA")
        : statusBadge(param.status || "NO_DATA");
    const histKey = `${pond.id}|${rawName}|${timeframe}`;
    const cachedSeries = historyCache.get(histKey);
    const sparkline = isDemoMode && pond.demo && (!cachedSeries || !cachedSeries.length)
      ? buildSparklineSvg(demoHistorySeries(pond, rawName), param.status)
      : buildSparklineSvg(cachedSeries, param.status);

    return `
    <article class="param-card param-card--${cardState}">
      <div class="flex items-start justify-between gap-2">
        <div class="text-xs font-extrabold uppercase tracking-wider" style="color:var(--muted)">${escapeHtml(displayName)}</div>
        ${badgeHtml}
      </div>
      <div class="param-value-row">
        <div class="pond-metric text-3xl font-mono font-bold${meta.isFresh && !flagged ? "" : " reading--stale"}">${param.value === null || param.value === undefined ? "—" : escapeHtml(param.value)}<span class="param-unit">${escapeHtml(param.unit || "")}</span></div>
        ${trendIndicator(param.trend)}
      </div>
      ${sparkline}
      <div class="triage-card-meta">Configured range: <strong>${escapeHtml(param.safe_range || "not configured")}</strong></div>
      <div class="flex flex-wrap items-center justify-between gap-2 mt-1">
        ${freshnessBadge(meta)}
        <span class="freshness tnum">${escapeHtml(param.timestamp ? formatTimestamp(param.timestamp) : "No timestamp")}</span>
      </div>
      ${sanityNote(sanity)}
      ${meta.isFresh ? "" : `<p class="freshness-note freshness-note--${meta.state.toLowerCase()}">${meta.state === "STALE" ? "Last known reading — current condition cannot be confirmed." : "No recent reading available — check sensor or log manual test."}</p>`}
    </article>`;
  }).join("");
}

function populateSpeciesFilter() {
  const select = document.getElementById("pond-species-filter");
  if (!select) return;
  const current = select.value || "all";
  const species = [...new Set(ponds.map((p) => String(p.fish_species || "").trim()).filter(Boolean))].sort();
  select.innerHTML = `<option value="all">All Species</option>`
    + species.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join("");
  select.value = species.includes(current) ? current : "all";
}

function filterPondsByKpi(status) {
  const select = document.getElementById("pond-status-filter");
  if (select) select.value = status || "all";
  renderPonds();
  document.getElementById("pond-health-table-body")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function clearPondFilters() {
  const search = document.getElementById("pond-health-search");
  const status = document.getElementById("pond-status-filter");
  const species = document.getElementById("pond-species-filter");
  const sort = document.getElementById("pond-sort-select");
  if (search) search.value = "";
  if (status) status.value = "all";
  if (species) species.value = "all";
  if (sort) sort.value = "severity";
  renderPonds();
}

function filterAndSortPonds(list, { query = "", status = "all", species = "all", sort = "severity" } = {}) {
  const q = String(query).trim().toLowerCase();
  const filtered = list.filter((pond) => {
    const pStatus = pondStatus(pond);
    if (status !== "all" && pStatus !== status) return false;
    if (species !== "all" && String(pond.fish_species || "").trim() !== species) return false;
    if (!q) return true;
    return [
      pond.pond_id_code, pond.name, pond.fish_species, pond.health_status, pStatus, displayStatusLabel(pStatus)
    ].some((value) => String(value || "").toLowerCase().includes(q));
  });
  const rank = { ENDANGERED: 0, ALERT: 1, STALE: 2, SAFE: 3 };
  return [...filtered].sort((a, b) => {
    if (sort === "name") return String(a.name || "").localeCompare(String(b.name || ""));
    if (sort === "freshness") {
      const ta = Date.parse(pondFreshness(a) || "") || 0;
      const tb = Date.parse(pondFreshness(b) || "") || 0;
      return ta - tb;
    }
    return (rank[pondStatus(a)] ?? 9) - (rank[pondStatus(b)] ?? 9);
  });
}

function formatKeyReadingsCell(pond) {
  const latest = latestFor(pond);
  const params = latest?.parameters || [];
  if (!params.length && isDemoMode && pond?.demo?.readings) {
    return Object.entries(pond.demo.readings).slice(0, 3).map(([k, v]) => `${k === "Dissolved oxygen" ? "DO" : k}: ${v}`).join(" · ");
  }
  const picks = [
    ["DO", (p) => /dissolved oxygen/i.test(p.parameter_name || "")],
    ["pH", (p) => /^ph$/i.test(p.parameter_name || "")],
    ["Temp", (p) => /temperature/i.test(p.parameter_name || "")],
    ["NH₃", (p) => /ammonia,\s*total/i.test(p.parameter_name || "")]
  ];
  const parts = picks.map(([short, match]) => {
    const found = params.find(match);
    if (!found || found.value === null || found.value === undefined) return null;
    const unit = found.unit && short !== "pH" ? ` ${found.unit}` : "";
    return `${short} ${found.value}${unit}`;
  }).filter(Boolean);
  return parts.length ? parts.join(" · ") : "No readings yet";
}

function renderPonds() {
  populateSpeciesFilter();
  const query = (document.getElementById("pond-health-search")?.value || "").trim();
  const statusFilter = document.getElementById("pond-status-filter")?.value || "all";
  const speciesFilter = document.getElementById("pond-species-filter")?.value || "all";
  const sortBy = document.getElementById("pond-sort-select")?.value || "severity";
  const filtered = filterAndSortPonds(ponds, { query, status: statusFilter, species: speciesFilter, sort: sortBy });
  const hasFilters = Boolean(query) || statusFilter !== "all" || speciesFilter !== "all" || sortBy !== "severity";
  setHidden("clear-pond-filters-btn", !hasFilters);

  setText("pond-filter-summary", ponds.length
    ? `Showing ${filtered.length} of ${ponds.length} pond${ponds.length === 1 ? "" : "s"} · Sorted by ${sortBy === "name" ? "name (A–Z)" : sortBy === "freshness" ? "oldest data first" : "urgency (Critical → Warning → Stale → Safe)"}`
    : "No ponds registered yet.");

  const tbody = document.getElementById("pond-health-table-body");
  if (tbody) {
    tbody.innerHTML = filtered.length
      ? filtered.map((pond) => {
        const status = pondStatus(pond);
        const meta = pondFreshnessMeta(pond);
        const note = freshnessNote(meta);
        const rowCls = [
          String(pond.id) === String(selectedPondId) ? "is-selected-row" : "",
          status === "ENDANGERED" ? "is-critical-row" : ""
        ].filter(Boolean).join(" ");
        return `
          <tr class="${rowCls}">
            <td data-label="Pond" class="py-3 px-4">
              <div class="font-bold">${escapeHtml(pond.name)}</div>
              <div class="triage-card-meta">${escapeHtml(pond.pond_id_code || pond.id)}</div>
            </td>
            <td data-label="Species" class="py-3 px-4">${escapeHtml(pond.fish_species || "Unassigned")}</td>
            <td data-label="Key Readings" class="py-3 px-4 triage-card-meta${meta.isFresh ? "" : " reading--stale"}">${escapeHtml(formatKeyReadingsCell(pond))}</td>
            <td data-label="Data Freshness" class="py-3 px-4">
              ${freshnessBadge(meta)}
              <div class="freshness tnum mt-1">${escapeHtml(formatTimestamp(pondFreshness(pond)))}</div>
            </td>
            <td data-label="Status" class="py-3 px-4">
              ${statusBadge(status)}
              ${note ? `<div class="mt-1">${note}</div>` : ""}
            </td>
            <td data-label="Action" class="py-3 px-4 text-right">
              <button type="button" onclick="handlePondSelectorChange('${safeId(pond.id)}'); showSection('monitoring');" class="btn-secondary btn-sm">Inspect</button>
            </td>
          </tr>`;
      }).join("")
      : `<tr><td colspan="6" class="table-empty-cell py-6 px-4">${emptyStateHtml(
          ponds.length ? "⌕" : "≈",
          ponds.length ? "No ponds match your filters" : "No ponds registered yet",
          ponds.length ? "Try clearing the search text or status/species filters to see all registered ponds." : "Create your first pond to monitor water quality and alerts.",
          ponds.length ? `<button type="button" onclick="clearPondFilters()" class="btn-secondary btn-sm">Clear Filters</button>` : `<button type="button" onclick="showSection('ponds-manage')" class="cta-primary btn-sm">Create Pond</button>`
        )}</td></tr>`;
  }

  const setup = document.getElementById("farm-setup-ponds");
  if (setup) {
    setup.innerHTML = ponds.map((pond) => `
      <article class="p-4 rounded-xl border flex flex-wrap items-center justify-between gap-2" style="background:var(--rsr-track);border-color:var(--rsr-border)">
        <div>
          <div class="font-bold">${escapeHtml(pond.name)}</div>
          <div class="triage-card-meta">${escapeHtml(pond.growth_stage || "stage unassigned")} · ${escapeHtml(stockSummary(pond))}</div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          ${statusBadge(pondStatus(pond))}
          ${freshnessNote(pondFreshnessMeta(pond))}
        </div>
      </article>
    `).join("") || emptyStateHtml("≈", "No stocking records yet", "Assign a species and stocking details in Ponds & Sensors.");
  }

  const count = (status) => ponds.filter((pond) => pondStatus(pond) === status).length;
  const criticalCount = count("ENDANGERED");
  const warningCount = count("ALERT");
  const staleCount = count("STALE");
  const safeCount = count("SAFE");
  const offlineSensors = devices.filter((device) => {
    const hb = getFreshnessMeta(device.last_seen_at, { sourceType: "heartbeat" });
    return String(device.pairing_status || "").toLowerCase() === "paired" && hb.state !== "LIVE";
  }).length;

  setText("kpi-total", String(ponds.length));
  setText("kpi-safe", String(safeCount));
  setText("kpi-alert", String(warningCount));
  setText("kpi-endangered", String(criticalCount));
  setText("kpi-unavailable", String(staleCount));
  setText("kpi-offline-sensors", String(offlineSensors));

  /* Highlight active KPI filter card & urgent counts */
  const kpiMap = [
    ["kpi-btn-critical", "ENDANGERED", criticalCount],
    ["kpi-btn-warning", "ALERT", warningCount],
    ["kpi-btn-stale", "STALE", staleCount],
    ["kpi-btn-safe", "SAFE", safeCount],
    ["kpi-btn-total", "all", ponds.length]
  ];
  kpiMap.forEach(([id, key, val]) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    const active = statusFilter === key;
    btn.classList.toggle("is-active", active);
    btn.classList.toggle("has-items", val > 0 && (key === "ENDANGERED" || key === "ALERT"));
    btn.setAttribute("aria-pressed", String(active));
  });

  const newestHeartbeat = devices
    .map((device) => device.last_seen_at)
    .filter(Boolean)
    .sort((a, b) => new Date(a) - new Date(b))
    .pop() || null;
  const heartbeatMeta = getFreshnessMeta(newestHeartbeat, { sourceType: "heartbeat" });
  setText("kpi-last-seen", heartbeatMeta.state === "NO_DATA" ? "—" : formatFreshness(newestHeartbeat));
  setText("kpi-last-seen-stamp", heartbeatMeta.state === "NO_DATA" ? "no sensor connection yet" : formatTimestamp(newestHeartbeat));
  const heartbeatEl = document.getElementById("kpi-last-seen");
  if (heartbeatEl) heartbeatEl.className = `tnum kpi-freshness--${heartbeatMeta.state.toLowerCase()}`;
  updateLastSyncLabel();
}

function renderDevices() {
  const container = document.getElementById("devices-list");
  if (!container) return;
  if (!devices.length) {
    container.innerHTML = emptyStateHtml(
      "⊘",
      "No sensors connected yet",
      "Use Guided Setup above to generate one-time keys and pair a sensor to a pond."
    );
    return;
  }
  container.innerHTML = devices.map((device) => {
    const deviceId = safeId(device.device_id || device.code || "");
    const paired = String(device.pairing_status || "").toLowerCase() === "paired";
    const pondLabel = device.pond_name || device.pond_code || null;
    const pairingLabel = paired
      ? (pondLabel ? `Paired to ${pondLabel}` : "Paired (pond unassigned)")
      : "Unpaired";
    const heartbeat = getFreshnessMeta(device.last_seen_at, { sourceType: "heartbeat" });
    const calibration = calibrationRecordFor(device.pond_id);
    const calibrationChips = calibration
      ? [calibration.dissolved_oxygen, calibration.ph_ammonia].filter(Boolean).map((entry) => calibrationChip(entry)).join("")
      : "";
    const actions = [];
    if (device.can_issue_pairing_code) {
      actions.push(`<button type="button" onclick="issuePairingCode('${deviceId}')" class="btn-secondary btn-sm">New pairing code</button>`);
    }
    if (device.can_unpair_device) {
      actions.push(`<button type="button" onclick="unpairDevice('${deviceId}')" class="btn-secondary btn-danger-outline btn-sm">Unpair</button>`);
    }
    return `
      <article class="p-4 rounded-xl border space-y-2" style="background:var(--rsr-track);border-color:var(--rsr-border)">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="font-mono font-bold">${escapeHtml(device.device_id || "Unknown device")}</span>
          ${freshnessBadge(heartbeat)}
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <span class="pairing-chip ${paired ? "pairing-chip--paired" : "pairing-chip--unpaired"}">${escapeHtml(pairingLabel)}</span>
          <span class="triage-card-meta">Last sensor connection: <span class="tnum">${escapeHtml(heartbeat.state === "NO_DATA" ? "never" : formatFreshness(device.last_seen_at))}</span> · <span class="tnum">${escapeHtml(formatTimestamp(device.last_seen_at))}</span></span>
        </div>
        ${calibrationChips ? `<div class="flex flex-wrap items-center gap-2"><span class="calibration-label">${calibration?.persisted ? "Calibration · saved to server" : "Calibration · local, unverified"}</span>${calibrationChips}</div>` : ""}
        ${actions.length ? `<div class="flex flex-wrap gap-2">${actions.join("")}</div>` : ""}
      </article>`;
  }).join("");
}

const HIGH_SEVERITIES = new Set(["HIGH", "CRITICAL", "ENDANGERED", "DANGER"]);

/* One row shape for pond notifications, sensor alerts and security events. */
function normalizeNotification(item) {
  const id = String(item?.id ?? "");
  const security = Boolean(item?.source_ip || item?.device_id_attempted);
  const sensor = !security && (id.startsWith("sensor-alert-") || Boolean(item?.alert_status || item?.device_id));
  const severity = String(item?.severity || (security ? "HIGH" : "ALERT")).toUpperCase();
  const isOpen = item?.alert_status
    ? String(item.alert_status).toLowerCase() === "open"
    : !(item?.is_read || item?.read);
  const alertKind = security ? "security" : String(item?.alert_kind || (sensor ? "sensor" : "notification"));
  const lifecycle = item?.lifecycle || {};
  const lifecycleState = String(
    lifecycle.state || (isOpen ? "active" : "resolved")
  ).toLowerCase();
  return {
    id,
    kind: security ? "security" : sensor ? "sensor" : "pond",
    alertKind,
    severity,
    isOpen,
    high: HIGH_SEVERITIES.has(severity),
    lifecycleState,
    acknowledgedAt: lifecycle.acknowledged_at || null,
    acknowledgedBy: lifecycle.acknowledged_by || null,
    acknowledgementReason: lifecycle.acknowledgement_reason || null,
    snoozedUntil: lifecycle.snoozed_until || null,
    snoozeRemainingSeconds: lifecycle.snooze_remaining_seconds ?? null,
    snoozeReason: lifecycle.snooze_reason || null,
    snoozedBy: lifecycle.snoozed_by || null,
    /* Security events are an immutable ingest log, so they carry no workflow. */
    canAct: isOpen && alertKind !== "security",
    pondId: item?.pond_id ?? null,
    pondName: findPond(item?.pond_id)?.name || null,
    parameter: item?.affected_parameter || item?.title || "Pond alert",
    actual: item?.actual_reading || null,
    recommended: item?.recommended_range || item?.reference_text || null,
    source: item?.reading_source || null,
    timestamp: item?.reading_timestamp || item?.created_at || null,
    problem: item?.possible_problem || item?.message || "",
    action: item?.suggested_action || item?.proposed_solution || null,
    sanity: sanityForAlert(item?.affected_parameter || item?.title || "Pond alert", item?.actual_reading || null)
  };
}

function notificationMatchesFilter(alert) {
  if (notificationFilter === "open") return alert.isOpen;
  if (notificationFilter === "active") return alert.isOpen && alert.lifecycleState === "active";
  if (notificationFilter === "acknowledged") return alert.lifecycleState === "acknowledged";
  if (notificationFilter === "snoozed") return alert.lifecycleState === "snoozed";
  if (notificationFilter === "high") return alert.high;
  if (notificationFilter === "security") return alert.kind === "security";
  return true;
}

function setNotificationFilter(filter) {
  notificationFilter = filter;
  renderNotifications();
}

const SNOOZE_PRESETS = [
  { minutes: 30, label: "30m" },
  { minutes: 120, label: "2h" },
  { minutes: 720, label: "12h" },
  { minutes: 1440, label: "24h" }
];

const LIFECYCLE_LABELS = {
  active: "Active",
  acknowledged: "Acknowledged",
  snoozed: "Snoozed",
  resolved: "Resolved"
};

function lifecycleLabel(state) {
  return LIFECYCLE_LABELS[String(state || "").toLowerCase()] || "Active";
}

function snoozeDurationLabel(minutes) {
  const preset = SNOOZE_PRESETS.find((item) => item.minutes === Number(minutes));
  return preset ? preset.label : `${Number(minutes) || 0}m`;
}

function formatRemaining(ms) {
  const totalMinutes = Math.max(0, Math.round(ms / 60000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest ? `${days}d ${rest}h` : `${days}d`;
}

function snoozeCountdownText(iso, fallbackSeconds = 0) {
  const until = iso ? new Date(iso).getTime() : NaN;
  const ms = Number.isFinite(until) ? until - Date.now() : Number(fallbackSeconds || 0) * 1000;
  if (ms <= 0) return "Snooze expired · active again";
  return `Snoozed · ${formatRemaining(ms)} left`;
}

/* Countdowns tick in place, so a snooze form being typed into is never wiped by
   a clock update. */
function tickSnoozeCountdowns() {
  document.querySelectorAll("[data-snooze-until]").forEach((el) => {
    el.textContent = snoozeCountdownText(el.dataset.snoozeUntil, 0);
  });
}

function snoozeFormFor(alert) {
  if (!snoozeDraft || snoozeDraft.key !== `${alert.alertKind}:${alert.id}`) return "";
  const active = snoozeDraft.minutes;
  return `
    <div class="snooze-form" data-snooze-form="${escapeHtml(`${alert.alertKind}:${alert.id}`)}">
      <p class="snooze-form-title">Snooze this alert</p>
      <div class="snooze-presets" role="group" aria-label="Snooze duration">
        ${SNOOZE_PRESETS.map((preset) => `
          <button type="button" class="snooze-preset${preset.minutes === active ? " is-active" : ""}"
                  data-snooze-minutes="${preset.minutes}" aria-pressed="${preset.minutes === active}"
                  onclick="pickSnoozeDuration(this)">${preset.label}</button>`).join("")}
      </div>
      <label class="snooze-reason-label">
        <span>Reason (required)</span>
        <input type="text" data-snooze-reason maxlength="500" value="${escapeHtml(snoozeDraft.reason || "")}"
               placeholder="e.g. aerator serviced, re-check after feeding" oninput="rememberSnoozeReason(this)" />
      </label>
      <p data-snooze-error class="snooze-form-error hidden" role="alert"></p>
      <div class="snooze-form-actions">
        <button type="button" class="cta-primary px-3 py-1.5 rounded-full text-xs font-bold" onclick="confirmSnooze('${alert.alertKind}','${safeId(alert.id)}')">Confirm snooze</button>
        <button type="button" class="lifecycle-action" onclick="closeSnoozeForm()">Cancel</button>
      </div>
    </div>`;
}

function renderAlertLifecycle(alert) {
  const state = alert.isOpen ? alert.lifecycleState : "resolved";
  const meta = [];
  if (alert.acknowledgedAt) {
    meta.push(`Ack <span class="tnum">${escapeHtml(formatTimestamp(alert.acknowledgedAt))}</span>${alert.acknowledgedBy ? ` by ${escapeHtml(alert.acknowledgedBy)}` : ""}`);
  }
  if (alert.snoozedUntil) {
    meta.push(`<span data-snooze-until="${escapeHtml(alert.snoozedUntil)}">${escapeHtml(snoozeCountdownText(alert.snoozedUntil, alert.snoozeRemainingSeconds))}</span>`);
    if (alert.snoozeReason) meta.push(`Reason: ${escapeHtml(alert.snoozeReason)}`);
  }
  const actions = alert.canAct
    ? `<div class="alert-lifecycle-actions">
         <button type="button" class="lifecycle-action" onclick="acknowledgeAlert('${alert.alertKind}','${safeId(alert.id)}')">Ack</button>
         <button type="button" class="lifecycle-action" onclick="openSnoozeForm('${alert.alertKind}','${safeId(alert.id)}')">Snooze</button>
       </div>`
    : alert.alertKind === "security"
      ? `<span class="alert-lifecycle-note">Ingest log · no acknowledgement workflow</span>`
      : "";
  return `
    <div class="alert-lifecycle">
      <div class="alert-lifecycle-row">
        <span class="lifecycle-chip lifecycle-chip--${escapeHtml(state)}">${escapeHtml(lifecycleLabel(state))}</span>
        ${meta.length ? `<span class="alert-lifecycle-meta">${meta.join(" · ")}</span>` : ""}
        ${actions}
      </div>
      ${snoozeFormFor(alert)}
    </div>`;
}

function renderNotificationCard(alert) {
  const kindLabel = alert.kind === "security" ? "Security" : alert.kind === "sensor" ? "Sensor issue" : "Pond health";
  const statusLabel = lifecycleLabel(alert.isOpen ? alert.lifecycleState : "resolved");
  const sanityFlagged = alert.sanity.level !== "ok";
  const sevBadge = sanityFlagged
    ? `${sanityBadge(alert.sanity)}<span class="rsr-badge ${severityStateClass(alert.severity)}" style="opacity:.75">${escapeHtml(displaySeverityLabel(alert.severity))} (unconfirmed)</span>`
    : `<span class="rsr-badge ${severityStateClass(alert.severity)}"><span aria-hidden="true">${HIGH_SEVERITIES.has(alert.severity) ? "✕" : alert.severity === "INFO" ? "ℹ" : "⚠"}</span> ${escapeHtml(displaySeverityLabel(alert.severity))}</span>`;
  return `
    <article class="notification-card" data-severity="${escapeHtml(sanityFlagged ? "SANITY" : alert.severity)}" data-kind="${alert.kind}">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          ${sevBadge}
          <span class="triage-card-meta uppercase">${escapeHtml(kindLabel)} · ${escapeHtml(statusLabel)}</span>
        </div>
        <span class="freshness tnum">${escapeHtml(formatFreshness(alert.timestamp))}${alert.timestamp ? ` · ${escapeHtml(formatTimestamp(alert.timestamp))}` : ""}</span>
      </div>
      <p class="font-bold text-sm mt-2">${escapeHtml(formatParameterLabel(alert.parameter))}</p>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 mt-1">
        ${alert.actual ? `<p class="triage-card-meta">Current reading: <strong>${escapeHtml(alert.actual)}</strong></p>` : ""}
        ${alert.recommended ? `<p class="triage-card-meta">Configured limit: <strong>${escapeHtml(alert.recommended)}</strong></p>` : ""}
        ${alert.source ? `<p class="triage-card-meta">Source: <strong>${escapeHtml(alert.source)}</strong></p>` : ""}
        ${alert.pondName ? `<p class="triage-card-meta">Pond: <strong>${escapeHtml(alert.pondName)}</strong></p>` : ""}
      </div>
      ${alert.problem ? `<p class="text-sm mt-2" style="color:var(--ink-secondary)">${escapeHtml(alert.problem)}</p>` : ""}
      ${alert.action ? `<p class="text-sm mt-1"><strong>Recommended action:</strong> ${escapeHtml(alert.action)}</p>` : ""}
      ${renderAlertLifecycle(alert)}
    </article>`;
}

function renderNotifications() {
  const alerts = notifications.map(normalizeNotification);
  const unread = alerts.filter((alert) => alert.isOpen && alert.lifecycleState === "active").length;
  ["notif-count-badge", "notif-count-sidebar"].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = String(unread);
    el.classList.toggle("hidden", unread === 0);
  });

  const securityCount = alerts.filter((alert) => alert.kind === "security").length;
  const acked = alerts.filter((alert) => alert.lifecycleState === "acknowledged").length;
  const snoozed = alerts.filter((alert) => alert.lifecycleState === "snoozed").length;
  const open = alerts.filter((alert) => alert.isOpen).length;
  setText("notif-summary", alerts.length
    ? `${unread} active · ${acked} acknowledged · ${snoozed} snoozed · ${open} open · ${securityCount} security`
    : "Pond health, sensor, and security alerts in one list.");

  document.querySelectorAll("[data-notif-filter]").forEach((button) => {
    const active = button.dataset.notifFilter === notificationFilter;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  });

  const list = document.getElementById("notifications-list");
  if (!list) return;
  if (!alerts.length) {
    list.innerHTML = emptyStateHtml(
      "✓",
      "No pond alerts right now",
      "All water-quality warnings, sensor health issues, and security events will appear here automatically."
    );
    return;
  }
  const visible = alerts.filter(notificationMatchesFilter);
  list.innerHTML = visible.length
    ? visible.map(renderNotificationCard).join("")
    : emptyStateHtml(
        "⌕",
        "No alerts match this filter",
        "Switch back to All to view acknowledged, snoozed, or resolved alerts.",
        `<button type="button" onclick="setNotificationFilter('all')" class="btn-secondary btn-sm">Show All Alerts</button>`
      );
}

/* --------------------------- alert lifecycle --------------------------- */

function openSnoozeForm(alertKind, alertId) {
  snoozeDraft = { key: `${alertKind}:${alertId}`, minutes: 120, reason: "" };
  renderNotifications();
}

function closeSnoozeForm() {
  snoozeDraft = null;
  renderNotifications();
}

/* Preset buttons toggle in place so a half-typed reason survives the click. */
function pickSnoozeDuration(button) {
  if (!snoozeDraft) return;
  snoozeDraft.minutes = Number(button.dataset.snoozeMinutes) || 120;
  button.parentElement?.querySelectorAll("[data-snooze-minutes]").forEach((preset) => {
    const active = preset === button;
    preset.classList.toggle("is-active", active);
    preset.setAttribute("aria-pressed", String(active));
  });
}

function rememberSnoozeReason(input) {
  if (snoozeDraft) snoozeDraft.reason = input.value;
}

async function acknowledgeAlert(alertKind, alertId) {
  if (guardDemoWrite("acknowledge alerts", "notif-feedback")) return;
  const data = await requestJsonWithFeedback(
    API.acknowledgeAlert(alertKind, alertId),
    "POST",
    { reason: null },
    "notif-feedback",
    "Acknowledge"
  );
  if (!data) return;
  showToast("Alert acknowledged.");
  await fetchNotifications();
  await fetchAlertAudit();
}

/* A snooze is refused without a reason: silencing an alert is a decision that
   has to be explained for the audit trail. */
async function confirmSnooze(alertKind, alertId) {
  const key = `${alertKind}:${alertId}`;
  const form = document.querySelector(`[data-snooze-form="${key}"]`);
  const input = form?.querySelector("[data-snooze-reason]");
  const error = form?.querySelector("[data-snooze-error]");
  const reason = String(input?.value ?? snoozeDraft?.reason ?? "").trim();
  if (!reason) {
    if (error) {
      error.textContent = "A snooze reason is required.";
      error.classList.remove("hidden");
    }
    input?.focus();
    return;
  }
  if (guardDemoWrite("snooze alerts", "notif-feedback")) return;
  const minutes = Number(snoozeDraft?.minutes) || 120;
  const data = await requestJsonWithFeedback(
    API.snoozeAlert(alertKind, alertId),
    "POST",
    { reason, duration_minutes: minutes },
    "notif-feedback",
    "Snooze"
  );
  if (!data) return;
  snoozeDraft = null;
  showToast(`Snoozed for ${snoozeDurationLabel(minutes)}.`);
  await fetchNotifications();
  await fetchAlertAudit();
}

/* The audit trail backs the CSV export. A failure here must never break the
   alert list, so it degrades to an empty trail instead of throwing. */
async function fetchAlertAudit() {
  if (isDemoMode) {
    alertAuditCache = [];
    return alertAuditCache;
  }
  try {
    const { res, data } = await apiFetch(API.alertAudit);
    if (!res.ok) {
      alertAuditCache = [];
      return alertAuditCache;
    }
    alertAuditCache = Array.isArray(data) ? data : [];
  } catch {
    alertAuditCache = [];
  }
  return alertAuditCache;
}

function renderReferences() {
  const tbody = document.getElementById("reference-table-body");
  if (!tbody) return;
  const rows = [];
  referenceCatalog.forEach((entry) => {
    const species = entry.species?.display_name || entry.species?.common_name || "Species";
    (entry.limits || []).forEach((limit) => {
      const unit = limit.parameter?.unit ? ` ${limit.parameter.unit}` : "";
      rows.push({
        species,
        param: formatParameterLabel(limit.parameter?.label || limit.parameter_id),
        safe: (limit.safe_min !== null || limit.safe_max !== null)
          ? `${limit.safe_min ?? "—"}–${limit.safe_max ?? "—"}${unit}`
          : "Reference / trend"
      });
    });
  });
  const source = rows.length ? rows : fallbackReferenceRows;
  tbody.innerHTML = source.map((row) => `
    <tr>
      <td data-label="Species" class="py-3 px-4 font-semibold">${escapeHtml(row.species)}</td>
      <td data-label="Parameter" class="py-3 px-4">${escapeHtml(row.param)}</td>
      <td data-label="Safe Range" class="py-3 px-4 font-mono">${escapeHtml(row.safe)}</td>
    </tr>
  `).join("");
}

function renderStaff(staff) {
  const list = document.getElementById("staff-list");
  if (!list) return;
  if (isDemoMode) {
    list.innerHTML = staff.map((person) => `
      <article class="p-4 rounded-xl border flex flex-wrap items-center justify-between gap-2" style="background:var(--rsr-track);border-color:var(--rsr-border)">
        <div>
          <div class="font-bold">${escapeHtml(person.full_name || person.username)}</div>
          <div class="triage-card-meta">@${escapeHtml(person.username)}</div>
        </div>
        <span class="role-badge px-2.5 py-1 rounded-full text-xs uppercase">${escapeHtml(person.role)}</span>
      </article>
    `).join("");
    return;
  }
  if (!isAdmin()) {
    list.innerHTML = emptyStateHtml("⊘", "Admin access required", "Only farm administrators can view or create staff accounts.");
    return;
  }
  list.innerHTML = staff.length
    ? staff.map((person) => `
        <article class="p-4 rounded-xl border flex flex-wrap items-center justify-between gap-2" style="background:var(--rsr-track);border-color:var(--rsr-border)">
          <div>
            <div class="font-bold">${escapeHtml(person.full_name || person.username)}</div>
            <div class="triage-card-meta">@${escapeHtml(person.username)}</div>
          </div>
          <span class="role-badge px-2.5 py-1 rounded-full text-xs uppercase">${escapeHtml(person.role)}</span>
        </article>
      `).join("")
    : emptyStateHtml("≈", "No staff accounts yet", "Create a farmer or manager account above and assign them to specific ponds.");
}

function renderStaffOptions() {
  const fill = (id, people, placeholder) => {
    const select = document.getElementById(id);
    if (!select) return;
    select.innerHTML = `<option value="">${escapeHtml(placeholder)}</option>`
      + people
        .map((person) => `<option value="${escapeHtml(person.id ?? "")}">${escapeHtml(person.full_name || person.username)}</option>`)
        .join("");
  };
  fill("assign-manager", staffMembers.filter((person) => person.role === "manager"), "Manager: unassigned");
  fill("assign-farmer", staffMembers.filter((person) => person.role === "farmer"), "Farmer: unassigned");
}

/* Keeps the PATCH /api/ponds/{id} form in sync with the pond being edited. */
function loadPondAssignmentForm(pondId) {
  const form = document.getElementById("pond-assignment-form");
  if (!form) return;
  const pond = findPond(pondId) || selectedPond();
  if (!pond) {
    form.querySelectorAll("select").forEach((select) => {
      select.innerHTML = `<option value="">No ponds registered</option>`;
    });
    return;
  }
  const setValue = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.value = value === null || value === undefined ? "" : String(value);
  };
  renderStaffOptions();
  renderSpeciesOptions(pond.species_id || "");
  setValue("assign-pond-id", safeId(pond.id));
  setValue("assign-growth-stage", pond.growth_stage || "fingerlings");
  setValue("assign-manager", pond.manager_id ?? "");
  setValue("assign-farmer", pond.farmer_id ?? "");
}

function populateGrowthSpeciesOptions() {
  const select = document.getElementById("growth-species");
  if (!select) return;
  const pond = selectedPond();
  const rows = [];
  const seen = new Set();
  (pond?.stocking || []).forEach((entry) => {
    if (!entry.species_id || seen.has(entry.species_id)) return;
    seen.add(entry.species_id);
    rows.push({ id: entry.species_id, name: entry.species_name || entry.species_id });
  });
  if (!rows.length && pond?.species_id) {
    rows.push({ id: pond.species_id, name: pond.fish_species || pond.species_id });
  }
  select.innerHTML = rows.length
    ? rows.map((row) => `<option value="${escapeHtml(row.id)}">${escapeHtml(row.name)}</option>`).join("")
    : `<option value="">Species comes from the pond</option>`;
}

function renderHistoricalRecords(records) {
  const body = document.getElementById("historical-records-body");
  if (!body) return;
  if (!records.length) {
    body.innerHTML = `<tr><td colspan="4" class="table-empty-cell py-6 px-4">${emptyStateHtml("◷", "No pond health history yet", "Status changes are recorded automatically whenever a pond moves between Safe, Warning, Critical, or No Data.")}</td></tr>`;
    return;
  }
  body.innerHTML = records.map((record) => `
    <tr>
      <td data-label="Detected" class="py-3 px-5 freshness tnum">${escapeHtml(formatFreshness(record.detected_at))} · ${escapeHtml(formatTimestamp(record.detected_at))}</td>
      <td data-label="Status Change" class="py-3 px-5">
        <span class="flex flex-wrap items-center gap-1.5">
          ${statusBadge(record.previous_status || "UNKNOWN")}
          <span aria-hidden="true">→</span>
          ${statusBadge(record.new_status || "UNKNOWN")}
        </span>
      </td>
      <td data-label="Affected Parameters" class="py-3 px-5 triage-card-meta">${escapeHtml(record.abnormal_parameters || "None recorded")}</td>
      <td data-label="Action" class="py-3 px-5 triage-card-meta">${escapeHtml(record.corrective_action_taken || record.proposed_solutions || "—")}</td>
    </tr>
  `).join("");
}

async function fetchHistoricalRecords(pondId) {
  const body = document.getElementById("historical-records-body");
  if (!body) return;
  const targetId = pondId || document.getElementById("records-pond-id")?.value || selectedPondId;
  setFeedback("history-feedback", "");
  if (!targetId) {
    renderHistoricalRecords([]);
    setFeedback("history-feedback", "Register a pond to review its status history.", "ok");
    return;
  }
  if (isDemoMode) {
    renderHistoricalRecords(demoHistoricalRecords);
    setFeedback("history-feedback", "Demo history is simulated.", "ok");
    return;
  }
  try {
    const { res, data } = await apiFetch(API.historicalRecords(targetId));
    if (!res.ok) {
      renderHistoricalRecords([]);
      setFeedback("history-feedback", `History is unavailable right now (${res.status}).`, "error");
      return;
    }
    renderHistoricalRecords(Array.isArray(data) ? data : []);
  } catch {
    renderHistoricalRecords([]);
    setFeedback("history-feedback", "History could not be loaded. Check your connection.", "error");
  }
}

function renderAll() {
  renderOnboarding();
  renderTriage();
  renderOverviewSnapshot();
  renderScaleAndRippleHero();
  renderParameterCards();
  renderPonds();
  renderDevices();
  renderNotifications();
  populateGrowthSpeciesOptions();
  syncDemoEntryPoints();
}

function handlePondSelectorChange(pondId) {
  if (!pondId) return;
  selectedPondId = pondId;
  populatePondSelectors();
  renderTriage();
  renderOverviewSnapshot();
  renderScaleAndRippleHero();
  renderParameterCards();
  renderPonds();
  renderExplain();
  loadParameterChart();
}

/* --------------------------------- charts --------------------------------- */

/* Paints the safe and warning corridors behind the trace. The band colours are
   the Scale & Ripple palette: lime #C8FF2E for the safe floor and amber for the
   warning edge, both at low alpha so the reading stays readable. */
const safeBandPlugin = {
  id: "safeBands",
  beforeDatasetsDraw(chart, _args, pluginOptions) {
    const bands = pluginOptions?.bands;
    const area = chart.chartArea;
    if (!bands || pluginOptions?.visible === false || !area || !chart.scales?.y) return;
    const paint = (range, color) => {
      if (!range || range[0] === null || range[1] === null) return;
      const top = Math.max(area.top, chart.scales.y.getPixelForValue(range[1]));
      const bottom = Math.min(area.bottom, chart.scales.y.getPixelForValue(range[0]));
      if (bottom <= top) return;
      chart.ctx.save();
      chart.ctx.fillStyle = color;
      chart.ctx.fillRect(area.left, top, area.right - area.left, bottom - top);
      chart.ctx.restore();
    };
    paint(bands.warn, "rgba(217, 119, 6, 0.14)");
    paint(bands.safe, "rgba(14, 116, 72, 0.16)");
  }
};

function timeframeMinutes() {
  if (timeframe === "7d") return 7 * 24 * 60;
  if (timeframe === "30d") return 30 * 24 * 60;
  return 24 * 60;
}

/* Species reference bands for one growth stage, cached per stage. A live pond
   only ever gets bands from this table: when the table has no limit for the
   parameter the chart says "Thresholds not configured" instead of inventing a
   corridor. The built-in PARAMETER_BANDS fallback is kept for the demo farm
   only, where every value is already labelled simulated. */
async function loadBandCatalog(growthStage) {
  const stage = String(growthStage || "fingerlings");
  if (bandCatalogCache.has(stage)) return bandCatalogCache.get(stage);
  let catalog = [];
  try {
    const { res, data } = await apiFetch(API.referencesForStage(stage));
    if (res.ok) {
      catalog = Array.isArray(data) ? data : [];
    }
  } catch {
    catalog = [];
  }
  bandCatalogCache.set(stage, catalog);
  return catalog;
}

function findReferenceLimit(catalog, pond, parameter) {
  const wanted = String(parameter || "").trim().toLowerCase();
  const speciesId = String(pond?.species_id || "");
  const speciesName = String(pond?.fish_species || "").trim().toLowerCase();
  const entry = catalog.find((item) => {
    if (speciesId && String(item.species?.id || "") === speciesId) return true;
    if (!speciesName) return false;
    return [item.species?.display_name, item.species?.common_name, item.species?.scientific_name]
      .filter(Boolean)
      .map((name) => String(name).toLowerCase())
      .some((name) => speciesName.includes(name) || name.includes(speciesName));
  });
  if (!entry) return null;
  const limit = (entry.limits || []).find(
    (row) => String(row.parameter?.label || "").trim().toLowerCase() === wanted
  );
  return limit ? { entry, limit } : null;
}

async function resolveBands(pond, parameter) {
  const stage = String(pond?.growth_stage || "fingerlings");
  const catalog = await loadBandCatalog(stage);
  const match = findReferenceLimit(catalog, pond, parameter);
  const pair = (min, max) => (
    min !== null && min !== undefined && max !== null && max !== undefined
      ? [Number(min), Number(max)]
      : null
  );
  if (match) {
    const { entry, limit } = match;
    const safe = pair(limit.safe_min, limit.safe_max);
    const warn = pair(limit.warn_min, limit.warn_max);
    return {
      unit: limit.parameter?.unit || "",
      safe,
      warn,
      configured: Boolean(safe || warn),
      source: entry.species?.display_name || pond?.fish_species || "",
      stage,
      stageLabel: entry.growth_stage_label || stage
    };
  }
  const builtIn = PARAMETER_BANDS[parameter];
  if (isDemoMode && builtIn) {
    return {
      unit: builtIn.unit,
      safe: builtIn.safe,
      warn: builtIn.warn,
      configured: true,
      source: "built-in demo bands",
      stage,
      stageLabel: "Demo sample bands",
      demo: true
    };
  }
  return { unit: "", safe: null, warn: null, configured: false, source: "", stage, stageLabel: "" };
}

/* Legend and toggle. "Thresholds not configured" is the honest answer when the
   species table has no limit for this parameter at this growth stage. */
function renderBandLegend(bands) {
  const legend = document.getElementById("chart-band-legend");
  const toggle = document.getElementById("chart-band-toggle");
  const usable = Boolean(bands?.configured && (bands.safe || bands.warn));
  if (toggle) {
    toggle.disabled = !usable;
    toggle.classList.toggle("is-active", usable && showChartBands);
    toggle.setAttribute("aria-pressed", String(usable && showChartBands));
    toggle.textContent = !usable ? "No bands" : showChartBands ? "Bands on" : "Bands off";
  }
  if (!legend) return;
  if (!usable) {
    legend.innerHTML = `<span class="chart-legend-item chart-legend-item--missing">Safe limits have not been configured</span>`;
    return;
  }
  const unit = bands.unit ? ` ${bands.unit}` : "";
  const swatch = (tone, text) => `<span class="chart-legend-item"><i class="chart-legend-swatch chart-legend-swatch--${tone}"></i>${escapeHtml(text)}</span>`;
  legend.innerHTML = [
    bands.safe ? swatch("safe", `Safe ${bands.safe[0]}–${bands.safe[1]}${unit}`) : "",
    bands.warn ? swatch("warn", `Warning ${bands.warn[0]}–${bands.warn[1]}${unit}`) : "",
    bands.stageLabel ? `<span class="chart-legend-item chart-legend-item--stage">${escapeHtml(bands.stageLabel)}</span>` : ""
  ].filter(Boolean).join("");
}

function toggleChartBands() {
  showChartBands = !showChartBands;
  loadParameterChart();
}

function demoHistorySeries(pond, parameter) {
  const base = Number(pond.demo.readings[parameter]) || 0;
  const points = 24;
  const step = timeframeMinutes() / points;
  const amplitude = parameter === "pH" ? 0.14 : parameter === "Temperature" ? 0.6 : 0.35;
  const series = [];
  for (let index = points - 1; index >= 0; index -= 1) {
    const wobble = Math.sin((points - index) * 1.15 + base) * amplitude;
    series.push({
      value: Number((base + wobble).toFixed(2)),
      timestamp: minutesAgo(pond.demo.minutes + index * step)
    });
  }
  return series;
}

async function loadHistory(pond, parameter) {
  const key = `${pond.id}|${parameter}|${timeframe}`;
  if (historyCache.has(key)) {
    lastHistoryError = false;
    return historyCache.get(key);
  }
  let series = [];
  lastHistoryError = false;
  if (isDemoMode && pond.demo) {
    series = demoHistorySeries(pond, parameter);
  } else {
    try {
      const { res, data } = await apiFetch(API.pondHistory(pond.id, parameter, timeframe));
      if (!res.ok) {
        lastHistoryError = true;
        return [];
      }
      // apiFetch() already parsed the JSON body into `data`; never call res.json() twice.
      const rows = Array.isArray(data) ? data : (Array.isArray(data?.readings) ? data.readings : []);
      series = rows
        .filter((row) => row && row.value !== null && row.value !== undefined && Number.isFinite(Number(row.value)))
        .map((row) => ({ value: Number(row.value), timestamp: row.timestamp }))
        .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    } catch {
      lastHistoryError = true;
      return [];
    }
  }
  historyCache.set(key, series);
  return series;
}

function computeTrendStats(series) {
  const values = (Array.isArray(series) ? series : [])
    .map((point) => Number(point?.value))
    .filter((value) => Number.isFinite(value));
  if (!values.length) return null;
  const current = values[values.length - 1];
  if (values.length < 2) {
    return { count: values.length, current, min: null, max: null, avg: null };
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  const avg = values.reduce((sum, v) => sum + v, 0) / values.length;
  return { count: values.length, current, min, max, avg };
}

function renderChartStats(series, unit) {
  const stats = computeTrendStats(series);
  const grid = document.getElementById("chart-stats-grid");
  if (!stats || !grid) {
    setHidden("chart-stats-grid", true);
    return;
  }
  const fmt = (val) => (val === null || val === undefined ? "—" : `${Number(val.toFixed(2))}${unit ? ` ${unit}` : ""}`);
  setText("stat-current", fmt(stats.current));
  setText("stat-min", stats.min === null ? "Need ≥2" : fmt(stats.min));
  setText("stat-max", stats.max === null ? "Need ≥2" : fmt(stats.max));
  setText("stat-avg", stats.avg === null ? "Need ≥2" : fmt(stats.avg));
  setHidden("chart-stats-grid", false);
}

function unitForParameter(parameterName) {
  const bounds = boundsForParameter(parameterName);
  if (bounds?.unit) return bounds.unit;
  if (/ammonia/i.test(String(parameterName || ""))) return "mg/L";
  if (/dissolved oxygen/i.test(String(parameterName || ""))) return "mg/L";
  if (/temperature/i.test(String(parameterName || ""))) return "°C";
  if (/^ph$/i.test(String(parameterName || ""))) return "pH";
  return "";
}

function chartScaleOptions(yTitleText, xTitleText = "") {
  return {
    x: {
      title: { display: Boolean(xTitleText), text: xTitleText, color: "#334E5C", font: { weight: "bold" } },
      ticks: { color: "#4A6372", maxTicksLimit: 6 },
      grid: { color: "rgba(15, 31, 41, 0.08)" }
    },
    y: {
      title: { display: Boolean(yTitleText), text: yTitleText, color: "#334E5C", font: { weight: "bold" } },
      ticks: { color: "#4A6372" },
      grid: { color: "rgba(15, 31, 41, 0.08)" }
    }
  };
}

async function loadParameterChart() {
  if (chartTab === "correlation") {
    await loadCorrelationChart();
    return;
  }
  const canvas = document.getElementById("wqChart");
  if (!canvas || typeof Chart === "undefined") return;
  const pond = selectedPond();
  const parameter = document.getElementById("chart-param-select")?.value || "Dissolved oxygen";
  const empty = document.getElementById("chart-empty");
  const legend = document.getElementById("chart-band-legend");
  setHidden("chart-error", true);

  if (!pond) {
    if (wqChart) {
      wqChart.destroy();
      wqChart = null;
    }
    if (legend) legend.textContent = "";
    renderChartStats([], "");
    if (empty) {
      empty.textContent = "Select a pond to view its historical water-quality trend.";
      empty.classList.remove("hidden");
    }
    return;
  }

  const series = await loadHistory(pond, parameter);
  const bands = await resolveBands(pond, parameter);
  const unit = bands.unit || unitForParameter(parameter);
  renderBandLegend(bands);

  if (lastHistoryError) {
    setHidden("chart-error", false);
    setText("chart-error-text", `Unable to load ${formatParameterLabel(parameter)} history for ${pond.name}.`);
    renderChartStats([], unit);
    if (wqChart) { wqChart.destroy(); wqChart = null; }
    if (empty) empty.classList.add("hidden");
    return;
  }

  renderChartStats(series, unit);
  if (empty) {
    empty.textContent = series.length
      ? ""
      : `No ${formatParameterLabel(parameter)} readings in the last ${timeframe} for ${pond.name}. Try a wider timeframe (7d / 30d) or record a test-kit reading.`;
    empty.classList.toggle("hidden", series.length > 0);
  }

  const stats = computeTrendStats(series);
  setText("chart-a11y-summary", stats
    ? `${pond.name} ${formatParameterLabel(parameter)} over ${timeframe}: ${stats.count} readings, latest ${stats.current} ${unit}${stats.min !== null ? `, minimum ${stats.min.toFixed(2)}, maximum ${stats.max.toFixed(2)}, average ${stats.avg.toFixed(2)} ${unit}` : ""}.`
    : `No readings available for ${pond.name} ${formatParameterLabel(parameter)} over ${timeframe}.`);

  if (wqChart) wqChart.destroy();
  wqChart = new Chart(canvas, {
    type: "line",
    data: {
      labels: series.map((point) => new Date(point.timestamp).toLocaleString(undefined, {
        month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
      })),
      datasets: [{
        label: `${pond.name} · ${formatParameterLabel(parameter)}${unit ? ` (${unit})` : ""}`,
        data: series.map((point) => point.value),
        borderColor: "#0D9488",
        backgroundColor: "rgba(13, 148, 136, 0.12)",
        pointBackgroundColor: "#0D9488",
        pointRadius: series.length > 36 ? 0 : 3.5,
        pointHoverRadius: 6,
        borderWidth: 2.5,
        spanGaps: false,
        tension: 0.18,
        fill: true
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: "index", intersect: false },
      plugins: {
        legend: { labels: { color: "#0F1F29", font: { weight: "bold" } } },
        tooltip: {
          backgroundColor: "#0F1F29",
          titleColor: "#FFFFFF",
          bodyColor: "#FFFFFF",
          padding: 10
        },
        safeBands: { bands, visible: showChartBands && bands.configured }
      },
      scales: chartScaleOptions(unit ? `${formatParameterLabel(parameter)} (${unit})` : formatParameterLabel(parameter), `Time (${timeframe})`)
    },
    plugins: [safeBandPlugin]
  });
}

function pairSeries(oxygenSeries, temperatureSeries) {
  const tolerance = 10 * 60000;
  const pairs = [];
  oxygenSeries.forEach((oxygen) => {
    const target = new Date(oxygen.timestamp).getTime();
    let best = null;
    temperatureSeries.forEach((temperature) => {
      const gap = Math.abs(new Date(temperature.timestamp).getTime() - target);
      if (gap <= tolerance && (!best || gap < best.gap)) best = { gap, temperature };
    });
    if (best) pairs.push({ oxygen: oxygen.value, temperature: best.temperature.value });
  });
  return pairs;
}

function pearson(pairs) {
  const count = pairs.length;
  if (count < 2) return 0;
  const meanX = pairs.reduce((sum, pair) => sum + pair.temperature, 0) / count;
  const meanY = pairs.reduce((sum, pair) => sum + pair.oxygen, 0) / count;
  let numerator = 0;
  let varianceX = 0;
  let varianceY = 0;
  pairs.forEach((pair) => {
    numerator += (pair.temperature - meanX) * (pair.oxygen - meanY);
    varianceX += (pair.temperature - meanX) ** 2;
    varianceY += (pair.oxygen - meanY) ** 2;
  });
  const denominator = Math.sqrt(varianceX * varianceY);
  return denominator === 0 ? 0 : numerator / denominator;
}

async function loadCorrelationChart() {
  const canvas = document.getElementById("correlationChart");
  if (!canvas || typeof Chart === "undefined") return;
  const pond = selectedPond();
  const note = document.getElementById("correlation-note");
  const paramX = document.getElementById("compare-param-x")?.value || "Temperature";
  const paramY = document.getElementById("compare-param-y")?.value || "Dissolved oxygen";
  const unitX = unitForParameter(paramX);
  const unitY = unitForParameter(paramY);
  const empty = document.getElementById("chart-empty");

  if (!pond) {
    if (correlationChart) {
      correlationChart.destroy();
      correlationChart = null;
    }
    if (note) note.textContent = "No pond selected";
    return;
  }

  const [seriesY, seriesX] = await Promise.all([
    loadHistory(pond, paramY),
    loadHistory(pond, paramX)
  ]);
  const pairs = pairSeries(seriesY, seriesX);
  if (note) {
    note.textContent = pairs.length >= 3
      ? `r = ${pearson(pairs).toFixed(2)} · ${pairs.length} paired readings (${timeframe})`
      : `Not enough paired readings (${pairs.length}/3 minimum)`;
  }
  if (empty) {
    empty.textContent = pairs.length
      ? ""
      : `No time-matched ${formatParameterLabel(paramY)} and ${formatParameterLabel(paramX)} readings within 10 minutes of each other during the last ${timeframe}.`;
    empty.classList.toggle("hidden", pairs.length > 0);
  }

  if (correlationChart) correlationChart.destroy();
  correlationChart = new Chart(canvas, {
    type: "scatter",
    data: {
      datasets: [{
        label: `${formatParameterLabel(paramY)} vs ${formatParameterLabel(paramX)}`,
        data: pairs.map((pair) => ({ x: pair.temperature, y: pair.oxygen })),
        backgroundColor: "#0369A1",
        borderColor: "#FFFFFF",
        borderWidth: 1,
        pointRadius: 5,
        pointHoverRadius: 7
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { labels: { color: "#0F1F29", font: { weight: "bold" } } },
        tooltip: {
          backgroundColor: "#0F1F29",
          titleColor: "#FFFFFF",
          bodyColor: "#FFFFFF"
        }
      },
      scales: chartScaleOptions(
        `${formatParameterLabel(paramY)}${unitY ? ` (${unitY})` : ""}`,
        `${formatParameterLabel(paramX)}${unitX ? ` (${unitX})` : ""}`
      )
    }
  });
}

function setChartTab(tab) {
  chartTab = tab;
  setHidden("chart-trend-panel", tab !== "trend");
  setHidden("chart-correlation-panel", tab !== "correlation");
  ["trend", "correlation"].forEach((name) => {
    const button = document.getElementById(`chart-tab-${name}`);
    if (!button) return;
    button.classList.toggle("is-active", name === tab);
    button.setAttribute("aria-selected", String(name === tab));
  });
  if (tab === "correlation") loadCorrelationChart();
  else loadParameterChart();
}

function setTimeframe(range) {
  timeframe = range;
  document.querySelectorAll("[data-timeframe]").forEach((button) => {
    const active = button.dataset.timeframe === range;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  });
  historyCache.clear();
  loadParameterChart();
}

/* --------------------------- explain this pond --------------------------- */

function renderExplainHint() {
  const pond = selectedPond();
  const hint = document.getElementById("explain-pond-hint");
  if (hint) hint.textContent = pond ? `${pond.name} · plain-language reading` : "Plain-language reading of the selected pond";
}

function demoExplanation(pond) {
  const status = pondStatus(pond).toLowerCase();
  const readings = Object.entries(pond.demo.readings)
    .map(([name, value]) => `${name} ${value}`)
    .join(", ");
  return {
    summary: `The rule-based pond status is ${status}. Latest values: ${readings}. ${pond.demo.note}`,
    issues: pondStatus(pond) === "SAFE" ? [] : [pond.demo.note],
    suggestions: pondStatus(pond) === "SAFE"
      ? ["Keep the regular test-kit schedule and re-check after heavy feeding."]
      : ["Re-test the pond, then aerate or adjust before the next feeding."]
  };
}

async function renderExplain(force = false) {
  const body = document.getElementById("explain-pond-body");
  const details = document.getElementById("explain-pond-details");
  if (!body) return;
  renderExplainHint();
  if (!force && !details?.open) return;

  const pond = selectedPond();
  if (!pond) {
    body.innerHTML = `<p class="text-sm opacity-75">Select a pond to see its explanation.</p>`;
    return;
  }

  let explanation = null;
  if (isDemoMode && pond.demo) {
    explanation = demoExplanation(pond);
  } else {
    try {
      const { res, data } = await apiFetch(API.explainPond(pond.id));
      if (res.ok) explanation = data;
    } catch {
      explanation = null;
    }
  }

  if (!explanation) {
    body.innerHTML = `<p class="text-sm opacity-75">The explanation is unavailable right now. Try again after the next refresh.</p>`;
    return;
  }

  const issues = explanation.issues || [];
  const suggestions = explanation.suggestions || [];
  body.innerHTML = `
    <p class="text-sm leading-relaxed">${escapeHtml(explanation.summary || "")}</p>
    ${issues.length ? `<div><p class="text-[10px] font-bold uppercase tracking-wider opacity-75 mb-1">What is off</p><ul>${issues.map((issue) => `<li>${escapeHtml(issue)}</li>`).join("")}</ul></div>` : ""}
    ${suggestions.length ? `<div><p class="text-[10px] font-bold uppercase tracking-wider opacity-75 mb-1">Next steps</p><ul>${suggestions.map((item) => `<li>${escapeHtml(item)}</li>`).join("")}</ul></div>` : ""}
  `;
}

function handleExplainToggle(details) {
  if (details.open) renderExplain(true);
}

/* ------------------------------ provisioning ------------------------------ */
/* One guided path replaces the three overlapping creation flows: step 1 creates
   or reuses a pond, step 2 generates and pairs a one-time hardware key, step 3
   waits for the sensor's first packet. */

function renderWizardPondChoice() {
  const select = document.getElementById("wizard-pond-choice");
  if (!select) return;
  const previous = select.value;
  select.innerHTML = ponds
    .map((pond) => `<option value="${escapeHtml(safeId(pond.id))}">${escapeHtml(pond.name)} · ${escapeHtml(pond.pond_id_code || pond.id)}</option>`)
    .join("") + `<option value="__new__">Create a new pond</option>`;
  if (previous === "__new__" || !ponds.length) select.value = "__new__";
  else if (previous && ponds.some((pond) => safeId(pond.id) === previous)) select.value = previous;
  else select.value = safeId(ponds[0].id);
  syncWizardPondChoice();
}

function syncWizardPondChoice() {
  const select = document.getElementById("wizard-pond-choice");
  const creating = !select || select.value === "__new__";
  setHidden("wizard-new-pond-fields", !creating);
  const button = document.getElementById("wizard-step1-next");
  if (button) button.textContent = creating ? "Create pond & continue" : "Use this pond & continue";
  return creating;
}

/* Demo preview is read-only: the wizard stays legible, but nothing writes. */
function syncWizardReadOnly() {
  const readonly = isDemoMode;
  setHidden("wizard-readonly-note", !readonly);
  ["admin-existing-management", "pair-existing-details", "calibration-panel"].forEach((id) => {
    const root = document.getElementById(id);
    if (!root) return;
    root.querySelectorAll("input, select, button").forEach((control) => {
      control.disabled = readonly;
    });
  });
}

function resetProvisionWizard() {
  provisionDrafts = [];
  wizardPondId = "";
  stopPacketWatch();
  setFeedback("ponds-feedback", "");
  setFeedback("provision-error", "");
  setFeedback("provision-pair-feedback", "");
  setFeedback("wizard-verify-feedback", "");
  const keys = document.getElementById("provision-keys");
  if (keys) keys.innerHTML = "";
  renderWizardPondChoice();
  goToWizardStep(1);
}

function goToWizardStep(step) {
  wizardStep = step;
  [1, 2, 3].forEach((index) => {
    setHidden(`provision-panel-${index}`, index !== step);
    const item = document.getElementById(`provision-step-${index}`);
    if (!item) return;
    item.classList.toggle("is-active", index === step);
    item.classList.toggle("is-done", index < step);
  });
  if (step === 3) {
    const target = document.getElementById("provision-pond-id");
    if (target && wizardPondId && findPond(wizardPondId)) target.value = safeId(wizardPondId);
    startPacketWatch();
  } else {
    stopPacketWatch();
  }
  syncWizardReadOnly();
}

/* Step 1 — create a pond, or continue with the one already selected. */
async function handleWizardPondStep() {
  if (guardDemoWrite("create ponds", "ponds-feedback")) return;
  if (!isAdmin()) {
    setFeedback("ponds-feedback", "Admin privileges are required to create ponds.", "error");
    return;
  }
  const creating = syncWizardPondChoice();
  if (!creating) {
    const pondId = document.getElementById("wizard-pond-choice")?.value;
    if (!pondId || !findPond(pondId)) {
      setFeedback("ponds-feedback", "Choose a pond to continue.", "error");
      return;
    }
    wizardPondId = String(pondId);
    handlePondSelectorChange(wizardPondId);
    setFeedback("ponds-feedback", `Using ${findPond(wizardPondId)?.name || "the selected pond"}.`, "ok");
    goToWizardStep(2);
    return;
  }

  const payload = {
    pond_id_code: document.getElementById("wizard-pond-code")?.value?.trim(),
    name: document.getElementById("wizard-pond-name")?.value?.trim(),
    growth_stage: document.getElementById("wizard-pond-growth-stage")?.value || "fingerlings"
  };
  const speciesId = document.getElementById("wizard-pond-species")?.value;
  if (speciesId) payload.species_id = speciesId;
  if (!payload.pond_id_code || !payload.name) {
    setFeedback("ponds-feedback", "Pond ID and pond name are both required.", "error");
    return;
  }

  let res;
  let data;
  try {
    ({ res, data } = await apiFetch(API.ponds, { method: "POST", payload }));
  } catch (error) {
    setFeedback("ponds-feedback", apiErrorMessage(error, "Pond creation"), "error");
    return;
  }
  if (!res.ok) {
    setFeedback("ponds-feedback", data.detail || `Pond creation failed (${res.status}).`, "error");
    return;
  }

  setFeedback("ponds-feedback", `Pond ${data.pond_id_code || payload.pond_id_code} created.`, "ok");
  showToast(`Pond ${data.pond_id_code || payload.pond_id_code} created.`);
  await fetchPonds();
  await refreshPondLatest();
  renderAll();

  const created = ponds.find((pond) => String(pond.id) === String(data.id))
    || ponds.find((pond) => pond.pond_id_code === (data.pond_id_code || payload.pond_id_code));
  wizardPondId = created ? String(created.id) : "";
  const choice = document.getElementById("wizard-pond-choice");
  if (choice && wizardPondId) choice.value = safeId(wizardPondId);
  syncWizardPondChoice();
  const codeInput = document.getElementById("wizard-pond-code");
  const nameInput = document.getElementById("wizard-pond-name");
  if (codeInput) codeInput.value = "";
  if (nameInput) nameInput.value = "";
  goToWizardStep(2);
}

/* Step 2 — generate one-time keys, then pair the first one to the pond. */
async function generateWizardKeys() {
  if (guardDemoWrite("create devices", "provision-error")) return;
  if (!isAdmin()) {
    setFeedback("provision-error", "Admin privileges are required to create devices.", "error");
    return;
  }
  const requested = Number(document.getElementById("provision-count")?.value) || 1;
  const count = Math.min(10, Math.max(1, Math.round(requested)));
  setFeedback("provision-error", "");
  let res;
  let data;
  try {
    ({ res, data } = await apiFetch(API.devices, { method: "POST", payload: { count } }));
  } catch (error) {
    setFeedback("provision-error", apiErrorMessage(error, "Device creation"), "error");
    return;
  }
  if (!res.ok) {
    setFeedback("provision-error", data.detail || `Device creation failed (${res.status}).`, "error");
    return;
  }
  provisionDrafts = Array.isArray(data.devices) ? data.devices : [];
  renderProvisionKeys();
  setFeedback("provision-pair-feedback", `${provisionDrafts.length} one-time key(s) generated. Copy or download them now — they are shown once.`, "ok");
  await fetchDevices();
  syncWizardReadOnly();
}

async function pairWizardDevice() {
  if (guardDemoWrite("pair devices", "provision-pair-feedback")) return;
  const draft = provisionDrafts[0];
  if (!draft) {
    setFeedback("provision-pair-feedback", "Generate device keys first.", "error");
    return;
  }
  const pondId = document.getElementById("provision-pond-id")?.value || wizardPondId;
  if (!pondId) {
    setFeedback("provision-pair-feedback", "Create or choose a pond before pairing.", "error");
    return;
  }
  let res;
  let data;
  try {
    ({ res, data } = await apiFetch(API.pairDevice, {
      method: "POST",
      payload: {
        device_id: draft.device_id,
        pairing_code: draft.pairing_code,
        pond_id: Number(pondId)
      }
    }));
  } catch (error) {
    setFeedback("provision-pair-feedback", apiErrorMessage(error, "Pairing"), "error");
    return;
  }
  if (!res.ok) {
    setFeedback("provision-pair-feedback", data.detail || `Pairing failed (${res.status}).`, "error");
    return;
  }

  provisionDrafts = provisionDrafts.slice(1);
  wizardPondId = String(pondId);
  renderProvisionKeys();
  await Promise.allSettled([fetchDevices(), fetchPonds().then(refreshPondLatest)]);
  renderAll();

  if (provisionDrafts.length) {
    setFeedback("provision-pair-feedback", `${draft.device_id} is paired. ${provisionDrafts.length} key(s) left — pair the next one, or continue to verification.`, "ok");
  } else {
    setFeedback("provision-pair-feedback", `${draft.device_id} is paired. Next: confirm the sensor's first packet.`, "ok");
    goToWizardStep(3);
  }
}

/* Step 3 — wait for the first packet, but never poll forever. */
function stopPacketWatch() {
  if (packetWatchTimer) clearInterval(packetWatchTimer);
  packetWatchTimer = null;
}

function startPacketWatch() {
  stopPacketWatch();
  packetWatchChecks = 0;
  checkFirstPacket();
  packetWatchTimer = setInterval(() => {
    packetWatchChecks += 1;
    if (packetWatchChecks > PACKET_WATCH_MAX_CHECKS) {
      stopPacketWatch();
      setFeedback("wizard-verify-feedback", "Still waiting after a minute. Polling stopped — press Check again once the sensor is powered.", "ok");
      return;
    }
    checkFirstPacket();
  }, PACKET_WATCH_INTERVAL_MS);
}

function setPacketStatus(text, badgeClass) {
  const el = document.getElementById("wizard-verify-status");
  if (!el) return;
  el.textContent = text;
  el.className = `freshness-badge ${badgeClass}`;
}

async function checkFirstPacket() {
  const detail = document.getElementById("wizard-verify-detail");
  if (isDemoMode) {
    setPacketStatus("Demo preview · no packet", "freshness-badge--offline");
    if (detail) detail.textContent = "Demo data is simulated, so there is no real first packet to wait for. Exit the demo to provision hardware.";
    return;
  }

  await fetchDevices();
  const pondId = wizardPondId || document.getElementById("provision-pond-id")?.value || "";
  if (pondId) {
    try {
      const { res, data } = await apiFetch(API.pondLatest(pondId));
      if (res.ok) latestPondCache.set(String(pondId), data);
    } catch {
      /* The selector change still works; the next refresh retries. */
    }
  }

  const pondDevices = devices.filter((device) => String(device.pond_id ?? "") === String(pondId));
  const device = pondDevices.find((row) => String(row.pairing_status || "").toLowerCase() === "paired")
    || pondDevices[0]
    || null;
  if (!device) {
    setPacketStatus("Waiting for first packet", "freshness-badge--offline");
    if (detail) detail.textContent = "No device is assigned to this pond yet. Pair a device in step 2, then check again.";
    return;
  }

  const latest = pondId ? latestPondCache.get(String(pondId)) : null;
  const readingAt = latest?.last_device_reading_at || device.last_reading_at || null;
  const readingMeta = getFreshnessMeta(readingAt, { sourceType: "sensor" });
  const heartbeatMeta = getFreshnessMeta(device.last_seen_at, { sourceType: "heartbeat" });
  const lastPacket = readingAt || device.last_seen_at || null;

  if (readingMeta.isFresh || heartbeatMeta.isFresh) {
    stopPacketWatch();
    setPacketStatus("First packet received", "freshness-badge--live");
    if (detail) {
      detail.textContent = `${device.device_id} reported ${readingMeta.isFresh ? "a reading" : "a heartbeat"} ${formatFreshness(lastPacket)}. Last packet ${formatTimestamp(lastPacket)}.`;
    }
    return;
  }

  setPacketStatus(lastPacket ? "Stale · waiting for a new packet" : "Waiting for first packet",
    lastPacket ? "freshness-badge--stale" : "freshness-badge--offline");
  if (detail) {
    detail.textContent = lastPacket
      ? `${device.device_id} last reported ${formatTimestamp(lastPacket)} (${formatFreshness(lastPacket)}), past the 5 minute sensor window. Waiting for the next packet.`
      : `${device.device_id} is paired but has never sent a packet. Power the sensor and confirm its device ID and key.`;
  }
}

function skipFirstPacketCheck() {
  stopPacketWatch();
  setPacketStatus("Skipped for now", "freshness-badge--offline");
  const detail = document.getElementById("wizard-verify-detail");
  if (detail) detail.textContent = "Verification skipped. The sensor still shows as stale or offline in Your devices until its first packet arrives.";
  setFeedback("wizard-verify-feedback", "You can verify any time from Pond & Devices; nothing is left half-configured.", "ok");
}

function provisionKeysText() {
  return provisionDrafts.map((draft) => [
    `Device ID: ${draft.device_id}`,
    `Device key: ${draft.device_key}`,
    `Pairing code: ${draft.pairing_code}`,
    ""
  ].join("\n")).join("\n");
}

function renderProvisionKeys() {
  const container = document.getElementById("provision-keys");
  if (!container) return;
  if (!provisionDrafts.length) {
    container.innerHTML = "";
    return;
  }
  container.innerHTML = provisionDrafts.map((draft) => `
    <div class="key-panel">
      <div class="key-row"><span class="key-label">Device ID</span><span class="key-value">${escapeHtml(draft.device_id)}</span></div>
      <div class="key-row"><span class="key-label">Device key</span><span class="key-value">${escapeHtml(draft.device_key)}</span></div>
      <div class="key-row"><span class="key-label">Pairing code</span><span class="key-value">${escapeHtml(draft.pairing_code)}</span></div>
    </div>
  `).join("") + `
    <div class="key-actions">
      <button type="button" onclick="copyProvisionKeys()">Copy all</button>
      <button type="button" onclick="downloadProvisionKeys()">Download .txt</button>
    </div>
  `;
}

async function copyProvisionKeys() {
  const text = provisionKeysText();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    setFeedback("provision-pair-feedback", "One-time keys copied to the clipboard.", "ok");
  } catch {
    setFeedback("provision-pair-feedback", "Copy failed. Use Download .txt instead.", "error");
  }
}

function downloadProvisionKeys() {
  const text = provisionKeysText();
  if (!text) return;
  const blob = new Blob([text], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "rain-device-keys.txt";
  link.click();
  URL.revokeObjectURL(url);
}

async function issuePairingCode(deviceId) {
  if (guardDemoWrite("issue pairing codes")) return;
  let res;
  let data;
  try {
    ({ res, data } = await apiFetch(API.pairingCode(deviceId), { method: "POST" }));
  } catch (error) {
    setFeedback("device-actions-feedback", apiErrorMessage(error, "Pairing code"), "error");
    return;
  }
  if (!res.ok) {
    setFeedback("device-actions-feedback", data.detail || `Pairing code failed (${res.status}).`, "error");
    return;
  }
  setFeedback("device-actions-feedback", `New one-time pairing code for ${data.device_id}: ${data.pairing_code}`, "ok");
}

async function unpairDevice(deviceId) {
  if (guardDemoWrite("unpair devices")) return;
  let res;
  let data;
  try {
    ({ res, data } = await apiFetch(API.device(deviceId), { method: "DELETE" }));
  } catch (error) {
    setFeedback("device-actions-feedback", apiErrorMessage(error, "Unpair"), "error");
    return;
  }
  if (!res.ok) {
    setFeedback("device-actions-feedback", data.detail || `Unpair failed (${res.status}).`, "error");
    return;
  }
  setFeedback("device-actions-feedback", data.message || "Device unpaired.", "ok");
  await fetchDevices();
}

/* ------------------------------- mutations ------------------------------- */

async function handleCreateStaff(event) {
  event.preventDefault();
  if (guardDemoWrite("create staff accounts", "staff-feedback")) return;
  if (!isAdmin()) {
    setFeedback("staff-feedback", "Admin privileges are required.", "error");
    return;
  }
  const payload = {
    full_name: document.getElementById("staff-full-name")?.value?.trim(),
    username: document.getElementById("staff-username")?.value?.trim().toLowerCase(),
    password: document.getElementById("staff-password")?.value,
    role: document.getElementById("staff-role")?.value || "farmer"
  };
  let res;
  let data;
  try {
    ({ res, data } = await apiFetch(API.createStaff, { method: "POST", payload }));
  } catch (error) {
    setFeedback("staff-feedback", apiErrorMessage(error, "Staff creation"), "error");
    return;
  }
  if (!res.ok) {
    setFeedback("staff-feedback", data.detail || `Staff creation failed (${res.status}).`, "error");
    return;
  }
  event.target.reset();
  setFeedback("staff-feedback", `Staff account @${data.username} created as ${data.role}.`, "ok");
  showToast(`Staff account @${data.username} created.`);
  await fetchStaff();
}

async function submitManualEntry(event) {
  event.preventDefault();
  if (guardDemoWrite("save test kit readings", "manual-entry-feedback")) return;

  const ammoniaInput = document.getElementById("manual-ammonia");
  const doInput = document.getElementById("manual-do");
  const ammoniaRaw = ammoniaInput?.value ?? "";
  const doRaw = doInput?.value ?? "";
  if (ammoniaRaw === "" && doRaw === "") {
    setFeedback("manual-entry-feedback", "Enter at least one reading before saving.", "error");
    return;
  }
  const pondId = Number(document.getElementById("manual-pond-id")?.value);
  if (!pondId) {
    setFeedback("manual-entry-feedback", "Select a pond first.", "error");
    return;
  }

  const ammoniaValue = ammoniaRaw === "" ? null : Number(ammoniaRaw);
  const doValue = doRaw === "" ? null : Number(doRaw);
  if ((ammoniaValue !== null && !Number.isFinite(ammoniaValue)) || (doValue !== null && !Number.isFinite(doValue))) {
    setFeedback("manual-entry-feedback", "Enter numeric readings only.", "error");
    return;
  }

  /* A value outside the physical range is far more likely to be a kit or probe
     fault than a pond reading, so it is never saved silently. */
  const findings = previewManualSanity();
  if (findings.some((finding) => finding.level === "impossible")) {
    setFeedback("manual-entry-feedback", "This reading is outside the possible range. Re-test and enter a corrected value.", "error");
    document.getElementById("manual-sanity-warning")?.scrollIntoView({ block: "nearest" });
    return;
  }

  let res;
  let data;
  try {
    ({ res, data } = await apiFetch(API.manualIngest, {
      method: "POST",
      payload: {
        pond_id: pondId,
        ammonia_total: ammoniaValue,
        dissolved_oxygen: doValue,
        is_demo: false
      }
    }));
  } catch (error) {
    setFeedback("manual-entry-feedback", apiErrorMessage(error, "Saving"), "error");
    return;
  }
  if (!res.ok) {
    setFeedback("manual-entry-feedback", data.detail || `Saving failed (${res.status}).`, "error");
    return;
  }

  const recorded = (data.recorded_parameters || []).join(" + ") || "reading";
  setFeedback("manual-entry-feedback", `Saved ${recorded}. Pond status is now ${data.pond_status || "recalculated"}.`
    + (findings.length ? " Flagged out-of-bounds — re-test before acting on it." : ""), "ok");
  showToast(`Test kit saved · ${recorded}`);
  if (ammoniaInput) ammoniaInput.value = "";
  if (doInput) doInput.value = "";
  previewManualSanity();
  await refreshAllData();
}

async function handlePairDevice(event) {
  event.preventDefault();
  if (guardDemoWrite("pair devices")) return;
  const pondId = Number(document.getElementById("device-pond-id")?.value);
  if (!pondId) {
    setFeedback("device-feedback", "Register a pond before pairing a device.", "error");
    return;
  }
  const payload = {
    device_id: document.getElementById("pair-device-id")?.value?.trim(),
    pairing_code: document.getElementById("pairing-code")?.value?.trim(),
    pond_id: pondId
  };
  let res;
  let data;
  try {
    ({ res, data } = await apiFetch(API.pairDevice, { method: "POST", payload }));
  } catch (error) {
    setFeedback("device-feedback", apiErrorMessage(error, "Pairing"), "error");
    return;
  }
  if (!res.ok) {
    setFeedback("device-feedback", data.detail || `Pairing failed (${res.status}).`, "error");
    return;
  }
  setFeedback("device-feedback", `Device ${data.device_id} paired.`, "ok");
  event.target.reset();
  await fetchDevices();
}

async function refreshPondViews() {
  await refreshPondLatest();
  renderAll();
}

/* PATCH /api/ponds/{pond_id} — species, growth stage and staff assignment. */
async function handleUpdatePondAssignments(event) {
  event.preventDefault();
  if (guardDemoWrite("update pond assignments", "assignment-feedback")) return;
  if (!isAdmin()) {
    setFeedback("assignment-feedback", "Admin privileges are required.", "error");
    return;
  }
  const pondId = document.getElementById("assign-pond-id")?.value;
  if (!pondId) {
    setFeedback("assignment-feedback", "Register a pond before assigning it.", "error");
    return;
  }

  const payload = {
    growth_stage: document.getElementById("assign-growth-stage")?.value || "fingerlings",
    manager_id: Number(document.getElementById("assign-manager")?.value) || null,
    farmer_id: Number(document.getElementById("assign-farmer")?.value) || null
  };
  const speciesId = document.getElementById("assign-species")?.value;
  if (speciesId) payload.species_id = speciesId;

  const data = await requestJsonWithFeedback(API.pond(pondId), "PATCH", payload, "assignment-feedback", "Assignment update");
  if (!data) return;
  setFeedback("assignment-feedback", `Pond ${data.pond_id_code || pondId} updated (${data.growth_stage || payload.growth_stage}).`, "ok");
  showToast("Pond assignments saved.");
  await fetchPonds();
  await refreshPondViews();
  loadPondAssignmentForm(pondId);
}

/* POST /api/monitoring/growth */
async function submitGrowthRecord(event) {
  event.preventDefault();
  if (guardDemoWrite("save growth records", "growth-feedback")) return;

  const pondId = Number(document.getElementById("records-pond-id")?.value || selectedPondId);
  if (!pondId) {
    setFeedback("growth-feedback", "Select a pond first.", "error");
    return;
  }
  const weightRaw = document.getElementById("growth-average-weight")?.value ?? "";
  if (weightRaw === "") {
    setFeedback("growth-feedback", "Average weight is required.", "error");
    return;
  }
  const countRaw = document.getElementById("growth-estimated-count")?.value ?? "";
  const feedingRaw = document.getElementById("growth-feeding-rate")?.value ?? "";
  const payload = {
    pond_id: pondId,
    average_weight_g: Number(weightRaw),
    estimated_count: countRaw === "" ? null : Number(countRaw),
    feeding_rate_kg: feedingRaw === "" ? null : Number(feedingRaw),
    notes: document.getElementById("growth-notes")?.value?.trim() || null
  };
  const speciesId = document.getElementById("growth-species")?.value;
  if (speciesId) payload.species_id = speciesId;

  const data = await requestJsonWithFeedback(API.growth, "POST", payload, "growth-feedback", "Growth record");
  if (!data) return;
  setFeedback("growth-feedback", `Saved ${payload.average_weight_g} g average weight${payload.feeding_rate_kg !== null ? ` at ${payload.feeding_rate_kg} kg/day` : ""}.`, "ok");
  showToast("Growth record saved.");
  event.target.reset();
  populateGrowthSpeciesOptions();
  await fetchPonds();
  await refreshPondViews();
}

function handleRecordsPondChange(pondId) {
  if (!pondId) return;
  handlePondSelectorChange(pondId);
  populateGrowthSpeciesOptions();
  fetchHistoricalRecords(pondId);
}

/* --------------------------- alert routing --------------------------- */

/* Reads the dispatcher's own configuration. The payload is stripped of secrets
   server-side (host only, no URL path, no keys, no numbers), so this function
   only renders it. */
async function loadAlertChannels() {
  const body = document.getElementById("alert-channels-body");
  if (!body) return;
  setFeedback("alert-channels-feedback", "");
  if (!isAdmin()) {
    body.innerHTML = `<p class="text-sm opacity-75">Admin privileges are required to review alert routing.</p>`;
    return;
  }
  if (isDemoMode) {
    body.innerHTML = `<p class="text-sm opacity-75">Demo preview · alert routing is configured on the server. Sign in as an admin to review this farm's channels and send a test alert.</p>`;
    return;
  }
  body.innerHTML = `<p class="text-sm opacity-75">Loading routing settings…</p>`;
  try {
    const { res, data } = await apiFetch(API.alertChannels);
    if (!res.ok) {
      body.innerHTML = `<p class="text-sm opacity-75">Routing settings are unavailable right now (${res.status}).</p>`;
      return;
    }
    alertChannelsCache = data;
    body.innerHTML = renderAlertChannels(alertChannelsCache);
  } catch {
    body.innerHTML = `<p class="text-sm opacity-75">Routing settings could not be loaded. Check your connection.</p>`;
  }
}

function renderAlertChannels(payload) {
  const severities = (payload.dispatch_severities || []).join(" / ") || "none configured";
  const cooldown = payload.cooldown_minutes ?? "—";
  return `
    <div class="channel-summary">
      <div class="channel-summary-item"><span>Severity routing</span><strong>${escapeHtml(severities)}</strong></div>
      <div class="channel-summary-item"><span>Cooldown per pond + alert</span><strong>${escapeHtml(String(cooldown))} min</strong></div>
      <div class="channel-summary-item"><span>Dispatch state</span><strong>${payload.any_channel_ready ? "At least one channel ready" : "No channel configured"}</strong></div>
    </div>
    <div class="channel-list">
      ${(payload.channels || []).map(renderChannelRow).join("")}
    </div>
    <p class="section-note">Severity routing means an alert only leaves the building for those statuses. A repeat of the same pond and alert type inside the cooldown is suppressed, not queued.</p>`;
}

function renderChannelRow(channel) {
  const tone = channel.configured ? "ready" : channel.optional ? "optional" : "off";
  const label = channel.configured ? "Configured" : channel.optional ? "Optional · off by default" : "Not configured";
  const extras = [];
  if (channel.target) extras.push(`Target: <strong>${escapeHtml(channel.target)}</strong>`);
  if (channel.signing && channel.signing !== "not_applicable") extras.push(`Signing: ${escapeHtml(String(channel.signing))}`);
  if (channel.recipient_count) extras.push(`${escapeHtml(String(channel.recipient_count))} recipient(s)`);
  return `
    <article class="channel-row" data-channel="${escapeHtml(channel.id)}">
      <div class="channel-row-head">
        <span class="channel-name">${escapeHtml(channel.label)}</span>
        <span class="channel-chip channel-chip--${tone}">${escapeHtml(label)}</span>
      </div>
      <p class="channel-detail">${escapeHtml(channel.detail || "")}</p>
      ${extras.length ? `<p class="channel-meta">${extras.join(" · ")}</p>` : ""}
    </article>`;
}

/* Uses the existing admin-only dispatcher test route, so it exercises the real
   severity + cooldown rules instead of showing a fake success message. */
async function sendTestAlert() {
  if (guardDemoWrite("send test alerts", "alert-channels-feedback")) return;
  if (!isAdmin()) {
    setFeedback("alert-channels-feedback", "Admin privileges are required.", "error");
    return;
  }
  const pondId = Number(selectedPondId);
  if (!pondId) {
    setFeedback("alert-channels-feedback", "Select a pond before sending a test alert.", "error");
    return;
  }
  setFeedback("alert-channels-feedback", "Sending…");
  const data = await requestJsonWithFeedback(API.testDispatch, "POST", {
    pond_id: pondId,
    alert_type: "manual_test",
    severity: "ALERT",
    message: `Test alert from the dashboard at ${new Date().toISOString()}.`
  }, "alert-channels-feedback", "Test alert");
  if (!data) return;
  const outcome = String(data.outcome || "");
  const messages = {
    sent: `Sent via ${(data.channels_sent || []).join(", ") || "a configured channel"}.`,
    suppressed_cooldown: "Suppressed by the cooldown — a test for this pond already went out inside the window.",
    skipped_severity: "Not dispatched: ALERT is below the configured severity threshold.",
    skipped_unconfigured: "Nothing was sent: no webhook, SMS or WhatsApp channel is configured.",
    failed: `Every configured channel refused it${data.reason ? ` (${data.reason})` : ""}.`
  };
  setFeedback(
    "alert-channels-feedback",
    messages[outcome] || `Outcome: ${outcome || "unknown"}.`,
    outcome === "sent" ? "ok" : "error"
  );
}

/* ------------------------------ CSV export ------------------------------ */

/* Spreadsheet formula injection guard. Excel, Sheets and LibreOffice execute a
   cell that starts with =, +, - or @, so every such cell is prefixed with an
   apostrophe and stays text. Quoting is added only where CSV requires it. */
function csvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  const guarded = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replaceAll('"', '""')}"` : guarded;
}

function csvRow(cells) {
  return cells.map(csvCell).join(",");
}

function csvTime(iso) {
  if (!iso) return "";
  const stamp = new Date(iso);
  return Number.isNaN(stamp.getTime()) ? "" : stamp.toISOString();
}

function csvSlug(value) {
  return String(value ?? "").trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "pond";
}

function csvStamp() {
  const now = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

function downloadCsv(filename, rows) {
  const body = rows.map(csvRow).join("\r\n");
  const blob = new Blob([`\uFEFF${body}\r\n`], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function exportPrefix() {
  return isDemoMode ? "rain-demo" : "rain";
}

/* Shared export pipeline: live fetches share the same auth header, status toast
   and connection-error toast, and demo mode never touches the network. Returns
   null when the request failed (a toast is already shown).
   @param {string} path
   @param {Array<any>|null} demoRows
   @param {keyof ExportCollectionResponse} itemsKey
   @returns {Promise<Array<any>|null>}
 */
async function loadExportRecords(path, demoRows, itemsKey) {
  if (isDemoMode) return demoRows;
  try {
    const { res, data } = await apiFetch(path);
    if (!res.ok) {
      showToast(`Export failed (${res.status}).`, "error");
      return null;
    }
    return Array.isArray(data?.[itemsKey]) ? data[itemsKey] : [];
  } catch {
    showToast("Export failed. Check your connection.", "error");
    return null;
  }
}

/* Shared CSV writer: header row, body rows and the consistent file name. */
function buildCsvAndDownload(prefix, slug, headerRows, dataRows) {
  downloadCsv(`${exportPrefix()}-${prefix}-${slug}-${csvStamp()}.csv`, [headerRows, ...dataRows]);
}

/* (a) Water-quality log for the selected pond and timeframe. */
async function exportTelemetryCsv() {
  const pond = selectedPond();
  if (!pond) {
    showToast("Select a pond before exporting.", "error");
    return;
  }
  const meta = [
    pond.pond_id_code || pond.id,
    pond.name,
    pond.fish_species || "unassigned",
    pond.growth_stage || "unassigned",
    timeframe
  ];
  let demoReadings = null;
  if (isDemoMode && pond.demo) {
    demoReadings = [];
    ["Dissolved oxygen", "pH", "Temperature"].forEach((parameter) => {
      demoHistorySeries(pond, parameter).forEach((point) => {
        demoReadings.push({
          parameter_name: parameter,
          value: point.value,
          unit: PARAMETER_BANDS[parameter]?.unit || "",
          source_type: "demo",
          timestamp: point.timestamp
        });
      });
    });
  }
  const readings = await loadExportRecords(
    API.pondReadings(pond.id, timeframe),
    demoReadings,
    "readings"
  );
  if (!readings) return;
  if (!readings.length) {
    showToast(`No ${timeframe} readings for ${pond.name} to export.`, "error");
    return;
  }
  const header = [
    "Pond ID", "Pond name", "Species", "Growth stage", "Timeframe",
    "Parameter", "Value", "Unit", "Source", "Reading time (UTC)", "Data"
  ];
  const rows = readings.map((reading) => [
    ...meta,
    reading.parameter_name,
    reading.value,
    reading.unit || "",
    reading.source_type || "",
    csvTime(reading.timestamp),
    isDemoMode ? "demo (simulated)" : "live"
  ]);
  buildCsvAndDownload("telemetry", `${csvSlug(meta[0])}-${timeframe}`, header, rows);
  showToast(`Exported ${readings.length} readings · ${pond.name}.`);
}

/* (b) Every alert with its lifecycle state, followed by the ack / snooze trail. */
async function exportAlertsCsv() {
  const alerts = notifications.map(normalizeNotification);
  if (!alerts.length) {
    showToast("No alerts to export yet.", "error");
    return;
  }
  const audit = (await fetchAlertAudit()) || [];
  const header = [
    "Record", "Pond", "Alert ID", "Kind", "Parameter", "Severity", "State",
    "Action", "Reason", "Duration (min)", "Snoozed until", "Performed by", "Time (UTC)"
  ];
  const rows = alerts.map((alert) => [
    "alert",
    alert.pondName || "",
    alert.id,
    alert.alertKind,
    alert.parameter,
    alert.severity,
    alert.isOpen ? alert.lifecycleState : "resolved",
    "",
    alert.snoozeReason || "",
    "",
    csvTime(alert.snoozedUntil),
    alert.snoozedBy || alert.acknowledgedBy || "",
    csvTime(alert.timestamp)
  ]);
  audit.forEach((entry) => {
    rows.push([
      "action",
      entry.pond_name || "",
      entry.alert_id,
      entry.alert_kind,
      "",
      "",
      "",
      entry.action,
      entry.reason || "",
      entry.duration_minutes ?? "",
      csvTime(entry.snoozed_until),
      entry.performed_by || "",
      csvTime(entry.performed_at)
    ]);
  });
  buildCsvAndDownload("alerts-audit", `all-ponds-${notificationFilter}`, header, rows);
  showToast(`Exported ${alerts.length} alerts and ${audit.length} lifecycle actions.`);
}

/* (c) Harvest / growth records for the pond selected in Growth & History. */
async function exportGrowthCsv() {
  const pondId = document.getElementById("records-pond-id")?.value || selectedPondId;
  const pond = findPond(pondId) || selectedPond();
  if (!pond) {
    showToast("Select a pond before exporting.", "error");
    return;
  }
  const demoRecords = isDemoMode
    ? demoGrowthRecords.filter((row) => String(row.pond_id) === String(pond.id))
    : null;
  const records = await loadExportRecords(API.growthRecords(pond.id), demoRecords, "records");
  if (!records) return;
  if (!records.length) {
    showToast(`No growth records for ${pond.name} to export.`, "error");
    return;
  }
  const header = [
    "Pond ID", "Pond name", "Species", "Growth stage", "Average weight (g)",
    "Estimated count", "Feeding rate (kg/day)", "Notes", "Recorded at (UTC)", "Data"
  ];
  const rows = records.map((record) => [
    pond.pond_id_code || pond.id,
    pond.name,
    record.species_id || pond.fish_species || "",
    pond.growth_stage || "",
    record.average_weight_g,
    record.estimated_count ?? "",
    record.feeding_rate_kg ?? "",
    record.notes || "",
    csvTime(record.recorded_at),
    isDemoMode ? "demo (simulated)" : "live"
  ]);
  buildCsvAndDownload("growth", `${csvSlug(pond.pond_id_code || pond.id)}-all-time`, header, rows);
  showToast(`Exported ${records.length} growth records · ${pond.name}.`);
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    refreshAllData,
    exportGrowthCsv,
    exportTelemetryCsv,
    exportAlertsCsv,
    loadExportRecords,
    buildCsvAndDownload,
    apiFetch,
    ApiWakeError,
    saveSnapshotCache,
    readSnapshotCache,
    clearSnapshotCache,
    setSnapshotCacheInfo,
    displayStatusLabel,
    computeTrendStats,
    filterAndSortPonds,
    loadHistory,
    setOfflineState,
    csvCell
  };
}

function renderLoadingSkeletons() {
  if (ponds.length) return;
  const triage = document.getElementById("triage-strip");
  if (triage) {
    triage.innerHTML = `<div class="skeleton-grid" aria-label="Loading ponds" role="status"><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div></div>`;
  }
}

async function refreshAllData() {
  showDashboardError("");
  renderLoadingSkeletons();
  const results = await Promise.allSettled([
    fetchPonds(),
    fetchDevices(),
    fetchNotifications(),
    fetchStaff(),
    fetchSecurityEvents(),
    fetchReferences(),
    fetchSpecies(),
    fetchAlertAudit()
  ]);
  try {
    await refreshPondLatest();
  } catch (error) {
    console.warn("Unable to refresh latest pond readings.", error);
    showDashboardError("The dashboard could not reach the API. Check that the backend is running, then refresh.");
  }
  const hadLiveSuccess = !isDemoMode && results.some((r) => r.status === "fulfilled") && !snapshotCacheInfo;
  if (hadLiveSuccess && (typeof navigator === "undefined" || navigator.onLine !== false)) {
    lastSyncAt = new Date().toISOString();
    setOfflineState(false);
  }
  try {
    renderAll();
  } catch (error) {
    console.warn("Unable to render the dashboard.", error);
    showDashboardError("The dashboard could not render its data. Refresh the page to recover.");
  }
  try {
    if (chartTab === "correlation") await loadCorrelationChart();
    else await loadParameterChart();
  } catch (error) {
    console.warn("Unable to load the chart.", error);
  }

  // A cold start shows the snapshot banner (with fresh data) instead of an
  // error; only a total outage with nothing cached is a global error.
  if (!ponds.length && results.some((result) => result.status === "rejected")) {
    if (snapshotCacheInfo && readSnapshotCache()) {
      showDashboardError("The backend is unreachable. Showing the cached snapshot until it wakes.");
    } else if (!document.getElementById("wake-banner")?.classList.contains("hidden")) {
      showDashboardError("");
    } else {
      showDashboardError("The dashboard could not reach the API. Check that the backend is running, then refresh.");
    }
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  // Escape and the backdrop both close the mobile drawer; resizing up does too.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (document.getElementById("dashboard-screen")?.classList.contains("sidebar-open")) {
      closeSidebarMenu();
    }
  });
  window.addEventListener("resize", syncSidebarForViewport);
  window.addEventListener("offline", () => setOfflineState(true));
  window.addEventListener("online", () => {
    setOfflineState(false);
    if (currentUser || isDemoMode) refreshAllData();
  });
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    setOfflineState(true);
  }

  loadCalibrationStore();
  // Snooze countdowns tick in place; no re-render, so open forms keep focus.
  snoozeTickTimer = setInterval(tickSnoozeCountdowns, 30000);
  syncUserHud();
  setDemoChrome();
  renderReferences();
  // The reference catalogue is public, so the fish database fills in before login.
  const referencesPromise = fetchReferences().catch((error) => {
    console.warn("Unable to load initial references.", error);
  });
  if (localStorage.getItem(TOKEN_KEY)) {
    let verified = false;
    for (let attempt = 1; attempt <= 3 && !verified; attempt += 1) {
      try {
        await loadCurrentUser();
        verified = true;
      } catch (error) {
        // Only a rejected token is an auth failure. A waking or unreachable
        // backend must not sign the operator out; retry the verification.
        if (error?.isAuthError) {
          logout();
          showDashboardError("Your session has expired. Sign in again.");
          await referencesPromise;
          return;
        }
        showDashboardError("The backend is waking up or unreachable. Retrying in a few seconds…");
        if (attempt < 3) await sleepWithJitter(backoffBaseMs() * attempt);
      }
    }
    if (verified) {
      try {
        await refreshAllData();
        showSection("overview");
      } catch (error) {
        console.warn("Initial dashboard load failed.", error);
      }
    }
  }
  await referencesPromise;
});
