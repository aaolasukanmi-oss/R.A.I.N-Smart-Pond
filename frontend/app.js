const API_BASE = ["localhost", "127.0.0.1"].includes(window.location.hostname)
  ? "http://127.0.0.1:8000"
  : window.location.origin;
let authToken = localStorage.getItem("lcfpwqms_token") || null;
let currentUser = null;
let userPonds = [];
let fishReferences = [];
let farmSetupStore = null;
let wqChartInstance = null;
const ESP_MAC_ADDRESS_PATTERN = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;
const ESP_CHIP_ID_PATTERN = /^[0-9A-Fa-f]{6,8}$/;
const RAIN_DEVICE_ID_PATTERN = /^RAIN-[0-9A-Fa-f]{6}$/;

// ==================== INITIALIZATION ====================
window.addEventListener("DOMContentLoaded", async () => {
  setupEspDeviceIdValidation();
  if (authToken) {
    await loadCurrentUser();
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
function togglePasswordVisibility(inputId, btnEl) {
  const input = document.getElementById(inputId);
  if (!input) return;

  const show = input.type === "password";
  input.type = show ? "text" : "password";

  if (btnEl) {
    btnEl.setAttribute("aria-pressed", String(show));
  }
}

function togglePassword(inputId, btnEl) {
  togglePasswordVisibility(inputId, btnEl);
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
    { formId: "system-register-form", inputId: "new-sys-code", errorId: "new-sys-code-error" },
    { formId: "demo-sensor-form", inputId: "sim-sys-code", errorId: "sim-sys-code-error" }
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
    res = await fetch(`${API_BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${authToken}` }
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

  try {
    farmSetupStore = PondSetupStore.create(currentUser.id);
    renderFarmSetup();
  } catch (err) {
    showFarmSetupError(`Pond setup could not be loaded: ${err.message}`);
  }

  // Role-based navigation visibility
  const isAdmin = currentUser.role === "admin";
  document.getElementById("nav-admin-ponds").style.display = "block";
  document.getElementById("nav-admin-staff").style.display = isAdmin ? "block" : "none";
  document.getElementById("admin-device-panel").classList.toggle("hidden", !isAdmin);
  document.getElementById("admin-existing-management").classList.toggle("hidden", !isAdmin);

  await refreshAllData();
}

function logout() {
  hideDeviceCredentials();
  localStorage.removeItem("lcfpwqms_token");
  authToken = null;
  currentUser = null;
  farmSetupStore = null;
  document.getElementById("dashboard-screen").classList.add("hidden");
  document.getElementById("auth-screen").classList.remove("hidden");
}

// ==================== NAVIGATION ====================
function showSection(sectionKey) {
  const sections = ["overview", "monitoring", "manual-entry", "ponds-manage", "staff-manage", "references", "notifications"];
  sections.forEach(sec => {
    document.getElementById(`sec-${sec}`).classList.add("hidden"); }); document.getElementById(`sec-${sectionKey}`).classList.remove("hidden");

  document.querySelectorAll(".nav-btn").forEach(btn => {
    if (btn.dataset.nav === sectionKey) {
      btn.className = "nav-btn w-full text-left px-3 py-2.5 rounded-lg text-sm font-medium bg-emerald-600/15 text-emerald-400 border border-emerald-500/20 flex items-center justify-between";
    } else {
      btn.className = "nav-btn w-full text-left px-3 py-2.5 rounded-lg text-sm font-medium text-slate-400 hover:bg-slate-800 hover:text-white flex items-center justify-between";
    }
  });
}

// ==================== DATA FETCHING & RENDERING ====================
async function refreshAllData() {
  const errorBox = document.getElementById("dashboard-error");
  errorBox.classList.add("hidden");
  errorBox.textContent = "";

  try {
    await fetchPonds();
    await fetchDevices();
    await fetchReferences();
    await fetchNotifications();
    if (currentUser.role === "admin") {
      await fetchAdminSystemsAndStaff();
    }
  } catch (err) {
    errorBox.textContent = `Dashboard opened, but some data could not be loaded: ${err.message}`;
    errorBox.classList.remove("hidden");
  }
}

async function fetchPonds() {
  const res = await fetch(`${API_BASE}/api/ponds/`, { headers: { Authorization: `Bearer ${authToken}` }
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.detail || "Unable to load ponds.");
  userPonds = data;

  // Update KPIs
  document.getElementById("kpi-total").textContent = userPonds.length;
  document.getElementById("kpi-safe").textContent = userPonds.filter(p => p.health_status === "SAFE").length;
  document.getElementById("kpi-alert").textContent = userPonds.filter(p => p.health_status === "ALERT").length;
  document.getElementById("kpi-endangered").textContent = userPonds.filter(p => p.health_status === "ENDANGERED").length;
  const unavailablePondCount = userPonds.filter(p => p.health_status === "DATA UNAVAILABLE").length;
  document.getElementById("kpi-unavailable").textContent = unavailablePondCount > 0 ? unavailablePondCount : "-";

  // Populate Pond Health Overview Table
  const tbody = document.getElementById("pond-health-table-body");
  if (userPonds.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="py-6 text-center text-slate-500">No ponds available for your account yet.</td></tr>`;
  } else {
    tbody.innerHTML = userPonds.map(pond => `
      <tr class="hover:bg-slate-800/40 transition">
        <td class="py-3.5 px-6 font-mono font-semibold text-white">${pond.pond_id_code}</td>
        <td class="py-3.5 px-6 text-slate-300">${pond.name}</td>
        <td class="py-3.5 px-6 text-slate-300">${pond.fish_species}</td>
        <td class="py-3.5 px-6">${renderStatusBadge(pond.health_status)}</td>
        <td class="py-3.5 px-6 text-right">
          <button onclick="inspectPond(${pond.id})" class="px-3 py-1 bg-emerald-600/20 hover:bg-emerald-600/40 text-emerald-400 border border-emerald-500/30 rounded text-xs font-semibold">
            Inspect
          </button>
        </td>
      </tr>
    `).join("");
  }

  // Populate Pond Dropdowns
  const monitorSelect = document.getElementById("monitor-pond-select");
  const manualSelect = document.getElementById("manual-pond-id");
  const optionsHtml = userPonds.map(p => `<option value="${p.id}">${p.pond_id_code} — ${p.name} (${p.fish_species})</option>`).join("");
  monitorSelect.innerHTML = optionsHtml || `<option value="">No ponds</option>`;
  manualSelect.innerHTML = optionsHtml || `<option value="">No ponds</option>`;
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
      option.value = pond.id;
      option.textContent = `${pond.pond_id_code} — ${pond.name}`;
      devicePondSelect.appendChild(option);
    });
  }

  if (userPonds.length > 0) {
    await loadPondDetails();
  }
}

async function fetchDevices() {
  const response = await fetch(`${API_BASE}/api/devices/`, {
    headers: { Authorization: `Bearer ${authToken}` }
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.detail || "Unable to load devices.");

  const list = document.getElementById("devices-list");
  list.replaceChildren();
  if (data.length === 0) {
    const empty = document.createElement("p");
    empty.className = "text-slate-500";
    empty.textContent = currentUser.role === "admin"
      ? "No devices have been provisioned yet."
      : "No devices are paired to your ponds yet.";
    list.appendChild(empty);
    return;
  }

  data.forEach(device => {
    const card = document.createElement("article");
    card.className = "rounded-lg border border-slate-800 bg-slate-950 p-3";

    const heading = document.createElement("div");
    heading.className = "flex flex-wrap items-center justify-between gap-2";
    const deviceId = document.createElement("strong");
    deviceId.className = "font-mono text-white";
    deviceId.textContent = device.device_id;
    const status = document.createElement("span");
    status.className = device.status === "paired"
      ? "rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-xs font-semibold text-emerald-300"
      : "rounded-full border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs font-semibold text-slate-300";
    status.textContent = device.status === "paired" ? "Paired" : "Not paired";
    heading.append(deviceId, status);
    card.appendChild(heading);

    const details = document.createElement("p");
    details.className = "mt-2 text-xs text-slate-400";
    details.textContent = device.pond_name
      ? `Pond: ${device.pond_code} — ${device.pond_name}`
      : "Pond: —";
    const lastSeen = document.createElement("p");
    lastSeen.className = "mt-1 text-xs text-slate-400";
    lastSeen.textContent = `Last seen: ${device.last_seen_at ? new Date(device.last_seen_at).toLocaleString() : "Never"}`;
    card.append(details, lastSeen);

    if (device.status === "paired") {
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

async function fetchReferences() {
  const res = await fetch(`${API_BASE}/api/monitoring/references`, {
    headers: { Authorization: `Bearer ${authToken}` }
  });
  if (!res.ok) throw new Error("Unable to load fish reference ranges.");
  const references = await res.json();
  fishReferences = references;
  const tbody = document.getElementById("reference-table-body");
  tbody.replaceChildren(...references.map(reference => {
    const row = document.createElement("tr");
    row.className = "border-b border-slate-800 text-slate-300";
    const optimal = `${reference.optimal_min ?? "—"} - ${reference.optimal_max ?? "—"} ${reference.unit}`;
    const acceptable = `${reference.min_acceptable ?? "—"} - ${reference.max_acceptable ?? "—"} ${reference.unit}`;
    const critical = `${reference.critical_low ?? "—"} / ${reference.critical_high ?? "—"} ${reference.unit}`;
    [reference.species, reference.parameter_name, reference.input_method, optimal, acceptable, critical].forEach(value => {
      const cell = document.createElement("td");
      cell.className = "py-3 px-4";
      cell.textContent = value;
      row.appendChild(cell);
    });
    return row;
  }));
  renderFarmSetup();
}

async function fetchNotifications() {
  const res = await fetch(`${API_BASE}/api/monitoring/notifications`, {
    headers: { Authorization: `Bearer ${authToken}` }
  });
  if (!res.ok) throw new Error("Unable to load notifications.");
  const notifications = await res.json();
  document.getElementById("notif-count").textContent = notifications.filter(item => !item.is_read).length;

  const list = document.getElementById("notifications-list");
  list.replaceChildren(...notifications.map(item => {
    const card = document.createElement("article");
    card.className = "p-4 rounded-lg border border-slate-800 bg-slate-900";
    const title = document.createElement("h3");
    title.className = "font-semibold text-white";
    title.textContent = `${item.severity}: ${item.affected_parameter}`;
    const description = document.createElement("p");
    description.className = "text-sm text-slate-300 mt-1";
    description.textContent = item.possible_problem;
    const solution = document.createElement("p");
    solution.className = "text-sm text-emerald-300 mt-2";
    solution.textContent = item.proposed_solution;
    card.append(title, description, solution);
    return card;
  }));
  if (notifications.length === 0) {
    const emptyMessage = document.createElement("p");
    emptyMessage.className = "text-slate-400";
    emptyMessage.textContent = "No notifications.";
    list.appendChild(emptyMessage);
  }
}

function renderStatusBadge(status) {
  if (status === "SAFE") {
    return `<span class="px-2.5 py-1 rounded-full text-xs font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">SAFE</span>`;
  } else if (status === "ALERT") {
    return `<span class="px-2.5 py-1 rounded-full text-xs font-bold bg-amber-500/15 text-amber-400 border border-amber-500/30">ALERT</span>`;
  } else if (status === "ENDANGERED") {
    return `<span class="px-2.5 py-1 rounded-full text-xs font-bold bg-red-500/15 text-red-400 border border-red-500/30">ENDANGERED</span>`;
  }
  return `<span class="px-2.5 py-1 rounded-full text-xs font-bold bg-slate-800 text-slate-400 border border-slate-700">DATA UNAVAILABLE</span>`;
}

async function inspectPond(pondId) {
  document.getElementById("monitor-pond-select").value = pondId;
  showSection("monitoring");
  await loadPondDetails();
}

async function loadPondDetails() {
  const pondId = document.getElementById("monitor-pond-select").value;
  if (!pondId) return;

  const res = await fetch(`${API_BASE}/api/monitoring/pond/${pondId}/latest`, { headers: { Authorization: `Bearer ${authToken}` }
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.detail || "Unable to load pond details.");

  // Assessment Banner
  const pill = document.getElementById("assessment-status-pill");
  pill.outerHTML = `<span id="assessment-status-pill">${renderStatusBadge(data.health_status)}</span>`;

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
  grid.innerHTML = data.parameters.map(param => {
    const valDisplay = param.value !== null ? `${param.value}${param.unit}` : "No Reading";
    const sourceBadge = param.input_method === "manual"
      ? `<span class="text-[10px] uppercase px-2 py-0.5 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">Manual Kit</span>`
      : `<span class="text-[10px] uppercase px-2 py-0.5 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/30">Sensor</span>`;

    const demoTag = param.is_demo
      ? `<span class="text-[10px] uppercase px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 ml-1">DEMO DATA</span>`
      : "";

    const statusLine = param.has_thresholds
      ? `<p class="text-xs text-slate-400 mt-2">Optimal (${data.fish_species}): <span class="text-slate-200 font-medium">${param.optimal_range}${param.unit}</span></p>`
      : `<p class="text-xs text-amber-400/90 mt-2 font-medium">Uncalibrated — Display Only (No Status Limit)</p>`;

    return `
      <div class="bg-slate-900 border border-slate-800 rounded-xl p-5 flex flex-col justify-between">
        <div>
          <div class="flex items-center justify-between gap-2 mb-2">
            <span class="text-sm font-semibold text-slate-300">${param.parameter_name}</span>
            <div>${sourceBadge}${demoTag}</div>
          </div>
          <p class="text-2xl font-bold text-white mt-1">${valDisplay}</p>
        </div>
        ${statusLine}
      </div>
    `;
  }).join("");

  await loadParameterChart();
}

function updateChartMode() {
  const isComparison = document.getElementById("chart-mode-select").value === "comparison";
  document.getElementById("chart-time-controls").classList.toggle("hidden", isComparison);
  document.getElementById("chart-comparison-controls").classList.toggle("hidden", !isComparison);
  loadParameterChart();
}

async function fetchParameterHistory(pondId, parameterName, timeframe) {
  const res = await fetch(
    `${API_BASE}/api/monitoring/pond/${pondId}/history?parameter_name=${encodeURIComponent(parameterName)}&timeframe=${timeframe}`,
    { headers: { Authorization: `Bearer ${authToken}` } }
  );
  if (!res.ok) throw new Error(`Unable to load ${parameterName} readings.`);
  return res.json();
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
  const pondId = document.getElementById("monitor-pond-select").value;
  if (!pondId) return;

  const emptyMessage = document.getElementById("chart-empty-message");
  emptyMessage.classList.add("hidden");
  emptyMessage.textContent = "";
  const ctx = document.getElementById("wqChart").getContext("2d");
  if (wqChartInstance) wqChartInstance.destroy();

  try {
    const isComparison = document.getElementById("chart-mode-select").value === "comparison";
    const timeframe = isComparison
      ? document.getElementById("chart-comparison-timeframe-select").value
      : document.getElementById("chart-timeframe-select").value;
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
      const points = pairParameterReadings(xReadings, yReadings);
      const xUnit = xReadings.length > 0 ? ` (${xReadings[0].unit})` : "";
      const yUnit = yReadings.length > 0 ? ` (${yReadings[0].unit})` : "";
      chartType = "scatter";
      chartData = {
        datasets: [{
          label: `${xParam} vs ${yParam}`,
          data: points,
          backgroundColor: "#10b981",
          pointRadius: 4
        }]
      };
      scales = {
        x: {
          type: "linear",
          title: { display: true, text: `${xParam}${xUnit}`, color: "#f8fafc" },
          ticks: { color: "#94a3b8" },
          grid: { color: "#1e293b" }
        },
        y: {
          type: "linear",
          title: { display: true, text: `${yParam}${yUnit}`, color: "#f8fafc" },
          ticks: { color: "#94a3b8" },
          grid: { color: "#1e293b" }
        }
      };

      if (points.length === 0) {
        emptyMessage.textContent = "No matching readings found within five minutes of each other for this time range.";
        emptyMessage.classList.remove("hidden");
      }
    } else {
      const paramName = document.getElementById("chart-param-select").value;
      const readings = await fetchParameterHistory(pondId, paramName, timeframe);
      chartData = {
        labels: readings.map(reading => new Date(reading.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })),
        datasets: [{
          label: paramName,
          data: readings.map(reading => reading.value),
          borderColor: "#10b981",
          backgroundColor: "rgba(16, 185, 129, 0.15)",
          borderWidth: 2,
          tension: 0.3,
          fill: true
        }]
      };
      scales = {
        x: { ticks: { color: "#94a3b8" }, grid: { color: "#1e293b" } },
        y: { ticks: { color: "#94a3b8" }, grid: { color: "#1e293b" } }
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
          legend: { labels: { color: "#f8fafc" } }
        }
      }
    });
  } catch (err) {
    emptyMessage.textContent = `Unable to load chart data: ${err.message}`;
    emptyMessage.classList.remove("hidden");
  }
}

// ==================== MANUAL ENTRY & SIMULATOR ====================
async function submitManualEntry(e) {
  e.preventDefault();
  const pondId = parseInt(document.getElementById("manual-pond-id").value);
  const ammVal = document.getElementById("manual-ammonia").value;
  const doVal = document.getElementById("manual-do").value;

  const payload = {
    pond_id: pondId,
    ammonia_total: ammVal !== "" ? parseFloat(ammVal) : null,
    dissolved_oxygen: doVal !== "" ? parseFloat(doVal) : null,
    is_demo: false
  };

  const res = await fetch(`${API_BASE}/api/monitoring/ingest/manual`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}`
    },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok) {
    alert(data.detail || "Error saving manual entry");
    return;
  }
  alert(`Saved! Pond status is now: ${data.pond_status}`); document.getElementById("manual-ammonia").value = ""; document.getElementById("manual-do").value = ""; await refreshAllData(); }

async function submitDemoSensorPacket(e) {
  e.preventDefault();

  const sysCodeInput = document.getElementById("sim-sys-code");
  if (!validateEspDeviceId(sysCodeInput, document.getElementById("sim-sys-code-error"))) return;
  const sysCode = sysCodeInput.value;
  const payload = {
    system_id_code: sysCode,
    temperature: parseFloat(document.getElementById("sim-temp").value),
    ph: parseFloat(document.getElementById("sim-ph").value),
    conductivity: parseFloat(document.getElementById("sim-cond").value),
    turbidity: parseFloat(document.getElementById("sim-turb").value),
    is_demo: true
  };
  const deviceKey = document.getElementById("sim-api-key").value.trim();
  const res = await fetch(`${API_BASE}/api/monitoring/ingest/sensor`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Device-Key": deviceKey
    },
    body: JSON.stringify(payload)
  });
  const data = await res.json();
  if (!res.ok) {
    alert(data.detail || "Sensor simulation failed");
    return;
  }
  alert(`Demo sensor reading processed! Pond status: ${data.pond_status}`);
  await refreshAllData();
}

// ==================== ADMIN MANAGEMENT ====================
function showDeviceFeedback(message, isError) {
  const feedback = document.getElementById("device-feedback");
  feedback.textContent = message;
  feedback.className = `text-sm ${isError ? "text-red-400" : "text-emerald-300"}`;
}

async function handlePairDevice(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const payload = {
    device_id: document.getElementById("pair-device-id").value.trim().toUpperCase(),
    pairing_code: document.getElementById("pairing-code").value.trim().toUpperCase(),
    pond_id: Number(document.getElementById("device-pond-id").value)
  };
  try {
    const response = await fetch(`${API_BASE}/api/devices/pair`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify(payload)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Unable to pair device.");
    form.reset();
    showDeviceFeedback(`Device ${data.device_id} is paired to the selected pond.`, false);
    await refreshAllData();
  } catch (error) {
    showDeviceFeedback(error.message || "Unable to pair device.", true);
  }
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
  hideDeviceCredentials();
  const count = Number(document.getElementById("device-create-count").value);
  try {
    const response = await fetch(`${API_BASE}/api/devices/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`
      },
      body: JSON.stringify({ count })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Unable to create devices.");
    document.getElementById("device-credentials-output").textContent = data.devices.map(device =>
      `Device ID: ${device.device_id}\nDevice key: ${device.device_key}\nPairing code: ${device.pairing_code}`
    ).join("\n\n");
    document.getElementById("device-credentials").classList.remove("hidden");
    showDeviceFeedback(`${data.devices.length} device credential set(s) created. Save them before hiding this panel.`, false);
    await fetchDevices();
  } catch (error) {
    showDeviceFeedback(error.message || "Unable to create devices.", true);
  }
}

function hideDeviceCredentials() {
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
    document.getElementById("device-credentials-output").textContent =
      `Device ID: ${data.device_id}\nPairing code: ${data.pairing_code}`;
    document.getElementById("device-credentials").classList.remove("hidden");
    showDeviceFeedback(`New pairing code issued for ${data.device_id}.`, false);
    await fetchDevices();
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

  document.getElementById("systems-list").innerHTML = systems.map(s => `
    <div class="p-2.5 bg-slate-950 border border-slate-800 rounded flex justify-between items-center">
      <span class="font-mono font-semibold text-white">${s.system_id_code} <span class="text-slate-400 font-sans font-normal">(${s.monitoring_frequency})</span></span>
      <span class="text-xs px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">ESP Paired</span>
    </div>
  `).join("") || `<p class="text-slate-500">No ESP devices registered.</p>`;

  const systemSelect = document.getElementById("new-pond-system");
  systemSelect.innerHTML = `<option value="">-- None Yet --</option>` +
    systems.map(system => `<option value="${system.id}">${system.system_id_code}</option>`).join("");

  const managerSelect = document.getElementById("new-pond-manager");
  const farmerSelect = document.getElementById("new-pond-farmer");
  managerSelect.innerHTML = `<option value="">-- Unassigned --</option>`;
  farmerSelect.innerHTML = `<option value="">-- Unassigned --</option>`;
  staff.forEach(person => {
    const option = document.createElement("option");
    option.value = person.id;
    option.textContent = `${person.full_name || person.username} (${person.username})`;
    (person.role === "manager" ? managerSelect : farmerSelect).appendChild(option);
  });

  document.getElementById("staff-list").innerHTML = staff.map(person => `
    <article class="p-3 rounded-lg border border-slate-800 bg-slate-950">
      <strong class="text-white">${person.full_name || person.username}</strong>
      <p class="text-xs text-slate-400 mt-1">${person.role} · ${person.username}</p>
    </article>
  `).join("") || `<p class="text-slate-500">No staff accounts created.</p>`;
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
  const payload = {
    pond_id_code: document.getElementById("new-pond-code").value.trim(),
    name: document.getElementById("new-pond-name").value.trim(),
    fish_species: document.getElementById("new-pond-species").value,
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
  try {
    const response = await fetch(`${API_BASE}/api/ponds/`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
      body: JSON.stringify(payload)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Unable to register pond.");
    event.target.reset();
    alert(`Pond ${data.pond_id_code} registered successfully.`);
    await refreshAllData();
  } catch (error) {
    showDeviceFeedback(error.message, true);
  }
}

async function handleCreateStaff(event) {
  event.preventDefault();
  const payload = {
    full_name: document.getElementById("staff-name").value.trim(),
    username: document.getElementById("staff-username").value.trim(),
    password: document.getElementById("staff-password").value,
    role: document.getElementById("staff-role").value
  };
  try {
    const response = await fetch(`${API_BASE}/api/auth/create-staff`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
      body: JSON.stringify(payload)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.detail || "Unable to create staff account.");
    event.target.reset();
    alert(`Staff account ${data.username} created successfully.`);
    await fetchAdminSystemsAndStaff();
  } catch (error) {
    showDeviceFeedback(error.message, true);
  }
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

function withFarmSetup(action) {
  if (!farmSetupStore) {
    showFarmSetupError("Pond setup is unavailable. Sign in again or contact your administrator.");
    return;
  }
  try {
    action();
    clearFarmSetupError();
  } catch (err) {
    showFarmSetupError(err.message || "Unable to update pond setup.");
  }
}

function renderFarmSetup() {
  if (!farmSetupStore) return;

  const state = farmSetupStore.getState();
  const pondCards = document.getElementById("farm-setup-ponds");
  const countInput = document.getElementById("farm-setup-pond-count");
  const addPondButton = document.getElementById("add-farm-pond");
  document.getElementById("farm-setup-mode").textContent = state.mode === "single" ? "1-Pond Plan" : "Multiple-Pond Plan";
  document.getElementById("farm-setup-count").textContent = `${state.ponds.length} ${state.ponds.length === 1 ? "pond" : "ponds"}`;
  if (document.activeElement !== countInput) countInput.value = state.ponds.length;
  addPondButton.classList.toggle("hidden", state.mode !== "multiple");
  addPondButton.disabled = state.ponds.length >= PondSetupStore.maxPonds;
  pondCards.replaceChildren();

  const species = new Set(["Catfish", "Tilapia"]);
  fishReferences.forEach(reference => {
    if (reference.species) species.add(reference.species);
  });
  state.ponds.forEach(pond => {
    if (pond.fishSpecies) species.add(pond.fishSpecies);
  });
  userPonds.forEach(pond => {
    if (pond.fish_species) species.add(pond.fish_species);
  });

  state.ponds.forEach((pond, index) => {
    const card = document.createElement("article");
    card.className = `rounded-lg border p-4 ${pond.isActive ? "border-emerald-500/60 bg-emerald-500/5" : "border-slate-700 bg-slate-950/40"}`;

    const titleRow = document.createElement("div");
    titleRow.className = "flex items-center justify-between gap-3 mb-3";
    const title = document.createElement("h4");
    title.className = "font-bold text-white";
    title.textContent = pond.name || `Pond ${index + 1}`;
    titleRow.appendChild(title);

    const activeStatus = document.createElement("span");
    activeStatus.className = pond.isActive
      ? "px-2 py-1 rounded-full text-xs font-bold bg-emerald-500/15 text-emerald-400"
      : "px-2 py-1 rounded-full text-xs font-semibold bg-slate-800 text-slate-400";
    activeStatus.textContent = pond.isActive ? "ACTIVE" : `POND ${index + 1}`;
    titleRow.appendChild(activeStatus);

    const speciesLabel = document.createElement("label");
    speciesLabel.className = "block text-xs font-semibold uppercase text-slate-400 mb-1";
    speciesLabel.htmlFor = `setup-species-${pond.id}`;
    speciesLabel.textContent = "Fish species";
    const select = document.createElement("select");
    select.id = `setup-species-${pond.id}`;
    select.className = "w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded-lg text-sm text-white";
    select.setAttribute("aria-label", `Fish species for ${pond.name || `Pond ${index + 1}`}`);

    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Choose a species";
    select.appendChild(placeholder);
    Array.from(species).sort((a, b) => a.localeCompare(b)).forEach(name => {
      const option = document.createElement("option");
      option.value = name;
      option.textContent = name;
      select.appendChild(option);
    });
    select.value = pond.fishSpecies || "";
    select.addEventListener("change", () => updateFarmPondSpecies(pond.id, select.value));
    card.append(titleRow, speciesLabel, select);

    if (!pond.isActive) {
      const activateButton = document.createElement("button");
      activateButton.type = "button";
      activateButton.className = "mt-3 text-sm font-semibold text-emerald-400 hover:text-emerald-300";
      activateButton.textContent = "Make active pond";
      activateButton.setAttribute("aria-label", `Make ${pond.name || `Pond ${index + 1}`} the active pond`);
      activateButton.addEventListener("click", () => activateFarmPond(pond.id));
      card.appendChild(activateButton);
    }

    pondCards.appendChild(card);
  });

  renderActivePondDashboard(state.ponds.find(pond => pond.isActive));
}

function renderActivePondDashboard(activePond) {
  const dashboard = document.getElementById("active-pond-dashboard");
  const referencesList = document.getElementById("active-pond-reference-list");
  const noReferences = document.getElementById("active-pond-no-references");
  referencesList.replaceChildren();

  if (!activePond || !activePond.fishSpecies) {
    dashboard.classList.add("hidden");
    return;
  }

  dashboard.classList.remove("hidden");
  document.getElementById("active-pond-heading").textContent = `${activePond.name} · ${activePond.fishSpecies}`;
  document.getElementById("active-pond-description").textContent =
    "This pond is selected for your species-specific reference guidance. Live readings remain in Water Quality & Graphs.";

  const speciesReferences = fishReferences.filter(reference =>
    reference.species && reference.species.toLowerCase() === activePond.fishSpecies.toLowerCase()
  );
  noReferences.classList.toggle("hidden", speciesReferences.length > 0);

  speciesReferences.forEach(reference => {
    const item = document.createElement("article");
    item.className = "p-3 rounded-lg bg-slate-950/60 border border-slate-800";
    const parameter = document.createElement("h5");
    parameter.className = "text-sm font-semibold text-white";
    parameter.textContent = reference.parameter_name;
    const optimal = document.createElement("p");
    optimal.className = "text-xs text-slate-400 mt-1";
    optimal.textContent = `Optimal: ${reference.optimal_min ?? "—"} – ${reference.optimal_max ?? "—"} ${reference.unit || ""}`;
    item.append(parameter, optimal);
    referencesList.appendChild(item);
  });
}

function toggleFarmSetupConfig() {
  const panel = document.getElementById("farm-setup-config");
  const button = document.getElementById("farm-setup-toggle");
  const open = panel.classList.contains("hidden");
  panel.classList.toggle("hidden", !open);
  button.setAttribute("aria-expanded", String(open));
}

function applyFarmPondCount(event) {
  event.preventDefault();
  const count = Number(document.getElementById("farm-setup-pond-count").value);
  withFarmSetup(() => {
    const state = farmSetupStore.getState();
    if (count < state.ponds.length) {
      const message = count === 1
        ? "Switching to one pond will remove the extra pond setup data. Pond 1 and its species selection will be kept. Continue?"
        : `Reducing the plan to ${count} ponds will remove the extra pond setup data. Continue?`;
      if (!window.confirm(message)) return;
    }
    farmSetupStore.setPondCount(count);
    renderFarmSetup();
  });
}

function addFarmPond() {
  withFarmSetup(() => {
    farmSetupStore.addPond();
    renderFarmSetup();
    document.getElementById("farm-setup-config").classList.remove("hidden");
    document.getElementById("farm-setup-toggle").setAttribute("aria-expanded", "true");
  });
}

function updateFarmPondSpecies(pondId, species) {
  withFarmSetup(() => {
    farmSetupStore.setSpecies(pondId, species);
    renderFarmSetup();
    const select = document.getElementById(`setup-species-${pondId}`);
    if (select) select.focus();
  });
}

function activateFarmPond(pondId) {
  withFarmSetup(() => {
    farmSetupStore.setActive(pondId);
    renderFarmSetup();
  });
}