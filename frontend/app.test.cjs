/* Unit tests for frontend/app.js — run with:  node --test frontend/
 *
 * The dashboard script is a browser IIFE-free file, so it is evaluated here in
 * a vm context with a small DOM shim. No dependencies beyond Node's built-in
 * test runner are required.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const APP_SOURCE = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");

/** Minimal classList / element stubs for the handful of DOM calls app.js makes. */
function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (name) => set.add(name),
    remove: (name) => set.delete(name),
    contains: (name) => set.has(name),
    toggle: (name, force) => (force === undefined ? set.has(name) ? set.delete(name) : set.add(name) : force ? set.add(name) : set.delete(name)),
    toArray: () => [...set]
  };
}

function makeElement(id, extra = {}) {
  return {
    id,
    value: "",
    textContent: "",
    innerHTML: "",
    className: "",
    dataset: {},
    classList: makeClassList(),
    attributes: {},
    href: "",
    download: "",
    click() { this.clicked = true; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] ?? null; },
    querySelectorAll: () => [],
    ...extra
  };
}

/** Build a fresh browser-ish sandbox and return helpers for driving app.js. */
function createSandbox({ fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ items: [] }) }), localStorageSeed = {} } = {}) {
  const elements = new Map();
  const listeners = new Map();
  const windowListeners = new Map();

  const getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, makeElement(id));
    return elements.get(id);
  };

  const document = {
    getElementById,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => makeElement(`created-${tag}`),
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    body: makeElement("body")
  };

  const storage = new Map(Object.entries(localStorageSeed));
  const localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key)
  };

  const window = {
    API_BASE: "",
    API_TIMEOUT_MS: 10000,
    API_MAX_ATTEMPTS: 3,
    API_BACKOFF_BASE_MS: 0,
    API_BACKOFF_MAX_MS: 0,
    WAKE_RETRY_STATUSES: [503],
    innerWidth: 1200,
    RAIN_TESTING: true,
    addEventListener(type, handler) {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(handler);
    },
    dispatch(type) {
      (windowListeners.get(type) || []).forEach((handler) => handler());
    }
  };

  const toasts = [];
  const downloads = [];
  const module = { exports: {} };
  const context = {
    window,
    document,
    localStorage,
    console: { log() { }, warn() { }, error() { } },
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    AbortController,
    FormData: class FormData {},
    URLSearchParams,
    fetch: fetchImpl,
    URL: {
      createObjectURL: (blob) => {
        downloads.push(blob);
        return "blob:test";
      },
      revokeObjectURL() { }
    },
    Blob: class Blob { constructor(parts) { this.parts = parts; } },
    Chart: class Chart { constructor() { this.destroyed = false; } destroy() { this.destroyed = true; } },
    structuredClone,
    module,
    exports: module.exports
  };
  context.globalThis = context;

  vm.createContext(context);
  vm.runInContext(APP_SOURCE, context, { filename: "frontend/app.js" });

  return {
    context,
    document,
    window,
    localStorage,
    elements,
    toasts,
    downloads,
    getElementById,
    moduleExports: module.exports
  };
}

test("module exports the testable entry points", () => {
  const { moduleExports } = createSandbox();
  assert.equal(typeof moduleExports.refreshAllData, "function");
  assert.equal(typeof moduleExports.exportGrowthCsv, "function");
  assert.equal(typeof moduleExports.exportTelemetryCsv, "function");
  assert.equal(typeof moduleExports.exportAlertsCsv, "function");
});

