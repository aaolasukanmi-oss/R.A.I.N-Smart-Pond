const API_BASE = ["localhost", "127.0.0.1"].includes(window.location.hostname)
  ? "http://127.0.0.1:8000"
  : window.location.origin;
let authToken = localStorage.getItem("lcfpwqms_token") || null;
let currentUser = null;
let userPonds = [];
let fishSpecies = [];
let speciesLimitsCache = {};
let wqChartInstance = null;
let chartRefreshTimer = null;
let statusRefreshTimer = null;
let consecutivePollFailures = 0;
let deviceStatusLookupSequence = 0;
let cachedPairDeviceStatus = null;
const SELECTED_POND_STORAGE_KEY = "selectedPondId";
let selectedPondId = null;
let allDevices = [];
let allNotifications = [];
let allSecurityEvents = [];
let notificationsScope = "pond";
let devicesScope = "pond";
let securityEventsScope = "pond";
let pondDetailsRequestSequence = 0;
const visiblePairingCodes = new Map();
const ESP_MAC_ADDRESS_PATTERN = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;
const ESP_CHIP_ID_PATTERN = /^[0-9A-Fa-f]{6,8}$/;
const RAIN_DEVICE_ID_PATTERN = /^RAIN-[0-9A-Fa-f]{6}$/;
const GROWTH_STAGE_OPTIONS = [
  { value: "hatchlings_swim_up_fry", label: "Hatchlings / Swim-up Fry", size: "0.5–1.5 cm" },
  { value: "fry", label: "Fry", size: "1.5–3 cm" },
  { value: "fingerlings", label: "Fingerlings", size: "3–5 cm" },
  { value: "post_fingerlings", label: "Post-Fingerlings", size: "5–8 cm" },
  { value: "juveniles", label: "Juveniles", size: "8–12 cm" },
  { value: "post_juveniles_melange", label: "Post-Juveniles / Melange", size: "12–18 cm" },
  { value: "table_size", label: "Table Size", size: "500 g – 1.2 kg" },
  { value: "jumbo_size", label: "Jumbo Size", size: "1.5 kg – 3+ kg" },
  { value: "broodstock", label: "Broodstock", size: "2 kg – 5+ kg — breeding stock" }
];
const OVERVIEW_METRIC_CONFIGS = [
  { id: "dissolved_oxygen_mg_l", label: "Dissolved Oxygen" },
  { id: "ph", label: "pH" },
  { id: "ammonia_total_mg_l", label: "Total Ammonia (TAN)" }
];

// ==================== INITIALIZATION ====================
window.addEventListener("DOMContentLoaded", async () => {
  setupEspDeviceIdValidation();
  setupPairDeviceStatus();
  setupActionFormValidation();
  if (authToken) {
    await loadCurrentUser();
  }
});

window.addEventListener("popstate", () => {
  if (!authToken || !userPonds.length) return;
  const urlPond = new URLSearchParams(window.location.search).get("pond");
  const matched = findPondByIdentifier(urlPond);
  if (matched && String(matched.id) !== String(selectedPondId)) {
    setSelectedPond(matched.id, { syncUrl: false }).catch(() => {});
  }
});

function switchAuthTab(mode) {
  const loginForm = document.getElementById("login-form");
  const regForm = document.getElementById("register-form");
  const forgotForm = document.getElementById("forgot-password-form");
  const tabLogin = document.getElementById("tab-login");
  const tabReg = document.getElementById("tab-register");
  document.getElementById("auth-error").classList.add("hidden");

  loginForm.classList.add("hidden");
  regForm.classList.add("hidden");
  if (forgotForm) forgotForm.classList.add("hidden");

  const activeTabClass = "py-2 text-sm font-medium rounded-md bg-emerald-600 text-white transition";
  const inactiveTabClass = "py-2 text-sm font-medium rounded-md text-slate-400 hover:text-white transition";

  if (mode === "login") {
    loginForm.classList.remove("hidden");
    tabLogin.className = activeTabClass;
    tabReg.className = inactiveTabClass;
  } else if (mode === "register") {
    regForm.classList.remove("hidden");
    tabReg.className = activeTabClass;
    tabLogin.className = inactiveTabClass;
  } else if (mode === "forgot") {
    if (forgotForm) forgotForm.classList.remove("hidden");
    tabLogin.className = inactiveTabClass;
    tabReg.className = inactiveTabClass;
  }
}

function togglePassword(inputId, btnEl) {
  let input = inputId ? document.getElementById(inputId) : null;
  if (!input && btnEl && typeof btnEl.closest === "function") {
    const container = btnEl.closest("div, fieldset, form") || document;
    input = container.querySelector('input[type="password"], input[type="text"][data-password-toggle], input[data-password]');
  }
  if (!input) {
    input = document.getElementById("login-password")
      || document.querySelector('input[type="password"], input[data-password]');
  }
  if (!input) return;

  const show = input.type === "password";
  input.type = show ? "text" : "password";

  if (btnEl) {
    btnEl.setAttribute("aria-pressed", String(show));
  }
}

function setupPairDeviceStatus() {
  const input = document.getElementById("pair-device-id");
  const note = document.getElementById("pair-device-status");
  if (!input || !note) return;

  input.addEventListener("input", () => {
    deviceStatusLookupSequence += 1;
    cachedPairDeviceStatus = null;
    note.textContent = "";
    note.classList.add("hidden");
  });
  input.addEventListener("blur", () => lookupPairDeviceStatus());
}

function setupActionFormValidation() {
  [
    "manual-entry-form",
    "device-pair-form",
    "device-create-form",
    "pond-register-form",
    "staff-create-form"
  ].forEach(formId => {
    const form = document.getElementById(formId);
    if (!form) return;
    form.addEventListener("invalid", event => {
      const field = event.target;
      const label = field.closest("div")?.querySelector("label")?.textContent?.trim();
      showFormMessage(form, `Fill in ${label || "the required field"}.`, true);
    }, true);
  });
}

function isConductivityParameter(value) {
  return typeof value === "string" && /conductivity|salinity/i.test(value);
}

function formMessageRegion(form) {
  let message = form.querySelector("[data-form-message]");
  if (!message) {
    message = document.createElement("p");
    message.dataset.formMessage = "true";
    message.className = "text-sm";
    message.setAttribute("role", "status");
    message.setAttribute("aria-live", "polite");
    const button = form.querySelector('button[type="submit"]');
    if (button) button.insertAdjacentElement("afterend", message);
    else form.appendChild(message);
  }
  return message;
}

function showFormMessage(form, text, isError = false) {
  const message = formMessageRegion(form);
  message.textContent = text;
  message.className = `mt-2 text-sm ${isError ? "text-red-300" : "text-emerald-300"}`;
}

async function refreshAfterSavedAction(form, refresh) {
  try {
    await refresh();
  } catch {
    showFormMessage(form, "Saved, but the dashboard could not refresh. Please reload to see the latest data.", true);
  }
}

function readableRequestError(status, detail) {
  const description = typeof detail === "string" ? detail : "";
  if (status === 401 || status === 403) return "You are not logged in or do not have permission. Please sign in again.";
  if (status === 429) return "Too many attempts, wait 15 minutes.";
  if (status === 404 && /device/i.test(description)) return "Device ID not found.";
  if (status === 404) return "The selected pond or record was not found.";
  if (/already exists|unique id/i.test(description)) return "Pond ID already exists.";
  if (/pairing code/i.test(description) || /invalid device id/i.test(description)) return "Wrong pairing code or Device ID.";
  if (status === 422) return "Please check the required fields and try again.";
  return description || "The request could not be completed. Please try again.";
}

async function readJsonResponse(response) {
  try {
    return await response.json();
  } catch {
    throw new Error(`Server error (${response.status})`);
  }
}

async function requestJson(url, options, signal) {
  const response = await fetch(url, { ...options, signal });
  const data = await readJsonResponse(response);
  if (!response.ok) {
    throw new Error(readableRequestError(response.status, data.detail));
  }
  return data;
}

async function runFormAction(form, action) {
  const button = form.querySelector('button[type="submit"]');
  const previousLabel = button.textContent;
  const controller = new AbortController();
  let timedOut = false;
  button.disabled = true;
  button.textContent = "Working...";
  const wakeTimer = window.setTimeout(() => {
    showFormMessage(form, "The server is waking up, please wait...");
  }, 3000);
  const timeoutTimer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 60000);

  try {
    const result = await action(controller.signal);
    showFormMessage(form, "Saved");
    return result;
  } catch (error) {
    const message = timedOut
      ? "The request timed out after 60 seconds. Please check your connection and try again."
      : error.message || "Unable to reach the server. Please try again.";
    showFormMessage(form, message, true);
    return null;
  } finally {
    window.clearTimeout(wakeTimer);
    window.clearTimeout(timeoutTimer);
    button.disabled = false;
    button.textContent = previousLabel;
  }
}

function showAuthError(msg) {
  const box = document.getElementById("auth-error");
  box.textContent = msg;
  box.classList.remove("hidden");
}

function validateEspDeviceId(input, errorElement) {
  const normalizedId = input.value.trim().toUpperCase();
  input.value = normalizedId;

  const isValid = ESP_MAC_ADDRESS_PATTERN.test(normalizedId) || ESP_CHIP_ID_PATTERN.test(normalizedId) ||
    RAIN_DEVICE_ID_PATTERN.test(normalizedId);
  errorElement.textContent = isValid
    ? ""
    : normalizedId
      ? "Enter a valid MAC address, 6-to-8 character hexadecimal ESP Chip ID, or RAIN-XXXXXX device ID."
      : "Enter an ESP device ID.";
  errorElement.classList.toggle("hidden", isValid);
  input.setAttribute("aria-invalid", String(!isValid));
  return isValid;
}

function setupEspDeviceIdValidation() {
  const deviceIdFields = [
    { formId: "system-register-form", inputId: "new-sys-code", errorId: "new-sys-code-error" }
  ];

  deviceIdFields.forEach(({ formId, inputId, errorId }) => {
    const form = document.getElementById(formId);
    const input = document.getElementById(inputId);
    const errorElement = document.getElementById(errorId);
    if (!form || !input || !errorElement) return;

    input.addEventListener("input", () => {
      if (input.getAttribute("aria-invalid") === "true") {
        validateEspDeviceId(input, errorElement);
      }
    });
    input.addEventListener("invalid", () => validateEspDeviceId(input, errorElement));
    form.addEventListener("submit", event => {
      if (validateEspDeviceId(input, errorElement)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      input.focus();
    }, true);
  });
}

// ==================== AUTH HANDLERS ====================
async function handleLogin(e) {
  e.preventDefault();
  document.getElementById("auth-error").classList.add("hidden");

  const usernameEl = document.getElementById("login-username") || document.getElementById("login-Username");
  const username = usernameEl ? usernameEl.value.trim() : "";
  const password = document.getElementById("login-password").value;

  const formBody = new URLSearchParams();
  formBody.append("username", username);
  formBody.append("password", password);

  try {
    const res = await fetch(`${API_BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.detail || "Login failed");

    authToken = data.access_token;
    localStorage.setItem("lcfpwqms_token", authToken);
    await loadCurrentUser();
  } catch (err) {
    showAuthError(err.message);
  }
}

async function handleAdminRegister(event) {
  event.preventDefault();
  document.getElementById("auth-error").classList.add("hidden");

  const username = document.getElementById("reg-username").value.trim();
  const farm_name = document.getElementById("reg-farm").value.trim();
  const password = document.getElementById("reg-password").value;

  try {
    const response = await fetch(`${API_BASE}/api/auth/register-admin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, farm_name, password })
    });
    const data = await response.json();

    if (response.ok) {
      const codeMsg = data.recovery_code
        ? `\n\nSave this Recovery Code safely (needed if you forget your password):\n${data.recovery_code}`
        : "";
      alert(`Registration successful! You can now sign in with your username.${codeMsg}`);
      event.target.reset();
      switchAuthTab("login");
    } else {
      showAuthError(data.detail || "Registration failed.");
    }
  } catch (err) {
    showAuthError(err.message || "Unable to reach server.");
  }
}

