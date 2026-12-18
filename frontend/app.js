const API_BASE = window.API_BASE || "";
const STAFF_CREATE_ENDPOINT = "/api/auth/create-staff";

let currentUser = null;
let isDemoMode = false;
let selectedPondId = "";
let ponds = [];
let devices = [];
let notifications = [];
let wqChart = null;

const SECTION_IDS = [
  "overview",
  "monitoring",
  "manual-entry",
  "ponds-manage",
  "staff-manage",
  "references",
  "notifications",
  "security-events"
];

const demoPonds = [
  { id: "demo-1", code: "POND-01", name: "North Growout Pond", species: "Catfish", volume_m3: 120, dissolved_oxygen: 6.8, ph: 7.4, temp_c: 27.5, fish_count: 1450, growth_stage: "growout", status: "SAFE" },
  { id: "demo-2", code: "POND-02", name: "Fingerling Nursery A", species: "Tilapia", volume_m3: 45, dissolved_oxygen: 5.2, ph: 6.9, temp_c: 28.4, fish_count: 3200, growth_stage: "fingerlings", status: "ALERT" }
];

const demoDevices = [
  { id: "dev-1", code: "RAIN-ESP-001", pond_name: "North Growout Pond", online: true },
  { id: "dev-2", code: "RAIN-ESP-002", pond_name: "Fingerling Nursery A", online: false }
];

const demoNotifications = [
  { id: "n-1", severity: "ALERT", title: "DO dipping in Nursery A", message: "Dissolved oxygen reached 5.2 mg/L.", read: false }
];

const referenceRows = [
  { species: "Catfish (Clarias)", param: "Dissolved Oxygen", safe: "5.0 – 8.5 mg/L" },
  { species: "Catfish (Clarias)", param: "pH", safe: "6.5 – 8.0" },
  { species: "Tilapia (Oreochromis)", param: "Dissolved Oxygen", safe: "4.5 – 8.0 mg/L" },
  { species: "Tilapia (Oreochromis)", param: "Temperature", safe: "26.0 – 31.0 °C" }
];

function authHeaders() {
  const token = localStorage.getItem("sr_token");
  return token
    ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
    : { "Content-Type": "application/json" };
}

function isAdmin() {
  return currentUser?.role === "admin";
}

function setText(id, value) {
  const el = document.getElementById(id);
  if (el) el.textContent = value;
}

function setHidden(id, hidden) {
  const el = document.getElementById(id);
  if (el) el.classList.toggle("hidden", Boolean(hidden));
}

function showAuthError(message = "") {
  const el = document.getElementById("auth-error");
  if (!el) return;
  el.textContent = message;
  el.classList.toggle("hidden", !message);
}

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

function showDeviceFeedback(message, isError = false) {
  const el = document.getElementById("device-feedback");
  if (!el) return;
  el.textContent = message;
  el.classList.remove("hidden", "text-red-400", "text-emerald-400");
  el.classList.add(isError ? "text-red-400" : "text-emerald-400");
}

function guardDemoWrite(actionLabel = "modify data") {
  if (!isDemoMode) return false;
  showDeviceFeedback(`Demo Mode is active. Exit Demo Mode to ${actionLabel}.`, true);
  return true;
}

function formatAlertBadge(type = "") {
  return String(type).replaceAll("_", " ");
}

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

function toggleSidebarMenu() {
  const screen = document.getElementById("dashboard-screen");
  const overlay = document.getElementById("sidebar-overlay");
  if (!screen) return;
  const isOpen = screen.classList.toggle("sidebar-open");
  overlay?.classList.toggle("hidden", !isOpen);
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

  document.querySelectorAll("#sidebar-nav .nav-btn").forEach((btn) => {
    btn.classList.toggle("is-active", btn.dataset.nav === sectionKey);
  });

  if (sectionKey === "monitoring") {
    renderParameterCards();
    loadParameterChart();
  }

  const screen = document.getElementById("dashboard-screen");
  if (screen?.classList.contains("sidebar-open")) toggleSidebarMenu();
}