test("refreshAllData renders even when refreshPondLatest throws and shows the global error", async () => {
  const { moduleExports, document } = createSandbox();
  const { refreshAllData } = moduleExports;

  // The vm function closes over the script's internals; force the one
  // post-allSettled dependency we care about to reject by making the DOM
  // render path throw once.
  const originalQuerySelectorAll = document.querySelectorAll;
  let renderedAfterFailure = false;
  document.querySelectorAll = () => {
    throw new Error("dominant render failure");
  };
  Object.defineProperty(document, "getElementById", {
    configurable: true,
    value(id) {
      const el = makeElement(id);
      if (id === "dashboard-error") {
        Object.defineProperty(el, "textContent", {
          set(value) {
            el._text = value;
            if (String(value).includes("could not")) renderedAfterFailure = true;
          },
          get() { return el._text || ""; }
        });
      }
      return el;
    }
  });

  await refreshAllData().catch(() => { });
  document.querySelectorAll = originalQuerySelectorAll;
  assert.ok(renderedAfterFailure);
});

test("refreshAllData picks the correlation chart when chartTab is correlation", async () => {
  const { context, document } = createSandbox();
  const { refreshAllData } = context.module.exports;

  // Drive chartTab through the same module state the UI uses.
  vm.runInContext('chartTab = "correlation";', context);

  const rendered = [];
  const originalGet = document.getElementById;
  document.getElementById = (id) => {
    const el = originalGet(id);
    if (id === "correlationChart") rendered.push("correlation");
    if (id === "wqChart") rendered.push("parameter");
    return el;
  };

  await refreshAllData();
  assert.ok(rendered.includes("correlation"));
  assert.ok(!rendered.includes("parameter"));
});

test("refreshAllData shows the wake banner instead of an alarming outage error", async () => {
  const { context, elements } = createSandbox({
    fetchImpl: async () => { throw new Error("backend down"); }
  });
  const { refreshAllData } = context.module.exports;

  // A network failure is reported through the wake banner, not a global error.
  context.__errors = [];
  vm.runInContext("showDashboardError = (message) => { globalThis.__errors.push(String(message || '')); };", context);

  await refreshAllData();
  assert.ok(elements.get("wake-banner").textContent.includes("Waking backend"));
  assert.ok(
    context.__errors.every((message) => !message.includes("could not reach the API")),
    `unexpected alarming outage error, got: ${JSON.stringify(context.__errors)}`
  );
});

test("exportGrowthCsv does not download when the records request fails", async () => {
  // A 500 returns immediately; apiFetch only backs off for a waking instance.
  const { context, moduleExports } = createSandbox({
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) })
  });
  const { exportGrowthCsv } = moduleExports;

  // Seed a pond so the export reaches the fetch branch.
  vm.runInContext(
    'isDemoMode = false; selectedPondId = "7"; ponds = [{ id: 7, name: "Pond 7", pond_id_code: "P7" }];',
    context
  );

  let toasts = [];
  vm.runInContext("showToast = (message, tone) => { globalThis.__toasts.push([message, tone]); };", context);
  context.__toasts = toasts;

  await exportGrowthCsv();
  assert.equal(context.__toasts[0][0], "Export failed (500).");
  assert.equal(context.__toasts[0][1], "error");
  assert.equal(context.__toasts.length, 1);
});

test("exportGrowthCsv treats an empty result as an error toast", async () => {
  const { context, moduleExports } = createSandbox({
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ records: [] }) })
  });

  vm.runInContext(
    'isDemoMode = false; selectedPondId = "7"; ponds = [{ id: 7, name: "Pond 7", pond_id_code: "P7" }];',
    context
  );
  context.__toasts = [];
  vm.runInContext("showToast = (message, tone) => { globalThis.__toasts.push([message, tone]); };", context);

  await moduleExports.exportGrowthCsv();
  assert.match(context.__toasts[0][0], /No growth records for Pond 7/);
  assert.equal(context.__toasts[0][1], "error");
});