async function handleResetPassword(event) {
  event.preventDefault();
  document.getElementById("auth-error").classList.add("hidden");
  const payload = {
    username: document.getElementById("reset-username").value.trim(),
    recovery_code: document.getElementById("reset-recovery-code").value.trim(),
    new_password: document.getElementById("reset-new-password").value
  };
  try {
    const response = await fetch(`${API_BASE}/api/auth/reset-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Password reset failed.");
    alert(`Password reset successful.\n\nSave your new recovery code:\n${data.new_recovery_code}`);
    event.target.reset();
    switchAuthTab("login");
  } catch (err) {
    showAuthError(err.message || "Unable to reset password.");
  }
}

async function loadCurrentUser() {
  let res;
  try {
    res = await fetch(`${API_BASE}/api/auth/me`, {
      headers: { Authorization: `Bearer ${authToken}` }
    });
  } catch (err) {
    showAuthError(err.message || "Unable to reach the server.");
    return;
  }
  if (!res.ok) {
    logout();
    return;
  }

  try {
    currentUser = await res.json();
  } catch (err) {
    showAuthError(err.message || "Unable to load your account.");
    return;
  }

  document.getElementById("auth-screen").classList.add("hidden");
  document.getElementById("dashboard-screen").classList.remove("hidden");
  document.getElementById("user-role-badge").textContent = currentUser.role.toUpperCase();
  document.getElementById("user-display-name").textContent = currentUser.full_name;

  // Role-based navigation visibility
  const isAdmin = currentUser.role === "admin";
  document.getElementById("nav-admin-ponds").style.display = "block";
  document.querySelector(".pair-device-card").classList.toggle("hidden", !isAdmin);
  document.getElementById("nav-admin-staff").style.display = isAdmin ? "block" : "none";
  document.getElementById("nav-admin-security").style.display = isAdmin ? "block" : "none";
  document.getElementById("admin-device-panel").classList.toggle("hidden", !isAdmin);
  document.getElementById("admin-existing-management").classList.toggle("hidden", !isAdmin);

  consecutivePollFailures = 0;
  await refreshAllData();
  if (!statusRefreshTimer) {
    statusRefreshTimer = window.setInterval(async () => {
      if (!authToken || document.hidden) return;
      try {
        await refreshStatusViews();
        await fetchNotifications();
        consecutivePollFailures = 0;
        const errorBox = document.getElementById("dashboard-error");
        errorBox.textContent = "";
        errorBox.classList.add("hidden");
      } catch (error) {
        consecutivePollFailures += 1;
        const errorBox = document.getElementById("dashboard-error");
        errorBox.textContent = consecutivePollFailures >= 2
          ? "Connection interrupted while refreshing readings. Retrying automatically..."
          : `Unable to refresh device, pond, and alert status: ${error.message}`;
        errorBox.classList.remove("hidden");
      }
    }, 30000);
  }
}

function logout() {
  if (statusRefreshTimer) {
    window.clearInterval(statusRefreshTimer);
    statusRefreshTimer = null;
  }
  consecutivePollFailures = 0;
  if (chartRefreshTimer !== null) {
    window.clearTimeout(chartRefreshTimer);
    chartRefreshTimer = null;
  }
  if (wqChartInstance) {
    wqChartInstance.destroy();
    wqChartInstance = null;
  }
  hideDeviceCredentials();
  document.getElementById("dashboard-screen").classList.remove("sidebar-open");
  document.getElementById("sidebar-menu-toggle").setAttribute("aria-expanded", "false");
  localStorage.removeItem("lcfpwqms_token");
  authToken = null;
  currentUser = null;
  selectedPondId = null;
  allDevices = [];
  allNotifications = [];
  allSecurityEvents = [];
  document.getElementById("dashboard-screen").classList.add("hidden");
  document.getElementById("auth-screen").classList.remove("hidden");
}

// ==================== NAVIGATION ====================
function toggleSidebarMenu() {
  const dashboard = document.getElementById("dashboard-screen");
  const button = document.getElementById("sidebar-menu-toggle");
  const isOpen = dashboard.classList.toggle("sidebar-open");
  button.setAttribute("aria-expanded", String(isOpen));
  button.setAttribute(
    "aria-label",
    isOpen ? "Close navigation menu" : "Open navigation menu"
  );
  button.querySelector("span").textContent = isOpen ? "Close" : "Menu";
}

function showSection(sectionKey) {
  if (sectionKey === "security-events" && (!currentUser || currentUser.role !== "admin")) return;
  const sections = ["overview", "monitoring", "manual-entry", "ponds-manage", "staff-manage", "references", "notifications", "security-events"];
  sections.forEach(sec => {
    document.getElementById(`sec-${sec}`).classList.add("hidden");
  });
  document.getElementById(`sec-${sectionKey}`).classList.remove("hidden");

  document.querySelectorAll(".nav-btn").forEach(btn => {
    if (btn.dataset.nav === sectionKey) {
      btn.className = "nav-btn w-full text-left px-3 py-2.5 rounded-lg text-sm font-medium bg-emerald-600/15 text-emerald-400 border border-emerald-500/20 flex items-center justify-between";
    } else {
      btn.className = "nav-btn w-full text-left px-3 py-2.5 rounded-lg text-sm font-medium text-slate-400 hover:bg-slate-800 hover:text-white flex items-center justify-between";
    }
  });
  if (window.matchMedia("(max-width: 767px)").matches) {
    const dashboard = document.getElementById("dashboard-screen");
    const button = document.getElementById("sidebar-menu-toggle");
    dashboard.classList.remove("sidebar-open");
    button.setAttribute("aria-expanded", "false");
    button.setAttribute("aria-label", "Open navigation menu");
    button.querySelector("span").textContent = "Menu";
  }
  if (sectionKey === "monitoring" && wqChartInstance) {
    window.requestAnimationFrame(() => {
      if (wqChartInstance) wqChartInstance.resize();
    });
  }
}

// ==================== DATA FETCHING & RENDERING ====================
async function refreshAllData() {
  const errorBox = document.getElementById("dashboard-error");
  errorBox.classList.add("hidden");
  errorBox.textContent = "";
  renderOverviewMetricsLoading();

  try {
    await fetchSpecies();
    await fetchPonds();
    await fetchDevices();
    await fetchReferences();
    await fetchNotifications();
    if (currentUser.role === "admin") {
      await fetchSecurityEvents();
      await fetchAdminSystemsAndStaff();
    }
  } catch (err) {
    if (document.getElementById("overview-metrics-grid").dataset.state === "loading") {
      renderOverviewMetricsError();
    }
    errorBox.textContent = `Dashboard opened, but some data could not be loaded: ${err.message}`;
    errorBox.classList.remove("hidden");
  }
}

async function refreshStatusViews() {
  await fetchPonds(false);
  await fetchDevices();
  if (selectedPondId && userPonds.some(pond => String(pond.id) === String(selectedPondId))) {
    syncPondSelectors(selectedPondId);
    await loadPondDetails(false);
  }
}

function getActivePond() {
  return userPonds.find(pond => String(pond.id) === String(selectedPondId)) || null;
}

function findPondByIdentifier(identifier) {
  if (identifier === null || identifier === undefined) return null;
  const normalized = String(identifier).trim();
  if (!normalized) return null;
  return userPonds.find(pond => String(pond.id) === normalized)
    || userPonds.find(
      pond => String(pond.pond_id_code || "").trim().toLowerCase() === normalized.toLowerCase()
    )
    || null;
}

function resolveInitialPondId(ponds = userPonds) {
  if (!ponds.length) return "";
  const urlPond = new URLSearchParams(window.location.search).get("pond");
  if (urlPond) {
    const matchedFromUrl = findPondByIdentifier(urlPond);
    if (matchedFromUrl) return String(matchedFromUrl.id);
  }
  const storedPond = localStorage.getItem(SELECTED_POND_STORAGE_KEY);
  if (storedPond) {
    const matchedFromStorage = findPondByIdentifier(storedPond);
    if (matchedFromStorage) return String(matchedFromStorage.id);
  }
  return String(ponds[0].id);
}

function persistSelectedPond(pond, syncUrl = true) {
  if (!pond) {
    selectedPondId = null;
    localStorage.removeItem(SELECTED_POND_STORAGE_KEY);
    if (syncUrl) {
      const url = new URL(window.location.href);
      if (url.searchParams.has("pond")) {
        url.searchParams.delete("pond");
        window.history.replaceState(null, "", url.toString());
      }
    }
    return;
  }

  selectedPondId = String(pond.id);
  localStorage.setItem(SELECTED_POND_STORAGE_KEY, selectedPondId);
  if (syncUrl) {
    const url = new URL(window.location.href);
    const pondQueryValue = pond.pond_id_code || selectedPondId;
    if (url.searchParams.get("pond") !== pondQueryValue) {
      url.searchParams.set("pond", pondQueryValue);
      window.history.replaceState(null, "", url.toString());
    }
  }
}

function syncPondSelectors(pondId) {
  const value = pondId ? String(pondId) : "";
  [
    "overview-pond-select",
    "monitor-pond-select",
    "manual-pond-id",
    "device-pond-id"
  ].forEach(selectId => {
    const select = document.getElementById(selectId);
    if (!select) return;
    if (!value) {
      select.value = "";
      return;
    }
    if (Array.from(select.options).some(option => option.value === value)) {
      select.value = value;
    }
  });
}

function clearPondScopedFeedback() {
  ["manual-entry-form", "device-pair-form"].forEach(formId => {
    const form = document.getElementById(formId);
    const message = form?.querySelector("[data-form-message]");
    if (message) message.remove();
  });
  const deviceFeedback = document.getElementById("device-feedback");
  if (deviceFeedback) {
    deviceFeedback.textContent = "";
    deviceFeedback.className = "hidden text-sm";
  }
}

function resetMonitoringSection() {
  document.getElementById("pond-species-name").textContent = "Choose a species";
  document.getElementById("pond-scientific-name").textContent = "";
  const pill = document.getElementById("assessment-status-pill");
  const nextBadge = createStatusBadgeElement("DATA UNAVAILABLE");
  nextBadge.id = "assessment-status-pill";
  pill.replaceWith(nextBadge);
  document.getElementById("assessment-problem").textContent = "Select or register a pond to inspect readings.";
  document.getElementById("assessment-effect").textContent = "";
  document.getElementById("assessment-solution-box").classList.add("hidden");
  document.getElementById("assessment-solution").textContent = "";
  resetPondExplanation("");
  const grid = document.getElementById("parameter-cards-grid");
  const empty = document.createElement("p");
  empty.className = "monitoring-parameters-empty col-span-full";
  empty.setAttribute("role", "status");
  empty.textContent = "Select a registered pond to view its latest parameter readings.";
  grid.replaceChildren(empty);
}

async function setSelectedPond(pondIdentifier, options = {}) {
  const {
    loadDetails = true,
    loadChart = true,
    syncUrl = true,
    syncReferences = true
  } = options;
  const matchedPond = findPondByIdentifier(pondIdentifier)
    || (userPonds.length ? findPondByIdentifier(resolveInitialPondId(userPonds)) : null);
  const previousPondId = selectedPondId;

  persistSelectedPond(matchedPond, syncUrl);
  const nextId = matchedPond ? String(matchedPond.id) : "";
  syncPondSelectors(nextId);

  if (previousPondId !== nextId) {
    clearPondScopedFeedback();
  }

  renderPondHealthTable();
  renderFarmSetup();
  renderDevices();
  renderNotifications();
  if (currentUser && currentUser.role === "admin") {
    renderSecurityEvents();
  }

  if (!matchedPond) {
    renderOverviewPond(null);
    resetMonitoringSection();
    await loadParameterChart();
    return;
  }

  if (syncReferences && matchedPond.growth_stage) {
    const stageSelect = document.getElementById("reference-growth-stage-select");
    if (
      stageSelect
      && stageSelect.options.length > 0
      && Array.from(stageSelect.options).some(opt => opt.value === matchedPond.growth_stage)
      && stageSelect.value !== matchedPond.growth_stage
    ) {
      stageSelect.value = matchedPond.growth_stage;
      fetchReferences().catch(() => {});
    }
  }

  if (loadDetails) {
    await loadPondDetails(loadChart);
  }
}

async function handlePondSelectorChange(pondId) {
  const errorBox = document.getElementById("dashboard-error");
  errorBox.classList.add("hidden");
  errorBox.textContent = "";
  try {
    await setSelectedPond(pondId);
  } catch (error) {
    errorBox.textContent = `Unable to load the selected pond: ${error.message}`;
    errorBox.classList.remove("hidden");
  }
}

function renderPondHealthTable() {
  const tbody = document.getElementById("pond-health-table-body");
  const search = document.getElementById("pond-health-search");
  const status = document.getElementById("pond-health-search-status");
  const query = search.value.trim().toLocaleLowerCase();
  const filteredPonds = userPonds.filter(pond => [
    pond.pond_id_code,
    pond.name,
    pondSpeciesName(pond),
    pondStockingSummary(pond),
    pond.health_status
  ].some(value => String(value || "").toLocaleLowerCase().includes(query)));

  if (!userPonds.length) {
    status.textContent = "No ponds to search yet.";
    tbody.innerHTML = `<tr><td colspan="6" class="py-6 text-center text-slate-500">No ponds yet. Add a pond to begin monitoring.</td></tr>`;
    return;
  }

  status.textContent = query && !filteredPonds.length
    ? "No ponds match your search."
    : query
      ? `Showing ${filteredPonds.length} of ${userPonds.length} ponds.`
      : `${userPonds.length} ${userPonds.length === 1 ? "pond" : "ponds"}.`;

  if (!filteredPonds.length) {
    const row = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 6;
    cell.className = "py-6 text-center text-slate-500";
    cell.textContent = "No ponds match your search. Try another name, code, species, or status.";
    row.appendChild(cell);
    tbody.replaceChildren(row);
    return;
  }

  const rows = filteredPonds.map(pond => {
    const row = document.createElement("tr");
    const isActivePond = String(pond.id) === String(selectedPondId);
    row.className = `hover:bg-slate-800/40 transition${isActivePond ? " pond-row-active" : ""}`;
    if (isActivePond) {
      row.setAttribute("aria-current", "true");
    }

    const codeCell = document.createElement("td");
    codeCell.className = "py-3.5 px-6 font-mono font-semibold text-white";
    codeCell.textContent = pond.pond_id_code || "";

    const nameCell = document.createElement("td");
    nameCell.className = "py-3.5 px-6 text-slate-300";
    nameCell.textContent = pond.name || "";

    const speciesCell = document.createElement("td");
    speciesCell.className = "py-3.5 px-6 text-slate-300";
    speciesCell.textContent = pondSpeciesName(pond);

    const stockingCell = document.createElement("td");
    stockingCell.className = "py-3.5 px-6 text-slate-300";
    stockingCell.textContent = pondStockingSummary(pond);

    const statusCell = document.createElement("td");
    statusCell.className = "py-3.5 px-6";
    statusCell.appendChild(createStatusBadgeElement(pond.health_status));

    const actionCell = document.createElement("td");
    actionCell.className = "py-3.5 px-6 text-right";
    const inspectButton = document.createElement("button");
    inspectButton.type = "button";
    inspectButton.className = "px-3 py-1 bg-emerald-600/20 hover:bg-emerald-600/40 text-emerald-400 border border-emerald-500/30 rounded text-xs font-semibold";
    inspectButton.textContent = "Inspect";
    inspectButton.addEventListener("click", () => inspectPond(pond.id));
    actionCell.appendChild(inspectButton);

    row.append(codeCell, nameCell, speciesCell, stockingCell, statusCell, actionCell);
    return row;
  });
  tbody.replaceChildren(...rows);
}

function filterPondHealthOverview() {
  renderPondHealthTable();
}

function setPondSelectOptions(selectEl, ponds, emptyText) {
  selectEl.replaceChildren();
  if (!ponds.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = emptyText;
    selectEl.appendChild(option);
    return;
  }
  ponds.forEach(pond => {
    const option = document.createElement("option");
    option.value = String(pond.id);
    option.textContent = `${pond.pond_id_code} — ${pond.name} (${pondSpeciesName(pond)})`;
    selectEl.appendChild(option);
  });
}

async function fetchPonds(loadSelectedDetails = true) {
  const res = await fetch(`${API_BASE}/api/ponds/`, {
    headers: { Authorization: `Bearer ${authToken}` }
  });
  const data = await readJsonResponse(res);
  if (!res.ok) throw new Error(data.detail || "Unable to load ponds.");
  userPonds = data;

  // Update KPIs
  document.getElementById("kpi-total").textContent = userPonds.length;
  document.getElementById("kpi-safe").textContent = userPonds.filter(p => p.health_status === "SAFE").length;
  document.getElementById("kpi-alert").textContent = userPonds.filter(p => p.health_status === "ALERT").length;
  document.getElementById("kpi-endangered").textContent = userPonds.filter(p => p.health_status === "ENDANGERED").length;
  const unavailablePondCount = userPonds.filter(p =>
    p.health_status === "DATA UNAVAILABLE" || p.health_status === "Unavailable"
  ).length;
  document.getElementById("kpi-unavailable").textContent = unavailablePondCount > 0 ? unavailablePondCount : "-";

  // Populate Pond Dropdowns
  const monitorSelect = document.getElementById("monitor-pond-select");
  const manualSelect = document.getElementById("manual-pond-id");
  setPondSelectOptions(monitorSelect, userPonds, "No ponds");
  setPondSelectOptions(manualSelect, userPonds, "No ponds");

  const overviewSelect = document.getElementById("overview-pond-select");
  overviewSelect.replaceChildren();
  if (userPonds.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No ponds available";
    overviewSelect.appendChild(option);
    overviewSelect.disabled = true;
  } else {
    userPonds.forEach(pond => {
      const option = document.createElement("option");
      option.value = String(pond.id);
      option.textContent = `${pond.pond_id_code} — ${pond.name}`;
      overviewSelect.appendChild(option);
    });
    overviewSelect.disabled = false;
  }

  const devicePondSelect = document.getElementById("device-pond-id");
  devicePondSelect.replaceChildren();
  if (userPonds.length === 0) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No ponds available";
    devicePondSelect.appendChild(option);
  } else {
    userPonds.forEach(pond => {
      const option = document.createElement("option");
      option.value = String(pond.id);
      option.textContent = `${pond.pond_id_code} — ${pond.name}`;
      devicePondSelect.appendChild(option);
    });
  }

  const targetPondId = selectedPondId && userPonds.some(pond => String(pond.id) === String(selectedPondId))
    ? String(selectedPondId)
    : resolveInitialPondId(userPonds);
  await setSelectedPond(targetPondId, {
    loadDetails: loadSelectedDetails && userPonds.length > 0,
    loadChart: true,
    syncReferences: false
  });
}

function renderOverviewPond(data) {
  const select = document.getElementById("overview-pond-select");
  const title = document.getElementById("overview-pond-title");
  const statusElement = document.getElementById("overview-pond-status");
  const statusNote = document.getElementById("overview-pond-status-note");
  const scene = document.getElementById("overview-pond-scene");
  const inspectButton = document.getElementById("overview-inspect-button");
  const pondCode = document.getElementById("overview-pond-code");
  const pondSpecies = document.getElementById("overview-pond-species");
  const stockingSummary = document.getElementById("overview-pond-stock-summary");
  const readingValue = document.getElementById("overview-latest-value");
  const readingMeta = document.getElementById("overview-latest-meta");
  const growthStageValue = document.getElementById("overview-growth-stage");
  const growthStageNote = document.getElementById("overview-growth-stage-note");

  const supportedStatuses = ["SAFE", "ALERT", "ENDANGERED", "DATA UNAVAILABLE", "Unavailable"];
  const status = data && supportedStatuses.includes(data.health_status)
    ? data.health_status
    : "DATA UNAVAILABLE";
  const statusClasses = {
    SAFE: "state-safe",
    ALERT: "state-warning",
    ENDANGERED: "state-danger",
    "DATA UNAVAILABLE": "state-unavailable",
    Unavailable: "state-warning"
  };
  const statusLabels = {
    SAFE: "✓ SAFE",
    ALERT: "⚠ ALERT",
    ENDANGERED: "! ENDANGERED",
    "DATA UNAVAILABLE": "— DATA UNAVAILABLE",
    Unavailable: "⚠ SENSOR OFFLINE"
  };
  const statusShapes = {
    SAFE: "safe",
    ALERT: "warning",
    ENDANGERED: "danger",
    "DATA UNAVAILABLE": "unavailable",
    Unavailable: "warning"
  };
  const statusNotes = {
    SAFE: "The latest stored assessment is Safe. Open the full view to inspect readings and reference limits.",
    ALERT: "The latest stored assessment reports an alert. Open the full view for measured values and suggested actions.",
    ENDANGERED: "The latest stored assessment reports danger. Open the full view for measured values and suggested actions.",
    "DATA UNAVAILABLE": "No usable assessment is available. The scene remains neutral; missing data is never shown as Safe.",
    "Unavailable": "No paired-device reading has arrived within five minutes. Check the sensor connection or retest manually."
  };

  statusElement.textContent = statusLabels[status] || status;
  statusElement.className = `overview-status-pill ${statusClasses[status]} rsr-badge rsr-state--${statusShapes[status]}`;
  statusNote.textContent = status === "Unavailable" && data && data.last_device_reading_at
    ? `${statusNotes[status]} Last reading: ${new Intl.DateTimeFormat("en-NG", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "Africa/Lagos"
    }).format(new Date(data.last_device_reading_at))} (Africa/Lagos).`
    : statusNotes[status];
  scene.className = `overview-pond-scene ${statusClasses[status]}`;
  inspectButton.disabled = !data;

  if (!data) {
    select.value = "";
    title.textContent = "The Living Pond";
    pondCode.textContent = "NO POND SELECTED";
    pondSpecies.textContent = "Species unavailable";
    stockingSummary.textContent = "Stocking details are unavailable.";
    scene.setAttribute("aria-label", "Neutral pond illustration. No live pond data selected.");
    readingValue.textContent = userPonds.length ? "Choose a pond" : "No pond data yet";
    readingMeta.textContent = userPonds.length
      ? "Select a pond above to view its latest readings."
      : "Add a pond, then record a test or pair a sensor.";
    if (growthStageValue) growthStageValue.textContent = "Not recorded";
    if (growthStageNote) growthStageNote.textContent = "Select a pond to view its configured growth-stage profile.";
    renderOverviewMetrics(null, "");
    renderScaleAndRippleHeroPlaceholder();
    return;
  }

  select.value = String(data.pond_id);
  title.textContent = data.pond_name
    ? `${data.pond_name} — ${data.pond_id_code || "Pond"}`
    : "The Living Pond";
  pondCode.textContent = data.pond_id_code || "POND";
  pondSpecies.textContent = `${pondSpeciesName(data)} · ${growthStageLabel(data.growth_stage)}`;
  stockingSummary.textContent = pondStockingSummary(data);
  if (growthStageValue) {
    growthStageValue.textContent = data.growth_stage
      ? growthStageLabel(data.growth_stage)
      : "Not recorded";
  }
  if (growthStageNote) {
    growthStageNote.textContent = data.growth_stage
      ? "Used for species water-quality thresholds."
      : "No growth-stage profile configured for this pond.";
  }
  renderOverviewMetrics(
    data.parameters,
    data.pond_name
      ? `${data.pond_name} · ${data.pond_id_code || "Pond"}`
      : ""
  );
  scene.setAttribute(
    "aria-label",
    `Illustrative pond status for ${data.pond_name || data.pond_id_code}: ${status}. Fish behaviour is not detected.`
  );
  renderScaleAndRippleHero(data);

  let latestReading = null;
  let latestTimestamp = Number.NEGATIVE_INFINITY;
  (data.parameters || []).forEach(parameter => {
    if (
      parameter.parameter_id === "conductivity_us_cm"
      || !hasReadingValue(parameter.value)
    ) return;
    const timestamp = Date.parse(parameter.timestamp || "");
    if (!latestReading || (Number.isFinite(timestamp) && timestamp > latestTimestamp)) {
      latestReading = parameter;
      latestTimestamp = Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
    }
  });

  if (!latestReading) {
    const hasStaleSensor = (data.parameters || []).some(parameter =>
      parameter.stale && parameter.input_method === "sensor" && hasReadingValue(parameter.value)
    );
    readingValue.textContent = hasStaleSensor ? "Sensor offline" : "No current reading";
    readingMeta.textContent = hasStaleSensor
      ? "No recent sensor reading. Check the device or record a manual test."
      : "Add a test-kit reading or check that a sensor is paired.";
    return;
  }

  const readingText = `${latestReading.value}${latestReading.unit ? ` ${latestReading.unit}` : ""}`;
  readingValue.textContent = latestReading.stale ? `Old sample: ${readingText}` : readingText;
  const timestampLabel = Number.isFinite(latestTimestamp)
    ? new Date(latestTimestamp).toLocaleString()
    : "Timestamp unavailable";
  const sourceLabel = latestReading.input_method === "manual"
    ? "Manual test kit"
    : latestReading.input_method === "calculated" ? "Calculated NH3" : "Sensor";
  readingMeta.textContent = latestReading.stale
    ? `⚠ Old sample — retest before relying on it. ${latestReading.parameter_name} · ${sourceLabel} · ${timestampLabel}`
    : `${latestReading.parameter_name} · ${sourceLabel} · ${timestampLabel}`;
}

/* ==================== SCALE & RIPPLE: HELPERS ==================== */
function computeStratificationProfile(doReading) {
  const top = doReading ? Number(doReading.value) : null;
  if (!Number.isFinite(top)) return null;
  const mid = Math.max(0, top - 0.7);
  const bottom = Math.max(0, top - 1.5);
  return { top, mid, bottom };
}

function statusClassFromValue(status) {
  const map = { Safe: "safe", Warning: "warning", Danger: "danger", Incomplete: "unavailable", Unavailable: "unavailable" };
  return map[status] || "unavailable";
}

function statusIcon(status) {
  const map = { Safe: "✓", Warning: "⚠", Danger: "✖", Incomplete: "—", Unavailable: "—" };
  return map[status] || "—";
}

function statusLabel(status) {
  const map = { Safe: "SAFE", Warning: "ALERT", Danger: "ENDANGERED", Incomplete: "DATA UNAVAILABLE", Unavailable: "DATA UNAVAILABLE" };
  return map[status] || "DATA UNAVAILABLE";
}

function formatRsrcTime(timestamp) {
  if (!timestamp) return "No timestamp";
  try { return new Intl.DateTimeFormat("en-NG", { dateStyle: "medium", timeStyle: "short", timeZone: "Africa/Lagos" }).format(new Date(timestamp)); } catch { return String(timestamp); }
}

function renderScaleAndRippleHeroPlaceholder() {
  const container = document.getElementById("rsr-hero-container");
  if (!container) return;
  container.innerHTML = `
    <div class="rsr-hero-panel">
      <div class="rsr-hero-metric">
        <div class="rsr-hero-label">Pond in focus</div>
        <div class="rsr-hero-value">—</div>
        <div class="rsr-hero-unit">mg/L</div>
        <div class="rsr-hero-time">No pond selected</div>
      </div>
      <div class="rsr-hero-status">
        <div class="rsr-hero-badge rsr-unavailable" data-icon="—" role="status">DATA UNAVAILABLE</div>
        <div class="rsr-hero-note">Select a pond above to view its live pond health instrument.</div>
      </div>
    </div>
    <div class="rsr-strat-panel">
      <div class="rsr-strat-label">Pond stratification</div>
      <div class="rsr-depth-chart">
        <div class="rsr-depth-gradient"></div>
        <div class="rsr-depth-marker top"><span>Top —</span><span>—</span></div>
        <div class="rsr-depth-marker mid"><span>Mid —</span><span>—</span></div>
        <div class="rsr-depth-marker bottom"><span>Bottom —</span><span>—</span></div>
        <div class="rsr-depth-line top-mid"></div>
        <div class="rsr-depth-line mid-bottom"></div>
      </div>
      <p class="text-xs text-slate-400">Stratification appears here when a pond with a DO reading is selected.</p>
    </div>
    <div class="rsr-tile-grid" role="grid" aria-label="Pond parameter tiles"></div>
  `;
}

function renderScaleAndRippleHero(data) {
  const container = document.getElementById("rsr-hero-container");
  if (!container) return;

  if (!data) {
    renderScaleAndRippleHeroPlaceholder();
    return;
  }

  const parameters = data.parameters || [];
  const byId = new Map(parameters.map(p => [p.parameter_id, p]));

  const doParam = byId.get("dissolved_oxygen_mg_l");
  const doValue = doParam && doParam.value != null ? Number(doParam.value) : null;
  const doStale = Boolean(doParam?.stale);
  const doStatus = doStale ? "Incomplete" : doParam?.status || "Unavailable";
  const doShape = statusClassFromValue(doStatus);
  const doLabel = statusLabel(doStatus);
  const doIcon = statusIcon(doStatus);
  const doText = doValue != null && !doStale ? doValue.toFixed(1) : "—";
  const doTime = doParam && doParam.timestamp ? formatRsrcTime(doParam.timestamp) : "No timestamp";
  const doSource = doParam && doParam.input_method
    ? (doParam.input_method === "manual" ? "Manual test kit" : doParam.input_method === "calculated" ? "Calculated" : "Sensor")
    : "—";
  const doNote = doStale && doValue != null
    ? `Old sample — retest before relying on it. ${doSource} · ${doTime}.`
    : (doValue != null ? `${doLabel} — ${doSource} · ${doTime}.` : `No current DO reading. Add a test-kit result or check the sensor.`);

  const profile = computeStratificationProfile(doParam);
  const stratificationHtml = profile
    ? `<div class="rsr-depth-chart"><div class="rsr-depth-gradient"></div><div class="rsr-depth-marker top"><span>Top (0 m)</span><span>${profile.top.toFixed(1)} mg/L</span></div><div class="rsr-depth-marker mid"><span>Mid (1 m)</span><span>${profile.mid.toFixed(1)} mg/L</span></div><div class="rsr-depth-marker bottom"><span>Bottom (2 m)</span><span>${profile.bottom.toFixed(1)} mg/L</span></div><div class="rsr-depth-line top-mid"></div><div class="rsr-depth-line mid-bottom"></div></div><p class="text-xs text-slate-400">Derived from the live DO reading. Surface is typically oxygen-richest; bottom depletes first at night.</p>`
    : `<div class="rsr-depth-chart"><div class="rsr-depth-gradient"></div><div class="rsr-depth-marker top"><span>Top —</span><span>—</span></div><div class="rsr-depth-marker mid"><span>Mid —</span><span>—</span></div><div class="rsr-depth-marker bottom"><span>Bottom —</span><span>—</span></div><div class="rsr-depth-line top-mid"></div><div class="rsr-depth-line mid-bottom"></div></div><p class="text-xs text-slate-400">Stratification appears here when a pond with a DO reading is selected.</p>`;

  const tileParams = [
    { id: "dissolved_oxygen_mg_l", label: "Dissolved Oxygen", unit: "mg/L" },
    { id: "ph", label: "pH", unit: "" },
    { id: "temperature_c", label: "Temperature", unit: "°C" },
    { id: "ammonia_total_mg_l", label: "Ammonia, total", unit: "mg/L" },
    { id: "turbidity", label: "Turbidity", unit: "index" },
    { id: "conductivity_us_cm", label: "Conductivity", unit: "µS/cm" },
    { id: "tds_ppm", label: "TDS", unit: "ppm" }
  ];

  const tilesHtml = tileParams.map(cfg => {
    const p = byId.get(cfg.id);
    const stale = Boolean(p?.stale);
    const st = stale ? "Incomplete" : p?.status || "Unavailable";
    const shape = statusClassFromValue(st);
    const hasValue = p && p.value != null;
    const valueText = hasValue && !stale ? formatParameterValue(p) : "—";
    const detail = stale && hasValue ? `Old sample — retest. ${formatRsrcTime(p.timestamp)}` : (!hasValue ? "No current reading." : `${p.reason_warning || p.reason_danger || ""}`.trim());
    return `<article class="rsr-tile rsr-state--${shape}" role="gridcell" aria-label="${cfg.label} ${valueText} ${cfg.unit}, ${st.toLowerCase()}"><div class="rsr-tile-name">${cfg.label} <span class="rsr-tile-unit">${cfg.unit}</span></div><p class="${stale && hasValue ? "rsr-tile-value stale" : "rsr-tile-value"}">${valueText}</p>${detail ? `<p class="note">${detail}</p>` : ""}</article>`;
  }).join("");

  const pondName = data.pond_name ? `${data.pond_name} — ${data.pond_id_code || "Pond"}` : "Pond";
  container.innerHTML = `
    <div class="rsr-hero-panel">
      <div class="rsr-hero-metric">
        <div class="rsr-hero-label">Pond in focus · ${pondName}</div>
        <div class="rsr-hero-value">${doText}</div>
        <div class="rsr-hero-unit">mg/L dissolved oxygen</div>
        <div class="rsr-hero-time">${doSource} · ${doTime}</div>
      </div>
      <div class="rsr-hero-status">
        <div class="rsr-hero-badge rsr-${doShape}" data-icon="${doIcon}" role="status" aria-live="polite">${doLabel}</div>
        <div class="rsr-hero-note">${doNote}</div>
      </div>
    </div>
    <div class="rsr-strat-panel">
      <div class="rsr-strat-label">Pond stratification (DO profile)</div>
      ${stratificationHtml}
    </div>
    <div class="rsr-tile-grid" role="grid" aria-label="Pond parameter tiles">${tilesHtml}</div>
  `;
}

function renderOverviewMetricsLoading() {
  const container = document.getElementById("overview-metrics-grid");
  container.dataset.state = "loading";
  container.setAttribute("aria-busy", "true");
  const announcement = document.createElement("p");
  announcement.className = "sr-only";
  announcement.setAttribute("role", "status");
  announcement.textContent = "Loading the latest pond readings.";
  const cards = OVERVIEW_METRIC_CONFIGS.map(config => {
    const card = document.createElement("article");
    card.className = "pond-metric-card pond-metric-skeleton";
    card.setAttribute("aria-hidden", "true");
    const name = document.createElement("span");
    name.className = "skeleton-bar skeleton-label";
    name.textContent = config.label;
    const value = document.createElement("span");
    value.className = "skeleton-bar skeleton-value";
    const detail = document.createElement("span");
    detail.className = "skeleton-bar skeleton-detail";
    card.append(name, value, detail);
    return card;
  });
  container.replaceChildren(announcement, ...cards);
}

function renderOverviewMetricsError() {
  const container = document.getElementById("overview-metrics-grid");
  container.dataset.state = "error";
  container.setAttribute("aria-busy", "false");
  const message = document.createElement("div");
  message.className = "pond-metrics-message pond-metrics-error";
  message.setAttribute("role", "alert");
  const icon = document.createElement("span");
  icon.className = "pond-message-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "!";
  const copy = document.createElement("p");
  copy.textContent = "Couldn't load the latest readings. Check your connection and try again.";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "pond-state-action";
  retry.textContent = "Retry";
  retry.addEventListener("click", () => {
    if (document.getElementById("overview-pond-select").value) {
      selectOverviewPond();
    } else {
      refreshAllData();
    }
  });
  message.append(icon, copy, retry);
  container.replaceChildren(message);
}

function renderOverviewMetricsEmpty(pondDescription) {
  const container = document.getElementById("overview-metrics-grid");
  container.dataset.state = "empty";
  container.setAttribute("aria-busy", "false");
  const message = document.createElement("div");
  message.className = "pond-metrics-message pond-metrics-empty";
  const icon = document.createElement("span");
  icon.className = "pond-empty-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "💧";
  const copy = document.createElement("div");
  const title = document.createElement("h4");
  const detail = document.createElement("p");
  if (pondDescription) {
    title.textContent = "No readings to display";
    detail.textContent = "Check the species setup, add a test-kit reading, or install/pair a sensor.";
  } else if (userPonds.length) {
    title.textContent = "Choose a pond to get started";
    detail.textContent = "Select a pond above to see its readings and status.";
  } else {
    title.textContent = "No ponds yet";
    detail.textContent = "Add a pond before recording a test or pairing a sensor.";
  }
  copy.append(title, detail);
  message.append(icon, copy);

  const actions = document.createElement("div");
  actions.className = "pond-empty-actions";
  if (pondDescription) {
    const addTest = document.createElement("button");
    addTest.type = "button";
    addTest.className = "pond-state-action";
    addTest.textContent = "Add a test";
    addTest.addEventListener("click", () => showSection("manual-entry"));
    const manageDevices = document.createElement("button");
    manageDevices.type = "button";
    manageDevices.className = "pond-state-action pond-state-action-secondary";
    manageDevices.textContent = "Manage sensors";
    manageDevices.addEventListener("click", () => showSection("ponds-manage"));
    actions.append(addTest, manageDevices);
  } else if (!userPonds.length) {
    const addPond = document.createElement("button");
    addPond.type = "button";
    addPond.className = "pond-state-action";
    addPond.textContent = "Add a pond";
    addPond.addEventListener("click", () => showSection("ponds-manage"));
    actions.appendChild(addPond);
  }
  if (actions.childElementCount) message.appendChild(actions);
  container.replaceChildren(message);
}

function renderOverviewMetrics(parameters, pondDescription) {
  const byId = new Map(
    (Array.isArray(parameters) ? parameters : [])
      .map(parameter => [parameter.parameter_id, parameter])
  );
  const container = document.getElementById("overview-metrics-grid");
  const pondLabel = document.getElementById("overview-metrics-pond");
  pondLabel.textContent = pondDescription || "Select a pond to view its latest readings.";

  const hasAnyReading = OVERVIEW_METRIC_CONFIGS.some(config =>
    hasReadingValue(byId.get(config.id)?.value)
  );
  if (!hasAnyReading) {
    renderOverviewMetricsEmpty(pondDescription);
    return;
  }

  container.dataset.state = "ready";
  container.setAttribute("aria-busy", "false");
  const statusLabels = {
    Safe: "✓ OK",
    Warning: "⚠ Moderate",
    Danger: "! Outside range",
    Incomplete: "— No current reading"
  };
  const cards = OVERVIEW_METRIC_CONFIGS.map(config => {
    const parameter = byId.get(config.id);
    const stale = Boolean(parameter?.stale);
    const status = stale ? "Warning" : parameter?.status || "Unavailable";
    const statusShape = {
      Safe: "safe",
      Warning: "warning",
      Danger: "danger",
      Incomplete: "incomplete",
      Unavailable: "unavailable"
    }[status] || "unavailable";
    const card = document.createElement("article");
    card.className = `pond-metric-card rsr-tile rsr-state--${statusShape}`;
    card.dataset.status = status.toLowerCase();
    card.dataset.stale = String(stale);

    const name = document.createElement("h4");
    name.textContent = parameter?.label || config.label;
    const value = document.createElement("p");
    value.className = "pond-metric-value";
    const hasValue = hasReadingValue(parameter?.value);
    value.textContent = parameter && hasValue
      ? `${stale ? "Old: " : ""}${formatParameterValue(parameter)}`
      : "No reading";

    const badge = document.createElement("span");
    badge.className = "pond-metric-status rsr-badge";
    let badgeLabel = statusLabels[status] || "Not assessed";
    if (stale && hasValue && parameter?.input_method === "sensor") {
      badgeLabel = "⚠ Sensor offline";
    } else if (stale && hasValue) {
      badgeLabel = "⚠ Old sample — retest";
    } else if (stale && parameter?.input_method === "sensor") {
      badgeLabel = "⚠ No current sensor reading";
    } else if (stale) {
      badgeLabel = "— No current reading";
    }
    badge.textContent = badgeLabel;

    const note = document.createElement("p");
    note.className = "pond-metric-note";
    if (stale && hasValue && parameter?.input_method === "sensor") {
      note.textContent = "No recent sensor update. Check the device or record a manual test.";
    } else if (stale && !hasValue && parameter?.input_method === "sensor") {
      note.textContent = "No current sensor reading. Check whether a sensor is paired, or add a test-kit result.";
    } else if (stale && hasValue) {
      note.textContent = "This sample is out of date; record a fresh reading.";
    } else if (!parameter || !hasValue) {
      note.textContent = "No current reading. Add a test-kit result or check the sensor.";
    } else if (status === "Safe") {
      note.textContent = parameter.safe_range
        ? `Safe range: ${parameter.safe_range}`
        : "Within its configured safe range.";
    } else if (status === "Warning") {
      note.textContent = parameter.reason_warning || "Outside its safe range.";
    } else if (status === "Danger") {
      note.textContent = parameter.reason_danger || "Outside its warning limits.";
    } else if (status === "Incomplete") {
      note.textContent = "No current reading is available.";
    } else {
      note.textContent = "No rule-based status is available.";
    }

    const timestamp = document.createElement("p");
    timestamp.className = "pond-metric-time";
    timestamp.textContent = parameter?.timestamp
      ? formatReadingTimestamp(parameter.timestamp)
      : "Reading time unavailable";
    card.append(name, value, badge, note);
    const ruler = renderParameterRuler(parameter);
    if (ruler) card.appendChild(ruler);
    card.appendChild(timestamp);
    return card;
  });
  container.replaceChildren(...cards);
}

async function selectOverviewPond() {
  const value = document.getElementById("overview-pond-select").value;
  await handlePondSelectorChange(value);
}

function inspectOverviewPond() {
  const pondId = selectedPondId || document.getElementById("overview-pond-select").value;
  if (!pondId) return;
  inspectPond(Number(pondId));
}

function updateScopeButtons(pondBtnId, allBtnId, scope) {
  const pondBtn = document.getElementById(pondBtnId);
  const allBtn = document.getElementById(allBtnId);
  if (pondBtn) {
    const isPond = scope === "pond";
    pondBtn.classList.toggle("is-active", isPond);
    pondBtn.setAttribute("aria-pressed", String(isPond));
  }
  if (allBtn) {
    const isAll = scope === "all";
    allBtn.classList.toggle("is-active", isAll);
    allBtn.setAttribute("aria-pressed", String(isAll));
  }
}

function setDevicesScope(scope) {
  devicesScope = scope === "all" ? "all" : "pond";
  renderDevices();
}

function renderDevices() {
  const activePond = getActivePond();
  const pairedForCount = activePond
    ? allDevices.filter(device => device.pairing_status === "paired" && String(device.pond_id) === String(activePond.id))
    : allDevices.filter(device => device.pairing_status === "paired");
  document.getElementById("overview-paired-device-count").textContent = pairedForCount.length;

  updateScopeButtons("devices-scope-pond", "devices-scope-all", devicesScope);

  const visibleDevices = (devicesScope === "pond" && activePond)
    ? allDevices.filter(device => String(device.pond_id) === String(activePond.id))
    : allDevices;

  const scopeNote = document.getElementById("devices-scope-note");
  if (scopeNote) {
    scopeNote.textContent = devicesScope === "pond" && activePond
      ? `Showing ${visibleDevices.length} ${visibleDevices.length === 1 ? "device" : "devices"} paired to ${activePond.pond_id_code} — ${activePond.name}.`
      : `Showing all ${allDevices.length} farm ${allDevices.length === 1 ? "device" : "devices"} (including unpaired).`;
  }

  const list = document.getElementById("devices-list");
  list.replaceChildren();
  if (visibleDevices.length === 0) {
    const empty = document.createElement("p");
    empty.className = "text-slate-500";
    if (devicesScope === "pond" && activePond) {
      empty.textContent = allDevices.length === 0
        ? (currentUser.role === "admin"
          ? "No devices have been provisioned yet."
          : "No devices are paired to your ponds yet.")
        : `No devices paired to ${activePond.pond_id_code} yet. Switch to All devices to view unpaired or other ponds' devices.`;
    } else {
      empty.textContent = currentUser.role === "admin"
        ? "No devices have been provisioned yet."
        : "No devices are paired to your ponds yet.";
    }
    list.appendChild(empty);
    return;
  }

  visibleDevices.forEach(device => {
    const card = document.createElement("article");
    card.className = "rounded-lg border border-slate-800 bg-slate-950 p-3";
    card.dataset.deviceId = device.device_id;

    const heading = document.createElement("div");
    heading.className = "flex flex-wrap items-center justify-between gap-2";
    const deviceId = document.createElement("strong");
    deviceId.className = "font-mono text-white";
    deviceId.textContent = device.device_id;
    const connectionStatus = document.createElement("span");
    connectionStatus.className = device.status === "Online"
      ? "rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-xs font-semibold text-emerald-300"
      : "rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs font-semibold text-amber-200";
    connectionStatus.textContent = device.status || "Never connected";
    const pairingStatus = document.createElement("span");
    pairingStatus.className = "rounded-full border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs font-semibold text-slate-300";
    pairingStatus.textContent = device.pairing_status !== "paired"
      ? "Not paired"
      : device.last_reading_at
        ? "Paired"
        : "Paired, waiting for first reading";
    heading.append(deviceId, connectionStatus, pairingStatus);
    card.appendChild(heading);

    const details = document.createElement("p");
    details.className = "mt-2 text-xs text-slate-400";
    details.textContent = device.pond_name
      ? `Pond: ${device.pond_code} — ${device.pond_name}`
      : "Pond: —";
    const lastSeen = document.createElement("p");
    lastSeen.className = "mt-1 text-xs text-slate-400";
    if (device.last_seen_at) {
      const lastSeenDate = new Date(device.last_seen_at);
      const minutesAgo = Math.max(0, Math.floor((Date.now() - lastSeenDate.getTime()) / 60000));
      const localTime = new Intl.DateTimeFormat("en-NG", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Africa/Lagos"
      }).format(lastSeenDate);
      lastSeen.textContent = `Last seen ${minutesAgo} minutes ago (${localTime}, Africa/Lagos)`;
    } else {
      lastSeen.textContent = "Last seen: Never";
    }
    card.append(details, lastSeen);
    const visiblePairingCode = visiblePairingCodes.get(device.device_id);
    if (visiblePairingCode) {
      appendPairingCodeToDeviceCard(card, visiblePairingCode);
    }

    if (device.pairing_status === "paired" && device.can_unpair_device) {
      const removeButton = document.createElement("button");
      removeButton.type = "button";
      removeButton.className = "mt-3 rounded border border-red-500/30 px-3 py-1 text-xs font-semibold text-red-300 hover:bg-red-500/10";
      removeButton.textContent = "Remove device";
      removeButton.addEventListener("click", () => handleUnpairDevice(device.device_id));
      card.appendChild(removeButton);
    } else if (device.can_issue_pairing_code) {
      const codeButton = document.createElement("button");
      codeButton.type = "button";
      codeButton.className = "mt-3 rounded border border-amber-500/30 px-3 py-1 text-xs font-semibold text-amber-200 hover:bg-amber-500/10";
      codeButton.textContent = "Issue new pairing code";
      codeButton.addEventListener("click", () => handleIssuePairingCode(device.device_id));
      card.appendChild(codeButton);
    }

    list.appendChild(card);
  });
}

