/* R.A.I.N. Smart Pond — dashboard controller.
 *
 * Every URL in the API map below exists in backend/app/api/*.py. The contract
 * test in backend/tests/test_frontend_contract.py fails if a fetch target, an
 * inline handler or a getElementById() target drifts away from the routers or
 * from index.html, so this file stays the single source of truth.
 */

const API_BASE = window.API_BASE || "";

const API = {
  login: "/api/auth/login",                 // POST, application/x-www-form-urlencoded
  registerAdmin: "/api/auth/register-admin", // POST, JSON
  resetPassword: "/api/auth/reset-password", // POST, JSON
  createStaff: "/api/auth/create-staff",     // POST, JSON, admin only
  me: "/api/auth/me",                        // GET
  ponds: "/api/ponds/",                      // GET list, POST create
  staff: "/api/ponds/staff",                 // GET, admin only
  species: "/api/species",                   // GET
  explainPond: (pondId) => `/api/ponds/${encodeURIComponent(pondId)}/explain`,
  pondLatest: (pondId) => `/api/monitoring/pond/${encodeURIComponent(pondId)}/latest`,
  pondHistory: (pondId, parameter, range) =>
    `/api/monitoring/pond/${encodeURIComponent(pondId)}/history`
    + `?parameter_name=${encodeURIComponent(parameter)}&timeframe=${encodeURIComponent(range)}`,
  devices: "/api/devices/",                  // GET list, POST batch create
  pairDevice: "/api/devices/pair",           // POST
  device: (deviceId) => `/api/devices/${encodeURIComponent(deviceId)}`,                 // DELETE
  pairingCode: (deviceId) => `/api/devices/${encodeURIComponent(deviceId)}/pairing-code`, // POST
  pond: (pondId) => `/api/ponds/${encodeURIComponent(pondId)}`, // PATCH assignments
  manualIngest: "/api/monitoring/ingest/manual",          // POST
  growth: "/api/monitoring/growth",                       // POST
  notifications: "/api/monitoring/notifications",         // GET
  securityEvents: "/api/monitoring/security-events?limit=100", // GET, admin only
  historicalRecords: (pondId) =>
    `/api/monitoring/historical-records/${encodeURIComponent(pondId)}`, // GET
  references: "/api/monitoring/references"                // GET
};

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
  "security-events"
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
const SANITY_LABEL = "Sensor Dropout / Sanity Warning";
const SANITY_ALERT_PATTERN = /stuck|dropout|physical|fault|missing data/i;

/* Calibration dates have no backend column yet, so they are kept in this
   browser and labelled as local/unverified everywhere they appear. */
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
let wizardPondId = "";
let wizardStep = 1;
let packetWatchTimer = null;
let packetWatchChecks = 0;
let calibrationStore = {};
let calibrationFormPondId = "";
let toastTimer = null;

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
  el.textContent = message;
  el.classList.toggle("hidden", !message);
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
  readout.innerHTML = `
    <p class="section-note">${escapeHtml(pond?.name || "Selected pond")} · local record${record?.saved_at ? ` · updated <span class="tnum">${escapeHtml(formatTimestamp(record.saved_at))}</span>` : ""}</p>
    ${rows.map((row) => `
      <div class="calibration-row">
        <span class="calibration-label">${escapeHtml(row.key)}</span>
        <span class="calibration-dates">${row.entry?.last ? `last ${escapeHtml(row.entry.last)} · next ${escapeHtml(String(row.entry.next_due || "").slice(0, 10) || "—")}` : "no date recorded"}</span>
        ${calibrationChip(row.entry)}
      </div>
    `).join("")}
  `;
}

function saveCalibrationRecord() {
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
      ? "Saved in this browser only. The API has no calibration field yet, so this stays local and unverified."
      : "Browser storage is unavailable, so this calibration record will not survive a reload.",
    stored ? "ok" : "error"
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
  setHidden("manual-sanity-confirm-row", !findings.length);
  const confirmBox = document.getElementById("manual-confirm-out-of-bounds");
  if (!findings.length && confirmBox) confirmBox.checked = false;
  return findings;
}

function statusStateClass(status = "") {
  const upper = String(status).toUpperCase();
  if (upper === "SAFE" || upper === "HEALTHY") return "rsr-state--safe";
  if (upper === "ALERT" || upper === "WATCH") return "rsr-state--warning";
  if (upper === "ENDANGERED" || upper === "CRITICAL") return "rsr-state--danger";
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
  return `<span class="rsr-badge ${statusStateClass(status)} px-2.5 py-1 rounded-full text-[10px] font-extrabold ${extra}">${escapeHtml(status)}</span>`;
}

/* Alert severities arrive as ALERT / HIGH / ENDANGERED / CRITICAL. */
function severityStateClass(severity = "") {
  const upper = String(severity).toUpperCase();
  if (upper === "HIGH" || upper === "CRITICAL" || upper === "ENDANGERED" || upper === "DANGER") return "rsr-state--danger";
  if (upper === "ALERT" || upper === "WARNING" || upper === "MEDIUM") return "rsr-state--warning";
  return "rsr-state--stale";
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
  const next = input.type === "password" ? "text" : "password";
  input.type = next;
  if (btn) btn.textContent = next === "password" ? "👁️" : "🙈";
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
  if (!group) return;
  const collapsed = group.classList.toggle("hidden");
  if (chevron) chevron.textContent = collapsed ? "▸" : "▾";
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
    renderCalibrationReadout();
    syncWizardReadOnly();
    if (isAdmin()) {
      fetchDevices();
      loadPondAssignmentForm(selectedPondId);
    }
  }
  if (sectionKey === "pond-records") fetchHistoricalRecords();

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