test("exportGrowthCsv downloads CSV rows in demo mode", async () => {
  const { context, moduleExports, downloads } = createSandbox();

  vm.runInContext(
    'isDemoMode = true; selectedPondId = "demo-1"; ponds = [demoPonds[0] ?? { id: "demo-1", name: "Demo Pond", pond_id_code: "DEMO1" }];',
    context
  );
  context.__toasts = [];
  vm.runInContext("showToast = (message, tone) => { globalThis.__toasts.push([message, tone]); };", context);

  await moduleExports.exportGrowthCsv();
  assert.equal(context.__toasts.length, 1);
  assert.match(context.__toasts[0][0], /Exported/);
  assert.equal(context.__toasts[0][1], undefined);
  assert.equal(downloads.length, 1);
  assert.match(String(downloads[0].parts[0]), /Pond ID,Pond name,Species/);
  assert.match(String(downloads[0].parts[0]), /demo \(simulated\)/);
});

test("exportGrowthCsv shows a selection error when no pond is available", async () => {
  const { context, moduleExports, document, downloads } = createSandbox();

  vm.runInContext('isDemoMode = false; selectedPondId = ""; ponds = [];', context);
  context.__toasts = [];
  vm.runInContext("showToast = (message, tone) => { globalThis.__toasts.push([message, tone]); };", context);
  document.getElementById = (id) => makeElement(id);

  await moduleExports.exportGrowthCsv();
  assert.deepEqual(Array.from(context.__toasts[0]), ["Select a pond before exporting.", "error"]);
  assert.equal(downloads.length, 0);
});

test("loadExportRecords returns null and a toast when the response is not ok", async () => {
  const { context, moduleExports } = createSandbox({
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) })
  });
  context.__toasts = [];
  vm.runInContext("showToast = (message, tone) => { globalThis.__toasts.push([message, tone]); };", context);

  const rows = await moduleExports.loadExportRecords("/api/x", null, "records");
  assert.equal(rows, null);
  assert.deepEqual(Array.from(context.__toasts[0]), ["Export failed (500).", "error"]);
});

test("loadExportRecords surfaces the connection error toast", async () => {
  const { context, moduleExports } = createSandbox({
    fetchImpl: async () => { throw new Error("offline"); }
  });
  context.__toasts = [];
  vm.runInContext("showToast = (message, tone) => { globalThis.__toasts.push([message, tone]); };", context);

  const rows = await moduleExports.loadExportRecords("/api/x", null, "records");
  assert.equal(rows, null);
  assert.deepEqual(Array.from(context.__toasts[0]), ["Export failed. Check your connection.", "error"]);
});

test("logout clears the snooze interval", async () => {
  const { context, moduleExports } = createSandbox();
  let cleared = null;
  vm.runInContext("snoozeTickTimer = 42;", context);
  context.clearInterval = (id) => { cleared = id; };
  vm.runInContext("logout();", context);
  assert.equal(cleared, 42);
  assert.equal(vm.runInContext("snoozeTickTimer", context), null);
  assert.equal(typeof moduleExports.refreshAllData, "function");
});

test("apiFetch retries a 503 with backoff and succeeds when the backend wakes", async () => {
  let calls = 0;
  const { moduleExports } = createSandbox({
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) return { ok: false, status: 503, json: async () => ({ detail: "waking" }) };
      return { ok: true, status: 200, json: async () => ({ id: 1 }) };
    }
  });

  const result = await moduleExports.apiFetch("/api/ponds/");
  assert.equal(calls, 3);
  assert.equal(result.res.ok, true);
  assert.deepEqual(result.data, { id: 1 });
  assert.equal(result.attempts, 3);
});

test("apiFetch stops after the retry budget and reports a wake error", async () => {
  let calls = 0;
  const { moduleExports } = createSandbox({
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 503, json: async () => ({}) };
    }
  });

  const result = await moduleExports.apiFetch("/api/ponds/");
  assert.equal(calls, 3);
  assert.equal(result.res.status, 503);
  assert.equal(result.attempts, 3);
});