async function fetchDevices() {
  const response = await fetch(`${API_BASE}/api/devices/`, {
    headers: { Authorization: `Bearer ${authToken}` }
  });
  const data = await readJsonResponse(response);
  if (!response.ok) throw new Error(data.detail || "Unable to load devices.");

  allDevices = data;
  renderDevices();
}

function pondSpeciesName(pondOrSpeciesId) {
  if (pondOrSpeciesId && typeof pondOrSpeciesId === "object") {
    const names = [...new Set((pondOrSpeciesId.stocking || [])
      .map(entry => entry.species_name || speciesName(entry.species_id))
      .filter(Boolean))];
    if (names.length) return names.join(" + ");
    return speciesName(pondOrSpeciesId.species_id);
  }
  return speciesName(pondOrSpeciesId);
}

function speciesName(speciesId) {
  const species = fishSpecies.find(item => item.id === speciesId);
  return species ? species.display_name : "No species selected";
}

function pondStockingSummary(pond) {
  const entries = pond && Array.isArray(pond.stocking) ? pond.stocking : [];
  if (!entries.length) {
    return pond && pond.species_id
      ? `${speciesName(pond.species_id)}: stock quantity not recorded`
      : "No stock recorded";
  }

  const grouped = new Map();
  entries.forEach(entry => {
    const current = grouped.get(entry.species_id) || {
      name: entry.species_name || speciesName(entry.species_id),
      quantity: 0,
      biomassGrams: 0
    };
    const quantity = Number(entry.quantity) || 0;
    current.quantity += quantity;
    current.biomassGrams += quantity * (Number(entry.average_weight_g) || 0);
    grouped.set(entry.species_id, current);
  });
  const rows = [...grouped.values()];
  const knownQuantityRows = rows.filter(entry => entry.quantity > 0);
  const knownBiomassRows = rows.filter(entry => entry.quantity > 0 && entry.biomassGrams > 0);
  const unknownRows = rows.filter(entry => entry.quantity <= 0 || entry.biomassGrams <= 0);
  const knownQuantity = knownQuantityRows.reduce((total, entry) => total + entry.quantity, 0);
  const knownBiomassKg = knownBiomassRows.reduce((total, entry) => total + entry.biomassGrams, 0) / 1000;
  const breakdown = rows.map(entry => (
    entry.quantity <= 0
      ? `${entry.name}: stock quantity not recorded`
      : entry.biomassGrams <= 0
        ? `${entry.name}: ${entry.quantity.toLocaleString()} fish · average weight not recorded`
        : `${entry.name}: ${entry.quantity.toLocaleString()} fish`
  )).join(" · ");
  const totals = unknownRows.length
    ? `Known total ${knownQuantity.toLocaleString()} fish · ${knownBiomassKg.toFixed(2)} kg known estimated biomass; incomplete stock details`
    : `Total ${knownQuantity.toLocaleString()} fish · ${knownBiomassKg.toFixed(2)} kg estimated stocked biomass`;
  return `${breakdown} | ${totals}`;
}