function toggleDemoMode() {
  isDemoMode = !isDemoMode;
  const btn = document.getElementById("demo-toggle");
  if (btn) {
    btn.dataset.active = String(isDemoMode);
    const pill = btn.querySelector(".demo-pill");
    if (pill) pill.textContent = isDemoMode ? "On" : "Off";
  }
  setHidden("demo-mode-indicator", !isDemoMode);
  setHidden("demo-overlay-banner", !isDemoMode);

  if (isDemoMode && !currentUser) {
    currentUser = { username: "demo_user", full_name: "Demo Operator", role: "admin" };
  }

  syncUserHud();
  setHidden("auth-screen", true);
  setHidden("dashboard-screen", false);
  showSection("overview");
  refreshAllData();
}

function syncUserHud() {
  const role = (currentUser?.role || "viewer").toUpperCase();
  const name = currentUser?.full_name || currentUser?.username || "Guest";
  setText("user-role-badge-top", role);
  setText("user-display-name-sidebar", name);
  setHidden("admin-existing-management", !isAdmin());
}

async function loadCurrentUser() {
  if (isDemoMode) {
    currentUser = { username: "demo_user", full_name: "Demo Operator", role: "admin" };
    syncUserHud();
    return currentUser;
  }
  const res = await fetch(`${API_BASE}/api/auth/me`, { headers: authHeaders() });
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
    const formBody = new URLSearchParams({ username, password });
    const res = await fetch(`${API_BASE}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: formBody.toString()
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const detail = Array.isArray(data.detail)
        ? data.detail.map((d) => `${d.loc?.slice(-1)[0] || "field"}: ${d.msg}`).join("; ")
        : data.detail || data.message || `Login failed (${res.status})`;
      throw new Error(detail);
    }

    const token = data.access_token || data.token;
    if (token) localStorage.setItem("sr_token", token);
    isDemoMode = false;
    setHidden("demo-overlay-banner", true);
    setHidden("demo-mode-indicator", true);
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
  const res = await fetch(`${API_BASE}/api/auth/register-admin`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showAuthError(data.detail || `Admin setup failed (${res.status}).`);
    return;
  }
  showAuthError(
    data.recovery_code
      ? `Admin created. Save this recovery code: ${data.recovery_code}`
      : ""
  );
  switchAuthTab("login");
}

async function handleResetPassword(event) {
  event.preventDefault();
  const payload = {
    username: document.getElementById("reset-username")?.value?.trim(),
    recovery_code: document.getElementById("reset-recovery-code")?.value?.trim(),
    new_password: document.getElementById("reset-new-password")?.value
  };
  const res = await fetch(`${API_BASE}/api/auth/reset-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    showAuthError("Password reset failed or endpoint unavailable.");
    return;
  }
  showAuthError("");
  switchAuthTab("login");
}

function logout() {
  localStorage.removeItem("sr_token");
  currentUser = null;
  isDemoMode = false;
  setHidden("dashboard-screen", true);
  setHidden("auth-screen", false);
}

async function fetchPonds() {
  if (isDemoMode) {
    ponds = structuredClone(demoPonds);
  } else {
    const res = await fetch(`${API_BASE}/api/ponds`, { headers: authHeaders() });
    if (!res.ok) throw new Error("Failed to load ponds");
    ponds = await res.json();
  }
  if (!selectedPondId && ponds.length) selectedPondId = ponds[0].id;
  populatePondSelectors();
  renderPonds();
  renderOverviewSnapshot();
  renderScaleAndRippleHero();
  renderParameterCards();
}