test("apiFetch retries network errors and then throws ApiWakeError", async () => {
  let calls = 0;
  const { moduleExports } = createSandbox({
    fetchImpl: async () => {
      calls += 1;
      throw new Error("connection refused");
    }
  });

  await assert.rejects(
    () => moduleExports.apiFetch("/api/ponds/"),
    (error) => error instanceof moduleExports.ApiWakeError && error.kind === "network"
  );
  assert.equal(calls, 3);
});

test("apiFetch does not retry a 401 or a 500", async () => {
  let calls = 0;
  const { moduleExports } = createSandbox({
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: calls === 1 ? 401 : 500, json: async () => ({}) };
    }
  });

  await moduleExports.apiFetch("/api/ponds/");
  assert.equal(calls, 1);
  await moduleExports.apiFetch("/api/ponds/");
  assert.equal(calls, 2);
});

test("apiFetch sets a JSON content type and serialises a payload", async () => {
  let seen = null;
  const { moduleExports } = createSandbox({
    fetchImpl: async (url, options) => {
      seen = { url, options };
      return { ok: true, status: 200, json: async () => ({}) };
    }
  });

  await moduleExports.apiFetch("/api/ponds/", { method: "POST", payload: { name: "Pond 1" } });
  assert.equal(seen.url, "/api/ponds/");
  assert.equal(seen.options.method, "POST");
  assert.equal(seen.options.headers["Content-Type"], "application/json");
  assert.equal(seen.options.body, JSON.stringify({ name: "Pond 1" }));
  assert.ok(seen.options.signal);
});

test("snapshot cache is scoped to the signed-in account and never written in demo mode", () => {
  const { context, moduleExports, localStorage } = createSandbox();
  vm.runInContext('currentUser = { username: "alice" }; isDemoMode = false; ponds = [{ id: 1, name: "Pond" }];', context);
  moduleExports.saveSnapshotCache();
  const alice = moduleExports.readSnapshotCache();
  assert.ok(alice);
  assert.equal(alice.scope, "snap:alice");

  // A different account on the same browser must not see alice's cache.
  vm.runInContext('currentUser = { username: "bob" };', context);
  assert.equal(moduleExports.readSnapshotCache(), null);

  // Demo mode neither reads nor writes the cache.
  vm.runInContext('isDemoMode = true; ponds = [{ id: "demo", name: "Demo" }];', context);
  moduleExports.saveSnapshotCache();
  assert.equal(moduleExports.readSnapshotCache(), null);

  // Alice's cache is still intact and untouched by the demo write.
  vm.runInContext('isDemoMode = false; currentUser = { username: "alice" };', context);
  const stillThere = moduleExports.readSnapshotCache();
  assert.equal(stillThere.ponds[0].name, "Pond");
  assert.equal(localStorage.getItem("rain_pond_snapshot_v1:snap:bob"), null);
});

test("snapshot cache is dropped when the session signs out", () => {
  const { context, moduleExports } = createSandbox();
  vm.runInContext('currentUser = { username: "alice" }; isDemoMode = false; ponds = [{ id: 1, name: "Pond" }];', context);
  moduleExports.saveSnapshotCache();
  assert.ok(moduleExports.readSnapshotCache());
  vm.runInContext("logout();", context);
  assert.equal(moduleExports.readSnapshotCache(), null);
});