function speciesKind(speciesId) {
  const species = fishSpecies.find(item => item.id === speciesId);
  const label = `${speciesId || ""} ${species ? species.display_name : ""}`.toLowerCase();
  if (label.includes("catfish")) return "catfish";
  if (label.includes("tilapia")) return "tilapia";
  return "";
}

function dateInputValue(value) {
  const date = value ? new Date(value) : new Date();
  if (!Number.isFinite(date.getTime())) return "";
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 10);
}

function renderStockingInputs(container, entries, prefix, warningElement, disabled = false) {
  if (!container) return;
  const existingBySpecies = new Map();
  (entries || []).forEach(entry => {
    const current = existingBySpecies.get(entry.species_id) || {
      quantity: 0,
      biomassGrams: 0,
      stockingDate: entry.stocking_date
    };
    const quantity = Number(entry.quantity) || 0;
    current.quantity += quantity;
    current.biomassGrams += quantity * (Number(entry.average_weight_g) || 0);
    if (!current.stockingDate || new Date(entry.stocking_date) > new Date(current.stockingDate)) {
      current.stockingDate = entry.stocking_date;
    }
    existingBySpecies.set(entry.species_id, current);
  });
  container.replaceChildren();

  fishSpecies.forEach(species => {
    const existing = existingBySpecies.get(species.id);
    const group = document.createElement("fieldset");
    group.className = "stocking-species-option rounded-lg border border-slate-700 bg-slate-950/40 p-3";
    group.dataset.speciesId = species.id;

    const legend = document.createElement("legend");
    legend.className = "sr-only";
    legend.textContent = species.display_name;
    const selectionLabel = document.createElement("label");
    selectionLabel.className = "flex items-center gap-2 text-sm font-semibold text-slate-200";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "stocking-species-checkbox h-4 w-4 accent-indigo-500";
    checkbox.checked = Boolean(existing);
    checkbox.disabled = disabled;
    checkbox.setAttribute("aria-label", `Stock ${species.display_name}`);
    const speciesText = document.createElement("span");
    speciesText.textContent = `${species.display_name} (${species.scientific_name})`;
    selectionLabel.append(checkbox, speciesText);

    const details = document.createElement("div");
    details.className = "mt-3 grid grid-cols-1 sm:grid-cols-3 gap-3";
    details.hidden = !checkbox.checked;
    const quantityValue = existing ? existing.quantity : "";
    const averageWeightValue = existing && existing.quantity > 0
      ? (existing.biomassGrams / existing.quantity).toFixed(1)
      : "";
    const stockingDateValue = dateInputValue(existing && existing.stockingDate);

    const fields = [
      { key: "quantity", label: "Quantity (fish)", type: "number", min: "1", step: "1", value: quantityValue },
      { key: "average-weight", label: "Initial average weight (g)", type: "number", min: "0.1", step: "0.1", value: averageWeightValue },
      { key: "stocking-date", label: "Stocking date", type: "date", min: "", step: "", value: stockingDateValue }
    ];
    fields.forEach(field => {
      const wrapper = document.createElement("div");
      const label = document.createElement("label");
      label.className = "block text-xs font-medium text-slate-400 mb-1";
      label.textContent = field.label;
      const input = document.createElement("input");
      input.type = field.type;
      input.className = `stocking-${field.key} w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white`;
      input.value = field.value;
      input.required = checkbox.checked && field.type !== "date";
      input.disabled = disabled;
      if (field.min) input.min = field.min;
      if (field.step) input.step = field.step;
      label.htmlFor = `${prefix}-${species.id}-${field.key}`;
      input.id = label.htmlFor;
      input.addEventListener("input", () => updateStockingWarning(container, warningElement));
      wrapper.append(label, input);
      details.appendChild(wrapper);
    });

    checkbox.addEventListener("change", () => {
      details.hidden = !checkbox.checked;
      details.querySelectorAll("input").forEach(input => {
        input.required = checkbox.checked && input.type !== "date";
      });
      updateStockingWarning(container, warningElement);
    });

    group.append(legend, selectionLabel, details);
    container.appendChild(group);
  });
  updateStockingWarning(container, warningElement);
}