function logout() {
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
  const res = await fetch(`${API_BASE}${API.me}`, { headers: authHeaders() });
  if (!res.ok) throw new Error("Unauthorized");
  currentUser = await res.json();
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
    const res = await fetch(`${API_BASE}${API.login}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password }).toString()
    });

    const data = await res.json().catch(() => ({}));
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
    await refreshAllData();
    showSection("overview");
  } catch (err) {
    showAuthError(err.message || "Sign in failed");
  }
}

async function handleAdminRegister(event) {
  event.preventDefault();
  const payload = {
    username: document.getElementById("reg-username")?.value?.trim().toLowerCase(),
    farm_name: document.getElementById("reg-farm")?.value?.trim(),
    password: document.getElementById("reg-password")?.value
  };
  const res = await fetch(`${API_BASE}${API.registerAdmin}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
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
  const res = await fetch(`${API_BASE}${API.resetPassword}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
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
    const res = await fetch(`${API_BASE}${API.ponds}`, { headers: authHeaders() });
    if (!res.ok) throw new Error(`Failed to load ponds (${res.status}).`);
    const data = await res.json();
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
  await Promise.allSettled(ponds.slice(0, MAX_PONDS_FOR_LATEST).map(async (pond) => {
    const res = await fetch(`${API_BASE}${API.pondLatest(pond.id)}`, { headers: authHeaders() });
    if (!res.ok) return;
    latestPondCache.set(String(pond.id), await res.json());
  }));
}

async function fetchDevices() {
  showDevicesError("");
  if (isDemoMode) {
    devices = structuredClone(demoDevices);
    renderDevices();
    return;
  }
  try {
    const res = await fetch(`${API_BASE}${API.devices}`, { headers: authHeaders() });
    if (!res.ok) {
      devices = [];
      renderDevices();
      showDevicesError(`Devices could not be loaded (${res.status}).`);
      return;
    }
    const data = await res.json();
    // GET /api/devices/ answers with a bare list; tolerate a { devices } envelope.
    devices = Array.isArray(data) ? data : (Array.isArray(data?.devices) ? data.devices : []);
    renderDevices();
  } catch {
    devices = [];
    renderDevices();
    showDevicesError("Devices could not be loaded. Check your connection.");
  }
}

async function fetchNotifications() {
  if (isDemoMode) {
    notifications = structuredClone(demoNotifications);
    renderNotifications();
    return;
  }
  const res = await fetch(`${API_BASE}${API.notifications}`, { headers: authHeaders() });
  if (!res.ok) {
    notifications = [];
    renderNotifications();
    return;
  }
  const data = await res.json();
  notifications = Array.isArray(data) ? data : [];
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
  const res = await fetch(`${API_BASE}${API.staff}`, { headers: authHeaders() });
  if (!res.ok) {
    staffMembers = [];
    renderStaff([]);
    renderStaffOptions();
    return;
  }
  const data = await res.json();
  staffMembers = Array.isArray(data) ? data : [];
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
  const res = await fetch(`${API_BASE}${API.securityEvents}`, { headers: authHeaders() });
  if (!res.ok) {
    list.innerHTML = `<p class="text-sm opacity-75">Security events are unavailable right now (${res.status}).</p>`;
    return;
  }
  const events = await res.json();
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
    const res = await fetch(`${API_BASE}${API.references}`, { headers: authHeaders() });
    if (!res.ok) throw new Error(`References unavailable (${res.status})`);
    const catalog = await res.json();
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
    const res = await fetch(`${API_BASE}${API.species}`, { headers: authHeaders() });
    if (!res.ok) return;
    const species = await res.json();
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
    "assign-pond-id"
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
function renderOnboarding() {
  const empty = ponds.length === 0;
  setHidden("onboarding-banner", !empty);
  if (!empty) return;
  setText("onboarding-title", isDemoMode ? "Demo farm is empty" : "No ponds registered yet");
  setText("onboarding-copy", isDemoMode
    ? "Exit the demo to create a pond or pair a device."
    : "Create your first pond or pair a device to start live triage. Sample data stays a read-only preview.");
}

function renderTriage() {
  const strip = document.getElementById("triage-strip");
  if (!strip) return;
  if (!ponds.length) {
    strip.innerHTML = `<p class="text-sm opacity-75">No ponds yet. Triage fills in as soon as a pond is registered.</p>`;
    setText("triage-headline", "Nothing to triage yet");
    return;
  }

  const rank = { ENDANGERED: 0, ALERT: 1, STALE: 2, SAFE: 3 };
  const ranked = [...ponds].sort((a, b) => rank[pondStatus(a)] - rank[pondStatus(b)]);
  const counts = ranked.reduce((acc, pond) => {
    const status = pondStatus(pond);
    acc[status] = (acc[status] || 0) + 1;
    return acc;
  }, {});
  const summary = ["ENDANGERED", "ALERT", "STALE", "SAFE"]
    .filter((status) => counts[status])
    .map((status) => `${counts[status]} ${status.toLowerCase()}`);
  setText("triage-headline", summary.length ? summary.join(" · ") : "Nothing to triage yet");

  strip.innerHTML = ranked.map((pond) => {
    const status = pondStatus(pond);
    const selected = String(pond.id) === String(selectedPondId);
    const meta = pondFreshnessMeta(pond);
    const heartbeat = getFreshnessMeta(pondHeartbeat(pond), { sourceType: "heartbeat" });
    return `
      <button type="button"
              class="triage-card triage-card--${status.toLowerCase()}${selected ? " is-selected" : ""}"
              onclick="handlePondSelectorChange('${safeId(pond.id)}')"
              aria-pressed="${selected}">
        <span class="triage-card-top">
          <span class="triage-card-name">${escapeHtml(pond.name)}</span>
          <span class="triage-card-flags">${statusBadge(status)}${freshnessNote(meta)}${sanityBadge(pondSanity(pond))}</span>
        </span>
        <span class="triage-card-meta">${escapeHtml(pond.pond_id_code || pond.id)} · ${escapeHtml(pond.fish_species || "species unassigned")}</span>
        <span class="triage-card-top">
          <span class="pond-metric text-xs font-bold${meta.isFresh ? "" : " reading--stale"}">${escapeHtml(latestReadingSummary(pond))}</span>
          ${freshnessBadge(meta)}
        </span>
        <span class="triage-card-meta">Last seen <span class="tnum">${escapeHtml(formatTimestamp(pondFreshness(pond)))}</span> · heartbeat <span class="tnum">${escapeHtml(heartbeat.state === "NO_DATA" ? "never" : formatFreshness(pondHeartbeat(pond)))}</span></span>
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
      emptyStatus.textContent = "NO POND";
      emptyStatus.className = "rsr-badge rsr-state--unavailable px-3 py-1 rounded-full text-xs font-extrabold";
    }
    if (inspectBtn) inspectBtn.disabled = true;
    setFreshnessChip("overview-latest-freshness", null);
    setText("overview-last-seen", "Last seen — · heartbeat never");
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
    meta.isFresh ? formatFreshness(pondFreshness(pond)) : "not current"
  ].filter(Boolean).join(" · ") || "No sensor or test-kit reading available.");
  const latestValueEl = document.getElementById("overview-latest-value");
  if (latestValueEl) latestValueEl.classList.toggle("reading--stale", !meta.isFresh);
  setFreshnessChip("overview-latest-freshness", meta);
  setText("overview-last-seen", `Last seen ${formatTimestamp(pondFreshness(pond))} · heartbeat ${heartbeat.state === "NO_DATA" ? "never" : formatFreshness(pondHeartbeat(pond))}`);

  const statusEl = document.getElementById("overview-pond-status");
  if (statusEl) {
    statusEl.textContent = status;
    statusEl.className = `rsr-badge ${statusStateClass(status)} px-3 py-1 rounded-full text-xs font-extrabold`;
  }
  setText("overview-pond-status-note",
    (pondSanity(pond).level !== "ok"
      ? "SENSOR DROPOUT — "
      : meta.isFresh
        ? ""
        : meta.state === "STALE"
          ? "Stale reading — "
          : "DATA UNAVAILABLE — ")
    + (latest?.assessment?.problem_description
      || `${pond.growth_stage || "unassigned"} stage · ${stockSummary(pond)}`));
  if (inspectBtn) inspectBtn.disabled = false;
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
            <div class="text-xs font-bold uppercase tracking-widest opacity-75">${preview ? "Simulated Preview" : "Live telemetry"}</div>
            ${freshnessBadge(meta)}
          </div>
          <h4 class="text-xl font-bold mt-3">${preview ? "Simulated Preview" : "Awaiting / Stale Telemetry"}</h4>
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
        <div class="text-xs font-bold uppercase tracking-widest opacity-75">Dissolved oxygen</div>
        <div class="text-4xl font-mono font-bold mt-2">${escapeHtml(doValue)} <span class="text-base">mg/L</span></div>
        <span class="rsr-badge ${statusStateClass(status)} inline-flex mt-3 px-3 py-1 rounded-full text-xs font-extrabold">${status}</span>
      </div>
      <div class="rsr-hero-card">
        <div class="text-xs font-bold uppercase tracking-widest opacity-75">Derived column profile</div>
        <p class="text-sm mt-2 leading-relaxed">${escapeHtml(stratNote)}</p>
        <div class="text-xs font-mono mt-3 opacity-80 tnum">${escapeHtml(pond.fish_species || "Species unassigned")} · ${escapeHtml(pond.growth_stage || "stage unassigned")} · updated <span class="freshness">${escapeHtml(formatFreshness(pondFreshness(pond)))}</span> (${escapeHtml(lastSeen)})</div>
      </div>
    </div>`;
}

function renderParameterCards() {
  const grid = document.getElementById("parameter-cards-grid");
  if (!grid) return;
  const pond = selectedPond();
  if (!pond) {
    grid.innerHTML = `<p class="text-sm opacity-75 col-span-full">No pond selected.</p>`;
    return;
  }
  const latest = latestFor(pond);
  const readings = latest?.parameters || [];
  if (!readings.length) {
    grid.innerHTML = `<p class="text-sm opacity-75 col-span-full">No parameter readings yet for ${escapeHtml(pond.name)}. Add a test-kit reading or pair a sensor.</p>`;
    return;
  }
  grid.innerHTML = readings.map((param) => {
    const meta = getFreshnessMeta(param.timestamp, {
      sourceType: freshnessSourceType(param.reading_source || param.input_method)
    });
    const sanity = evaluateSanity(param.parameter_name || param.label, param.value);
    const flagged = sanity.level !== "ok";
    return `
    <article class="panel-card p-5 rounded-2xl border">
      <div class="flex items-center justify-between gap-2">
        <div class="text-xs font-bold uppercase tracking-wider opacity-75">${escapeHtml(param.label || param.parameter_name)}</div>
        ${flagged
          ? sanityBadge(sanity)
          : `<span class="rsr-badge ${paramStatusClass(param.status)} px-2 py-0.5 rounded-full text-[10px] font-extrabold">${escapeHtml(param.status || "No data")}</span>`}
      </div>
      <div class="pond-metric text-3xl font-mono font-bold mt-2${meta.isFresh && !flagged ? "" : " reading--stale"}">${param.value === null || param.value === undefined ? "—" : escapeHtml(param.value)}<span class="text-sm"> ${escapeHtml(param.unit || "")}</span></div>
      <div class="triage-card-meta mt-2">Safe ${escapeHtml(param.safe_range || "not configured")}</div>
      <div class="flex items-center justify-between gap-2 mt-2">
        ${freshnessBadge(meta)}
        <span class="freshness tnum">${escapeHtml(formatTimestamp(param.timestamp))}</span>
      </div>
      ${sanityNote(sanity, "mt-2")}
      ${meta.isFresh ? "" : `<p class="freshness-note freshness-note--${meta.state.toLowerCase()} mt-2">${meta.state === "STALE" ? "Stale reading — re-test or check the sensor." : "DATA UNAVAILABLE — no current reading."}</p>`}
    </article>
  `;
  }).join("");

}

function renderPonds() {
  const query = (document.getElementById("pond-health-search")?.value || "").trim().toLowerCase();
  const filtered = ponds.filter((pond) => !query || [
    pond.pond_id_code, pond.name, pond.fish_species, pond.health_status, pondStatus(pond)
  ].some((value) => String(value || "").toLowerCase().includes(query)));

  const tbody = document.getElementById("pond-health-table-body");
  if (tbody) {
    tbody.innerHTML = filtered.length
      ? filtered.map((pond) => {
        const status = pondStatus(pond);
        const meta = pondFreshnessMeta(pond);
        const note = freshnessNote(meta);
        return `
          <tr class="${String(pond.id) === String(selectedPondId) ? "bg-white/5" : ""}">
            <td class="py-3 px-6 font-mono">${escapeHtml(pond.pond_id_code || pond.id)}</td>
            <td class="py-3 px-6 font-semibold">${escapeHtml(pond.name)}</td>
            <td class="py-3 px-6">${escapeHtml(pond.fish_species || "Unassigned")}</td>
            <td class="py-3 px-6 triage-card-meta">${escapeHtml(stockSummary(pond))}</td>
            <td class="py-3 px-6">
              ${freshnessBadge(meta)}
              <div class="freshness tnum mt-1">${escapeHtml(formatTimestamp(pondFreshness(pond)))}</div>
            </td>
            <td class="py-3 px-6">
              ${statusBadge(status)}
              ${note ? `<div class="mt-1">${note}</div>` : ""}
            </td>
            <td class="py-3 px-6 text-right">
              <button type="button" onclick="handlePondSelectorChange('${safeId(pond.id)}'); showSection('monitoring');" class="px-3 py-1 rounded-full border text-xs font-bold">Inspect</button>
            </td>
          </tr>`;
      }).join("")
      : `<tr><td colspan="7" class="py-6 text-center opacity-75">${ponds.length ? "No ponds match this search." : "No ponds registered yet."}</td></tr>`;
  }

  const setup = document.getElementById("farm-setup-ponds");
  if (setup) {
    setup.innerHTML = ponds.map((pond) => `
      <article class="p-4 rounded-xl border flex items-center justify-between" style="background:var(--rsr-track);border-color:var(--rsr-border)">
        <div>
          <div class="font-bold">${escapeHtml(pond.name)}</div>
          <div class="triage-card-meta">${escapeHtml(pond.growth_stage || "stage unassigned")} · ${escapeHtml(stockSummary(pond))}</div>
        </div>
        ${statusBadge(pondStatus(pond))}
        ${freshnessNote(pondFreshnessMeta(pond))}
      </article>
    `).join("") || `<p class="text-sm opacity-75">No stocking data yet.</p>`;
  }

  const count = (status) => ponds.filter((pond) => pondStatus(pond) === status).length;
  setText("kpi-total", String(ponds.length));
  setText("kpi-safe", String(count("SAFE")));
  setText("kpi-alert", String(count("ALERT")));
  setText("kpi-endangered", String(count("ENDANGERED")));
  setText("kpi-unavailable", String(count("STALE")));

  /* Heartbeat is a device fact, not a pond status: the newest last_seen_at in
     the device list, shown as an age plus a tabular absolute stamp. */
  const newestHeartbeat = devices
    .map((device) => device.last_seen_at)
    .filter(Boolean)
    .sort((a, b) => new Date(a) - new Date(b))
    .pop() || null;
  const heartbeatMeta = getFreshnessMeta(newestHeartbeat, { sourceType: "heartbeat" });
  setText("kpi-last-seen", heartbeatMeta.state === "NO_DATA" ? "—" : formatFreshness(newestHeartbeat));
  setText("kpi-last-seen-stamp", heartbeatMeta.state === "NO_DATA" ? "no device heartbeat yet" : formatTimestamp(newestHeartbeat));
  const heartbeatEl = document.getElementById("kpi-last-seen");
  if (heartbeatEl) heartbeatEl.className = `tnum kpi-freshness--${heartbeatMeta.state.toLowerCase()}`;
}

function renderDevices() {
  const container = document.getElementById("devices-list");
  if (!container) return;
  if (!devices.length) {
    container.innerHTML = `<p class="text-sm opacity-75">No devices yet. Provision one to start collecting sensor readings.</p>`;
    return;
  }
  container.innerHTML = devices.map((device) => {
    const deviceId = safeId(device.device_id || device.code || "");
    const paired = String(device.pairing_status || "").toLowerCase() === "paired";
    const pondLabel = device.pond_name || device.pond_code || null;
    const pairingLabel = paired
      ? (pondLabel ? `Paired to ${pondLabel}` : "Paired (pond unassigned)")
      : "Unpaired";
    /* Pairing and connection are two axes: a device can be paired to a pond and
       still be dark, so the heartbeat chip carries the connection freshness. */
    const heartbeat = getFreshnessMeta(device.last_seen_at, { sourceType: "heartbeat" });
    const calibration = calibrationRecordFor(device.pond_id);
    const calibrationChips = calibration
      ? [calibration.dissolved_oxygen, calibration.ph_ammonia].filter(Boolean).map((entry) => calibrationChip(entry)).join("")
      : "";
    const actions = [];
    if (device.can_issue_pairing_code) {
      actions.push(`<button type="button" onclick="issuePairingCode('${deviceId}')" class="px-3 py-1 rounded-full border text-xs font-bold">New pairing code</button>`);
    }
    if (device.can_unpair_device) {
      actions.push(`<button type="button" onclick="unpairDevice('${deviceId}')" class="px-3 py-1 rounded-full border text-xs font-bold">Unpair</button>`);
    }
    return `
      <article class="p-4 rounded-xl border space-y-2" style="background:var(--rsr-track);border-color:var(--rsr-border)">
        <div class="flex items-center justify-between gap-2">
          <span class="font-mono font-bold">${escapeHtml(device.device_id || "Unknown device")}</span>
          ${freshnessBadge(heartbeat)}
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <span class="pairing-chip ${paired ? "pairing-chip--paired" : "pairing-chip--unpaired"}">${escapeHtml(pairingLabel)}</span>
          <span class="triage-card-meta">Heartbeat <span class="tnum">${escapeHtml(heartbeat.state === "NO_DATA" ? "never" : formatFreshness(device.last_seen_at))}</span> · last seen <span class="tnum">${escapeHtml(formatTimestamp(device.last_seen_at))}</span></span>
        </div>
        ${calibrationChips ? `<div class="flex flex-wrap items-center gap-2"><span class="calibration-label">Calibration (local)</span>${calibrationChips}</div>` : ""}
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
  return {
    id,
    kind: security ? "security" : sensor ? "sensor" : "pond",
    severity,
    isOpen,
    high: HIGH_SEVERITIES.has(severity),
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
  if (notificationFilter === "high") return alert.high;
  if (notificationFilter === "security") return alert.kind === "security";
  return true;
}