async function fetchDevices() {
  showDevicesError("");
  if (isDemoMode) {
    devices = structuredClone(demoDevices);
    renderDevices();
    return;
  }
  const res = await fetch(`${API_BASE}/api/devices/`, { headers: authHeaders() });
  if (!res.ok) {
    showDevicesError(`Failed to load devices (${res.status}).`);
    return;
  }
  const data = await res.json();
  devices = Array.isArray(data) ? data : (data.devices || []);
  renderDevices();
}

async function fetchNotifications() {
  if (isDemoMode) {
    notifications = structuredClone(demoNotifications);
  } else {
    const res = await fetch(`${API_BASE}/api/notifications`, { headers: authHeaders() });
    if (!res.ok) return;
    notifications = await res.json();
  }
  renderNotifications();
}

async function fetchStaff() {
  const list = document.getElementById("staff-list");
  if (!list) return;
  if (isDemoMode) {
    list.innerHTML = `<p class="text-sm opacity-75">Demo mode: 2 sample operators (Manager, Farmer).</p>`;
    return;
  }
  if (!isAdmin()) {
    list.innerHTML = `<p class="text-sm opacity-75">Admin privileges required to view staff accounts.</p>`;
    return;
  }
  const res = await fetch(`${API_BASE}/api/ponds/staff`, { headers: authHeaders() });
  if (!res.ok) {
    list.innerHTML = `<p class="text-sm text-rose-300">Unable to load staff (${res.status}).</p>`;
    return;
  }
  const staff = await res.json();
  list.innerHTML = staff.length
    ? staff.map((s) => `
        <article class="p-4 rounded-xl border flex items-center justify-between" style="background:var(--rsr-track);border-color:var(--rsr-border)">
          <div>
            <div class="font-bold">${s.full_name || s.username}</div>
            <div class="text-xs opacity-75">@${s.username}</div>
          </div>
          <span class="role-badge px-2.5 py-1 rounded-full text-xs uppercase">${s.role}</span>
        </article>
      `).join("")
    : `<p class="text-sm opacity-75">No managers or farmers assigned yet.</p>`;
}

async function fetchSecurityEvents() {
  const list = document.getElementById("security-events-list");
  if (!list) return;
  if (isDemoMode) {
    list.innerHTML = `<p class="text-sm opacity-75">Demo mode: no live ingest security events.</p>`;
    return;
  }
  if (!isAdmin()) {
    list.innerHTML = `<p class="text-sm opacity-75">Admin privileges required to view security events.</p>`;
    return;
  }
  const res = await fetch(`${API_BASE}/api/monitoring/security-events?limit=100`, { headers: authHeaders() });
  if (!res.ok) {
    list.innerHTML = `<p class="text-sm text-rose-300">Unable to load security events (${res.status}).</p>`;
    return;
  }
  const events = await res.json();
  list.innerHTML = events.length
    ? events.map((ev) => `
        <article class="notification-card" data-severity="ENDANGERED">
          <div class="flex items-center justify-between gap-2">
            <span class="font-bold text-sm font-mono">${ev.event_type}</span>
            <span class="text-xs opacity-75">${ev.time ? new Date(ev.time).toLocaleString() : ""}</span>
          </div>
          <p class="text-xs opacity-85 mt-1">${ev.details || ""}</p>
          <p class="text-xs font-mono opacity-75 mt-1">Device: ${ev.device_id_attempted || "—"} · IP: ${ev.source_ip || "—"}</p>
        </article>
      `).join("")
    : `<p class="text-sm opacity-75">No device security events recorded.</p>`;
}