function exceedsCatfishTilapiaRatioWarning(catfishQuantity, tilapiaQuantity) {
  return catfishQuantity > 0
    && tilapiaQuantity > 0
    && catfishQuantity * 3 > tilapiaQuantity;
}

function updateStockingWarning(container, warningElement) {
  if (!warningElement) return;
  const selectedSpecies = [...container.querySelectorAll(".stocking-species-option")]
    .filter(group => group.querySelector(".stocking-species-checkbox").checked);
  const quantityByKind = new Map();
  selectedSpecies.forEach(group => {
    const kind = speciesKind(group.dataset.speciesId);
    const quantity = Number(group.querySelector(".stocking-quantity").value);
    if (kind && Number.isInteger(quantity) && quantity > 0) {
      quantityByKind.set(kind, quantity);
    }
  });
  const catfish = quantityByKind.get("catfish") || 0;
  const tilapia = quantityByKind.get("tilapia") || 0;
  if (exceedsCatfishTilapiaRatioWarning(catfish, tilapia)) {
    warningElement.textContent = "Stocking ratio warning: Catfish-to-Tilapia exceeds 1:3. Larger catfish may prey on smaller tilapia; sort by size or adjust the ratio or stocking timing.";
    warningElement.classList.remove("hidden");
  } else {
    warningElement.textContent = "";
    warningElement.classList.add("hidden");
  }
}

function collectStockingInputs(container) {
  const entries = [];
  for (const group of container.querySelectorAll(".stocking-species-option")) {
    if (!group.querySelector(".stocking-species-checkbox").checked) continue;
    const quantity = Number(group.querySelector(".stocking-quantity").value);
    const averageWeight = Number(group.querySelector(".stocking-average-weight").value);
    const dateValue = group.querySelector(".stocking-stocking-date").value;
    if (!Number.isInteger(quantity) || quantity <= 0 || !Number.isFinite(averageWeight) || averageWeight <= 0) {
      return { entries: [], error: "Enter a positive whole-fish quantity and initial average weight for each selected species." };
    }
    entries.push({
      species_id: group.dataset.speciesId,
      quantity,
      average_weight_g: averageWeight,
      stocking_date: dateValue
        ? new Date(`${dateValue}T00:00:00Z`).toISOString()
        : new Date().toISOString()
    });
  }
  if (!entries.length) {
    return { entries, error: "Select at least one species to stock in this pond." };
  }
  return { entries, error: "" };
}

function growthStageLabel(value) {
  return GROWTH_STAGE_OPTIONS.find(stage => stage.value === value)?.label
    || GROWTH_STAGE_OPTIONS.find(stage => stage.value === "fingerlings").label;
}

function populateGrowthStageSelect(select, selectedValue = "fingerlings") {
  select.replaceChildren(...GROWTH_STAGE_OPTIONS.map(stage => {
    const option = document.createElement("option");
    option.value = stage.value;
    option.textContent = `${stage.label} (${stage.size})`;
    return option;
  }));
  select.value = selectedValue || "fingerlings";
}

async function parseSpeciesResponse(response, fallbackMessage) {
  const responseText = await response.text();
  let data;
  try {
    data = JSON.parse(responseText);
  } catch {
    const detail = responseText.trim().slice(0, 300);
    throw new Error(
      detail || `${fallbackMessage} (HTTP ${response.status}; response was not JSON).`
    );
  }
  if (!response.ok) {
    throw new Error(
      data.detail || data.message || `${fallbackMessage} (HTTP ${response.status}).`
    );
  }
  return data;
}

function showReferenceLoadError(error, tbodyId = "reference-table-body", columnCount = 6) {
  const tbody = document.getElementById(tbodyId);
  const row = document.createElement("tr");
  const cell = document.createElement("td");
  cell.colSpan = columnCount;
  cell.className = "py-3 px-4 text-red-700";
  cell.textContent = `Unable to load fish reference ranges: ${
    error.message || "Unknown error"
  }`;
  row.appendChild(cell);
  tbody.replaceChildren(row);
}

async function fetchSpecies() {
  try {
    const response = await fetch(`${API_BASE}/api/species`, {
      headers: { Authorization: `Bearer ${authToken}` }
    });
    fishSpecies = await parseSpeciesResponse(response, "Unable to load fish species");
    renderStockingInputs(
      document.getElementById("new-pond-stocking-inputs"),
      [],
      "new-pond",
      document.getElementById("new-pond-stocking-warning")
    );
    populateGrowthStageSelect(document.getElementById("new-pond-growth-stage"));
  } catch (error) {
    showReferenceLoadError(error);
    throw error;
  }
}

async function fetchSpeciesLimits(speciesId, growthStage) {
  const cacheKey = `${speciesId}:${growthStage}`;
  if (!speciesLimitsCache[cacheKey]) {
    const query = new URLSearchParams({ growth_stage: growthStage });
    const response = await fetch(
      `${API_BASE}/api/species/${encodeURIComponent(speciesId)}/limits?${query}`,
      { headers: { Authorization: `Bearer ${authToken}` } }
    );
    speciesLimitsCache[cacheKey] = await parseSpeciesResponse(
      response,
      `Unable to load ${speciesId} reference limits`
    );
  }
  return speciesLimitsCache[cacheKey];
}

function formatSpeciesRange(minimum, maximum, unit) {
  if (minimum === null && maximum === null) return "No fixed limits";
  if (minimum === null) return `≤ ${maximum}${unit ? ` ${unit}` : ""}`;
  if (maximum === null) return `≥ ${minimum}${unit ? ` ${unit}` : ""}`;
  return `${minimum}–${maximum}${unit ? ` ${unit}` : ""}`;
}

async function fetchReferences() {
  const tbody = document.getElementById("reference-table-body");
  const stageSelect = document.getElementById("reference-growth-stage-select");
  if (stageSelect.options.length === 0) {
    const selectedPond = userPonds.find(
      pond => String(pond.id) === document.getElementById("monitor-pond-select").value
    );
    populateGrowthStageSelect(stageSelect, selectedPond?.growth_stage || "fingerlings");
  }
  const growthStage = stageSelect.value || "fingerlings";
  let catalogs;
  try {
    catalogs = await Promise.all(
      fishSpecies.map(species => fetchSpeciesLimits(species.id, growthStage))
    );
  } catch (error) {
    showReferenceLoadError(error);
    throw error;
  }
  if (catalogs.length === 0) {
    showReferenceLoadError(new Error("The species API returned no species."));
    return;
  }
  document.getElementById("reference-stage-description").textContent =
    `${catalogs[0].growth_stage_label} (${catalogs[0].growth_stage_size}) profile. ${catalogs[0].stage_profile_note}`;
  const rows = [];
  catalogs.forEach(catalog => {
    catalog.limits
      .filter(limit => limit.parameter.id !== "conductivity_us_cm")
      .forEach(limit => {
        const row = document.createElement("tr");
        row.className = "border-b border-slate-800 text-slate-300";
        const cells = [
          `${catalog.species.display_name} (${catalog.species.scientific_name})`,
          limit.parameter.label,
          limit.parameter.unit || "—",
          formatSpeciesRange(limit.safe_min, limit.safe_max, limit.parameter.unit),
          formatSpeciesRange(limit.warn_min, limit.warn_max, limit.parameter.unit)
        ];
        cells.forEach(value => {
          const cell = document.createElement("td");
          cell.className = "py-3 px-4";
          cell.textContent = value;
          row.appendChild(cell);
        });
        const sourceCell = document.createElement("td");
        sourceCell.className = "py-3 px-4";
        if (limit.sources.length === 0) {
          sourceCell.textContent = "No source";
        } else {
          limit.sources.forEach((source, index) => {
            if (index > 0) sourceCell.appendChild(document.createTextNode(", "));
            const link = document.createElement("a");
            link.href = source.url;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.className = "text-cyan-700 underline";
            link.textContent = source.title;
            sourceCell.appendChild(link);
          });
        }
        row.appendChild(sourceCell);
        rows.push(row);
      });
  });
  tbody.replaceChildren(...rows);
  renderFarmSetup();
}

function setNotificationsScope(scope) {
  notificationsScope = scope === "all" ? "all" : "pond";
  renderNotifications();
}

function isNotificationForPond(item, pondId) {
  if (!pondId) return false;
  if (item.pond_id !== null && item.pond_id !== undefined) {
    return String(item.pond_id) === String(pondId);
  }
  if (item.device_id_attempted) {
    return allDevices.some(
      device => String(device.pond_id) === String(pondId) && device.device_id === item.device_id_attempted
    );
  }
  return false;
}

function renderNotifications() {
  const activePond = getActivePond();
  const pondNotifications = activePond
    ? allNotifications.filter(item => isNotificationForPond(item, activePond.id))
    : allNotifications;
  const scopedNotifications = (notificationsScope === "pond" && activePond)
    ? pondNotifications
    : allNotifications;

  updateScopeButtons("notifications-scope-pond", "notifications-scope-all", notificationsScope);

  const scopeNote = document.getElementById("notifications-scope-note");
  if (scopeNote) {
    scopeNote.textContent = notificationsScope === "pond" && activePond
      ? `Showing alerts for ${activePond.pond_id_code} — ${activePond.name}.`
      : "Automatic alerts across all ponds and system events.";
  }

  const scopedUnreadCount = scopedNotifications.filter(item => !item.is_read).length;
  const activePondUnreadCount = pondNotifications.filter(item => !item.is_read).length;
  document.getElementById("notif-count").textContent = scopedUnreadCount;
  document.getElementById("overview-unread-alert-count").textContent = activePondUnreadCount;

  const recentActivity = pondNotifications[0];
  const activityTitle = document.getElementById("overview-recent-activity");
  const activityTime = document.getElementById("overview-recent-activity-time");
  if (recentActivity) {
    const pond = userPonds.find(item => item.id === recentActivity.pond_id);
    const pondLabel = recentActivity.pond_id === null ? "System" : (pond ? pond.pond_id_code : "Pond");
    activityTitle.textContent = `${recentActivity.severity}: ${pondLabel} · ${recentActivity.affected_parameter}`;
    const timestamp = Date.parse(recentActivity.created_at || "");
    activityTime.textContent = Number.isFinite(timestamp)
      ? new Date(timestamp).toLocaleString()
      : "Timestamp unavailable";
  } else {
    activityTitle.textContent = activePond
      ? `No notifications for ${activePond.pond_id_code}`
      : "No notifications yet";
    activityTime.textContent = "Activity appears here when recorded.";
  }

  const list = document.getElementById("notifications-list");
  list.replaceChildren(...scopedNotifications.map(item => {
    const card = document.createElement("article");
    card.className = "notification-card p-4 rounded-lg border border-slate-800 bg-slate-900";
    card.dataset.severity = item.severity;
    const title = document.createElement("h3");
    title.className = "notification-card-title font-semibold text-white";
    const itemPond = item.pond_id !== null && item.pond_id !== undefined
      ? userPonds.find(p => String(p.id) === String(item.pond_id))
      : null;
    const pondPrefix = itemPond ? `[${itemPond.pond_id_code}] ` : "";
    title.textContent = `${pondPrefix}${item.severity}: ${item.affected_parameter}`;
    const details = document.createElement("div");
    details.className = "mt-2 space-y-1 text-sm text-slate-300";
    [
      ["Measured value", hasReadingValue(item.actual_reading) ? item.actual_reading : "No reading"],
      ["Range used", item.recommended_range || "Range unavailable"],
      ["Reason", item.possible_problem || "Reason unavailable"],
      ["Suggested action", item.proposed_solution || "Action unavailable"],
      ["Source", formatReadingSource(item.reading_source)],
      ["Reading time", formatReadingTimestamp(item.reading_timestamp)]
    ].forEach(([label, text]) => {
      const line = document.createElement("p");
      const labelElement = document.createElement("strong");
      labelElement.className = "text-slate-100";
      labelElement.textContent = `${label}: `;
      line.append(labelElement, document.createTextNode(text));
      details.appendChild(line);
    });

    if (item.reference_text || (item.sources && item.sources.length > 0)) {
      const sources = document.createElement("div");
      sources.className = "mt-2 border-t border-slate-800 pt-2 text-xs text-slate-400";
      if (item.reference_text) {
        const reference = document.createElement("p");
        reference.textContent = item.reference_text;
        sources.appendChild(reference);
      }
      (item.sources || []).forEach(source => {
        const sourceLine = document.createElement("p");
        sourceLine.className = "mt-1";
        const link = document.createElement("a");
        link.href = source.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.className = "text-cyan-300 underline";
        link.textContent = source.title;
        sourceLine.append(link, document.createTextNode(` — ${source.note}`));
        sources.appendChild(sourceLine);
      });
      details.appendChild(sources);
    }

    card.append(title, details);
    return card;
  }));
  if (scopedNotifications.length === 0) {
    const emptyMessage = document.createElement("p");
    emptyMessage.className = "text-slate-400";
    emptyMessage.textContent = notificationsScope === "pond" && activePond
      ? `No notifications for ${activePond.pond_id_code}.`
      : "No notifications.";
    list.appendChild(emptyMessage);
  }
}