test("an outage shows the cached snapshot with an age indicator, not a blank dashboard", async () => {
  const { context, elements, moduleExports } = createSandbox({
    fetchImpl: async () => { throw new Error("backend down"); }
  });
  context.__errors = [];
  vm.runInContext("showDashboardError = (message) => { globalThis.__errors.push(String(message || '')); };", context);

  // Seed a snapshot as if a prior signed-in session had seen the farm.
  vm.runInContext('currentUser = { username: "alice" }; isDemoMode = false; ponds = [{ id: 1, name: "Pond One" }];', context);
  moduleExports.saveSnapshotCache();
  vm.runInContext('ponds = []; currentUser = { username: "alice" }; isDemoMode = false;', context);

  await moduleExports.refreshAllData();

  assert.equal(vm.runInContext("ponds.length", context), 1);
  assert.equal(vm.runInContext("ponds[0].name", context), "Pond One");
  const banner = elements.get("cached-snapshot-banner");
  assert.ok(banner, "cached snapshot banner should be rendered");
  assert.equal(banner.classList.contains("hidden"), false);
  const age = elements.get("cached-snapshot-age").textContent;
  assert.match(age, /^Cached snapshot \(/);
  const copy = elements.get("cached-snapshot-copy").textContent;
  assert.match(copy, /not a live measurement/i);
  assert.match(copy, /do not use it to judge current pond safety/i);
});

test("a cold start shows the wake banner instead of an alarming error", async () => {
  const { context, elements } = createSandbox({
    fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) })
  });

  const result = await context.apiFetch("/api/ponds/");
  assert.equal(result.res.status, 503);
  const banner = elements.get("wake-banner");
  assert.ok(banner, "wake banner should exist");
  assert.equal(banner.classList.contains("hidden"), false);
  assert.match(banner.textContent, /still waking/i);
});

test("displayStatusLabel maps internal statuses to clear operator labels", () => {
  const { moduleExports } = createSandbox();
  assert.equal(moduleExports.displayStatusLabel("ENDANGERED"), "CRITICAL");
  assert.equal(moduleExports.displayStatusLabel("ALERT"), "WARNING");
  assert.equal(moduleExports.displayStatusLabel("STALE"), "STALE DATA");
  assert.equal(moduleExports.displayStatusLabel("DATA UNAVAILABLE"), "NO DATA");
  assert.equal(moduleExports.displayStatusLabel("SAFE"), "SAFE");
});

test("computeTrendStats handles empty, single, and multi-point series honestly", () => {
  const { moduleExports } = createSandbox();
  assert.equal(moduleExports.computeTrendStats([]), null);

  const single = moduleExports.computeTrendStats([{ value: 6.2 }]);
  assert.equal(single.count, 1);
  assert.equal(single.current, 6.2);
  assert.equal(single.min, null);
  assert.equal(single.max, null);
  assert.equal(single.avg, null);

  const multi = moduleExports.computeTrendStats([
    { value: 5.0 },
    { value: 7.0 },
    { value: 6.0 }
  ]);
  assert.equal(multi.count, 3);
  assert.equal(multi.current, 6.0);
  assert.equal(multi.min, 5.0);
  assert.equal(multi.max, 7.0);
  assert.equal(multi.avg, 6.0);
});

test("loadHistory reads parsed data without calling res.json() twice", async () => {
  let jsonCalls = 0;
  const { context, moduleExports } = createSandbox({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        jsonCalls += 1;
        if (jsonCalls > 1) throw new TypeError("Body has already been read");
        return [
          { value: 6.8, timestamp: "2026-12-25T10:05:00Z" },
          { value: 6.2, timestamp: "2026-12-25T10:00:00Z" },
          { value: null, timestamp: "2026-12-25T10:02:00Z" }
        ];
      }
    })
  });
  vm.runInContext("isDemoMode = false;", context);
  const series = await moduleExports.loadHistory({ id: 42 }, "Dissolved oxygen");
  assert.equal(jsonCalls, 1);
  assert.equal(series.length, 2);
  assert.equal(series[0].value, 6.2);
  assert.equal(series[1].value, 6.8);
});

test("loadHistory sets error flag on failed request instead of silently caching empty", async () => {
  const { context, moduleExports } = createSandbox({
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) })
  });
  vm.runInContext("isDemoMode = false;", context);
  const series = await moduleExports.loadHistory({ id: 99 }, "pH");
  assert.deepEqual(Array.from(series), []);
  assert.equal(vm.runInContext("lastHistoryError", context), true);
  assert.equal(vm.runInContext('historyCache.has("99|pH|24h")', context), false);
});