async function fetchReferences() {
  const tbody = document.getElementById("reference-table-body");
  if (!tbody) return;

  try {
    const res = await fetch(`${API_BASE}/api/monitoring/references`, { headers: authHeaders() });
    if (!res.ok) throw new Error("Fallback");
    const catalog = await res.json();
    const rows = [];

    for (const entry of catalog) {
      const speciesName = entry.species?.display_name || entry.species?.common_name || "Species";
      for (const lim of (entry.limits || [])) {
        const param = lim.parameter?.label || lim.parameter_id;
        const unit = lim.parameter?.unit ? ` ${lim.parameter.unit}` : "";
        const safeText = (lim.safe_min != null || lim.safe_max != null)
          ? `${lim.safe_min ?? "—"} – ${lim.safe_max ?? "—"}${unit}`
          : "Reference / Trend";
        rows.push({ species: speciesName, param, safe: safeText });
      }
    }

    if (rows.length) {
      tbody.innerHTML = rows.map((r) => `
        <tr>
          <td class="py-3 px-4 font-semibold">${r.species}</td>
          <td class="py-3 px-4">${r.param}</td>
          <td class="py-3 px-4 font-mono">${r.safe}</td>
        </tr>
      `).join("");
      return;
    }
  } catch {
    // Keep existing static reference table when offline or unauthenticated
  }
  renderReferences();
}

function populatePondSelectors() {
  ["overview-pond-select", "monitor-pond-select", "manual-pond-id", "device-pond-id"].forEach((id) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    sel.innerHTML = ponds.length
      ? ponds.map((p) => `<option value="${p.id}">${p.name}</option>`).join("")
      : `<option value="">No ponds registered</option>`;
    if (selectedPondId) sel.value = selectedPondId;
  });
}

function handlePondSelectorChange(pondId) {
  if (!pondId) return;
  selectedPondId = pondId;
  populatePondSelectors();
  renderOverviewSnapshot();
  renderScaleAndRippleHero();
  renderParameterCards();
  loadParameterChart();
}

function statusStateClass(status = "") {
  const upper = status.toUpperCase();
  if (upper === "SAFE" || upper === "HEALTHY") return "rsr-state--safe";
  if (upper === "ALERT" || upper === "WATCH") return "rsr-state--warning";
  if (upper === "ENDANGERED" || upper === "CRITICAL") return "rsr-state--danger";
  return "rsr-state--unavailable";
}

function renderOverviewSnapshot() {
  const pond = ponds.find((p) => String(p.id) === String(selectedPondId)) || ponds[0];
  const inspectBtn = document.getElementById("overview-inspect-button");
  if (!pond) {
    setText("overview-pond-title", "The Living Pond");
    setText("overview-pond-code", "NO POND SELECTED");
    setText("overview-pond-species", "Species unavailable");
    setText("overview-latest-value", "No readings yet");
    setText("overview-pond-status", "UNAVAILABLE");
    if (inspectBtn) inspectBtn.disabled = true;
    return;
  }

  setText("overview-pond-title", pond.name);
  setText("overview-pond-code", pond.code || pond.id);
  setText("overview-pond-species", pond.species || "Species unassigned");
  setText("overview-latest-value", pond.dissolved_oxygen != null ? `${pond.dissolved_oxygen} mg/L DO` : "No DO reading");
  setText("overview-latest-meta", `pH ${pond.ph ?? "—"} · Temp ${pond.temp_c ?? "—"} °C`);

  const statusEl = document.getElementById("overview-pond-status");
  if (statusEl) {
    statusEl.textContent = pond.status || "SAFE";
    statusEl.className = `rsr-badge ${statusStateClass(pond.status)} px-3 py-1 rounded-full text-xs font-extrabold`;
  }
  setText("overview-pond-status-note", `${pond.growth_stage || "unassigned"} stage · ${pond.fish_count ?? 0} stocked fish`);
  if (inspectBtn) inspectBtn.disabled = false;
}