async function fetchNotifications() {
  const res = await fetch(`${API_BASE}/api/monitoring/notifications`, {
    headers: { Authorization: `Bearer ${authToken}` }
  });
  const data = await readJsonResponse(res);
  if (!res.ok) throw new Error(data.detail || "Unable to load notifications.");
  allNotifications = data.filter(
    item => item.alert_status || !isConductivityParameter(item.affected_parameter)
  );
  renderNotifications();
}

function setSecurityEventsScope(scope) {
  securityEventsScope = scope === "all" ? "all" : "pond";
  renderSecurityEvents();
}

function renderSecurityEvents() {
  const list = document.getElementById("security-events-list");
  if (!list) return;

  const activePond = getActivePond();
  updateScopeButtons("security-scope-pond", "security-scope-all", securityEventsScope);

  const pondDeviceIds = activePond
    ? new Set(
      allDevices
        .filter(device => String(device.pond_id) === String(activePond.id))
        .map(device => device.device_id)
    )
    : new Set();

  const scopedEvents = (securityEventsScope === "pond" && activePond)
    ? allSecurityEvents.filter(event => event.device_id_attempted && pondDeviceIds.has(event.device_id_attempted))
    : allSecurityEvents;

  const scopeNote = document.getElementById("security-events-scope-note");
  if (scopeNote) {
    scopeNote.textContent = securityEventsScope === "pond" && activePond
      ? `Showing security events for devices paired to ${activePond.pond_id_code} — ${activePond.name}.`
      : "Recent unknown device IDs, invalid device keys, and temporary ingest blocks.";
  }

  const cards = scopedEvents.map(event => {
    const card = document.createElement("article");
    card.className = "notification-card p-4 rounded-lg border border-slate-800 bg-slate-900";
    card.dataset.severity = event.event_type === "ip_blocked" ? "HIGH" : "ALERT";
    const title = document.createElement("h3");
    title.className = "notification-card-title font-semibold text-white";
    title.textContent = event.event_type.replace(/_/g, " ");
    const details = document.createElement("div");
    details.className = "mt-2 space-y-1 text-sm text-slate-300";
    [
      ["Time", event.time ? new Date(event.time).toLocaleString() : "Unavailable"],
      ["Device ID attempted", event.device_id_attempted || "Unknown"],
      ["Source IP", event.source_ip || "Unknown"],
      ["Details", event.details || "No details"]
    ].forEach(([label, value]) => {
      const line = document.createElement("p");
      const labelElement = document.createElement("strong");
      labelElement.className = "text-slate-100";
      labelElement.textContent = `${label}: `;
      line.append(labelElement, document.createTextNode(value));
      details.appendChild(line);
    });
    card.append(title, details);
    return card;
  });
  if (cards.length === 0) {
    const emptyMessage = document.createElement("p");
    emptyMessage.className = "text-slate-400";
    emptyMessage.textContent = securityEventsScope === "pond" && activePond
      ? `No device security events for ${activePond.pond_id_code}.`
      : "No device security events.";
    cards.push(emptyMessage);
  }
  list.replaceChildren(...cards);
}

async function fetchSecurityEvents() {
  const res = await fetch(`${API_BASE}/api/monitoring/security-events`, {
    headers: { Authorization: `Bearer ${authToken}` }
  });
  const data = await readJsonResponse(res);
  if (!res.ok) throw new Error(data.detail || "Unable to load device security events.");

  allSecurityEvents = data;
  renderSecurityEvents();
}

function createStatusBadgeElement(status) {
  const span = document.createElement("span");
  if (status === "SAFE") {
    span.className = "rsr-badge rsr-state--safe px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30";
    span.textContent = "✓ SAFE";
  } else if (status === "ALERT") {
    span.className = "rsr-badge rsr-state--warning px-2.5 py-1 rounded-full text-xs font-bold bg-amber-500/15 text-amber-400 border border-amber-500/30";
    span.textContent = "⚠ ALERT";
  } else if (status === "ENDANGERED") {
    span.className = "rsr-badge rsr-state--danger px-2.5 py-1 rounded-full text-xs font-bold bg-red-500/15 text-red-400 border border-red-500/30";
    span.textContent = "! ENDANGERED";
  } else if (status === "Unavailable") {
    span.className = "rsr-badge rsr-state--warning px-2.5 py-1 rounded-full text-xs font-bold bg-amber-500/15 text-amber-400 border border-amber-500/30";
    span.textContent = "⚠ SENSOR OFFLINE";
  } else {
    span.className = "rsr-badge rsr-state--unavailable px-2.5 py-1 rounded-full text-xs font-bold bg-slate-800 text-slate-400 border border-slate-700";
    span.textContent = "— DATA UNAVAILABLE";
  }
  return span;
}

function renderStatusBadge(status) {
  return createStatusBadgeElement(status).outerHTML;
}

function formatReadingSource(source, fallback) {
  const value = source || fallback;
  return {
    manual: "Manual test kit",
    calculated: "Calculated NH3",
    sensor: "Sensor"
  }[value] || value || "Source unavailable";
}

function formatReadingTimestamp(timestamp) {
  if (!timestamp) return "Reading time unavailable";
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return "Reading time unavailable";
  return `${new Intl.DateTimeFormat("en-NG", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Africa/Lagos"
  }).format(date)} (Africa/Lagos)`;
}

function hasReadingValue(value) {
  return value !== null
    && value !== undefined
    && value !== ""
    && !(typeof value === "string" && value.trim().toLowerCase() === "null");
}

function formatParameterValue(param) {
  if (!hasReadingValue(param.value)) {
    return "No reading";
  }
  return `${param.value}${param.unit ? ` ${param.unit}` : ""}`;
}

function parseParameterRange(range) {
  if (typeof range !== "string") return null;
  const interval = range.match(/(-?\d+(?:\.\d+)?)\s*[–—-]\s*(-?\d+(?:\.\d+)?)/);
  if (interval) {
    return { min: Number(interval[1]), max: Number(interval[2]) };
  }
  const lower = range.match(/[≥>]\s*(-?\d+(?:\.\d+)?)/);
  const upper = range.match(/[≤<]\s*(-?\d+(?:\.\d+)?)/);
  if (!lower && !upper) return null;
  return {
    min: lower ? Number(lower[1]) : null,
    max: upper ? Number(upper[1]) : null
  };
}

function renderParameterRuler(parameter) {
  const safe = parseParameterRange(parameter?.safe_range);
  const warning = parseParameterRange(parameter?.warning_range);
  const hasWarningDomain = warning && warning.min !== null && warning.max !== null;
  const hasSafeDomain = safe && safe.min !== null && safe.max !== null;
  const domain = hasWarningDomain ? warning : hasSafeDomain ? safe : null;
  if (!domain || !Number.isFinite(domain.min) || !Number.isFinite(domain.max) || domain.max <= domain.min) {
    return null;
  }

  const ruler = document.createElement("div");
  const hasValue = hasReadingValue(parameter?.value);
  const isCurrent = hasValue && !parameter.stale && Number.isFinite(Number(parameter.value));
  ruler.className = `rsr-ruler${isCurrent ? "" : " rsr-ruler--empty"}`;
  ruler.setAttribute("role", "img");
  ruler.setAttribute(
    "aria-label",
    isCurrent
      ? `Current ${parameter.label || parameter.parameter_name} reading: ${parameter.value}${parameter.unit ? ` ${parameter.unit}` : ""}. Safe range: ${parameter.safe_range || "not specified"}. Warning range: ${parameter.warning_range || "not specified"}.`
      : `No current ${parameter.label || parameter.parameter_name} reading to place on the range scale.`
  );

  if (hasWarningDomain) {
    const warningBand = document.createElement("span");
    warningBand.className = "rsr-ruler__band rsr-ruler__band--warn";
    warningBand.style.left = "0%";
    warningBand.style.width = "100%";
    ruler.appendChild(warningBand);
  }

  if (safe) {
    const safeMin = safe.min === null ? domain.min : safe.min;
    const safeMax = safe.max === null ? domain.max : safe.max;
    const left = Math.max(0, Math.min(100, ((safeMin - domain.min) / (domain.max - domain.min)) * 100));
    const right = Math.max(0, Math.min(100, ((safeMax - domain.min) / (domain.max - domain.min)) * 100));
    if (right > left) {
      const safeBand = document.createElement("span");
      safeBand.className = "rsr-ruler__band rsr-ruler__band--safe";
      safeBand.style.left = `${left}%`;
      safeBand.style.width = `${right - left}%`;
      ruler.appendChild(safeBand);
    }
  }

  if (isCurrent) {
    const position = Math.max(0, Math.min(
      100,
      ((Number(parameter.value) - domain.min) / (domain.max - domain.min)) * 100
    ));
    const marker = document.createElement("span");
    marker.className = "rsr-ruler__marker";
    marker.style.left = `${position}%`;
    ruler.appendChild(marker);
  }

  const scale = document.createElement("div");
  scale.className = "rsr-scale";
  scale.setAttribute("aria-hidden", "true");
  const minimum = document.createElement("span");
  minimum.textContent = `${domain.min} ${parameter.unit || ""}`.trim();
  const maximum = document.createElement("span");
  maximum.textContent = `${domain.max} ${parameter.unit || ""}`.trim();
  scale.append(minimum, maximum);

  const wrapper = document.createElement("div");
  wrapper.className = "rsr-scale-wrap";
  wrapper.append(ruler, scale);
  return wrapper;
}

function renderParameterCard(param, parameters = []) {
  const card = document.createElement("article");
  card.className = "bg-slate-900 border border-slate-800 rounded-xl p-5 rsr-tile";

  const heading = document.createElement("div");
  heading.className = "flex items-center justify-between gap-2";
  const name = document.createElement("span");
  name.className = "text-sm font-semibold text-slate-300";
  name.textContent = param.label || param.parameter_name;
  const sourceBadge = document.createElement("span");
  const sourceStyles = {
    manual: "text-[10px] uppercase px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/30",
    calculated: "text-[10px] uppercase px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30",
    sensor: "text-[10px] uppercase px-2 py-0.5 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/30"
  };
  sourceBadge.className = sourceStyles[param.input_method] || sourceStyles.sensor;
  sourceBadge.textContent = {
    manual: "Manual Kit",
    calculated: "Calculated NH3",
    sensor: "Sensor"
  }[param.input_method] || "Sensor";
  heading.append(name, sourceBadge);

  const value = document.createElement("p");
  value.className = "text-2xl font-bold text-white mt-3";
  value.textContent = formatParameterValue(param);

  const statusStyles = {
    Safe: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
    Warning: "border-amber-500/30 bg-amber-500/10 text-amber-200",
    Danger: "border-red-500/30 bg-red-500/10 text-red-200",
    Incomplete: "border-slate-600 bg-slate-800 text-slate-300",
    Unavailable: "border-slate-600 bg-slate-800 text-slate-300",
    "Not assessed": "border-slate-700 bg-slate-800 text-slate-400"
  };
  const status = document.createElement("span");
  const statusShape = param.stale
    ? "warning"
    : {
      Safe: "safe",
      Warning: "warning",
      Danger: "danger",
      Incomplete: "incomplete"
    }[param.status] || "unavailable";
  card.classList.add(`rsr-state--${statusShape}`);
  status.className = `rsr-badge rsr-state--${statusShape} inline-flex mt-3 rounded-full border px-2.5 py-1 text-xs font-bold ${
    param.stale
      ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
      : statusStyles[param.status] || statusStyles["Not assessed"]
  }`;
  if (param.stale && hasReadingValue(param.value) && param.input_method === "sensor") {
    status.textContent = "⚠ Sensor offline";
  } else if (param.stale && hasReadingValue(param.value)) {
    status.textContent = "⚠ Old sample — retest";
  } else if (param.stale && param.input_method === "sensor") {
    status.textContent = "⚠ No current sensor reading";
  } else if (param.stale) {
    status.textContent = "— No current reading";
  } else {
    status.textContent = {
      Safe: "✓ OK",
      Warning: "⚠ WARNING",
      Danger: "! OUTSIDE RANGE",
      Incomplete: "— NO CURRENT READING"
    }[param.status] || param.status || "Not assessed";
  }

  card.append(heading, value);
  const sourceLine = document.createElement("p");
  sourceLine.className = "mt-2 text-xs text-slate-400";
  const source = Array.isArray(param.sources)
    ? param.sources.find(item => item.url)
    : null;
  if (source) {
    const link = document.createElement("a");
    link.href = source.url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.className = "text-cyan-300 underline";
    link.textContent = `Source: ${source.title}`;
    sourceLine.appendChild(link);
  } else {
    sourceLine.textContent = "Source: No source listed.";
  }
  card.appendChild(sourceLine);
  if (param.status) {
    card.appendChild(status);
  }
  if (param.status === null) {
    const trend = document.createElement("p");
    trend.className = "mt-2 text-xs text-slate-400";
    trend.textContent = `Trend: ${param.trend || "Not enough data"}`;
    card.appendChild(trend);
  }
  if (param.parameter_id === "ammonia_nh3_mg_l") {
    const totalAmmonia = parameters.find(
      item => item.parameter_id === "ammonia_total_mg_l"
    );
    const totalValue = document.createElement("p");
    totalValue.className = "mt-2 text-xs text-slate-300";
    totalValue.textContent = `Total ammonia: ${
      totalAmmonia ? formatParameterValue(totalAmmonia) : "No reading"
    }`;
    const explanation = document.createElement("p");
    explanation.className = "mt-1 text-xs text-slate-400";
    explanation.textContent = "The toxic NH3 fraction depends on pH and temperature.";
    card.append(totalValue, explanation);
  }
  if (param.status && param.status !== "Safe") {
    const details = document.createElement("div");
    details.className = "mt-3 space-y-2 border-t border-slate-800 pt-3 text-xs text-slate-300";
    const addDetail = (label, text) => {
      if (!text) return;
      const line = document.createElement("p");
      const labelElement = document.createElement("strong");
      labelElement.className = "text-slate-100";
      labelElement.textContent = `${label}: `;
      line.append(labelElement, document.createTextNode(text));
      details.appendChild(line);
    };

    addDetail("Measured value", formatParameterValue(param));
    addDetail("Range used", param.range_used);
    addDetail(
      "Reason",
      param.status === "Warning"
        ? param.reason_warning
        : param.status === "Danger"
          ? param.reason_danger
          : param.reason
    );
    addDetail("Suggested action", param.suggested_action || "Record a current reading.");
    addDetail("Reading source", formatReadingSource(param.reading_source, param.input_method));
    addDetail("Reading time", formatReadingTimestamp(param.timestamp));

    card.appendChild(details);
  }
  const ruler = renderParameterRuler(param);
  if (ruler) card.appendChild(ruler);
  return card;
}