function setNotificationFilter(filter) {
  notificationFilter = filter;
  renderNotifications();
}

function renderNotificationCard(alert) {
  const kindLabel = alert.kind === "security" ? "Security" : alert.kind === "sensor" ? "Sensor" : "Pond health";
  const statusLabel = alert.isOpen ? "Open" : "Resolved";
  const sanityFlagged = alert.sanity.level !== "ok";
  return `
    <article class="notification-card" data-severity="${escapeHtml(sanityFlagged ? "SANITY" : alert.severity)}" data-kind="${alert.kind}">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          ${sanityFlagged
            ? `${sanityBadge(alert.sanity)}<span class="rsr-badge ${severityStateClass(alert.severity)} px-2.5 py-1 rounded-full text-[10px] font-extrabold opacity-60">${escapeHtml(alert.severity)} unconfirmed</span>`
            : `<span class="rsr-badge ${severityStateClass(alert.severity)} px-2.5 py-1 rounded-full text-[10px] font-extrabold">${escapeHtml(alert.severity)}</span>`}
          <span class="triage-card-meta uppercase">${escapeHtml(kindLabel)} · ${escapeHtml(statusLabel)}</span>
        </div>
        <span class="freshness">${escapeHtml(formatFreshness(alert.timestamp))}</span>
      </div>
      <p class="font-bold text-sm mt-2">${escapeHtml(alert.parameter)}</p>
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 mt-1">
        ${alert.actual ? `<p class="triage-card-meta">Actual: <strong>${escapeHtml(alert.actual)}</strong></p>` : ""}
        ${alert.recommended ? `<p class="triage-card-meta">Recommended: <strong>${escapeHtml(alert.recommended)}</strong></p>` : ""}
        ${alert.source ? `<p class="triage-card-meta">Source: <strong>${escapeHtml(alert.source)}</strong></p>` : ""}
        ${alert.pondName ? `<p class="triage-card-meta">Pond: <strong>${escapeHtml(alert.pondName)}</strong></p>` : ""}
      </div>
      ${alert.problem ? `<p class="text-xs opacity-85 mt-2">${escapeHtml(alert.problem)}</p>` : ""}
      ${alert.action ? `<p class="text-xs mt-1"><span class="opacity-75">Suggested action:</span> ${escapeHtml(alert.action)}</p>` : ""}
    </article>`;
}