function renderScaleAndRippleHero() {
  const container = document.getElementById("rsr-hero-container");
  if (!container) return;
  const pond = ponds.find((p) => String(p.id) === String(selectedPondId)) || ponds[0];
  if (!pond) {
    container.innerHTML = `<div class="rsr-hero-panel"><p class="text-sm opacity-75">Select or enable Demo Mode to inspect the living pond instrument.</p></div>`;
    return;
  }
  const doVal = pond.dissolved_oxygen ?? "—";
  const stratNote = Number(pond.dissolved_oxygen) >= 6
    ? "Well-mixed column; surface and mid-depth oxygen remain supportive."
    : "Watch stratification; verify aeration before evening.";

  container.innerHTML = `
    <div class="rsr-hero-panel">
      <div class="rsr-hero-card">
        <div class="text-xs font-bold uppercase tracking-widest opacity-75">Hero Dissolved Oxygen</div>
        <div class="text-4xl font-mono font-bold mt-2">${doVal} <span class="text-base">mg/L</span></div>
        <span class="rsr-badge ${statusStateClass(pond.status)} inline-flex mt-3 px-3 py-1 rounded-full text-xs font-extrabold">${pond.status || "SAFE"}</span>
      </div>
      <div class="rsr-hero-card">
        <div class="text-xs font-bold uppercase tracking-widest opacity-75">Derived Column Profile</div>
        <p class="text-sm mt-2 leading-relaxed">${stratNote}</p>
        <div class="text-xs font-mono mt-3 opacity-80">pH ${pond.ph ?? "—"} · Temp ${pond.temp_c ?? "—"} °C · Vol ${pond.volume_m3 ?? "—"} m³</div>
      </div>
    </div>
  `;
}

function renderParameterCards() {
  const grid = document.getElementById("parameter-cards-grid");
  if (!grid) return;
  const pond = ponds.find((p) => String(p.id) === String(selectedPondId)) || ponds[0];
  if (!pond) {
    grid.innerHTML = `<p class="text-sm opacity-75 col-span-full">No pond selected.</p>`;
    return;
  }
  const cards = [
    { label: "Dissolved Oxygen", value: pond.dissolved_oxygen != null ? `${pond.dissolved_oxygen} mg/L` : "—" },
    { label: "pH", value: pond.ph ?? "—" },
    { label: "Temperature", value: pond.temp_c != null ? `${pond.temp_c} °C` : "—" }
  ];
  grid.innerHTML = cards.map((c) => `
    <article class="panel-card p-5 rounded-2xl border">
      <div class="text-xs font-bold uppercase tracking-wider opacity-75">${c.label}</div>
      <div class="text-3xl font-mono font-bold mt-2">${c.value}</div>
    </article>
  `).join("");
}

function renderPonds() {
  const q = (document.getElementById("pond-health-search")?.value || "").trim().toLowerCase();
  const filtered = ponds.filter((p) =>
    !q || [p.code, p.name, p.species, p.status].some((v) => String(v || "").toLowerCase().includes(q))
  );

  const tbody = document.getElementById("pond-health-table-body");
  if (tbody) {
    tbody.innerHTML = filtered.length
      ? filtered.map((p) => `
          <tr class="${String(p.id) === String(selectedPondId) ? "bg-white/5" : ""}">
            <td class="py-3 px-6 font-mono">${p.code || p.id}</td>
            <td class="py-3 px-6 font-semibold">${p.name}</td>
            <td class="py-3 px-6">${p.species || "Catfish"}</td>
            <td class="py-3 px-6">${p.fish_count ?? 0} fish · ${p.volume_m3 ?? 0} m³</td>
            <td class="py-3 px-6"><span class="rsr-badge ${statusStateClass(p.status)} px-2.5 py-1 rounded-full text-xs font-bold">${p.status || "SAFE"}</span></td>
            <td class="py-3 px-6 text-right">
              <button type="button" onclick="handlePondSelectorChange('${p.id}'); showSection('monitoring');" class="px-3 py-1 rounded-full border text-xs font-bold">Inspect</button>
            </td>
          </tr>
        `).join("")
      : `<tr><td colspan="6" class="py-6 text-center opacity-75">No matching ponds.</td></tr>`;
  }

  const setup = document.getElementById("farm-setup-ponds");
  if (setup) {
    setup.innerHTML = ponds.map((p) => `
      <article class="p-4 rounded-xl border flex items-center justify-between" style="background:var(--rsr-track);border-color:var(--rsr-border)">
        <div>
          <div class="font-bold">${p.name}</div>
          <div class="text-xs opacity-75">${p.growth_stage || "unassigned"} · ${p.fish_count ?? 0} fish</div>
        </div>
        <span class="text-xs font-mono font-bold">${p.volume_m3 ?? 0} m³</span>
      </article>
    `).join("") || `<p class="text-sm opacity-75">No stocking data available.</p>`;
  }

  setText("kpi-total", String(ponds.length));
  setText("kpi-safe", String(ponds.filter((p) => ["SAFE", "HEALTHY"].includes((p.status || "").toUpperCase())).length));
  setText("kpi-alert", String(ponds.filter((p) => ["ALERT", "WATCH"].includes((p.status || "").toUpperCase())).length));
  setText("kpi-endangered", String(ponds.filter((p) => ["ENDANGERED", "CRITICAL"].includes((p.status || "").toUpperCase())).length));
  setText("kpi-unavailable", String(ponds.filter((p) => !p.status).length));
}