async function inspectPond(pondId) {
  showSection("monitoring");
  await handlePondSelectorChange(pondId);
}

function resetPondExplanation(pondId) {
  const card = document.getElementById("pond-explanation-card");
  card.dataset.pondId = String(pondId);
  document.getElementById("pond-explanation-status").textContent =
    "Select Explain readings to review this pond.";
  document.getElementById("pond-explanation-error").classList.add("hidden");
  document.getElementById("pond-explanation-results").classList.add("hidden");
  document.getElementById("pond-explanation-summary").textContent = "";
  document.getElementById("pond-explanation-issues").replaceChildren();
  document.getElementById("pond-explanation-suggestions").replaceChildren();
}

function renderPondExplanationList(elementId, values, emptyMessage) {
  const list = document.getElementById(elementId);
  const items = values.length > 0 ? values : [emptyMessage];
  list.replaceChildren(...items.map(value => {
    const item = document.createElement("li");
    item.textContent = value;
    return item;
  }));
}

async function explainSelectedPond() {
  const pondId = document.getElementById("monitor-pond-select").value;
  if (!pondId) return;

  const card = document.getElementById("pond-explanation-card");
  if (card.dataset.pondId !== String(pondId)) resetPondExplanation(pondId);
  const button = document.getElementById("explain-pond-button");
  const status = document.getElementById("pond-explanation-status");
  const error = document.getElementById("pond-explanation-error");
  button.disabled = true;
  button.textContent = "Explaining...";
  error.classList.add("hidden");
  status.textContent = "Checking the latest readings and species limits...";

  try {
    const response = await fetch(
      `${API_BASE}/api/ponds/${encodeURIComponent(pondId)}/explain`,
      { headers: { Authorization: `Bearer ${authToken}` } }
    );
    const data = await readJsonResponse(response);
    if (!response.ok) throw new Error(data.detail || "Unable to explain this pond.");
    if (card.dataset.pondId !== String(pondId)) return;

    document.getElementById("pond-explanation-summary").textContent = data.summary;
    renderPondExplanationList(
      "pond-explanation-issues",
      data.issues,
      "No issues were found in the available readings."
    );
    renderPondExplanationList(
      "pond-explanation-suggestions",
      data.suggestions,
      "Continue regular monitoring."
    );
    document.getElementById("pond-explanation-results").classList.remove("hidden");
    status.textContent = "Rule-based explanation based on the latest available data.";
  } catch (requestError) {
    error.textContent = requestError.message || "Unable to explain this pond.";
    error.classList.remove("hidden");
    status.textContent = "";
  } finally {
    button.disabled = false;
    button.textContent = "Explain readings";
  }
}

async function loadPondDetails(loadChart = true) {
  const pondId = selectedPondId || document.getElementById("monitor-pond-select").value;
  if (!pondId) return;
  const requestSeq = ++pondDetailsRequestSequence;
  const explanationCard = document.getElementById("pond-explanation-card");
  if (explanationCard.dataset.pondId !== String(pondId)) {
    resetPondExplanation(pondId);
  }

  renderOverviewMetricsLoading();
  let data;
  try {
    const res = await fetch(`${API_BASE}/api/monitoring/pond/${pondId}/latest`, {
      headers: { Authorization: `Bearer ${authToken}` }
    });
    data = await readJsonResponse(res);
    if (!res.ok) throw new Error(data.detail || "Unable to load pond details.");
  } catch (error) {
    if (requestSeq === pondDetailsRequestSequence) {
      renderOverviewMetricsError();
    }
    throw error;
  }
  if (requestSeq !== pondDetailsRequestSequence) return;

  syncPondSelectors(String(data.pond_id));
  renderOverviewPond(data);

  document.getElementById("pond-species-name").textContent =
    data.species?.display_name || "Choose a species";
  document.getElementById("pond-scientific-name").textContent =
    data.species
      ? `(${data.species.scientific_name}) · ${growthStageLabel(data.growth_stage)}`
      : "";

  // Assessment Banner
  const pill = document.getElementById("assessment-status-pill");
  const nextBadge = createStatusBadgeElement(data.health_status);
  nextBadge.id = "assessment-status-pill";
  pill.replaceWith(nextBadge);

  const problemEl = document.getElementById("assessment-problem");
  const effectEl = document.getElementById("assessment-effect");
  const solBox = document.getElementById("assessment-solution-box");
  const solEl = document.getElementById("assessment-solution");

  if (data.assessment) {
    problemEl.textContent = data.assessment.problem_description || "Monitoring active.";
    effectEl.textContent = data.assessment.possible_effect || "";
    if (data.assessment.suggested_solution) {
      solBox.classList.remove("hidden");
      solEl.textContent = data.assessment.suggested_solution;
    } else {
      solBox.classList.add("hidden");
    }
  } else {
    problemEl.textContent = "No sensor or test-kit readings recorded for this pond yet.";
    effectEl.textContent = "";
    solBox.classList.add("hidden");
  }

  // Render Parameter Cards
  const grid = document.getElementById("parameter-cards-grid");
  grid.replaceChildren(...data.parameters
    .filter(parameter => parameter.parameter_id !== "conductivity_us_cm")
    .map(parameter => renderParameterCard(parameter, data.parameters)));

  if (loadChart) await loadParameterChart();
}

function updateChartMode() {
  const isComparison = document.getElementById("chart-mode-select").value === "comparison";
  document.getElementById("chart-time-controls").classList.toggle("hidden", isComparison);
  document.getElementById("chart-comparison-controls").classList.toggle("hidden", !isComparison);
  loadParameterChart();
}

async function fetchParameterHistory(pondId, parameterName, timeframe) {
  const minutesByTimeframe = { "15m": 15, "30m": 30, "1h": 60, "6h": 360 };
  const query = new URLSearchParams({ parameter_name: parameterName });
  if (minutesByTimeframe[timeframe]) {
    query.set("minutes", String(minutesByTimeframe[timeframe]));
  } else {
    query.set("timeframe", timeframe);
  }
  const res = await fetch(
    `${API_BASE}/api/monitoring/pond/${pondId}/history?${query}`,
    { headers: { Authorization: `Bearer ${authToken}` } }
  );
  if (!res.ok) throw new Error(`Unable to load ${parameterName} readings.`);
  return res.json();
}

function downsampleReadings(readings, maxPoints = 500) {
  if (readings.length <= maxPoints) return readings;

  const bucketSize = Math.ceil(readings.length / maxPoints);
  const sampled = [];
  for (let start = 0; start < readings.length; start += bucketSize) {
    const bucket = readings.slice(start, start + bucketSize);
    let valueTotal = 0;
    let timestampTotal = 0;
    for (const reading of bucket) {
      valueTotal += reading.value;
      timestampTotal += new Date(reading.timestamp).getTime();
    }
    sampled.push({
      ...bucket[0],
      value: valueTotal / bucket.length,
      timestamp: new Date(timestampTotal / bucket.length).toISOString()
    });
  }
  return sampled;
}

function pairParameterReadings(xReadings, yReadings, maxDifferenceMs = 5 * 60 * 1000) {
  const points = [];
  let yIndex = 0;

  for (const xReading of xReadings) {
    const xTime = new Date(xReading.timestamp).getTime();
    while (
      yIndex < yReadings.length &&
      new Date(yReadings[yIndex].timestamp).getTime() < xTime - maxDifferenceMs
    ) {
      yIndex += 1;
    }

    if (yIndex >= yReadings.length) break;

    const nextYIndex = yIndex + 1;
    const currentDifference = Math.abs(new Date(yReadings[yIndex].timestamp).getTime() - xTime);
    const nextDifference = nextYIndex < yReadings.length
      ? Math.abs(new Date(yReadings[nextYIndex].timestamp).getTime() - xTime)
      : Infinity;
    const matchedYIndex = nextDifference < currentDifference ? nextYIndex : yIndex;
    const yReading = yReadings[matchedYIndex];
    const difference = Math.abs(new Date(yReading.timestamp).getTime() - xTime);

    if (difference <= maxDifferenceMs) {
      points.push({ x: xReading.value, y: yReading.value });
      yIndex = matchedYIndex + 1;
    }
  }

  return points;
}

async function loadParameterChart() {
  if (chartRefreshTimer !== null) {
    clearTimeout(chartRefreshTimer);
    chartRefreshTimer = null;
  }
  const pondId = selectedPondId || document.getElementById("monitor-pond-select").value;
  const emptyMessage = document.getElementById("chart-empty-message");
  if (!pondId) {
    if (wqChartInstance) {
      wqChartInstance.destroy();
      wqChartInstance = null;
    }
    emptyMessage.textContent = "Select a pond to view its recorded readings.";
    emptyMessage.classList.remove("hidden");
    return;
  }

  emptyMessage.classList.add("hidden");
  emptyMessage.textContent = "";
  const ctx = document.getElementById("wqChart").getContext("2d");
  const chartTheme = getComputedStyle(document.getElementById("dashboard-screen"));
  const chartColors = {
    safe: chartTheme.getPropertyValue("--rsr-safe").trim() || "#C8FF2E",
    safeFill: chartTheme.getPropertyValue("--rsr-safe-fill").trim() || "rgba(200, 255, 46, 0.12)",
    ink: chartTheme.getPropertyValue("--rsr-ink").trim() || "#FFF8E7",
    muted: chartTheme.getPropertyValue("--rsr-muted").trim() || "#B9B2F0",
    grid: chartTheme.getPropertyValue("--rsr-grid").trim() || "rgba(255, 248, 231, 0.12)"
  };
  if (wqChartInstance) wqChartInstance.destroy();
  const isComparison = document.getElementById("chart-mode-select").value === "comparison";
  const timeframe = isComparison
    ? document.getElementById("chart-comparison-timeframe-select").value
    : document.getElementById("chart-timeframe-select").value;

  try {
    let chartType = "line";
    let chartData;
    let scales;

    if (isComparison) {
      const xParam = document.getElementById("chart-x-param-select").value;
      const yParam = document.getElementById("chart-y-param-select").value;
      const [xReadings, yReadings] = await Promise.all([
        fetchParameterHistory(pondId, xParam, timeframe),
        fetchParameterHistory(pondId, yParam, timeframe)
      ]);
      const points = pairParameterReadings(
        downsampleReadings(xReadings),
        downsampleReadings(yReadings)
      );
      const xUnit = xReadings.length > 0 ? ` (${xReadings[0].unit})` : "";
      const yUnit = yReadings.length > 0 ? ` (${yReadings[0].unit})` : "";
      chartType = "scatter";
      chartData = {
        datasets: [{
          label: `${xParam} vs ${yParam}`,
          data: points,
          backgroundColor: chartColors.safe,
          pointRadius: 4,
          pointHoverRadius: 6
        }]
      };
      scales = {
        x: {
          type: "linear",
          title: { display: true, text: `${xParam}${xUnit}`, color: chartColors.muted },
          ticks: { color: chartColors.muted },
          grid: { color: chartColors.grid }
        },
        y: {
          type: "linear",
          title: { display: true, text: `${yParam}${yUnit}`, color: chartColors.muted },
          ticks: { color: chartColors.muted },
          grid: { color: chartColors.grid }
        }
      };

      if (points.length === 0) {
        emptyMessage.textContent = "No matching readings found within five minutes of each other for this time range.";
        emptyMessage.classList.remove("hidden");
      }
    } else {
      const paramName = document.getElementById("chart-param-select").value;
      const readings = await fetchParameterHistory(pondId, paramName, timeframe);
      const chartReadings = downsampleReadings(readings);
      const timeLabelOptions = ["15m", "30m", "1h"].includes(timeframe)
        ? { hour: "2-digit", minute: "2-digit", second: "2-digit" }
        : { hour: "2-digit", minute: "2-digit" };
      chartData = {
        labels: chartReadings.map(reading => new Date(reading.timestamp).toLocaleTimeString([], timeLabelOptions)),
        datasets: [{
          label: paramName,
          data: chartReadings.map(reading => reading.value),
          borderColor: chartColors.safe,
          backgroundColor: chartColors.safeFill,
          borderWidth: 2,
          tension: 0.3,
          fill: true
        }]
      };
      scales = {
        x: { ticks: { color: chartColors.muted }, grid: { color: chartColors.grid } },
        y: { ticks: { color: chartColors.muted }, grid: { color: chartColors.grid } }
      };

      if (readings.length === 0) {
        emptyMessage.textContent = "No readings found for this parameter and time range.";
        emptyMessage.classList.remove("hidden");
      }
    }

    wqChartInstance = new Chart(ctx, {
      type: chartType,
      data: chartData,
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales,
        plugins: {
          legend: { labels: { color: chartColors.ink } }
        }
      }
    });
  } catch (err) {
    emptyMessage.textContent = `Unable to load chart data: ${err.message}`;
    emptyMessage.classList.remove("hidden");
  } finally {
    if (["15m", "30m", "1h"].includes(timeframe)) {
      chartRefreshTimer = setTimeout(() => {
        chartRefreshTimer = null;
        loadParameterChart();
      }, 20000);
    }
  }
}

// ==================== MANUAL TEST KIT ENTRY ====================
async function submitManualEntry(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const pondId = parseInt(document.getElementById("manual-pond-id").value, 10);
  const ammVal = document.getElementById("manual-ammonia").value;
  const doVal = document.getElementById("manual-do").value;

  const payload = {
    pond_id: pondId,
    ammonia_total: ammVal !== "" ? parseFloat(ammVal) : null,
    dissolved_oxygen: doVal !== "" ? parseFloat(doVal) : null
  };

  const data = await runFormAction(form, signal => requestJson(
    `${API_BASE}/api/monitoring/ingest/manual`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
      body: JSON.stringify(payload)
    },
    signal
  ));
  if (!data) return;
  document.getElementById("manual-ammonia").value = "";
  document.getElementById("manual-do").value = "";
  await refreshAllData();
}

// ==================== ADMIN MANAGEMENT ====================
function showDeviceFeedback(message, isError) {
  const feedback = document.getElementById("device-feedback");
  feedback.textContent = message;
  feedback.className = `text-sm ${isError ? "text-red-400" : "text-emerald-300"}`;
}

function appendPairingCodeToDeviceCard(card, pairingCode) {
  let codeLine = card.querySelector("[data-pairing-code-display]");
  if (!codeLine) {
    codeLine = document.createElement("p");
    codeLine.dataset.pairingCodeDisplay = "true";
    codeLine.className = "mt-2 break-all rounded bg-amber-500/10 p-2 text-xs text-amber-200";
    card.appendChild(codeLine);
  }
  codeLine.textContent = `New pairing code: ${pairingCode}`;
}

async function lookupPairDeviceStatus(signal) {
  const deviceId = document.getElementById("pair-device-id").value.trim().toUpperCase();
  const note = document.getElementById("pair-device-status");
  const sequence = ++deviceStatusLookupSequence;
  if (!deviceId) {
    note.textContent = "";
    note.classList.add("hidden");
    return null;
  }

  try {
    const response = await fetch(
      `${API_BASE}/api/devices/status/${encodeURIComponent(deviceId)}`,
      { headers: { Authorization: `Bearer ${authToken}` }, signal }
    );
    const data = await response.json();
    if (!response.ok) {
      if (response.status === 404) {
        if (sequence === deviceStatusLookupSequence) {
          note.textContent = "Device ID not found.";
          note.className = "mt-1 text-xs text-amber-200";
        }
        cachedPairDeviceStatus = null;
        return null;
      }
      throw new Error(data.detail || "Unable to check device status.");
    }

    if (sequence !== deviceStatusLookupSequence) return null;
    cachedPairDeviceStatus = { deviceId, data };
    note.textContent = data.status === "Offline" || data.status === "Never connected"
      ? "This device has not connected yet. Pair anyway?"
      : `Device status: ${data.status}.`;
    note.className = `mt-1 text-xs ${data.status === "Online" ? "text-emerald-300" : "text-amber-200"}`;
    return data;
  } catch (error) {
    if (sequence === deviceStatusLookupSequence) {
      note.textContent = error.message || "Unable to check device status.";
      note.className = "mt-1 text-xs text-red-300";
    }
    if (signal) throw error;
    return null;
  }
}