function renderNotifications() {
  const alerts = notifications.map(normalizeNotification);
  const unread = alerts.filter((alert) => alert.isOpen).length;
  ["notif-count-badge", "notif-count-sidebar"].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = String(unread);
    el.classList.toggle("hidden", unread === 0);
  });

  const securityCount = alerts.filter((alert) => alert.kind === "security").length;
  setText("notif-summary", alerts.length
    ? `${unread} open · ${alerts.length} total · ${securityCount} security`
    : "Pond health, sensor, and security alerts in one list.");

  document.querySelectorAll("[data-notif-filter]").forEach((button) => {
    const active = button.dataset.notifFilter === notificationFilter;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  });

  const list = document.getElementById("notifications-list");
  if (!list) return;
  if (!alerts.length) {
    list.innerHTML = `<p class="text-sm opacity-75">No pond alerts right now. New readings, sensor checks, and security events land here.</p>`;
    return;
  }
  const visible = alerts.filter(notificationMatchesFilter);
  list.innerHTML = visible.length
    ? visible.map(renderNotificationCard).join("")
    : `<p class="text-sm opacity-75">No alerts match this filter.</p>`;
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
        param: limit.parameter?.label || limit.parameter_id,
        safe: (limit.safe_min !== null || limit.safe_max !== null)
          ? `${limit.safe_min ?? "—"}–${limit.safe_max ?? "—"}${unit}`
          : "Reference / trend"
      });
    });
  });
  const source = rows.length ? rows : fallbackReferenceRows;
  tbody.innerHTML = source.map((row) => `
    <tr>
      <td class="py-3 px-4 font-semibold">${escapeHtml(row.species)}</td>
      <td class="py-3 px-4">${escapeHtml(row.param)}</td>
      <td class="py-3 px-4 font-mono">${escapeHtml(row.safe)}</td>
    </tr>
  `).join("");
}