function renderDevices() {
  const container = document.getElementById("devices-list");
  if (!container) return;
  container.innerHTML = devices.length
    ? devices.map((d) => `
        <article class="p-4 rounded-xl border flex items-center justify-between" style="background:var(--rsr-track);border-color:var(--rsr-border)">
          <div>
            <div class="font-mono font-bold">${d.code || d.device_id}</div>
            <div class="text-xs opacity-75">${d.pond_name || "Unassigned"}${isAdmin() ? " · Admin view" : ""}</div>
          </div>
          <span class="text-xs font-bold">${d.online || d.status === "online" ? "Online" : "Offline"}</span>
        </article>
      `).join("")
    : `<p class="text-sm opacity-75">No devices paired.</p>`;
}

function renderNotifications() {
  const unread = notifications.filter((n) => !n.read).length;
  ["notif-count-badge", "notif-count-sidebar"].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = String(unread);
    el.classList.toggle("hidden", unread === 0);
  });

  const list = document.getElementById("notifications-list");
  if (!list) return;
  list.innerHTML = notifications.length
    ? notifications.map((n) => `
        <article class="notification-card" data-severity="${n.severity || "ALERT"}">
          <div class="font-bold text-sm">${n.title}</div>
          <div class="text-xs opacity-80 mt-1">${n.message}</div>
        </article>
      `).join("")
    : `<p class="text-sm opacity-75">No notifications.</p>`;
}

function renderReferences() {
  const tbody = document.getElementById("reference-table-body");
  if (!tbody) return;
  tbody.innerHTML = referenceRows.map((r) => `
    <tr>
      <td class="py-3 px-4 font-semibold">${r.species}</td>
      <td class="py-3 px-4">${r.param}</td>
      <td class="py-3 px-4 font-mono">${r.safe}</td>
    </tr>
  `).join("");
}