async function handlePairDevice(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const deviceId = document.getElementById("pair-device-id").value.trim().toUpperCase();
  const payload = {
    device_id: deviceId,
    pairing_code: document.getElementById("pairing-code").value.trim().toUpperCase(),
    pond_id: Number(document.getElementById("device-pond-id").value)
  };
  const data = await runFormAction(form, async signal => {
    const cached = cachedPairDeviceStatus?.deviceId === deviceId
      ? cachedPairDeviceStatus.data
      : await lookupPairDeviceStatus(signal);
    if (
      cached &&
      (cached.status === "Offline" || cached.status === "Never connected") &&
      !window.confirm("This device has not connected yet. Pair anyway?")
    ) {
      throw new Error("Pairing cancelled.");
    }
    return requestJson(
      `${API_BASE}/api/devices/pair`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${authToken}`
        },
        body: JSON.stringify(payload)
      },
      signal
    );
  });
  if (!data) return;
  form.reset();
  cachedPairDeviceStatus = null;
  await refreshAllData();
}

async function handleUnpairDevice(deviceId) {
  if (!window.confirm(`Remove ${deviceId} from this pond? Its readings will no longer appear on the pond.`)) return;
  try {
    const response = await fetch(`${API_BASE}/api/devices/${encodeURIComponent(deviceId)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${authToken}` }
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Unable to remove device.");
    showDeviceFeedback(data.message, false);
    await refreshAllData();
  } catch (error) {
    showDeviceFeedback(error.message || "Unable to remove device.", true);
  }
}

async function handleCreateDevices(event) {
  event.preventDefault();
  const form = event.currentTarget;
  hideDeviceCredentials();
  const count = Number(document.getElementById("device-create-count").value);
  const data = await runFormAction(form, signal => requestJson(
    `${API_BASE}/api/devices/`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify({ count })
    },
    signal
  ));
  if (!data) return;
  document.getElementById("device-credentials-output").textContent = data.devices.map(device =>
    `Device ID: ${device.device_id}\nDevice key: ${device.device_key}\nPairing code: ${device.pairing_code}`
  ).join("\n\n");
  document.getElementById("device-credentials").classList.remove("hidden");
  devicesScope = "all";
  await refreshAfterSavedAction(form, fetchDevices);
}

function hideDeviceCredentials() {
  visiblePairingCodes.clear();
  document.querySelectorAll("[data-pairing-code-display]").forEach(element => element.remove());
  document.getElementById("device-credentials-output").textContent = "";
  document.getElementById("device-credentials").classList.add("hidden");
}

async function handleIssuePairingCode(deviceId) {
  if (!window.confirm(`Issue a new pairing code for ${deviceId}? Any previous code will stop working.`)) return;
  try {
    const response = await fetch(`${API_BASE}/api/devices/${encodeURIComponent(deviceId)}/pairing-code`, {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}` }
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Unable to issue a pairing code.");
    visiblePairingCodes.set(data.device_id, data.pairing_code);
    document.getElementById("device-credentials-output").textContent =
      `Device ID: ${data.device_id}\nPairing code: ${data.pairing_code}`;
    document.getElementById("device-credentials").classList.remove("hidden");
    const deviceCard = Array.from(document.querySelectorAll("#devices-list article"))
      .find(card => card.dataset.deviceId === data.device_id);
    if (deviceCard) appendPairingCodeToDeviceCard(deviceCard, data.pairing_code);
    showDeviceFeedback(`New pairing code issued for ${data.device_id}.`, false);
  } catch (error) {
    showDeviceFeedback(error.message || "Unable to issue a pairing code.", true);
  }
}

async function fetchAdminSystemsAndStaff() {
  const [sysRes, staffRes] = await Promise.all([
    fetch(`${API_BASE}/api/ponds/systems`, { headers: { Authorization: `Bearer ${authToken}` } }),
    fetch(`${API_BASE}/api/ponds/staff`, { headers: { Authorization: `Bearer ${authToken}` } })
  ]);
  const systems = await sysRes.json();
  const staff = await staffRes.json();
  if (!sysRes.ok) throw new Error(systems.detail || "Unable to load monitoring systems.");
  if (!staffRes.ok) throw new Error(staff.detail || "Unable to load staff.");

  const systemsList = document.getElementById("systems-list");
  if (!systems.length) {
    const empty = document.createElement("p");
    empty.className = "text-slate-500";
    empty.textContent = "No ESP devices registered.";
    systemsList.replaceChildren(empty);
  } else {
    systemsList.replaceChildren(...systems.map(s => {
      const row = document.createElement("div");
      row.className = "p-2.5 bg-slate-950 border border-slate-800 rounded flex justify-between items-center";

      const label = document.createElement("span");
      label.className = "font-mono font-semibold text-white";
      label.textContent = `${s.system_id_code} `;
      const freq = document.createElement("span");
      freq.className = "text-slate-400 font-sans font-normal";
      freq.textContent = `(${s.monitoring_frequency})`;
      label.appendChild(freq);

      const badge = document.createElement("span");
      badge.className = "text-xs px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30";
      badge.textContent = "ESP Paired";

      row.append(label, badge);
      return row;
    }));
  }

  const systemSelect = document.getElementById("new-pond-system");
  systemSelect.replaceChildren();
  const noneOption = document.createElement("option");
  noneOption.value = "";
  noneOption.textContent = "-- None Yet --";
  systemSelect.appendChild(noneOption);
  systems.forEach(system => {
    const option = document.createElement("option");
    option.value = String(system.id);
    option.textContent = system.system_id_code;
    systemSelect.appendChild(option);
  });

  const managerSelect = document.getElementById("new-pond-manager");
  const farmerSelect = document.getElementById("new-pond-farmer");
  managerSelect.replaceChildren();
  farmerSelect.replaceChildren();
  const unassignedManager = document.createElement("option");
  unassignedManager.value = "";
  unassignedManager.textContent = "-- Unassigned --";
  const unassignedFarmer = document.createElement("option");
  unassignedFarmer.value = "";
  unassignedFarmer.textContent = "-- Unassigned --";
  managerSelect.appendChild(unassignedManager);
  farmerSelect.appendChild(unassignedFarmer);

  staff.forEach(person => {
    const option = document.createElement("option");
    option.value = String(person.id);
    option.textContent = `${person.full_name || person.username} (${person.username})`;
    (person.role === "manager" ? managerSelect : farmerSelect).appendChild(option);
  });

  const staffList = document.getElementById("staff-list");
  if (!staff.length) {
    const empty = document.createElement("p");
    empty.className = "text-slate-500";
    empty.textContent = "No staff accounts created.";
    staffList.replaceChildren(empty);
  } else {
    staffList.replaceChildren(...staff.map(person => {
      const card = document.createElement("article");
      card.className = "p-3 rounded-lg border border-slate-800 bg-slate-950";
      const nameEl = document.createElement("strong");
      nameEl.className = "text-white";
      nameEl.textContent = person.full_name || person.username;
      const metaEl = document.createElement("p");
      metaEl.className = "text-xs text-slate-400 mt-1";
      metaEl.textContent = `${person.role} · ${person.username}`;
      card.append(nameEl, metaEl);
      return card;
    }));
  }
}

async function handleRegisterSystem(event) {
  event.preventDefault();
  if (!validateEspDeviceId(
    document.getElementById("new-sys-code"),
    document.getElementById("new-sys-code-error")
  )) return;
  const payload = {
    system_id_code: document.getElementById("new-sys-code").value,
    monitoring_frequency: document.getElementById("new-sys-freq").value
  };
  try {
    const response = await fetch(`${API_BASE}/api/ponds/systems`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
      body: JSON.stringify(payload)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Unable to register monitoring system.");
    alert(`System registered.\nDevice ID: ${data.system_id_code}\nAPI key: ${data.api_key}`);
    event.target.reset();
    await fetchAdminSystemsAndStaff();
  } catch (error) {
    showDeviceFeedback(error.message, true);
  }
}

async function handleRegisterPond(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const stockingContainer = document.getElementById("new-pond-stocking-inputs");
  const stockingResult = collectStockingInputs(stockingContainer);
  const stockingError = document.getElementById("new-pond-stocking-error");
  stockingError.textContent = stockingResult.error;
  stockingError.classList.toggle("hidden", !stockingResult.error);
  if (stockingResult.error) return;

  const payload = {
    pond_id_code: document.getElementById("new-pond-code").value.trim(),
    name: document.getElementById("new-pond-name").value.trim(),
    stocking: stockingResult.entries,
    growth_stage: document.getElementById("new-pond-growth-stage").value || "fingerlings",
    monitoring_system_id: document.getElementById("new-pond-system").value
      ? Number(document.getElementById("new-pond-system").value)
      : null,
    manager_id: document.getElementById("new-pond-manager").value
      ? Number(document.getElementById("new-pond-manager").value)
      : null,
    farmer_id: document.getElementById("new-pond-farmer").value
      ? Number(document.getElementById("new-pond-farmer").value)
      : null
  };
  const data = await runFormAction(form, signal => requestJson(
    `${API_BASE}/api/ponds/`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
      body: JSON.stringify(payload)
    },
    signal
  ));
  if (!data) return;
  form.reset();
  renderStockingInputs(
    stockingContainer,
    [],
    "new-pond",
    document.getElementById("new-pond-stocking-warning")
  );
  stockingError.textContent = "";
  stockingError.classList.add("hidden");
  await refreshAfterSavedAction(form, refreshAllData);
}

async function handleCreateStaff(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const payload = {
    full_name: document.getElementById("staff-name").value.trim(),
    username: document.getElementById("staff-username").value.trim(),
    password: document.getElementById("staff-password").value,
    role: document.getElementById("staff-role").value
  };
  const data = await runFormAction(form, signal => requestJson(
    `${API_BASE}/api/auth/create-staff`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
      body: JSON.stringify(payload)
    },
    signal
  ));
  if (!data) return;
  form.reset();
  await refreshAfterSavedAction(form, fetchAdminSystemsAndStaff);
}

// ==================== FARM SETUP PRESENTATION ====================
function showFarmSetupError(message) {
  const error = document.getElementById("farm-setup-error");
  error.textContent = message;
  error.classList.remove("hidden");
}

function clearFarmSetupError() {
  const error = document.getElementById("farm-setup-error");
  error.textContent = "";
  error.classList.add("hidden");
}

function renderFarmSetup() {
  const pondCards = document.getElementById("farm-setup-ponds");
  pondCards.replaceChildren();

  if (userPonds.length === 0) {
    const empty = document.createElement("p");
    empty.className = "text-sm text-slate-400";
    empty.textContent = "Register a pond to add its fish species and stocking details.";
    pondCards.appendChild(empty);
    return;
  }

  userPonds.forEach(pond => {
    const card = document.createElement("article");
    const isActivePond = String(pond.id) === String(selectedPondId);
    card.className = `rounded-lg border border-slate-700 bg-slate-950/40 p-4${isActivePond ? " pond-setup-active" : ""}`;
    const title = document.createElement("h4");
    title.className = "font-bold text-white";
    title.textContent = `${pond.pond_id_code} — ${pond.name}`;

    const controls = document.createElement("div");
    controls.className = "mt-3 grid grid-cols-1 gap-3";
    const stockingSummary = document.createElement("p");
    stockingSummary.className = "text-xs leading-relaxed text-slate-300";
    stockingSummary.textContent = pondStockingSummary(pond);

    const stockingLabel = document.createElement("label");
    stockingLabel.className = "block text-xs font-semibold uppercase text-slate-400 mb-1";
    stockingLabel.textContent = "Species stocking";
    const stockingContainer = document.createElement("div");
    stockingContainer.id = `setup-stocking-${pond.id}`;
    const stockingWarning = document.createElement("p");
    stockingWarning.className = "hidden mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-200";
    stockingWarning.setAttribute("role", "alert");
    renderStockingInputs(
      stockingContainer,
      pond.stocking || [],
      `setup-${pond.id}`,
      stockingWarning,
      currentUser.role !== "admin"
    );
    const saveStockingButton = document.createElement("button");
    saveStockingButton.type = "button";
    saveStockingButton.className = "rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-3 py-2 text-sm font-semibold text-indigo-200 hover:bg-indigo-500/20 disabled:opacity-50";
    saveStockingButton.textContent = "Save stocking details";
    saveStockingButton.disabled = currentUser.role !== "admin";
    saveStockingButton.addEventListener("click", () => savePondStocking(
      pond.id,
      stockingContainer,
      saveStockingButton
    ));

    const stageField = document.createElement("div");
    const stageLabel = document.createElement("label");
    stageLabel.className = "block text-xs font-semibold uppercase text-slate-400 mb-1";
    stageLabel.htmlFor = `setup-growth-stage-${pond.id}`;
    stageLabel.textContent = "Growth stage";
    const stageSelect = document.createElement("select");
    stageSelect.id = `setup-growth-stage-${pond.id}`;
    stageSelect.className = "w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm text-white";
    stageSelect.setAttribute("aria-label", `Growth stage for ${pond.name}`);
    populateGrowthStageSelect(stageSelect, pond.growth_stage);
    stageSelect.disabled = currentUser.role !== "admin";
    stageSelect.addEventListener("change", () => updatePondGrowthStage(pond.id, stageSelect));
    stageField.append(stageLabel, stageSelect);

    const stockingField = document.createElement("div");
    stockingField.append(stockingLabel, stockingContainer, stockingWarning, saveStockingButton);
    controls.append(stockingSummary, stockingField, stageField);
    card.append(title, controls);
    pondCards.appendChild(card);
  });
}

async function savePondStocking(pondId, container, button) {
  const result = collectStockingInputs(container);
  if (result.error) {
    showFarmSetupError(result.error);
    return;
  }
  button.disabled = true;
  clearFarmSetupError();
  try {
    const response = await fetch(`${API_BASE}/api/ponds/${pondId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify({ stocking: result.entries })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Unable to save pond stocking.");
    await refreshAllData();
  } catch (error) {
    showFarmSetupError(error.message || "Unable to save pond stocking.");
  } finally {
    if (button.isConnected) button.disabled = !currentUser || currentUser.role !== "admin";
  }
}

async function updatePondSetting(pondId, select, field) {
  const pond = userPonds.find(item => item.id === pondId);
  if (!pond || currentUser.role !== "admin") return;
  const fieldLabel = field === "species_id" ? "species" : "growth stage";
  const previousValue = pond[field] || "";
  select.disabled = true;
  clearFarmSetupError();

  try {
    const response = await fetch(`${API_BASE}/api/ponds/${pondId}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify({
        [field]: field === "species_id" ? select.value || null : select.value
      })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || `Unable to save pond ${fieldLabel}.`);
    if (field === "growth_stage") {
      document.getElementById("reference-growth-stage-select").value = select.value;
    }
    await refreshAllData();
  } catch (error) {
    select.value = previousValue;
    showFarmSetupError(error.message || `Unable to save pond ${fieldLabel}.`);
  } finally {
    if (select.isConnected) select.disabled = false;
  }
}

function updatePondGrowthStage(pondId, select) {
  return updatePondSetting(pondId, select, "growth_stage");
}

async function handleReferenceStageChange() {
  try {
    await fetchReferences();
  } catch (error) {
    showReferenceLoadError(error);
  }
}