function renderStaff(staff) {
  const list = document.getElementById("staff-list");
  if (!list) return;
  if (isDemoMode) {
    list.innerHTML = staff.map((person) => `
      <article class="p-4 rounded-xl border flex items-center justify-between" style="background:var(--rsr-track);border-color:var(--rsr-border)">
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
    list.innerHTML = `<p class="text-sm opacity-75">Admin privileges are required to view staff accounts.</p>`;
    return;
  }
  list.innerHTML = staff.length
    ? staff.map((person) => `
        <article class="p-4 rounded-xl border flex items-center justify-between" style="background:var(--rsr-track);border-color:var(--rsr-border)">
          <div>
            <div class="font-bold">${escapeHtml(person.full_name || person.username)}</div>
            <div class="triage-card-meta">@${escapeHtml(person.username)}</div>
          </div>
          <span class="role-badge px-2.5 py-1 rounded-full text-xs uppercase">${escapeHtml(person.role)}</span>
        </article>
      `).join("")
    : `<p class="text-sm opacity-75">No managers or farmers assigned yet.</p>`;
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
    body.innerHTML = `<tr><td colspan="4" class="py-6 text-center opacity-75">No status transitions recorded for this pond yet.</td></tr>`;
    return;
  }
  body.innerHTML = records.map((record) => `
    <tr>
      <td class="py-3 px-6 freshness">${escapeHtml(formatFreshness(record.detected_at))}</td>
      <td class="py-3 px-6">
        <span class="flex flex-wrap items-center gap-1.5">
          ${statusBadge(record.previous_status || "UNKNOWN")}
          <span aria-hidden="true">→</span>
          ${statusBadge(record.new_status || "UNKNOWN")}
        </span>
      </td>
      <td class="py-3 px-6 triage-card-meta">${escapeHtml(record.abnormal_parameters || "None recorded")}</td>
      <td class="py-3 px-6 triage-card-meta">${escapeHtml(record.corrective_action_taken || "—")}</td>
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
    const res = await fetch(`${API_BASE}${API.historicalRecords(targetId)}`, { headers: authHeaders() });
    if (!res.ok) {
      renderHistoricalRecords([]);
      setFeedback("history-feedback", `History is unavailable right now (${res.status}).`, "error");
      return;
    }
    const data = await res.json();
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

const safeBandPlugin = {
  id: "safeBands",
  beforeDatasetsDraw(chart, _args, pluginOptions) {
    const bands = pluginOptions?.bands;
    const area = chart.chartArea;
    if (!bands || !area || !chart.scales?.y) return;
    const paint = (range, color) => {
      if (!range || range[0] === null || range[1] === null) return;
      const top = chart.scales.y.getPixelForValue(range[1]);
      const bottom = chart.scales.y.getPixelForValue(range[0]);
      chart.ctx.save();
      chart.ctx.fillStyle = color;
      chart.ctx.fillRect(area.left, top, area.right - area.left, bottom - top);
      chart.ctx.restore();
    };
    paint(bands.warn, "rgba(255, 177, 59, 0.12)");
    paint(bands.safe, "rgba(200, 255, 46, 0.14)");
  }
};

function timeframeMinutes() {
  if (timeframe === "7d") return 7 * 24 * 60;
  if (timeframe === "30d") return 30 * 24 * 60;
  return 24 * 60;
}

/* Prefer real species limits from /api/monitoring/references, then fall back. */
function resolveBands(pond, parameter) {
  const fallback = PARAMETER_BANDS[parameter] || { unit: "", safe: null, warn: null };
  const speciesName = String(pond?.fish_species || "").toLowerCase();
  const entry = referenceCatalog.find((item) => {
    const names = [item.species?.display_name, item.species?.common_name, item.species?.scientific_name]
      .filter(Boolean)
      .map((name) => String(name).toLowerCase());
    return names.some((name) => speciesName.includes(name.split(" ")[0]));
  });
  const limit = (entry?.limits || []).find(
    (row) => String(row.parameter?.label || "").toLowerCase() === parameter.toLowerCase()
  );
  if (!limit) return fallback;
  const pair = (min, max, backup) => (
    min !== null && min !== undefined && max !== null && max !== undefined ? [min, max] : backup
  );
  return {
    unit: limit.parameter?.unit || fallback.unit,
    safe: pair(limit.safe_min, limit.safe_max, fallback.safe),
    warn: pair(limit.warn_min, limit.warn_max, fallback.warn)
  };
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
  if (historyCache.has(key)) return historyCache.get(key);
  let series = [];
  if (isDemoMode && pond.demo) {
    series = demoHistorySeries(pond, parameter);
  } else {
    const res = await fetch(`${API_BASE}${API.pondHistory(pond.id, parameter, timeframe)}`, { headers: authHeaders() });
    if (res.ok) {
      const rows = await res.json();
      series = (Array.isArray(rows) ? rows : [])
        .filter((row) => row.value !== null && row.value !== undefined)
        .map((row) => ({ value: Number(row.value), timestamp: row.timestamp }));
    }
  }
  historyCache.set(key, series);
  return series;
}

function chartScaleOptions(titleText) {
  return {
    x: { ticks: { color: "#B9B2F0", maxTicksLimit: 6 }, grid: { color: "rgba(185, 178, 240, 0.14)" } },
    y: {
      title: { display: Boolean(titleText), text: titleText, color: "#B9B2F0" },
      ticks: { color: "#B9B2F0" },
      grid: { color: "rgba(185, 178, 240, 0.14)" }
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

  if (!pond) {
    if (wqChart) {
      wqChart.destroy();
      wqChart = null;
    }
    if (legend) legend.textContent = "";
    if (empty) {
      empty.textContent = "Select a pond to plot its history.";
      empty.classList.remove("hidden");
    }
    return;
  }

  const series = await loadHistory(pond, parameter);
  const bands = resolveBands(pond, parameter);
  if (legend) {
    legend.textContent = bands.safe
      ? `Bands · safe ${bands.safe[0]}–${bands.safe[1]} ${bands.unit} · warning ${bands.warn?.[0] ?? "…"}–${bands.warn?.[1] ?? "…"} ${bands.unit}`
      : "";
  }
  if (empty) {
    empty.textContent = series.length
      ? ""
      : `No ${parameter} readings in the last ${timeframe}. Add a test-kit reading to start the trend.`;
    empty.classList.toggle("hidden", series.length > 0);
  }

  if (wqChart) wqChart.destroy();
  wqChart = new Chart(canvas, {
    type: "line",
    data: {
      labels: series.map((point) => new Date(point.timestamp).toLocaleString(undefined, {
        month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"
      })),
      datasets: [{
        label: `${pond.name} · ${parameter}`,
        data: series.map((point) => point.value),
        borderColor: "#C8FF2E",
        backgroundColor: "rgba(200, 255, 46, 0.16)",
        pointRadius: series.length > 30 ? 0 : 3,
        tension: 0.32,
        fill: true
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { labels: { color: "#FFF8E7" } },
        safeBands: { bands }
      },
      scales: chartScaleOptions(bands.unit)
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
  if (!pond) {
    if (correlationChart) {
      correlationChart.destroy();
      correlationChart = null;
    }
    if (note) note.textContent = "No pond selected";
    return;
  }

  const [oxygenSeries, temperatureSeries] = await Promise.all([
    loadHistory(pond, "Dissolved oxygen"),
    loadHistory(pond, "Temperature")
  ]);
  const pairs = pairSeries(oxygenSeries, temperatureSeries);
  if (note) {
    note.textContent = pairs.length >= 3
      ? `r = ${pearson(pairs).toFixed(2)} · ${pairs.length} paired readings`
      : "Not enough paired readings yet";
  }

  if (correlationChart) correlationChart.destroy();
  correlationChart = new Chart(canvas, {
    type: "scatter",
    data: {
      datasets: [{
        label: "DO vs temperature",
        data: pairs.map((pair) => ({ x: pair.temperature, y: pair.oxygen })),
        backgroundColor: "#C8FF2E",
        pointRadius: 4
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { labels: { color: "#FFF8E7" } } },
      scales: chartScaleOptions("Dissolved oxygen (mg/L)")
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
    button.classList.toggle("is-active", button.dataset.timeframe === range);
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
      const res = await fetch(`${API_BASE}${API.explainPond(pond.id)}`, { headers: authHeaders() });
      if (res.ok) explanation = await res.json();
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

  const res = await fetch(`${API_BASE}${API.ponds}`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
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
  const res = await fetch(`${API_BASE}${API.devices}`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ count })
  });
  const data = await res.json().catch(() => ({}));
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
  const res = await fetch(`${API_BASE}${API.pairDevice}`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      device_id: draft.device_id,
      pairing_code: draft.pairing_code,
      pond_id: Number(pondId)
    })
  });
  const data = await res.json().catch(() => ({}));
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
    const res = await fetch(`${API_BASE}${API.pondLatest(pondId)}`, { headers: authHeaders() });
    if (res.ok) latestPondCache.set(String(pondId), await res.json());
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
  const res = await fetch(`${API_BASE}${API.pairingCode(deviceId)}`, {
    method: "POST",
    headers: authHeaders()
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    setFeedback("device-actions-feedback", data.detail || `Pairing code failed (${res.status}).`, "error");
    return;
  }
  setFeedback("device-actions-feedback", `New one-time pairing code for ${data.device_id}: ${data.pairing_code}`, "ok");
}

async function unpairDevice(deviceId) {
  if (guardDemoWrite("unpair devices")) return;
  const res = await fetch(`${API_BASE}${API.device(deviceId)}`, {
    method: "DELETE",
    headers: authHeaders()
  });
  const data = await res.json().catch(() => ({}));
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
  const res = await fetch(`${API_BASE}${API.createStaff}`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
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
  const confirmed = Boolean(document.getElementById("manual-confirm-out-of-bounds")?.checked);
  if (findings.length && !confirmed) {
    setFeedback("manual-entry-feedback", "This reading is outside the physically plausible range. Confirm it before saving.", "error");
    document.getElementById("manual-sanity-warning")?.scrollIntoView({ block: "nearest" });
    return;
  }

  const res = await fetch(`${API_BASE}${API.manualIngest}`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      pond_id: pondId,
      ammonia_total: ammoniaValue,
      dissolved_oxygen: doValue,
      is_demo: false
    })
  });
  const data = await res.json().catch(() => ({}));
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
  const confirmBox = document.getElementById("manual-confirm-out-of-bounds");
  if (confirmBox) confirmBox.checked = false;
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
  const res = await fetch(`${API_BASE}${API.pairDevice}`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      device_id: document.getElementById("pair-device-id")?.value?.trim(),
      pairing_code: document.getElementById("pairing-code")?.value?.trim(),
      pond_id: pondId
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    setFeedback("device-feedback", data.detail || `Pairing failed (${res.status}).`, "error");
    return;
  }
  setFeedback("device-feedback", `Device ${data.device_id} paired.`, "ok");
  event.target.reset();
  await fetchDevices();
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

  const res = await fetch(`${API_BASE}${API.pond(pondId)}`, {
    method: "PATCH",
    headers: authHeaders(),
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    setFeedback("assignment-feedback", data.detail || `Assignment update failed (${res.status}).`, "error");
    return;
  }
  setFeedback("assignment-feedback", `Pond ${data.pond_id_code || pondId} updated (${data.growth_stage || payload.growth_stage}).`, "ok");
  showToast("Pond assignments saved.");
  await fetchPonds();
  await refreshPondLatest();
  renderAll();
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

  const res = await fetch(`${API_BASE}${API.growth}`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    setFeedback("growth-feedback", data.detail || `Growth record failed (${res.status}).`, "error");
    return;
  }
  setFeedback("growth-feedback", `Saved ${payload.average_weight_g} g average weight${payload.feeding_rate_kg !== null ? ` at ${payload.feeding_rate_kg} kg/day` : ""}.`, "ok");
  showToast("Growth record saved.");
  event.target.reset();
  populateGrowthSpeciesOptions();
}

function handleRecordsPondChange(pondId) {
  if (!pondId) return;
  handlePondSelectorChange(pondId);
  populateGrowthSpeciesOptions();
  fetchHistoricalRecords(pondId);
}

async function refreshAllData() {
  showDashboardError("");
  const results = await Promise.allSettled([
    fetchPonds(),
    fetchDevices(),
    fetchNotifications(),
    fetchStaff(),
    fetchSecurityEvents(),
    fetchReferences(),
    fetchSpecies()
  ]);
  await refreshPondLatest();
  renderAll();
  if (chartTab === "correlation") await loadCorrelationChart();
  else await loadParameterChart();

  // A per-section failure stays in its own section; only a total outage is global.
  if (!ponds.length && results.some((result) => result.status === "rejected")) {
    showDashboardError("The dashboard could not reach the API. Check that the backend is running, then refresh.");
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
  window.addEventListener("resize", () => {
    if (window.innerWidth >= 768) closeSidebarMenu();
  });

  loadCalibrationStore();
  syncUserHud();
  setDemoChrome();
  renderReferences();
  // The reference catalogue is public, so the fish database fills in before login.
  fetchReferences();
  if (localStorage.getItem(TOKEN_KEY)) {
    try {
      await loadCurrentUser();
      await refreshAllData();
      showSection("overview");
    } catch {
      logout();
    }
  }
});