function loadParameterChart() {
  const canvas = document.getElementById("wqChart");
  if (!canvas || typeof Chart === "undefined") return;
  const param = document.getElementById("chart-param-select")?.value || "dissolved_oxygen";
  const pond = ponds.find((p) => String(p.id) === String(selectedPondId)) || ponds[0];
  const base = Number(pond?.[param] ?? (param === "ph" ? 7.2 : param === "temp_c" ? 27.8 : 6.4));
  const series = [-0.4, -0.2, 0.1, -0.1, 0.2, 0].map((d) => Number((base + d).toFixed(2)));

  if (wqChart) wqChart.destroy();
  wqChart = new Chart(canvas, {
    type: "line",
    data: {
      labels: ["T-5h", "T-4h", "T-3h", "T-2h", "T-1h", "Now"],
      datasets: [{
        label: pond ? `${pond.name} · ${param}` : param,
        data: series,
        borderColor: "#C8FF2E",
        backgroundColor: "rgba(200, 255, 46, 0.15)",
        tension: 0.35,
        fill: true
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { labels: { color: "#FFF8E7" } } },
      scales: {
        x: { ticks: { color: "#B9B2F0" }, grid: { color: "rgba(185, 178, 240, 0.14)" } },
        y: { ticks: { color: "#B9B2F0" }, grid: { color: "rgba(185, 178, 240, 0.14)" } }
      }
    }
  });
}

async function handleCreateStaff(event) {
  event.preventDefault();
  if (guardDemoWrite("create staff accounts")) return;
  if (!isAdmin()) {
    showDeviceFeedback("Admin privileges required.", true);
    return;
  }

  const payload = {
    full_name: document.getElementById("staff-full-name")?.value?.trim(),
    username: document.getElementById("staff-username")?.value?.trim().toLowerCase(),
    password: document.getElementById("staff-password")?.value,
    role: document.getElementById("staff-role")?.value || "farmer"
  };

  const res = await fetch(`${API_BASE}${STAFF_CREATE_ENDPOINT}`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showDeviceFeedback(data.detail || `Staff creation failed (${res.status}).`, true);
    return;
  }

  event.target.reset();
  showDeviceFeedback("Staff account created.");
  await fetchStaff();
}

async function submitManualEntry(event) {
  event.preventDefault();
  if (guardDemoWrite("save test kit readings")) return;

  const ammoniaRaw = document.getElementById("manual-ammonia")?.value;
  const doRaw = document.getElementById("manual-do")?.value;
  const payload = {
    pond_id: Number(document.getElementById("manual-pond-id")?.value),
    ammonia_total: ammoniaRaw === "" ? null : Number(ammoniaRaw),
    dissolved_oxygen: doRaw === "" ? null : Number(doRaw),
    is_demo: false
  };

  const res = await fetch(`${API_BASE}/api/monitoring/ingest/manual`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    showDashboardError(data.detail || `Failed to save test kit readings (${res.status}).`);
    return;
  }

  showDashboardError("");
  await refreshAllData();
}

async function handlePairDevice(event) {
  event.preventDefault();
  if (guardDemoWrite("pair devices")) return;
  const payload = {
    device_id: document.getElementById("pair-device-id")?.value?.trim(),
    pairing_code: document.getElementById("pairing-code")?.value?.trim(),
    pond_id: document.getElementById("device-pond-id")?.value
  };
  const res = await fetch(`${API_BASE}/api/devices/pair`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload)
  });
  showDeviceFeedback(res.ok ? "Device paired." : "Failed to pair device.", !res.ok);
  await fetchDevices();
}

async function handleRegisterPond(event) {
  event.preventDefault();
  if (guardDemoWrite("register ponds")) return;
  if (!isAdmin()) {
    showDeviceFeedback("Admin privileges required.", true);
    return;
  }
  const payload = {
    code: document.getElementById("new-pond-code")?.value?.trim(),
    name: document.getElementById("new-pond-name")?.value?.trim(),
    growth_stage: document.getElementById("new-pond-growth-stage")?.value || "fingerlings"
  };
  const res = await fetch(`${API_BASE}/api/ponds`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(payload)
  });
  showDeviceFeedback(res.ok ? "Pond registered." : "Failed to register pond.", !res.ok);
  await fetchPonds();
}

async function refreshAllData() {
  showDashboardError("");
  const results = await Promise.allSettled([
    fetchPonds(),
    fetchDevices(),
    fetchNotifications(),
    fetchStaff(),
    fetchSecurityEvents()
  ]);
  const failed = results.filter((r) => r.status === "rejected");
  if (failed.length) {
    showDashboardError("Some farm data could not be refreshed. Check individual sections.");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  syncUserHud();
  renderReferences();
  fetchReferences();
  if (localStorage.getItem("sr_token")) {
    try {
      await loadCurrentUser();
      await refreshAllData();
      showSection("overview");
    } catch {
      logout();
    }
  }
});