test("filterAndSortPonds orders by severity and filters by species, status, and search", () => {
  const { context, moduleExports } = createSandbox();
  vm.runInContext(`
    isDemoMode = true;
    ponds = [
      { id: "1", pond_id_code: "P1", name: "Alpha", fish_species: "Catfish", health_status: "SAFE", demo: { minutes: 1, readings: { "Dissolved oxygen": 6.5 } } },
      { id: "2", pond_id_code: "P2", name: "Bravo", fish_species: "Tilapia", health_status: "ENDANGERED", demo: { minutes: 1, readings: { "Dissolved oxygen": 2.1 } } },
      { id: "3", pond_id_code: "P3", name: "Charlie", fish_species: "Catfish", health_status: "ALERT", demo: { minutes: 1, readings: { "Dissolved oxygen": 4.2 } } },
      { id: "4", pond_id_code: "P4", name: "Delta", fish_species: "Tilapia", health_status: "SAFE", demo: { minutes: 300, readings: { "Dissolved oxygen": 6.0 } } }
    ];
    latestPondCache.clear();
    ponds.forEach((p) => latestPondCache.set(String(p.id), buildDemoLatest(p)));
  `, context);
  const all = vm.runInContext("ponds", context);
  const bySeverity = moduleExports.filterAndSortPonds(all, { sort: "severity" });
  assert.deepEqual(Array.from(bySeverity, (p) => p.id), ["2", "3", "4", "1"]);

  const criticalOnly = moduleExports.filterAndSortPonds(all, { status: "ENDANGERED" });
  assert.deepEqual(Array.from(criticalOnly, (p) => p.id), ["2"]);

  const staleOnly = moduleExports.filterAndSortPonds(all, { status: "STALE" });
  assert.deepEqual(Array.from(staleOnly, (p) => p.id), ["4"]);

  const catfishOnly = moduleExports.filterAndSortPonds(all, { species: "Catfish" });
  assert.deepEqual(Array.from(catfishOnly, (p) => p.id), ["3", "1"]);

  const searched = moduleExports.filterAndSortPonds(all, { query: "delta" });
  assert.deepEqual(Array.from(searched, (p) => p.id), ["4"]);
});

test("setOfflineState toggles the offline banner visibility and detail", () => {
  const { elements, moduleExports } = createSandbox();
  moduleExports.setOfflineState(true);
  assert.equal(elements.get("offline-banner").classList.contains("hidden"), false);
  assert.match(elements.get("offline-banner-detail").textContent, /cannot be updated/i);
  moduleExports.setOfflineState(false);
  assert.equal(elements.get("offline-banner").classList.contains("hidden"), true);
});

test("csvCell neutralizes formula injection and escapes commas and quotes", () => {
  const { moduleExports } = createSandbox();
  assert.equal(moduleExports.csvCell("=SUM(A1:A2)"), "'=SUM(A1:A2)");
  assert.equal(moduleExports.csvCell("+123"), "'+123");
  assert.equal(moduleExports.csvCell('hello, "world"'), '"hello, ""world"""');
  assert.equal(moduleExports.csvCell("normal"), "normal");
});

test("exportTelemetryCsv downloads readings in demo mode with simulated label", async () => {
  const { context, moduleExports, downloads } = createSandbox();
  vm.runInContext(
    'isDemoMode = true; selectedPondId = "demo-1"; ponds = [demoPonds[0]];',
    context
  );
  context.__toasts = [];
  vm.runInContext("showToast = (message, tone) => { globalThis.__toasts.push([message, tone]); };", context);
  await moduleExports.exportTelemetryCsv();
  assert.equal(downloads.length, 1);
  assert.match(String(downloads[0].parts[0]), /Pond ID,Pond name,Species/);
  assert.match(String(downloads[0].parts[0]), /demo \(simulated\)/);
  assert.match(context.__toasts[0][0], /Exported/);
});
