/* BARP — Bobot Attachment & Run Progress. vanilla JS, IndexedDB-backed, offline-first PWA. */

// ---------- Service worker ----------
// A page left open for days keeps running the code it loaded with, even after
// a new version is published. So whenever the app opens or comes back to the
// screen (and every few minutes while it's open), it asks the server which
// build is live — read from CACHE_NAME in sw.js — and if that's newer than
// this page's APP_BUILD, this page counts as out of date (stops uploading,
// asks to reload) — see appIsOutdated(). This checks the build number itself
// rather than waiting for the new service worker to take over: the app's own
// files always load fresh from the network, so by the time a new service
// worker takes over, the page is usually already the new version.
let liveBuild = 0;
async function checkLiveBuild() {
  try {
    const res = await fetch(`sw.js?check=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) return;
    const m = (await res.text()).match(/barp-v(\d+)/);
    if (!m) return;
    liveBuild = Number(m[1]);
    if (typeof renderOutdatedBanner === "function") renderOutdatedBanner();
  } catch (e) { /* offline — check again later */ }
}
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").then((reg) => {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") reg.update().catch(() => {});
      });
    }).catch(() => {});
  });
}
window.addEventListener("load", checkLiveBuild);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") checkLiveBuild(); });
window.addEventListener("online", checkLiveBuild);
setInterval(() => { if (document.visibilityState === "visible") checkLiveBuild(); }, 5 * 60 * 1000);

// ---------- IndexedDB helper ----------
const DB_NAME = "barp-db-v1";
const DB_VERSION = 6;
let dbPromise = null;

function createStores(db) {
  if (!db.objectStoreNames.contains("attachments")) {
    db.createObjectStore("attachments", { keyPath: "id", autoIncrement: true });
  }
  if (!db.objectStoreNames.contains("entries")) {
    const s = db.createObjectStore("entries", { keyPath: "id", autoIncrement: true });
    s.createIndex("byAttachment", "attachmentId");
  }
  if (!db.objectStoreNames.contains("missions")) {
    db.createObjectStore("missions", { keyPath: "id", autoIncrement: true });
  }
  // Legacy/unused: missions are now a hardcoded SEASON_MISSIONS constant in
  // app.js instead of user-editable/synced data (that data-storage approach
  // is what caused the season-mission duplication bugs). Kept as an empty
  // object store rather than removed, since deleting an IndexedDB store
  // requires a schema migration that isn't worth it for something this inert.
  if (!db.objectStoreNames.contains("missionBank")) {
    db.createObjectStore("missionBank", { keyPath: "id", autoIncrement: true });
  }
  // "runGroups" = the "Run" concept in FLL terms: one leave-and-return trip,
  // containing several missions. Not to be confused with the "runs" store
  // below, which is a whole ~2:30 Game Run (the thing with the scoreboard).
  if (!db.objectStoreNames.contains("runGroups")) {
    db.createObjectStore("runGroups", { keyPath: "id", autoIncrement: true });
  }
  if (!db.objectStoreNames.contains("runs")) {
    db.createObjectStore("runs", { keyPath: "id", autoIncrement: true });
  }
  if (!db.objectStoreNames.contains("meta")) {
    db.createObjectStore("meta", { keyPath: "key" });
  }
  // Practice Sessions was removed as a feature — drop the leftover store if present.
  if (db.objectStoreNames.contains("sessions")) {
    db.deleteObjectStore("sessions");
  }
  // The automatic pre-change snapshot system was replaced with per-delete
  // undo toasts — drop the leftover store if present.
  if (db.objectStoreNames.contains("deletionSnapshots")) {
    db.deleteObjectStore("deletionSnapshots");
  }
}

// allowRecovery=true means: if this specific database name/version conflicts
// with something already on the device, wipe just that stray database and
// recreate it fresh — there's nothing to lose from a database that has never
// successfully opened in the first place.
function tryOpenDB(allowRecovery) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => createStores(req.result);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      const err = req.error;
      if (allowRecovery && err && err.name === "VersionError") {
        const delReq = indexedDB.deleteDatabase(DB_NAME);
        delReq.onsuccess = () => { tryOpenDB(false).then(resolve, reject); };
        delReq.onerror = () => reject(err);
        delReq.onblocked = () => {
          reject(new Error("Another open tab/window with this app is blocking a required database reset — close it, then reload this page."));
        };
      } else {
        reject(err);
      }
    };
  });
}

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = tryOpenDB(true).catch((err) => { dbPromise = null; throw err; });
  return dbPromise;
}
function tx(storeNames, mode) { return openDB().then((db) => db.transaction(storeNames, mode)); }
function reqToPromise(req) {
  return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
}
async function dbGetAll(store) { const t = await tx([store], "readonly"); return reqToPromise(t.objectStore(store).getAll()); }
async function dbGet(store, key) { const t = await tx([store], "readonly"); return reqToPromise(t.objectStore(store).get(key)); }
// Stores that sync to the team's Firestore database. Every local change to
// one of their records is stamped with updatedAt, which is how team sync
// decides which copy is newest (see startFirestoreListeners).
const SYNCED_STORES = new Set(["attachments", "entries", "runGroups", "missions", "runs"]);
// Same content, ignoring sync bookkeeping (updatedAt, syncAt) and key order
// (Firestore hands fields back in its own order, so a plain JSON compare
// called identical records "different").
function recordsMatch(a, b) {
  return stableJSON(a) === stableJSON(b);
}
function stableJSON(v) {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : stableJSON(x))).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).filter((k) => k !== "updatedAt" && k !== "syncAt" && v[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${stableJSON(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
async function dbPutRaw(store, value) { const t = await tx([store], "readwrite"); return reqToPromise(t.objectStore(store).put(value)); }
// Saves a local change. For synced stores, a write that changes nothing is
// skipped (so things like renumbering on every device don't look like new
// edits), and a real change gets a fresh updatedAt.
async function dbPut(store, value) {
  if (SYNCED_STORES.has(store) && value && typeof value === "object") {
    const existing = value.id != null ? await dbGet(store, value.id) : null;
    if (existing && recordsMatch(existing, value)) { value.updatedAt = existing.updatedAt; return value.id; }
    const now = Date.now();
    value.updatedAt = existing && (existing.updatedAt || 0) >= now ? existing.updatedAt + 1 : now;
    const result = await dbPutRaw(store, value);
    scheduleTeamSync();
    return result;
  }
  return dbPutRaw(store, value);
}
// Every real local change gets pushed to the team shortly after, even from
// code paths that never called syncToTeamDrive() themselves (e.g. each tap
// during a game run) — that's what lets a teammate see and pick up an
// incomplete run. Debounced so a burst of taps is one sync, not dozens.
let teamSyncTimer = null;
function scheduleTeamSync() {
  if (teamSyncTimer) clearTimeout(teamSyncTimer);
  teamSyncTimer = setTimeout(() => { teamSyncTimer = null; if (typeof syncToTeamDrive === "function") syncToTeamDrive(); }, 1500);
}
async function dbDelete(store, key) { const t = await tx([store], "readwrite"); return reqToPromise(t.objectStore(store).delete(key)); }
async function dbGetByIndex(store, indexName, value) { const t = await tx([store], "readonly"); return reqToPromise(t.objectStore(store).index(indexName).getAll(value)); }
async function dbClear(store) { const t = await tx([store], "readwrite"); return reqToPromise(t.objectStore(store).clear()); }

// Raw reads used when building a snapshot — same as dbGetAll, kept as a
// separate name for clarity at call sites that are specifically building a
// backup rather than refreshing on-screen state.
async function dbGetAllRaw(store) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction([store], "readonly").objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function restoreFullData(data) {
  await dbClear("attachments"); await dbClear("entries"); await dbClear("missions"); await dbClear("runs"); await dbClear("meta"); await dbClear("runGroups");
  for (const a of data.attachments || []) await dbPut("attachments", a);
  for (const en of data.entries || []) await dbPut("entries", en);
  for (const m of data.missions || []) await dbPut("missions", m);
  for (const r of data.runs || []) await dbPut("runs", r);
  for (const meta of data.meta || []) await dbPut("meta", meta);
  for (const g of data.runGroups || []) await dbPut("runGroups", g);
  await initAll();
}
// Snapshot of just some stores, for an edit session's Cancel button. Only
// the stores being edited are captured, so cancelling never touches game
// runs (or anything else) saved or synced in while the session was open.
async function snapshotStores(stores) {
  const snap = { stores };
  for (const store of stores) snap[store] = await dbGetAllRaw(store);
  return snap;
}
// Puts those stores back the way the snapshot had them. Changed records are
// written back as a new change (so the revert syncs to the team too), and
// records added during the session are soft-deleted rather than wiped
// locally — wiping them would just let the cloud copy bring them back.
async function restoreStores(snap) {
  for (const store of snap.stores) {
    const before = new Map(snap[store].map((r) => [String(r.id), r]));
    for (const rec of snap[store]) await dbPut(store, rec);
    for (const cur of await dbGetAll(store)) {
      if (before.has(String(cur.id)) || cur.deleted) continue;
      cur.deleted = true;
      cur.deletedAt = Date.now();
      await dbPut(store, cur);
    }
  }
  await initAll();
  syncToTeamDrive();
}
async function snapshotCurrentData() {
  return {
    attachments: await dbGetAllRaw("attachments"),
    entries: await dbGetAllRaw("entries"),
    missions: await dbGetAllRaw("missions"),
    runs: await dbGetAllRaw("runs"),
    meta: await dbGetAllRaw("meta"),
    runGroups: await dbGetAllRaw("runGroups"),
  };
}
// Full-state snapshots taken the moment Attachments/Runs editing starts, so
// Cancel can revert every change made during the session (adds, edits,
// deletes, reorders) — not just the drag order, which is all the Save/Cancel
// buttons used to govern.
let attachmentEditSessionSnapshot = null;
let runsEditSessionSnapshot = null;

// ---------- App state ----------
const state = {
  attachments: [],
  selectedAttachmentIds: new Set(),
  filterInitialized: false,
  entries: [],
  missions: [],
  expandedBankMissions: new Set(), // which SEASON_MISSIONS rows are expanded in the read-only Missions & Tasks view
  runGroups: [], // "Run" = one leave-and-return trip, grouping several missions
  runs: [],
  expandedMissions: new Set(),
  expandedRunGroups: new Set(),
  editingAttachmentOrder: false,
  editingAllOrder: false,
  countEquipmentInspection: true, // whether new game runs get the +20 Equipment Inspection bonus
  interactiveScoringEnabled: true,
  trackRobotTrips: false, // Robot returned / Robot leaves buttons + per-mission timing in interactive scoring
  interactiveIterationsEnabled: false,
  guidedRun: null, // { run, legs, legIdx, phase, matchStartTs, ... }
};

// ---------- Visible error reporting ----------
// If a click handler throws, buttons can look "dead" (the CSS :active press
// still fires since that's pure CSS, but nothing else happens). This surfaces
// the real error on screen instead of it vanishing into the console.
function showErrorBanner(message) {
  let banner = document.getElementById("error-banner");
  if (!banner) {
    banner = document.createElement("div");
    banner.id = "error-banner";
    banner.className = "error-banner";
    banner.addEventListener("click", () => { banner.hidden = true; });
    document.body.appendChild(banner);
  }
  banner.onclick = () => { banner.hidden = true; };
  banner.textContent = "Something went wrong: " + message + " — tap to dismiss";
  banner.hidden = false;
}
async function resetLocalDatabase() {
  try {
    const db = await openDB();
    db.close();
  } catch (e) { /* nothing open yet — fine */ }
  dbPromise = null;
  const req = indexedDB.deleteDatabase(DB_NAME);
  req.onsuccess = () => location.reload();
  req.onerror = () => location.reload();
  req.onblocked = () => showErrorBanner("Close any other open tabs/windows with this app, then try again.");
}
window.addEventListener("error", (e) => showErrorBanner(e.message || String(e.error)));
window.addEventListener("unhandledrejection", (e) => showErrorBanner(e.reason?.message || String(e.reason)));

// ---------- Drag-to-reorder (SortableJS-backed) ----------
// Thin wrapper around the SortableJS library (loaded via CDN in index.html).
// `group` lets several containers share a name so items can be dragged
// between them (used for missions moving between runs / Unassigned) —
// leave it unset for a container whose items should only reorder in place
// (attachments, run groups, tasks within one mission).
const sortableInstances = new WeakMap(); // container element -> its current Sortable instance
function makeSortable(container, { group, onEnd } = {}) {
  const existing = sortableInstances.get(container);
  if (existing) { existing.destroy(); sortableInstances.delete(container); }
  const instance = Sortable.create(container, {
    handle: ".drag-handle",
    animation: 150,
    group,
    fallbackOnBody: true, // recommended by SortableJS for nested sortable lists
    swapThreshold: 0.65,
    onEnd,
  });
  sortableInstances.set(container, instance);
  return instance;
}

// ---------- Modal helpers ----------
const modalBackdrop = document.getElementById("modal-backdrop");
const modalBox = document.getElementById("modal-box");
function openModal(html) { modalBox.innerHTML = html; modalBackdrop.hidden = false; }
function closeModal() { modalBackdrop.hidden = true; modalBox.innerHTML = ""; }
modalBackdrop.addEventListener("click", (e) => {
  if (e.target === modalBackdrop && !state.guidedRun) closeModal();
});

let undoToastTimer = null;
function showUndoToast(message, onUndo) {
  let toast = document.getElementById("undo-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "undo-toast";
    toast.className = "undo-toast";
    document.body.appendChild(toast);
  }
  clearTimeout(undoToastTimer);
  toast.innerHTML = `<span>${esc(message)}</span><button type="button" id="undo-toast-btn">Undo</button><button type="button" class="toast-close-btn" id="undo-toast-close" title="Dismiss">&#10005;</button>`;
  toast.hidden = false;
  document.getElementById("undo-toast-btn").addEventListener("click", () => {
    toast.hidden = true;
    clearTimeout(undoToastTimer);
    onUndo();
  });
  document.getElementById("undo-toast-close").addEventListener("click", () => {
    toast.hidden = true;
    clearTimeout(undoToastTimer);
  });
  undoToastTimer = setTimeout(() => { toast.hidden = true; }, 8000);
}
function showSimpleToast(message) {
  let toast = document.getElementById("simple-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "simple-toast";
    toast.className = "undo-toast";
    document.body.appendChild(toast);
  }
  clearTimeout(toast._timer);
  toast.innerHTML = `<span>${esc(message)}</span><button type="button" class="toast-close-btn" id="simple-toast-close" title="Dismiss">&#10005;</button>`;
  toast.hidden = false;
  document.getElementById("simple-toast-close").addEventListener("click", () => {
    toast.hidden = true;
    clearTimeout(toast._timer);
  });
  toast._timer = setTimeout(() => { toast.hidden = true; }, 3000);
}

// ---------- Tab navigation ----------
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (state.editingAttachmentOrder || state.editingAllOrder) {
      showSimpleToast("Save or cancel your changes first");
      return;
    }
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".view").forEach((v) => (v.hidden = true));
    btn.classList.add("active");
    document.getElementById(btn.dataset.view).hidden = false;
    if (btn.dataset.view === "view-analysis") renderAnalysisTab();
  });
});

document.querySelectorAll(".settings-sidebar-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".settings-sidebar-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".settings-section").forEach((s) => (s.hidden = true));
    btn.classList.add("active");
    document.getElementById(`settings-section-${btn.dataset.settingsSection}`).hidden = false;
  });
});

// ---------- Utility ----------
// Old entries have a single entry.photo string; new ones store entry.photos
// (an array, since an iteration can now have multiple pictures) — this
// normalizes either shape into a plain array everywhere photos are read.
function getEntryPhotos(entry) {
  if (Array.isArray(entry.photos)) return entry.photos.filter(Boolean);
  if (entry.photo) return [entry.photo];
  return [];
}

function esc(str) {
  return String(str ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function fmtDate(ts) {
  const d = new Date(ts);
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
function fmtDuration(ms) {
  const totalSec = Math.round(ms / 1000);
  const m = Math.floor(totalSec / 60), s = totalSec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
function csvEscape(val) {
  const s = String(val ?? "");
  if (/[",\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}
function download(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
function parseCSV(text) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else { inQuotes = false; } }
      else field += c;
    } else {
      if (c === '"') inQuotes = true;
      else if (c === ",") { row.push(field); field = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(field); field = "";
        if (row.some((f) => f !== "")) rows.push(row);
        row = [];
      } else field += c;
    }
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// ---------- Task scoring math ----------
function taskMaxPoints(t) {
  if (t.type === "bool") return t.points || 0;
  if (t.type === "number") return (t.max || 0) * (t.pointsPerUnit || 1);
  if (t.type === "choice") return (t.options || []).reduce((mx, o) => Math.max(mx, o.points || 0), 0);
  return 0;
}
function pointsFromRawTask(t, raw) {
  if (t.type === "bool") return raw ? (t.points || 0) : 0;
  if (t.type === "number") return (Number(raw) || 0) * (t.pointsPerUnit || 1);
  if (t.type === "choice") {
    if (raw === null || raw === undefined || raw === "") return 0;
    const opt = (t.options || [])[raw];
    return opt ? (opt.points || 0) : 0;
  }
  return 0;
}
function missionMaxPoints(m) { return visibleTasks(m).reduce((sum, t) => sum + taskMaxPoints(t), 0); }
function missionScoreForRun(m, run) {
  return visibleTasks(m).reduce((sum, t) => sum + pointsFromRawTask(t, (run.rawScores || {})[t.id]), 0);
}
// Bonus points awarded for unused precision tokens at the end of a run —
// every run starts with 6, and how many are left over scores extra.
const PRECISION_TOKEN_BONUS = { 0: 0, 1: 10, 2: 15, 3: 25, 4: 35, 5: 50, 6: 50 };
function precisionTokenBonus(remaining) { return PRECISION_TOKEN_BONUS[remaining] ?? 0; }
// Reverse of the above, for importing scoresheets — bonus point values aren't
// unique (5 and 6 tokens both score 50), so ties resolve to the higher count.
function tokensFromPrecisionBonus(bonusValue) {
  const matches = Object.entries(PRECISION_TOKEN_BONUS).filter(([, v]) => v === bonusValue).map(([k]) => Number(k));
  return matches.length ? Math.max(...matches) : 0;
}
const PRECISION_TOKENS_START = 6;

// Bonus points for passing the equipment inspection (attachments fit within
// the inspection area) — asked once at the start of the run, before the
// countdown.
const EQUIPMENT_INSPECTION_BONUS = 20;

// Mission 10 ("Fragile Microhabitats") isn't assignable to a Run — it's
// tracked per-run on the side, like Precision Tokens. Each critter is worth
// 10 on its own (20 total) and lost independently the moment its icon gets
// clicked (i.e. that object was knocked down during the run) — knocking
// over just the spider only costs the spider's 10, not the snail's too.
const MISSION10_CRITTER_BONUS = 10;
const MISSION10_BONUS = MISSION10_CRITTER_BONUS * 2;
function mission10Bonus(run) {
  return (run?.mission10SpiderDown ? 0 : MISSION10_CRITTER_BONUS) + (run?.mission10SnailDown ? 0 : MISSION10_CRITTER_BONUS);
}
// Shared "Mission 10" row for the Bonuses section of both the live guided-run
// overview screen and the past-run breakdown editor — a manual fallback for
// the same spider/snail state the side widget sets during the run itself.
function mission10BonusRowHTML(run) {
  const spiderDown = !!run.mission10SpiderDown;
  const snailDown = !!run.mission10SnailDown;
  return `
    <div class="gfs-task-row gfs-task-row-wrap">
      <span class="gfs-task-name">Mission 10: Fragile Microhabitats <span class="gfs-task-pts">+${mission10Bonus(run)} / ${MISSION10_BONUS} pts</span></span>
      <div class="gfs-choice-strip">
        <button type="button" class="gfs-choice-btn${!spiderDown ? " active" : ""}" data-special="m10spider" data-val="up">&#128375;&#65039; Spider OK (+${MISSION10_CRITTER_BONUS})</button>
        <button type="button" class="gfs-choice-btn${spiderDown ? " active" : ""}" data-special="m10spider" data-val="down">&#128375;&#65039; Knocked down</button>
      </div>
      <div class="gfs-choice-strip">
        <button type="button" class="gfs-choice-btn${!snailDown ? " active" : ""}" data-special="m10snail" data-val="up">&#128012; Snail OK (+${MISSION10_CRITTER_BONUS})</button>
        <button type="button" class="gfs-choice-btn${snailDown ? " active" : ""}" data-special="m10snail" data-val="down">&#128012; Knocked down</button>
      </div>
    </div>`;
}
function bindMission10BonusRow(scopeSelector, run, onChange) {
  document.querySelectorAll(`${scopeSelector} [data-special="m10spider"]`).forEach((btn) => {
    btn.addEventListener("click", () => { run.mission10SpiderDown = btn.dataset.val === "down"; onChange(); });
  });
  document.querySelectorAll(`${scopeSelector} [data-special="m10snail"]`).forEach((btn) => {
    btn.addEventListener("click", () => { run.mission10SnailDown = btn.dataset.val === "down"; onChange(); });
  });
}

function runMaxPoints(missions) { return missions.reduce((sum, m) => sum + missionMaxPoints(m), 0) + 50 + EQUIPMENT_INSPECTION_BONUS + MISSION10_BONUS; }
function runTotal(run, missions) {
  return missions.reduce((sum, m) => sum + missionScoreForRun(m, run), 0)
    + precisionTokenBonus(run.precisionTokensRemaining ?? 0)
    + (run.equipmentInspectionPassed ? EQUIPMENT_INSPECTION_BONUS : 0)
    + mission10Bonus(run);
}
// ---- Score log + adjustable "official" cutoff ----
// Every score change made while the match clock is running is logged as
// { ms (since the match started), k (which value), v (its new value) }, on
// top of run.scoreLogBase (how everything started). Replaying that log up to
// any point rebuilds the score exactly as it stood then — which is what lets
// the 2:30 cutoff be moved after the fact (e.g. the app's clock was started a
// few seconds late, so the real buzzer went off at 2:26 on it). Edits made
// after the clock stopped (in the overview / breakdown) aren't logged: they
// only change the final score, same as before.
function flattenScoreState(s) {
  const flat = {
    tokens: s.precisionTokensRemaining ?? 0,
    inspection: !!s.equipmentInspectionPassed,
    spider: !!s.mission10SpiderDown,
    snail: !!s.mission10SnailDown,
  };
  Object.entries(s.rawScores || {}).forEach(([id, v]) => { flat["t:" + id] = v ?? null; });
  return flat;
}
function unflattenScoreState(flat) {
  const rawScores = {};
  Object.entries(flat).forEach(([k, v]) => { if (k.startsWith("t:")) rawScores[k.slice(2)] = v; });
  return {
    rawScores,
    precisionTokensRemaining: flat.tokens,
    equipmentInspectionPassed: flat.inspection,
    mission10SpiderDown: flat.spider,
    mission10SnailDown: flat.snail,
  };
}
// Appends whatever changed since the last call to the live run's score log.
// Called right before every save during a guided run.
function recordScoreChanges() {
  const gr = state.guidedRun;
  if (!gr || !Array.isArray(gr.run.scoreLog)) return;
  if (gr.run.finishedAt) { recordPostRunChanges(gr.run); return; }
  const now = flattenScoreState(gr.run);
  const prev = gr.loggedFlat || {};
  const ms = Date.now() - gr.matchStartTs;
  Object.keys(now).forEach((k) => { if (prev[k] !== now[k]) gr.run.scoreLog.push({ ms, k, v: now[k] }); });
  gr.loggedFlat = now;
}
// Changes made after the clock stopped (Final Overview, saved-run editor)
// are logged too, so they show up in the "last task counted" picker in the
// order they were entered — tasks, precision tokens, spider and snail alike.
// They're marked p:1 and timed a hair after the run's end (a millionth of a
// ms apart per entry), so they always sort after everything scored while the
// clock ran and, for a run that ended before 2:30, still fall inside it.
function recordPostRunChanges(run) {
  if (!runHasAdjustableCutoff(run)) return;
  const logged = { ...run.scoreLogBase };
  run.scoreLog.forEach((e) => { logged[e.k] = e.v; });
  const now = flattenScoreState(run);
  const changed = Object.keys(now).filter((k) => (logged[k] ?? null) !== (now[k] ?? null));
  if (!changed.length) return;
  const latest = run.scoreLog.reduce((mx, e) => Math.max(mx, e.ms || 0), run.totalTimeMs || 0);
  const ms = latest + 0.000001;
  changed.forEach((k) => run.scoreLog.push({ ms, k, v: now[k] ?? null, p: 1 }));
}
function runTimedCutoffMs(run) { return run.timedCutoffMs ?? MATCH_LENGTH_MS; }
function runHasAdjustableCutoff(run) { return Array.isArray(run.scoreLog) && !!run.scoreLogBase; }
// The score state at the official cutoff, or null when the clock never got
// past it (the run ended before then, so the final score *is* the timed one).
function runTimedState(run) {
  if (runHasAdjustableCutoff(run)) {
    const cutoff = runTimedCutoffMs(run);
    const elapsed = run.finishedAt ? (run.totalTimeMs ?? 0) : (Date.now() - (run.startedAt || 0));
    // Nothing happened after the cutoff — the whole run counts. (A cutoff
    // picked on something entered after the run still leaves out anything
    // entered after *that*.)
    if (elapsed <= cutoff && !run.scoreLog.some((e) => e.ms > cutoff)) return null;
    const flat = { ...run.scoreLogBase };
    run.scoreLog.forEach((e) => { if (e.ms <= cutoff) flat[e.k] = e.v; });
    if (run.finishedAt) applyPostRunEditsBeforeCutoff(run, flat, cutoff);
    return unflattenScoreState(flat);
  }
  // Runs saved before the score log existed: the one snapshot taken the
  // instant the buzzer went off (see handleTimeExpired).
  return run.timedSnapshot || null;
}
// Edits made after the clock stopped (Final Overview / saved-run editor)
// aren't in the score log, so replaying the log alone would leave them out
// of the timed score. A task scored or fixed that way still counts toward
// the timed score when it comes at or before the last task counted (the
// official cutoff) in the game run's Run → Mission → Task order — those
// tasks were done before the buzzer, they just got entered late.
function runTaskOrderIndex(run) {
  const idx = new Map();
  runBreakdownSections(run).forEach((sec) => sec.missions.forEach((m) => {
    orderedTasksForRun(m, run).forEach((t) => idx.set(t.id, idx.size));
  }));
  return idx;
}
function applyPostRunEditsBeforeCutoff(run, flat, cutoff) {
  const order = runTaskOrderIndex(run);
  // Position of the last task counted before the cutoff.
  let cutoffPos = -1;
  run.scoreLog.forEach((e) => {
    if (e.ms > cutoff || !e.k.startsWith("t:")) return;
    const pos = order.get(e.k.slice(2));
    if (pos != null && pos > cutoffPos) cutoffPos = pos;
  });
  if (cutoffPos < 0) return;
  // What each value was when the clock stopped, vs. what it actually is now.
  // (Entries logged after the run, p:1, are left out here on purpose: those
  // are exactly the late entries this rule is about.)
  const logged = { ...run.scoreLogBase };
  run.scoreLog.forEach((e) => { if (!e.p) logged[e.k] = e.v; });
  const now = flattenScoreState(run);
  Object.keys(now).forEach((k) => {
    if (!k.startsWith("t:") || (logged[k] ?? null) === (now[k] ?? null)) return;
    const pos = order.get(k.slice(2));
    if (pos != null && pos <= cutoffPos) flat[k] = now[k];
  });
}
function runTimedTotal(run, missions) {
  const timedState = runTimedState(run);
  return timedState ? runTotal(timedState, missions) : null;
}
// Shared "Official time cutoff" selector for the Final Overview and the
// saved-run breakdown editor: instead of picking a time, you step with ◀ / ▶
// through what was scored to choose which task was the last one done before
// the real buzzer. Pair with bindTimedCutoffControl().
function scoreEventLabel(e) {
  if (e.k.startsWith("t:")) {
    const id = e.k.slice(2);
    for (const m of state.missions) {
      const t = (m.tasks || []).find((x) => x.id === id);
      if (!t) continue;
      let val;
      if (t.type === "bool") val = e.v ? "Complete" : "Incomplete";
      else if (t.type === "number") val = String(e.v ?? 0);
      else val = e.v === null || e.v === "" || e.v === undefined ? "Not achieved" : ((t.options || [])[e.v]?.label ?? String(e.v));
      return `${m.name} — ${t.name}: ${val}`;
    }
    return "Deleted task";
  }
  if (e.k === "tokens") return `Precision tokens left: ${e.v}`;
  if (e.k === "inspection") return `Equipment Inspection: ${e.v ? "yes" : "no"}`;
  if (e.k === "spider") return `Spider ${e.v ? "knocked down" : "back up"}`;
  if (e.k === "snail") return `Snail ${e.v ? "knocked down" : "back up"}`;
  return e.k;
}
// Score log entries grouped by the moment they happened (one tap = one row).
function scoreEventGroups(run) {
  const groups = [];
  (run.scoreLog || []).forEach((e) => {
    const last = groups[groups.length - 1];
    if (last && last.ms === e.ms) last.labels.push(scoreEventLabel(e));
    else groups.push({ ms: e.ms, post: !!e.p, labels: [scoreEventLabel(e)] });
  });
  return groups;
}
function timedCutoffControlHTML(run) {
  if (!runHasAdjustableCutoff(run)) {
    return `<div class="gfs-section"><h3>Official time cutoff</h3>
      <p class="empty-sub">Choosing the 2:30 mark isn't available for game runs recorded before this feature was added.</p></div>`;
  }
  const cutoff = runTimedCutoffMs(run);
  const groups = scoreEventGroups(run);
  if (!groups.length) {
    return `<div class="gfs-section cutoff-section"><h3>Official time cutoff</h3>
      <p class="empty-sub">Nothing was scored while the clock was running.</p></div>`;
  }
  let lastIdx = -1; // -1 = nothing counted (buzzer before the first task)
  groups.forEach((g, i) => { if (g.ms <= cutoff) lastIdx = i; });
  const cur = lastIdx >= 0 ? groups[lastIdx] : null;
  const next = groups[lastIdx + 1];
  const where = (ms) => (ms <= MATCH_LENGTH_MS ? "before" : "after");
  const timeOf = (g) => (g.post ? "after the run" : fmtDuration(g.ms));
  return `<div class="gfs-section cutoff-section">
    <h3>Official time cutoff</h3>
    <p class="empty-sub cutoff-hint">Use the arrows to pick the last task done before the real 2:30 buzzer. Anything after it only counts toward the final score.</p>
    <div class="cutoff-selector">
      <button type="button" class="cutoff-arrow" data-dir="-1" title="Earlier task" ${lastIdx < 0 ? "disabled" : ""}>&#9664;</button>
      <div class="cutoff-current">
        <div class="cutoff-current-tag">Last task counted &middot; ${lastIdx + 1} of ${groups.length}</div>
        ${cur
          ? `<div class="cutoff-current-main"><span class="cutoff-row-time">${timeOf(cur)}</span> ${cur.labels.map(esc).join("<br>")}</div>
             <div class="cutoff-current-sub">${cur.post ? "entered after the clock stopped" : `${where(cur.ms)} ${fmtDuration(MATCH_LENGTH_MS)} on this app's clock`}</div>`
          : `<div class="cutoff-current-main">Nothing &mdash; the buzzer went before any task</div>`}
        ${next ? `<div class="cutoff-current-next">Next (not counted): ${timeOf(next)} ${esc(next.labels[0])}${next.labels.length > 1 ? " …" : ""}</div>` : ""}
      </div>
      <button type="button" class="cutoff-arrow" data-dir="1" title="Later task" ${lastIdx >= groups.length - 1 ? "disabled" : ""}>&#9654;</button>
    </div>
    <div class="cutoff-footer">
      <strong class="cutoff-summary">${cutoffSummaryText(run)}</strong>
      <button type="button" class="gfs-choice-btn cutoff-reset"${run.timedCutoffMs == null ? " disabled" : ""}>Reset to ${fmtDuration(MATCH_LENGTH_MS)}</button>
    </div>
  </div>`;
}
function cutoffSummaryText(run) {
  const timed = runTimedTotal(run, state.missions);
  return timed == null ? "Right now the whole run counts." : `Official score: ${timed} pts`;
}
function bindTimedCutoffControl(scopeSelector, run, onChange) {
  const scope = document.querySelector(`${scopeSelector} .cutoff-section`);
  if (!scope || !scope.querySelector(".cutoff-selector")) return;
  const rerender = () => {
    const wrap = document.createElement("div");
    wrap.innerHTML = timedCutoffControlHTML(run);
    scope.replaceWith(wrap.firstElementChild);
    bindTimedCutoffControl(scopeSelector, run, onChange);
  };
  scope.querySelectorAll(".cutoff-arrow").forEach((btn) => {
    btn.addEventListener("click", () => {
      const groups = scoreEventGroups(run);
      const cutoff = runTimedCutoffMs(run);
      let lastIdx = -1;
      groups.forEach((g, i) => { if (g.ms <= cutoff) lastIdx = i; });
      const idx = Math.max(-1, Math.min(groups.length - 1, lastIdx + Number(btn.dataset.dir)));
      run.timedCutoffMs = idx < 0 ? 0 : groups[idx].ms;
      rerender();
      onChange();
    });
  });
  scope.querySelector(".cutoff-reset").addEventListener("click", () => {
    delete run.timedCutoffMs;
    rerender();
    onChange();
  });
}
// Renders "<timed> timed · <final> final" when time ran out mid-run,
// otherwise just the plain total —
// used everywhere a run's score is shown as a single big number.
function scoreDisplayHTML(run, missions) {
  const timed = runTimedTotal(run, missions);
  const finalScore = runTotal(run, missions);
  if (timed == null) return `${finalScore}`;
  return `<span class="gfs-timer-dual">${timed} <span class="gfs-timer-sub">timed</span> &middot; ${finalScore} <span class="gfs-timer-sub">final</span></span>`;
}

// ---- Order snapshots ----
// Reordering Run groups/missions/tasks — or moving a mission to a different
// Run group — in Settings is meant to apply going forward — it shouldn't
// reshuffle how an already-scored run displays. A run remembers the order
// everything was in, and which Run group each mission belonged to, at the
// moment it was scored; these helpers apply that when rendering a saved
// run, falling back to today's live order/grouping for runs saved before
// this existed.
function captureOrderSnapshot() {
  return {
    runGroupIds: state.runGroups.slice().sort((a, b) => a.order - b.order).map((g) => g.id),
    missionIds: state.missions.slice().sort((a, b) => a.order - b.order).map((m) => m.id),
    taskIdsByMission: Object.fromEntries(state.missions.map((m) => [m.id, visibleTasks(m).map((t) => t.id)])),
    missionRunGroupId: Object.fromEntries(state.missions.map((m) => [m.id, m.runGroupId])),
    // Names are captured only as a fallback label for a Run group that's
    // since been deleted entirely (so a mission that belonged to it still
    // has something to display under) — a Run group that still exists uses
    // its current, live name, same as everywhere else in the app.
    runGroupNames: Object.fromEntries(state.runGroups.map((g) => [g.id, runGroupDisplayName(g)])),
  };
}
// Reorders `items` (run groups, missions, or one mission's tasks) to match
// the id order recorded in a run's snapshot. Anything not in the snapshot —
// added to the app after this run was scored — is appended at the end
// rather than dropped, and a run with no snapshot at all (scored before this
// feature existed) just keeps `items`' given order unchanged.
function applyOrderSnapshot(items, snapshotIds) {
  if (!snapshotIds) return items;
  const byId = new Map(items.map((x) => [x.id, x]));
  const ordered = snapshotIds.map((id) => byId.get(id)).filter(Boolean);
  items.forEach((x) => { if (!ordered.includes(x)) ordered.push(x); });
  return ordered;
}
function orderedRunGroupsForRun(run) {
  return applyOrderSnapshot(state.runGroups.slice().sort((a, b) => a.order - b.order), run.orderSnapshot?.runGroupIds);
}
function orderedTasksForRun(mission, run) {
  return applyOrderSnapshot(visibleTasks(mission), run.orderSnapshot?.taskIdsByMission?.[mission.id]);
}
// The Run-group sections for a saved run's Scores tab: which Run group each
// mission is shown under (per the snapshot, not the mission's current
// runGroupId), in the order groups and missions were in at scoring time. A
// Run group that's since been deleted still gets its own section (using its
// last-known name) rather than losing the missions that were scored under it.
function runBreakdownSections(run) {
  const snap = run.orderSnapshot;
  if (!snap) return orderedRunGroupsForRun(run).map((leg) => ({ name: runGroupDisplayName(leg), missions: getLegMissions(leg) }));
  const missionsById = new Map(state.missions.map((m) => [m.id, m]));
  const missionOrder = applyOrderSnapshot(state.missions.slice().sort((a, b) => a.order - b.order), snap.missionIds).map((m) => m.id);
  const groupOrder = applyOrderSnapshot(state.runGroups.slice().sort((a, b) => a.order - b.order).map((g) => g.id), snap.runGroupIds);
  const byGroup = new Map(groupOrder.map((id) => [id, []]));
  missionOrder.forEach((mid) => {
    const m = missionsById.get(mid);
    if (!m) return; // mission itself was deleted since — nothing to show
    const gid = snap.missionRunGroupId?.[mid] ?? m.runGroupId;
    if (!byGroup.has(gid)) byGroup.set(gid, []); // this run's group isn't in today's live list (deleted, or missing from an old snapshot) — still surface it
    byGroup.get(gid).push(m);
  });
  return [...byGroup.entries()].map(([gid, missions]) => {
    const liveGroup = state.runGroups.find((g) => g.id === gid);
    return { name: liveGroup ? runGroupDisplayName(liveGroup) : (snap.runGroupNames?.[gid] || "Deleted Run"), missions };
  });
}

// ==========================================================
// ATTACHMENTS + LOG
// ==========================================================
async function loadAttachments() {
  state.attachments = (await dbGetAll("attachments")).filter((a) => !a.deleted).sort((a, b) => (a.order ?? a.number ?? 0) - (b.order ?? b.number ?? 0));
  if (!state.filterInitialized) {
    state.selectedAttachmentIds = new Set(state.attachments.map((a) => a.id));
    state.filterInitialized = true;
  } else {
    state.selectedAttachmentIds = new Set([...state.selectedAttachmentIds].filter((id) => state.attachments.some((a) => a.id === id)));
  }
  renderAttachmentChips();
  renderAttachmentsSetup();
  await renderIterationTotal();
  await renderEntryList();
}
// Attachments that can have new iterations logged against them — a
// combined attachment has been merged into another one, so new changes
// should be logged on whatever it was combined into instead.
function loggableAttachments() { return state.attachments.filter((a) => !a.combined); }
function attachmentLabel(a) { return a.isBaseRobot ? "Base Robot" : `#${a.number} ${a.name}`; }
async function renumberAttachments() {
  // Tie-broken by createdAt then id (not just `order`) so that once every
  // device has synced the same data, they all independently compute the
  // exact same final numbering — not just "no duplicates locally" but
  // "everyone agrees on the same numbers."
  const remaining = (await dbGetAll("attachments")).filter((a) => !a.deleted && !a.isBaseRobot)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id)));
  for (const [i, a] of remaining.entries()) { a.order = i; a.number = i + 1; await dbPut("attachments", a); }
}
// Base Robot is a system-created attachment that always exists and can't be
// deleted — it's still stored in the same "attachments" store (so it can be
// picked when logging an iteration, filtered, etc.) but is excluded from
// the numbered/reorderable list and its iteration count is tracked
// separately from the main attachments total.
//
// It gets a fixed ID (rather than crypto.randomUUID()) on purpose: when a
// new device/teammate opens BARP for the first time, its local IndexedDB is
// empty, so this function runs before Firestore has had a chance to sync
// down the team's existing data — every fresh device used to independently
// create its own "Base Robot" with a random ID, and once everyone synced up
// you'd end up with one duplicate per device that ever did a first load. A
// fixed ID means every device's "first load" write lands on the exact same
// Firestore document instead of creating a new one.
const BASE_ROBOT_ID = "base-robot";
// Shared by ensureBaseRobotExists (startup) and refreshAfterRemoteChange (every
// remote sync) — the earlier fix only corrected the name locally, which the
// very next Firestore sync would silently overwrite back to the old (wrong)
// name, since that correction was never pushed back up. Calling this from
// both places, followed by syncToTeamDrive(), makes sure the fix actually
// sticks for the whole team instead of getting reverted by the next sync.
async function enforceBaseRobotName() {
  const robot = (await dbGetAll("attachments")).find((a) => a.isBaseRobot && !a.deleted);
  if (robot && robot.name !== "Base Robot") { robot.name = "Base Robot"; await dbPut("attachments", robot); }
}
// Merges any duplicate active Base Robots down to one, migrating logged
// iterations from the extras onto the survivor. Returns true if it merged
// anything. Split out from ensureBaseRobotExists so it can also run every
// time remote attachment data changes — running it only once at cold start
// (the original version of this fix) meant it almost always ran *before*
// Firestore had actually synced any duplicates down, so it could never see
// what it needed to clean up. It has to re-check on every sync, not just once.
async function dedupeBaseRobots() {
  const all = await dbGetAll("attachments");
  const activeBaseRobots = all.filter((a) => a.isBaseRobot && !a.deleted).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  if (activeBaseRobots.length <= 1) return false;
  const survivor = activeBaseRobots[0];
  survivor.name = "Base Robot";
  await dbPut("attachments", survivor);
  for (const dup of activeBaseRobots.slice(1)) {
    const dupEntries = await dbGetByIndex("entries", "byAttachment", dup.id);
    for (const e of dupEntries) { e.attachmentId = survivor.id; await dbPut("entries", e); }
    dup.deleted = true;
    dup.deletedAt = Date.now();
    await dbPut("attachments", dup);
  }
  return true;
}
async function ensureBaseRobotExists() {
  if (await dedupeBaseRobots()) return;
  const all = await dbGetAll("attachments");
  const existing = all.find((a) => a.isBaseRobot && !a.deleted);
  if (existing) {
    // The rename lock only stops future edits — this corrects a name that
    // got changed before the lock existed (or by any other stray write).
    if (existing.name !== "Base Robot") { existing.name = "Base Robot"; await dbPut("attachments", existing); }
    return;
  }
  const softDeleted = all.find((a) => a.isBaseRobot);
  if (softDeleted) {
    delete softDeleted.deleted;
    delete softDeleted.deletedAt;
    await dbPut("attachments", softDeleted);
    return;
  }
  await dbPut("attachments", {
    id: BASE_ROBOT_ID,
    order: -1,
    number: 0,
    name: "Base Robot",
    photo: null,
    isBaseRobot: true,
    createdAt: Date.now(),
  });
}
// Merges duplicate non-Base-Robot attachments that share a name (trimmed,
// case-insensitive), migrating logged iterations and run-group tags from
// the extras onto the oldest one. This is the same problem dedupeBaseRobots
// solves, generalized: two teammates working offline can each add "the
// same" attachment before either has ever synced, so nothing catches it at
// creation time — they get separate random IDs, and Firestore just ends up
// with two or three separate docs once everyone's local copies merge.
// Called both right before a push (so we never write a duplicate up in the
// first place) and after every remote attachments change (so a device that
// pulls someone else's duplicate cleans it up too).
async function dedupeAttachmentsByName() {
  const all = await dbGetAll("attachments");
  const byName = new Map();
  for (const a of all) {
    if (a.deleted || a.isBaseRobot) continue;
    const key = (a.name || "").trim().toLowerCase();
    if (!key) continue;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(a);
  }
  let mergedAny = false;
  for (const dupes of byName.values()) {
    if (dupes.length <= 1) continue;
    dupes.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const survivor = dupes[0];
    for (const dup of dupes.slice(1)) {
      const dupEntries = await dbGetByIndex("entries", "byAttachment", dup.id);
      for (const e of dupEntries) { e.attachmentId = survivor.id; await dbPut("entries", e); }
      survivor.runGroupIds = Array.from(new Set([...(survivor.runGroupIds || []), ...(dup.runGroupIds || [])]));
      if (!survivor.photo && dup.photo) survivor.photo = dup.photo;
      dup.deleted = true;
      dup.deletedAt = Date.now();
      await dbPut("attachments", dup);
    }
    await dbPut("attachments", survivor);
    mergedAny = true;
  }
  return mergedAny;
}
async function restoreDeletedAttachment(id) {
  const att = await dbGet("attachments", id);
  if (!att) return;
  delete att.deleted;
  delete att.deletedAt;
  att.restoredAt = Date.now(); // lets this restore win over older "deleted" copies during team sync
  await dbPut("attachments", att);
  const entries = await dbGetByIndex("entries", "byAttachment", id);
  for (const en of entries) {
    if (en.deletedWithAttachmentId === id) {
      delete en.deleted;
      delete en.deletedAt;
      delete en.deletedWithAttachmentId;
      await dbPut("entries", en);
    }
  }
  await renumberAttachments();
  await loadAttachments();
  syncToTeamDrive();
}

async function iterationCount(attachmentId) {
  const entries = await dbGetByIndex("entries", "byAttachment", attachmentId);
  return entries.filter((e) => !e.deleted).length;
}

async function renderIterationTotal() {
  const baseRobot = state.attachments.find((a) => a.isBaseRobot);
  const all = (await dbGetAll("entries")).filter((e) => !e.deleted);
  const baseRobotCount = baseRobot ? all.filter((e) => e.attachmentId === baseRobot.id).length : 0;
  const mainCount = all.length - baseRobotCount;
  const line = document.getElementById("iteration-total-line");
  line.textContent = mainCount ? `${mainCount} total attachment iteration${mainCount === 1 ? "" : "s"} logged` : "";
  const baseLine = document.getElementById("base-robot-iteration-total-line");
  if (baseLine) baseLine.textContent = baseRobotCount ? `${baseRobotCount} base robot iteration${baseRobotCount === 1 ? "" : "s"} logged` : "";
}

function renderAttachmentChips() {
  const wrap = document.getElementById("attachment-chips");
  wrap.innerHTML = "";
  document.getElementById("log-empty-state").hidden = state.attachments.length > 0;
  document.querySelector(".filter-row").hidden = state.attachments.length === 0;
  if (!state.attachments.length) { document.getElementById("entry-list").innerHTML = ""; document.getElementById("log-select-prompt").hidden = true; return; }

  const allBtn = document.createElement("button");
  const allSelected = state.selectedAttachmentIds.size === state.attachments.length;
  allBtn.className = "chip chip-all" + (allSelected ? " active" : "");
  allBtn.textContent = "All";
  allBtn.addEventListener("click", async () => {
    state.selectedAttachmentIds = allSelected ? new Set() : new Set(state.attachments.map((a) => a.id));
    renderAttachmentChips();
    await renderEntryList();
  });
  wrap.appendChild(allBtn);

  state.attachments.forEach((att) => {
    const chip = document.createElement("button");
    chip.className = "chip" + (state.selectedAttachmentIds.has(att.id) ? " active" : "") + (att.combined ? " chip-combined" : "");
    if (att.combined) chip.title = "Combined — history only, can't log new iterations";
    chip.innerHTML = att.isBaseRobot ? "Base Robot" : `<span class="chip-num">#${esc(att.number)}</span>${esc(att.name)}`;
    chip.addEventListener("click", async () => {
      if (state.selectedAttachmentIds.has(att.id)) state.selectedAttachmentIds.delete(att.id);
      else state.selectedAttachmentIds.add(att.id);
      renderAttachmentChips();
      await renderEntryList();
    });
    wrap.appendChild(chip);
  });
}

document.getElementById("sort-select").addEventListener("change", renderEntryList);

function entryFieldHTML(label, text) {
  return `<div class="entry-field">
    <span class="entry-field-label">${esc(label)}</span>
    <span class="entry-field-value-clamped">${esc(text)}</span>
  </div>`;
}
function entryCardHTML(entry, attachmentLabel) {
  const sizeLabel = { small: "Small change", moderate: "Moderate change", major: "Major change" }[entry.size] || "";
  const whatHTML = entry.whatChanged ? entryFieldHTML("What changed", entry.whatChanged) : "";
  const whyHTML = entry.whyChanged ? entryFieldHTML("Why changed", entry.whyChanged) : "";
  const photos = getEntryPhotos(entry);
  return `
    <div class="entry-time">
      <span class="entry-time-text">${fmtDate(entry.timestamp)}
        ${attachmentLabel ? ` &middot; <span class="entry-att-tag">${esc(attachmentLabel)}</span>` : ""}
        ${sizeLabel ? ` &middot; <span class="size-badge size-${entry.size}">${esc(sizeLabel)}</span>` : ""}
      </span>
      <button class="btn-icon entry-del-btn" data-id="${entry.id}" title="Delete">&#128465;&#65039;</button>
    </div>
    <div class="entry-body-row">
      ${photos.length ? `<div class="entry-thumb-wrap"><img src="${photos[0]}" alt="">${photos.length > 1 ? `<span class="entry-thumb-count">+${photos.length - 1}</span>` : ""}</div>` : ""}
      <div class="entry-fields">
        ${whatHTML}${whyHTML}
      </div>
    </div>`;
}

// ---- Full-detail iteration view: full-res image(s) + arrows + full text ----
function openEntryDetailView(entry, att) {
  state.entryDetail = { entry, att, photoIdx: 0 };
  renderEntryDetailView();
}
function renderEntryDetailView() {
  const { entry, att, photoIdx } = state.entryDetail;
  const photos = getEntryPhotos(entry);
  const sizeLabel = { small: "Small change", moderate: "Moderate change", major: "Major change" }[entry.size] || "";
  openGuidedFullscreen(`
    <div class="gfs-header">
      <div class="gfs-header-top">
        <button type="button" class="gfs-back-btn" id="entry-detail-back">&#8592;</button>
        <button type="button" class="brk-edit-icon-btn" id="entry-detail-edit-btn" title="Edit">&#9998;&#65039;</button>
        <div class="guided-phase-badge">${att ? (att.isBaseRobot ? "Base Robot" : esc(att.name)) : "Iteration"}</div>
      </div>
      <h2 class="gfs-mission-name">${fmtDate(entry.timestamp)}</h2>
    </div>
    <div class="gfs-body" style="overflow-y:auto;">
      ${photos.length ? `
        <div class="entry-detail-image-wrap">
          <img src="${photos[photoIdx]}" class="entry-detail-image">
          ${photos.length > 1 ? `
            <button type="button" class="entry-detail-arrow entry-detail-arrow-left" id="entry-detail-prev">&#8249;</button>
            <button type="button" class="entry-detail-arrow entry-detail-arrow-right" id="entry-detail-next">&#8250;</button>
            <div class="entry-detail-dots">${photos.map((_, i) => `<span class="entry-detail-dot${i === photoIdx ? " active" : ""}"></span>`).join("")}</div>
          ` : ""}
        </div>
      ` : ""}
      ${sizeLabel ? `<p class="empty-sub" style="text-align:center; margin-top:10px;"><span class="size-badge size-${entry.size}">${esc(sizeLabel)}</span></p>` : ""}
      ${entry.whatChanged ? `<div class="gfs-section"><h3>What changed</h3><p>${esc(entry.whatChanged)}</p></div>` : ""}
      ${entry.whyChanged ? `<div class="gfs-section"><h3>Why changed</h3><p>${esc(entry.whyChanged)}</p></div>` : ""}
    </div>
    <div class="gfs-footer">
      <button type="button" class="btn btn-primary btn-full" id="entry-detail-close">Close</button>
    </div>
  `);
  document.getElementById("entry-detail-back").addEventListener("click", closeGuidedFullscreen);
  document.getElementById("entry-detail-close").addEventListener("click", closeGuidedFullscreen);
  document.getElementById("entry-detail-edit-btn").addEventListener("click", () => {
    closeGuidedFullscreen();
    openRecordIterationModalClassic(entry);
  });
  if (photos.length > 1) {
    document.getElementById("entry-detail-prev").addEventListener("click", () => {
      state.entryDetail.photoIdx = (photoIdx - 1 + photos.length) % photos.length;
      renderEntryDetailView();
    });
    document.getElementById("entry-detail-next").addEventListener("click", () => {
      state.entryDetail.photoIdx = (photoIdx + 1) % photos.length;
      renderEntryDetailView();
    });
  }
}

async function renderEntryList() {
  const list = document.getElementById("entry-list");
  const prompt = document.getElementById("log-select-prompt");
  if (!state.attachments.length) { list.innerHTML = ""; prompt.hidden = true; return; }
  if (!state.selectedAttachmentIds.size) { list.innerHTML = ""; prompt.hidden = false; return; }
  prompt.hidden = true;

  const attById = Object.fromEntries(state.attachments.map((a) => [a.id, a]));
  const allEntries = await dbGetAll("entries");
  let entries = allEntries.filter((e) => !e.deleted && state.selectedAttachmentIds.has(e.attachmentId));

  const sortMode = document.getElementById("sort-select").value;
  if (sortMode === "name") {
    entries.sort((a, b) => {
      const an = attById[a.attachmentId]?.name || "", bn = attById[b.attachmentId]?.name || "";
      return an.localeCompare(bn) || b.timestamp - a.timestamp;
    });
  } else {
    entries.sort((a, b) => b.timestamp - a.timestamp);
  }

  list.innerHTML = "";
  if (!entries.length) {
    list.innerHTML = `<p class="empty-sub">No iterations recorded yet for the selected attachment${state.selectedAttachmentIds.size === 1 ? "" : "s"}. Tap + Record Iteration above to log your first change.</p>`;
    return;
  }
  const showTag = state.selectedAttachmentIds.size > 1 || state.attachments.length > 1;
  entries.forEach((entry) => {
    const att = attById[entry.attachmentId];
    const card = document.createElement("div");
    card.className = "entry-card entry-card-clickable";
    card.innerHTML = entryCardHTML(entry, showTag ? (att ? (att.isBaseRobot ? "Base Robot" : `#${att.number} ${att.name}`) : "deleted attachment") : null);
    card.addEventListener("click", () => openEntryDetailView(entry, att));
    card.querySelector(".entry-del-btn").addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!confirm("This removes the entry from the log. You can restore it any time from Settings → Recently Deleted.")) return;
      entry.deleted = true;
      entry.deletedAt = Date.now();
      await dbPut("entries", entry);
      await renderEntryList();
      await renderIterationTotal();
      renderAttachmentsSetup();
      syncToTeamDrive();
      showUndoToast("Entry deleted.", () => restoreDeletedEntry(entry));
    });
    list.appendChild(card);
  });
}

// ---- Attachment management (Setup tab) ----
document.getElementById("btn-record-iteration").addEventListener("click", () => openRecordIterationModal());

function renderAttachmentsSetup() {
  const list = document.getElementById("attachment-setup-list");
  const editing = state.editingAttachmentOrder;
  renderAttachmentOrderToolbar();

  const realAttachments = state.attachments.filter((a) => !a.isBaseRobot);

  (async () => {
    list.innerHTML = "";
    if (!realAttachments.length) {
      list.innerHTML = `<p class="empty-sub">No attachments yet.${editing ? "" : " Tap Edit to add one."}</p>`;
      return;
    }
    if (editing) {
      // Older versions made `list` itself sortable; make sure no stale instance lingers on it.
      const stale = sortableInstances.get(list);
      if (stale) { stale.destroy(); sortableInstances.delete(list); }
      // Only active attachments are in the reorderable list — combined ones
      // are listed below it (edit/delete only) so they can still be
      // un-combined, but they don't take up numbered/draggable slots.
      const activeAtts = realAttachments.filter((a) => !a.combined);
      const combinedAtts = realAttachments.filter((a) => a.combined);
      const sortableEl = document.createElement("div");
      sortableEl.id = "att-sortable";
      sortableEl.className = "mission-list"; // same flex column + gap the rows had when they sat directly in the list
      list.appendChild(sortableEl);
      const wireRow = (row, att) => {
        row.querySelector('[data-act="edit"]').addEventListener("click", () => openAttachmentModal(att));
        row.querySelector('[data-act="del"]').addEventListener("click", async () => {
          if (!confirm(`Delete "${att.name}" and everything logged under it?`)) return;
          await persistPendingAttachmentOrder();
          const entries = await dbGetByIndex("entries", "byAttachment", att.id);
          const now = Date.now();
          for (const en of entries) { if (!en.deleted) { en.deleted = true; en.deletedAt = now; en.deletedWithAttachmentId = att.id; await dbPut("entries", en); } }
          att.deleted = true;
          att.deletedAt = now;
          await dbPut("attachments", att);
          await renumberAttachments();
          await loadAttachments();
          syncToTeamDrive();
          showUndoToast(`Deleted "${att.name}".`, async () => {
            await restoreDeletedAttachment(att.id);
          });
        });
      };
      for (const [idx, att] of activeAtts.entries()) {
        const row = document.createElement("div");
        row.dataset.idx = idx;
        row.dataset.attId = String(att.id);
        row.className = "mission-row";
        row.innerHTML = `
          <span class="drag-handle">&#9776;</span>
          <span class="drag-num">#${idx + 1}</span>
          <div class="m-info"><div class="m-name">${esc(att.name)}</div></div>
          ${orderArrowsHTML(false, false)}
          <button class="btn-icon" data-act="edit">&#9998;&#65039;</button>
          <button class="btn-icon" data-act="del">&#128465;&#65039;</button>
        `;
        wireRow(row, att);
        wireOrderArrows(row, (dir) => {
          const sibling = dir < 0 ? row.previousElementSibling : row.nextElementSibling;
          if (!sibling) return;
          if (dir < 0) sortableEl.insertBefore(row, sibling); else sortableEl.insertBefore(sibling, row);
          refreshAttachmentRowNumbers();
        });
        sortableEl.appendChild(row);
      }
      // Numbers + which arrows are disabled both depend on position, so
      // recompute them after every move (arrow tap or drag).
      const refreshAttachmentRowNumbers = () => {
        const rows = [...sortableEl.querySelectorAll(":scope > [data-att-id]")];
        rows.forEach((r, i) => {
          r.querySelector(".drag-num").textContent = `#${i + 1}`;
          r.querySelector('.order-arrows [data-act="up"]').disabled = i === 0;
          r.querySelector('.order-arrows [data-act="down"]').disabled = i === rows.length - 1;
        });
      };
      refreshAttachmentRowNumbers();
      if (combinedAtts.length) {
        const divider = document.createElement("div");
        divider.className = "attachment-section-divider";
        divider.textContent = "Combined / no longer separate";
        list.appendChild(divider);
        for (const att of combinedAtts) {
          const row = document.createElement("div");
          row.className = "mission-row attachment-row-combined";
          row.style.marginBottom = "8px";
          row.innerHTML = `
            <div class="m-info"><div class="m-name">${esc(att.name)}</div></div>
            <button class="btn-icon" data-act="edit">&#9998;&#65039;</button>
            <button class="btn-icon" data-act="del">&#128465;&#65039;</button>
          `;
          wireRow(row, att);
          list.appendChild(row);
        }
      }
      if (activeAtts.length) {
        makeSortable(sortableEl, {
          onEnd: refreshAttachmentRowNumbers,
        });
      }
    } else {
      // Combined attachments get their own section, grayed out, below the
      // active ones — but their logged iterations still count toward the
      // total (renderIterationTotal counts every non-base-robot entry
      // regardless of this flag, so nothing needs to change there).
      const active = realAttachments.filter((a) => !a.combined);
      const combined = realAttachments.filter((a) => a.combined);
      const attRowHTML = async (att) => {
        const count = await iterationCount(att.id);
        return `<div class="mission-row" data-att-id="${att.id}">
          ${att.photo ? `<img class="att-thumb" src="${att.photo}" alt="">` : ""}
          <div class="m-info">
            <div class="m-name">#${esc(att.number)} ${esc(att.name)}</div>
            <div class="m-sub">${count} iteration${count === 1 ? "" : "s"} logged</div>
          </div>
        </div>`;
      };
      let html = "";
      for (const att of active) html += await attRowHTML(att);
      if (combined.length) {
        html += `<div class="attachment-section-divider">Combined / no longer separate</div>`;
        for (const att of combined) html += `<div class="attachment-row-combined">${await attRowHTML(att)}</div>`;
      }
      list.innerHTML = html || `<p class="empty-sub">No attachments yet. Tap Edit to add one.</p>`;
    }
  })();
}

function renderAttachmentOrderToolbar() {
  const el = document.getElementById("attachment-order-toolbar-top");
  const editing = state.editingAttachmentOrder;
  el.innerHTML = editing
    ? `<div class="edit-mode-toolbar">
         <button type="button" class="btn btn-amber btn-sm" id="btn-add-attachment">+ Attachment</button>
         <div class="btn-group"><button type="button" class="btn btn-ghost btn-sm" id="btn-cancel-order-attachments">Cancel</button><button type="button" class="btn btn-primary btn-sm" id="btn-save-order-attachments">Save</button></div>
       </div>`
    : `<button type="button" class="btn btn-ghost btn-sm" id="btn-edit-order-attachments">&#9998;&#65039; Edit</button>`;
  wireAttachmentOrderToolbar();
}

// Writes whatever order the rows currently sit in (in the DOM) to the DB.
// Called on Save, and also before a rename/edit modal saves — otherwise the
// modal's reload-from-DB throws away a drag the user hasn't "Saved" yet.
async function persistPendingAttachmentOrder() {
  if (!state.editingAttachmentOrder) return;
  const sortable = document.getElementById("att-sortable");
  if (!sortable) return;
  const activeIds = [...sortable.querySelectorAll("[data-att-id]")].map((row) => row.dataset.attId);
  if (!activeIds.length && !state.attachments.some((a) => !a.isBaseRobot && a.combined)) return;
  // Combined attachments aren't in the reorder list, so they keep their
  // relative order and are numbered after the active ones.
  const combinedIds = state.attachments
    .filter((a) => !a.isBaseRobot && a.combined && !activeIds.includes(String(a.id)))
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((a) => String(a.id));
  [...activeIds, ...combinedIds].forEach((id, idx) => {
    const att = state.attachments.find((a) => String(a.id) === id);
    if (att) { att.order = idx; att.number = idx + 1; }
  });
  for (const att of state.attachments) await dbPut("attachments", att);
}

function wireAttachmentOrderToolbar() {
  const addBtn = document.getElementById("btn-add-attachment");
  if (addBtn) addBtn.addEventListener("click", () => openAttachmentModal(null));
  const editBtn = document.getElementById("btn-edit-order-attachments");
  if (editBtn) editBtn.addEventListener("click", async () => {
    attachmentEditSessionSnapshot = await snapshotStores(["attachments", "entries"]);
    state.editingAttachmentOrder = true;
    renderAttachmentsSetup();
  });
  const cancelBtn = document.getElementById("btn-cancel-order-attachments");
  if (cancelBtn) cancelBtn.addEventListener("click", async () => {
    state.editingAttachmentOrder = false;
    if (attachmentEditSessionSnapshot) {
      await restoreStores(attachmentEditSessionSnapshot);
      attachmentEditSessionSnapshot = null;
    } else {
      state.attachments = (await dbGetAll("attachments")).sort((a, b) => (a.order ?? a.number ?? 0) - (b.order ?? b.number ?? 0));
      renderAttachmentsSetup();
    }
  });
  const saveBtn = document.getElementById("btn-save-order-attachments");
  if (saveBtn) saveBtn.addEventListener("click", async () => {
    await persistPendingAttachmentOrder();
    attachmentEditSessionSnapshot = null;
    state.editingAttachmentOrder = false;
    await loadAttachments();
    syncToTeamDrive();
  });
}

function openAttachmentModal(att) {
  const isEdit = !!att;
  let pendingAttPhoto = isEdit ? (att.photo || null) : null;
  openModal(`
    <h2>${isEdit ? (att.isBaseRobot ? "Edit Base Robot" : "Edit attachment") : "New attachment"}</h2>
    <div class="field"><label>Name</label><input class="text-input" id="m-att-name" type="text" value="${isEdit ? (att.isBaseRobot ? "Base Robot" : esc(att.name)) : ""}" placeholder="e.g. Coral claw" ${att && att.isBaseRobot ? "disabled" : ""}></div>
    <div class="field">
      <label>Picture (optional)</label>
      <div class="photo-preview-wrap" id="att-photo-preview-wrap">${pendingAttPhoto ? `<img class="photo-preview" src="${pendingAttPhoto}">` : ""}</div>
      <div class="camera-view" id="att-camera-view" hidden>
        <video id="att-camera-video" autoplay playsinline muted></video>
        <div class="camera-controls">
          <button type="button" class="btn btn-ghost" id="att-camera-cancel">Cancel</button>
          <button type="button" class="btn btn-primary" id="att-camera-capture">Capture</button>
        </div>
      </div>
      <div class="btn-group" id="att-photo-btn-group">
        <button type="button" class="btn btn-amber" id="att-btn-take-photo">&#128247; Take Photo</button>
        <button type="button" class="btn btn-ghost" id="att-btn-choose-photo">Choose from files</button>
      </div>
      <input type="file" accept="image/*" id="m-att-photo" hidden>
    </div>
    ${!(att && att.isBaseRobot) ? `
    <div class="field">
      <label class="checkbox-row checkbox-row-standalone">
        <input type="checkbox" id="m-att-combined" ${isEdit && att.combined ? "checked" : ""}> Combined into another attachment (no longer used on its own)
      </label>
      <p class="empty-sub" style="margin:6px 0 0;">Grays it out and moves it into its own section — iterations already logged under it still count toward the total.</p>
    </div>` : ""}
    <div class="modal-actions">
      <button class="btn btn-ghost" id="m-cancel" type="button">Cancel</button>
      <button class="btn btn-primary" id="m-save" type="button">Save</button>
    </div>
  `);
  const attCameraIds = { view: "att-camera-view", video: "att-camera-video", btnGroup: "att-photo-btn-group", previewWrap: "att-photo-preview-wrap" };
  document.getElementById("m-cancel").addEventListener("click", () => { stopCamera(); closeModal(); });
  document.getElementById("att-btn-choose-photo").addEventListener("click", () => document.getElementById("m-att-photo").click());
  document.getElementById("att-btn-take-photo").addEventListener("click", () => openCamera(attCameraIds, (dataUrl) => { pendingAttPhoto = dataUrl; }));
  document.getElementById("att-camera-cancel").addEventListener("click", () => stopCamera());
  document.getElementById("att-camera-capture").addEventListener("click", () => capturePhoto());
  document.getElementById("m-att-photo").addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    pendingAttPhoto = await resizeImageToDataURL(file, 900, 0.72);
    document.getElementById("att-photo-preview-wrap").innerHTML = `<img class="photo-preview" src="${pendingAttPhoto}">`;
  });
  document.getElementById("m-save").addEventListener("click", async () => {
    stopCamera();
    const name = (att && att.isBaseRobot) ? "Base Robot" : document.getElementById("m-att-name").value.trim();
    if (!name) { alert("Give this attachment a name."); return; }
    await persistPendingAttachmentOrder();
    const record = isEdit ? att : { id: crypto.randomUUID(), order: state.attachments.length, number: state.attachments.length + 1 };
    record.name = name;
    record.photo = pendingAttPhoto;
    const combinedEl = document.getElementById("m-att-combined");
    if (combinedEl) record.combined = combinedEl.checked;
    if (!isEdit) record.createdAt = Date.now();
    const id = await dbPut("attachments", record);
    if (!isEdit) { state.selectedAttachmentIds.add(id); await renumberAttachments(); }
    closeModal();
    await loadAttachments();
    syncToTeamDrive();
  });
}

// ---- Record Iteration modal (attachment picker + size + what/why + photo + voice-to-text) ----
let pendingPhotos = [];
let pendingSize = "small";
let recognizer = null;

function renderPhotoStrip(wrapId, photos, onRemove) {
  const wrap = document.getElementById(wrapId);
  if (!wrap) return;
  wrap.innerHTML = photos.map((src, i) => `
    <div class="photo-strip-item">
      <img class="photo-preview" src="${src}">
      <button type="button" class="photo-strip-remove" data-idx="${i}" title="Remove">&#10005;</button>
    </div>
  `).join("");
  wrap.querySelectorAll(".photo-strip-remove").forEach((btn) => {
    btn.addEventListener("click", () => onRemove(Number(btn.dataset.idx)));
  });
}
function removeClassicPhoto(idx) {
  pendingPhotos.splice(idx, 1);
  renderPhotoStrip("photo-preview-wrap", pendingPhotos, removeClassicPhoto);
}

function openRecordIterationModal() {
  if (!loggableAttachments().length) {
    openModal(`<h2>No attachments to log</h2><p class="empty-sub">Go to Settings to add a robot attachment first. (Attachments marked as combined can't have new iterations logged.)</p>
      <div class="modal-actions"><button class="btn btn-primary" id="m-close" type="button">Got it</button></div>`);
    document.getElementById("m-close").addEventListener("click", closeModal);
    return;
  }
  if (state.interactiveIterationsEnabled) { startInteractiveIterationFlow(); return; }
  openRecordIterationModalClassic();
}

function openRecordIterationModalClassic(existingEntry) {
  const isEdit = !!existingEntry;
  pendingPhotos = isEdit ? getEntryPhotos(existingEntry) : [];
  pendingSize = isEdit ? (existingEntry.size || "small") : "small";
  // Combined attachments can't take new iterations. The one exception is
  // editing an entry that's already logged on one — keep it as an option so
  // the edit doesn't silently move the entry somewhere else.
  const choices = loggableAttachments();
  if (isEdit) {
    const current = state.attachments.find((a) => a.id === existingEntry.attachmentId);
    if (current && current.combined) choices.push(current);
  }
  if (!choices.length) { openRecordIterationModal(); return; }
  const preselected = state.selectedAttachmentIds.size === 1 ? [...state.selectedAttachmentIds][0] : null;
  const defaultAttId = isEdit ? existingEntry.attachmentId
    : (choices.some((a) => a.id === preselected) ? preselected : choices[0].id);
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  openModal(`
    <h2>${isEdit ? "Edit Iteration" : "Record Iteration"}</h2>
    <div class="field"><label>Attachment</label>
      <select class="text-input" id="ri-attachment">
        ${choices.map((a) => `<option value="${a.id}" ${a.id === defaultAttId ? "selected" : ""}>${esc(attachmentLabel(a))}${a.combined ? " (combined)" : ""}</option>`).join("")}
      </select>
    </div>
    <div class="field"><label>Size of this iteration</label>
      <div class="size-picker" id="ri-size-picker">
        <button type="button" class="size-btn${pendingSize === "small" ? " active" : ""}" data-size="small">Small<span>bug fix</span></button>
        <button type="button" class="size-btn${pendingSize === "moderate" ? " active" : ""}" data-size="moderate">Moderate<span>a real change</span></button>
        <button type="button" class="size-btn${pendingSize === "major" ? " active" : ""}" data-size="major">Major<span>strategy change</span></button>
      </div>
    </div>
    <div class="field">
      <label>Photos (optional, add as many as you want)</label>
      <div class="photo-strip" id="photo-preview-wrap"></div>
      <div class="camera-view" id="camera-view" hidden>
        <video id="camera-video" autoplay playsinline muted></video>
        <div class="camera-controls">
          <button type="button" class="btn btn-ghost" id="camera-cancel">Cancel</button>
          <button type="button" class="btn btn-primary" id="camera-capture">Capture</button>
        </div>
      </div>
      <div class="btn-group" id="photo-btn-group">
        <button type="button" class="btn btn-amber" id="btn-take-photo">&#128247; Take Photo</button>
        <button type="button" class="btn btn-ghost" id="btn-choose-photo">Choose from files</button>
      </div>
      <input type="file" accept="image/*" id="ri-photo" multiple hidden>
    </div>
    <div class="field">
      <label>What changed?</label>
      ${SpeechRec ? `<div class="voice-row"><button class="btn btn-ghost" id="m-voice-btn-1" type="button">&#127908; Dictate</button><span class="voice-status" id="m-voice-status-1"></span></div>` : ""}
      <textarea class="textarea-input" id="ri-what" placeholder="e.g. Swapped the claw's gear ratio from 1:1 to 3:1">${isEdit ? esc(existingEntry.whatChanged || "") : ""}</textarea>
    </div>
    <div class="field">
      <label>Why changed?</label>
      ${SpeechRec ? `<div class="voice-row"><button class="btn btn-ghost" id="m-voice-btn-2" type="button">&#127908; Dictate</button><span class="voice-status" id="m-voice-status-2"></span></div>` : ""}
      <textarea class="textarea-input" id="ri-why" placeholder="e.g. It was stalling under load on the last run">${isEdit ? esc(existingEntry.whyChanged || "") : ""}</textarea>
    </div>
    ${SpeechRec ? "" : `<p class="type-hint">Voice-to-text isn't supported in this browser &mdash; try Chrome on Android.</p>`}
    <div class="modal-actions">
      <button class="btn btn-ghost" id="m-cancel" type="button">Cancel</button>
      <button class="btn btn-primary" id="m-save" type="button">${isEdit ? "Save changes" : "Save entry"}</button>
    </div>
  `);
  document.getElementById("m-cancel").addEventListener("click", () => { stopRecognizer(); stopCamera(); closeModal(); });
  renderPhotoStrip("photo-preview-wrap", pendingPhotos, removeClassicPhoto); // pre-populate when editing; no-op (empty) otherwise

  document.querySelectorAll("#ri-size-picker .size-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#ri-size-picker .size-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      pendingSize = btn.dataset.size;
    });
  });

  document.getElementById("btn-choose-photo").addEventListener("click", () => document.getElementById("ri-photo").click());
  document.getElementById("ri-photo").addEventListener("change", async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    if (!files.length) return;
    for (const file of files) {
      pendingPhotos.push(await resizeImageToDataURL(file, 900, 0.72));
    }
    renderPhotoStrip("photo-preview-wrap", pendingPhotos, removeClassicPhoto);
  });

  const riCameraIds = { view: "camera-view", video: "camera-video", btnGroup: "photo-btn-group", previewWrap: "photo-preview-wrap" };
  document.getElementById("btn-take-photo").addEventListener("click", () => openCamera(riCameraIds, (dataUrl) => {
    pendingPhotos.push(dataUrl);
    renderPhotoStrip("photo-preview-wrap", pendingPhotos, removeClassicPhoto);
  }));
  document.getElementById("camera-cancel").addEventListener("click", () => stopCamera());
  document.getElementById("camera-capture").addEventListener("click", () => capturePhoto());

  if (SpeechRec) {
    document.getElementById("m-voice-btn-1").addEventListener("click", () => toggleVoiceNote(SpeechRec, "ri-what", "m-voice-status-1", "m-voice-btn-1"));
    document.getElementById("m-voice-btn-2").addEventListener("click", () => toggleVoiceNote(SpeechRec, "ri-why", "m-voice-status-2", "m-voice-btn-2"));
  }

  document.getElementById("m-save").addEventListener("click", async () => {
    stopRecognizer();
    stopCamera();
    const attachmentId = document.getElementById("ri-attachment").value;
    const whatChanged = document.getElementById("ri-what").value.trim();
    const whyChanged = document.getElementById("ri-why").value.trim();
    if (!whatChanged && !whyChanged && !pendingPhotos.length) { alert("Add a photo or a note first."); return; }
    const pickedAtt = state.attachments.find((a) => String(a.id) === String(attachmentId));
    if (pickedAtt && pickedAtt.combined && !(isEdit && String(existingEntry.attachmentId) === String(attachmentId))) {
      alert(`"${pickedAtt.name}" is combined into another attachment — log this iteration on that one instead.`);
      return;
    }
    if (isEdit) {
      existingEntry.attachmentId = attachmentId;
      existingEntry.whatChanged = whatChanged;
      existingEntry.whyChanged = whyChanged;
      existingEntry.size = pendingSize;
      existingEntry.photos = pendingPhotos;
      delete existingEntry.photo; // fully migrated to the array now that we've rewritten it
      await dbPut("entries", existingEntry);
      state.entryDetail = null; // the entry that opened the detail view may have just moved to a different attachment
      closeGuidedFullscreen();
    } else {
      await dbPut("entries", { id: crypto.randomUUID(), attachmentId, timestamp: Date.now(), photos: pendingPhotos, whatChanged, whyChanged, size: pendingSize });
    }
    state.selectedAttachmentIds.add(attachmentId);
    closeModal();
    renderAttachmentChips();
    await renderEntryList();
    await renderIterationTotal();
    renderAttachmentsSetup();
    syncToTeamDrive();
  });
}

// ---- Interactive iteration logging: one step at a time, camera-first ----
const ITER_STEPS = ["attachment", "size", "photo", "what", "why"];
function startInteractiveIterationFlow() {
  state.iterFlow = {
    step: 0,
    attachmentId: null,
    size: null,
    photos: [],
    what: "",
    why: "",
  };
  renderIterStep();
}
function renderIterStep() {
  iterStopCameraStream(); // leaving/entering any step other than photo shouldn't leave the camera running
  const step = ITER_STEPS[state.iterFlow.step];
  if (step === "attachment") renderIterAttachmentStep();
  else if (step === "size") renderIterSizeStep();
  else if (step === "photo") renderIterPhotoStep();
  else if (step === "what") renderIterWhatStep();
  else renderIterWhyStep();
}
function iterHeaderHTML(title) {
  const canBack = state.iterFlow.step > 0;
  return `<div class="gfs-header">
    <div class="gfs-header-top">
      <button type="button" class="gfs-cancel-x" id="iter-cancel" title="Cancel">&#10005;</button>
      <button type="button" class="gfs-back-btn" id="iter-back" ${canBack ? "" : "disabled"}>&#8592;</button>
      <div class="guided-phase-badge">Record Iteration</div>
    </div>
    <h2 class="gfs-mission-name">${esc(title)}</h2>
  </div>`;
}
function wireIterNav() {
  document.getElementById("iter-cancel").addEventListener("click", () => {
    if (!confirm("Discard this iteration entry?")) return;
    iterStopCameraStream();
    stopRecognizer();
    state.iterFlow = null;
    closeGuidedFullscreen();
  });
  const back = document.getElementById("iter-back");
  if (back && state.iterFlow.step > 0) {
    back.addEventListener("click", () => { state.iterFlow.step--; renderIterStep(); });
  }
}
function renderIterAttachmentStep() {
  openGuidedFullscreen(`
    ${iterHeaderHTML("Which attachment?")}
    <div class="gfs-body gfs-center">
      <div class="iter-attachment-grid">
        ${loggableAttachments().map((a) => `<button type="button" class="iter-attachment-btn${a.id === state.iterFlow.attachmentId ? " active" : ""}" data-id="${a.id}">${esc(attachmentLabel(a))}</button>`).join("")}
      </div>
    </div>
    <div class="gfs-footer"></div>
  `);
  wireIterNav();
  document.querySelectorAll(".iter-attachment-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.iterFlow.attachmentId = btn.dataset.id;
      state.iterFlow.step++;
      renderIterStep();
    });
  });
}
function renderIterSizeStep() {
  openGuidedFullscreen(`
    ${iterHeaderHTML("Size of this iteration?")}
    <div class="gfs-body gfs-center">
      <div class="size-picker size-picker-big" id="iter-size-picker">
        <button type="button" class="size-btn${state.iterFlow.size === "small" ? " active" : ""}" data-size="small">Small<span>bug fix</span></button>
        <button type="button" class="size-btn${state.iterFlow.size === "moderate" ? " active" : ""}" data-size="moderate">Moderate<span>a real change</span></button>
        <button type="button" class="size-btn${state.iterFlow.size === "major" ? " active" : ""}" data-size="major">Major<span>strategy change</span></button>
      </div>
    </div>
    <div class="gfs-footer"></div>
  `);
  wireIterNav();
  document.querySelectorAll("#iter-size-picker .size-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.iterFlow.size = btn.dataset.size;
      state.iterFlow.step++;
      renderIterStep();
    });
  });
}
async function iterStartCamera() {
  try {
    activeCameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    const video = document.getElementById("iter-camera-video");
    if (video) video.srcObject = activeCameraStream;
  } catch (err) {
    showErrorBanner("Couldn't access the camera (" + (err.message || err.name) + ") — use the upload button instead.");
  }
}
function iterStopCameraStream() {
  if (activeCameraStream) { activeCameraStream.getTracks().forEach((t) => t.stop()); activeCameraStream = null; }
}
function iterCapturePhoto() {
  const video = document.getElementById("iter-camera-video");
  if (!video || !video.videoWidth) return;
  const maxDim = 900;
  let { videoWidth: width, videoHeight: height } = video;
  if (width > height && width > maxDim) { height = Math.round(height * (maxDim / width)); width = maxDim; }
  else if (height > maxDim) { width = Math.round(width * (maxDim / height)); height = maxDim; }
  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  canvas.getContext("2d").drawImage(video, 0, 0, width, height);
  state.iterFlow.photos.push(canvas.toDataURL("image/jpeg", 0.72));
  iterStopCameraStream();
  renderIterPhotoStep(); // switch straight into the review/preview screen
}
function renderIterPhotoStep(forceCamera = false) {
  const photos = state.iterFlow.photos;
  const hasPhotos = photos.length > 0 && !forceCamera;
  openGuidedFullscreen(`
    ${iterHeaderHTML(hasPhotos ? "Review photos" : "Take a photo")}
    <div class="gfs-body gfs-center">
      ${hasPhotos ? `
        <div class="photo-strip" id="iter-photo-strip"></div>
        <button type="button" class="btn btn-ghost btn-full" id="iter-add-another-btn" style="margin-top:14px;">&#43; Add another photo</button>
      ` : `
        <div class="camera-view" id="iter-camera-view"><video id="iter-camera-video" autoplay playsinline muted></video></div>
        <div class="iter-shutter-row">
          <button type="button" class="iter-upload-btn" id="iter-upload-btn" title="Upload photos instead">&#128193;</button>
          <button type="button" class="iter-shutter-btn" id="iter-shutter-btn" title="Capture"></button>
          <span class="iter-shutter-spacer"></span>
        </div>
        <input type="file" accept="image/*" id="iter-photo-file" multiple hidden>
      `}
    </div>
    <div class="gfs-footer">
      <button type="button" class="btn btn-primary btn-full" id="iter-photo-next">${hasPhotos ? "Next" : "Skip photo"}</button>
    </div>
  `);
  wireIterNav();
  if (hasPhotos) {
    renderPhotoStrip("iter-photo-strip", photos, (idx) => {
      photos.splice(idx, 1);
      renderIterPhotoStep();
    });
    document.getElementById("iter-add-another-btn").addEventListener("click", () => renderIterPhotoStep(true));
  } else {
    iterStartCamera(); // camera opens immediately — this step is camera-first, not a choice screen
    document.getElementById("iter-shutter-btn").addEventListener("click", iterCapturePhoto);
    document.getElementById("iter-upload-btn").addEventListener("click", () => document.getElementById("iter-photo-file").click());
    document.getElementById("iter-photo-file").addEventListener("change", async (e) => {
      const files = [...e.target.files];
      e.target.value = "";
      if (!files.length) return;
      iterStopCameraStream();
      for (const file of files) state.iterFlow.photos.push(await resizeImageToDataURL(file, 900, 0.72));
      renderIterPhotoStep(); // switch straight into the review/preview screen
    });
  }
  document.getElementById("iter-photo-next").addEventListener("click", () => {
    state.iterFlow.step++;
    renderIterStep();
  });
}
function renderIterWhatStep() {
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  openGuidedFullscreen(`
    ${iterHeaderHTML("What changed?")}
    <div class="gfs-body gfs-center">
      ${SpeechRec ? `
        <button type="button" class="iter-dictate-btn" id="iter-voice-1">&#127908;<span>Dictate</span></button>
        <div class="voice-status" id="iter-voice-status-1"></div>
      ` : ""}
      <textarea class="textarea-input iter-fallback-textarea" id="iter-what" placeholder="e.g. Swapped the claw's gear ratio from 1:1 to 3:1">${esc(state.iterFlow.what)}</textarea>
    </div>
    <div class="gfs-footer">
      <button type="button" class="btn btn-primary btn-full" id="iter-what-next">Next</button>
    </div>
  `);
  wireIterNav();
  if (SpeechRec) document.getElementById("iter-voice-1").addEventListener("click", () => toggleVoiceNote(SpeechRec, "iter-what", "iter-voice-status-1", "iter-voice-1"));
  document.getElementById("iter-what-next").addEventListener("click", () => {
    stopRecognizer();
    state.iterFlow.what = document.getElementById("iter-what").value.trim();
    state.iterFlow.step++;
    renderIterStep();
  });
}
function renderIterWhyStep() {
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  openGuidedFullscreen(`
    ${iterHeaderHTML("Why changed?")}
    <div class="gfs-body gfs-center">
      ${SpeechRec ? `
        <button type="button" class="iter-dictate-btn" id="iter-voice-2">&#127908;<span>Dictate</span></button>
        <div class="voice-status" id="iter-voice-status-2"></div>
      ` : ""}
      <textarea class="textarea-input iter-fallback-textarea" id="iter-why" placeholder="e.g. It was stalling under load on the last run">${esc(state.iterFlow.why)}</textarea>
    </div>
    <div class="gfs-footer">
      <button type="button" class="btn btn-primary btn-full" id="iter-save">Save entry</button>
    </div>
  `);
  wireIterNav();
  if (SpeechRec) document.getElementById("iter-voice-2").addEventListener("click", () => toggleVoiceNote(SpeechRec, "iter-why", "iter-voice-status-2", "iter-voice-2"));
  document.getElementById("iter-save").addEventListener("click", async () => {
    stopRecognizer();
    state.iterFlow.why = document.getElementById("iter-why").value.trim();
    const { attachmentId, size, photos, what, why } = state.iterFlow;
    if (!what && !why && !photos.length) { alert("Add a photo or a note first."); return; }
    if (!loggableAttachments().some((a) => String(a.id) === String(attachmentId))) {
      alert("That attachment is combined (or was removed) — pick a different one.");
      state.iterFlow.step = 0;
      renderIterStep();
      return;
    }
    await dbPut("entries", { id: crypto.randomUUID(), attachmentId, timestamp: Date.now(), photos, whatChanged: what, whyChanged: why, size });
    state.selectedAttachmentIds.add(attachmentId);
    state.iterFlow = null;
    closeGuidedFullscreen();
    renderAttachmentChips();
    await renderEntryList();
    await renderIterationTotal();
    renderAttachmentsSetup();
    syncToTeamDrive();
  });
}

let activeCameraStream = null;
let activeCameraIds = null;
let activeCameraCallback = null;
async function openCamera(ids, onCapture) {
  activeCameraIds = ids;
  activeCameraCallback = onCapture;
  try {
    activeCameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    const video = document.getElementById(ids.video);
    video.srcObject = activeCameraStream;
    document.getElementById(ids.view).hidden = false;
    document.getElementById(ids.btnGroup).hidden = true;
  } catch (err) {
    // Permission denied, no camera, or an insecure context — fall back to the
    // regular file picker rather than leaving the person stuck.
    showErrorBanner("Couldn't access the camera (" + (err.message || err.name) + ") — use Choose from files instead.");
  }
}
function stopCamera() {
  if (activeCameraStream) { activeCameraStream.getTracks().forEach((t) => t.stop()); activeCameraStream = null; }
  if (activeCameraIds) {
    const view = document.getElementById(activeCameraIds.view);
    const btnGroup = document.getElementById(activeCameraIds.btnGroup);
    if (view) view.hidden = true;
    if (btnGroup) btnGroup.hidden = false;
  }
}
function capturePhoto() {
  if (!activeCameraIds) return;
  const video = document.getElementById(activeCameraIds.video);
  const maxDim = 900;
  let { videoWidth: width, videoHeight: height } = video;
  if (!width || !height) return;
  if (width > height && width > maxDim) { height = Math.round(height * (maxDim / width)); width = maxDim; }
  else if (height > maxDim) { width = Math.round(width * (maxDim / height)); height = maxDim; }
  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  canvas.getContext("2d").drawImage(video, 0, 0, width, height);
  const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
  const wrap = document.getElementById(activeCameraIds.previewWrap);
  if (wrap) wrap.innerHTML = `<img class="photo-preview" src="${dataUrl}">`;
  if (activeCameraCallback) activeCameraCallback(dataUrl);
  stopCamera();
}

function resizeImageToDataURL(file, maxDim, quality) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();
    reader.onload = () => { img.src = reader.result; };
    reader.onerror = reject;
    img.onload = () => {
      let { width, height } = img;
      if (width > height && width > maxDim) { height = Math.round(height * (maxDim / width)); width = maxDim; }
      else if (height > maxDim) { width = Math.round(width * (maxDim / height)); height = maxDim; }
      const canvas = document.createElement("canvas");
      canvas.width = width; canvas.height = height;
      canvas.getContext("2d").drawImage(img, 0, 0, width, height);
      resolve(canvas.toDataURL("image/jpeg", quality));
    };
    img.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function toggleVoiceNote(SpeechRec, textareaId, statusId, btnId) {
  const statusEl = document.getElementById(statusId);
  const btn = document.getElementById(btnId);
  if (recognizer) { stopRecognizer(); return; }
  recognizer = new SpeechRec();
  recognizer.lang = "en-US"; recognizer.continuous = true; recognizer.interimResults = false;
  recognizer.onstart = () => {
    statusEl.textContent = "listening…"; statusEl.classList.add("listening");
    if (btn.classList.contains("iter-dictate-btn")) { btn.classList.add("recording"); btn.innerHTML = "&#9209;<span>Stop</span>"; }
    else btn.textContent = "⏹ Stop";
  };
  recognizer.onerror = () => { statusEl.textContent = "mic error — try again"; };
  recognizer.onend = () => {
    statusEl.classList.remove("listening"); statusEl.textContent = "stopped";
    if (btn.classList.contains("iter-dictate-btn")) { btn.classList.remove("recording"); btn.innerHTML = "&#127908;<span>Dictate</span>"; }
    else btn.textContent = "🎙 Dictate";
    recognizer = null;
  };
  recognizer.onresult = (event) => {
    let transcript = "";
    for (let i = event.resultIndex; i < event.results.length; i++) {
      if (event.results[i].isFinal) transcript += event.results[i][0].transcript + " ";
    }
    if (transcript) {
      const ta = document.getElementById(textareaId);
      ta.value = (ta.value ? ta.value + " " : "") + transcript.trim();
    }
  };
  recognizer.start();
}
function stopRecognizer() { if (recognizer) { try { recognizer.stop(); } catch (e) {} recognizer = null; } }

// ==========================================================
// MISSIONS + TASKS (Setup tab)
// ==========================================================
async function loadRunGroups() {
  state.runGroups = (await dbGetAll("runGroups")).filter((g) => !g.deleted).sort((a, b) => a.order - b.order);
  renderRunGroups();
}
// Same problem as dedupeAttachmentsByName, for Run Groups (the named legs
// under the Runs tab): merges duplicates that share a name (trimmed,
// case-insensitive — blank-named groups are skipped, since a single
// unnamed leg is a deliberate one-leg-season setup, not a duplicate),
// repointing every mission, attachment tag, and logged mission-timing that
// referenced the extras onto the oldest one before soft-deleting them.
async function dedupeRunGroupsByName() {
  const all = await dbGetAll("runGroups");
  const byName = new Map();
  for (const g of all) {
    if (g.deleted) continue;
    const key = (g.name || "").trim().toLowerCase();
    if (!key) continue;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(g);
  }
  let mergedAny = false;
  for (const dupes of byName.values()) {
    if (dupes.length <= 1) continue;
    dupes.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const survivor = dupes[0];
    for (const dup of dupes.slice(1)) {
      for (const m of await dbGetAll("missions")) {
        if (m.runGroupId === dup.id) { m.runGroupId = survivor.id; await dbPut("missions", m); }
      }
      for (const a of await dbGetAll("attachments")) {
        if ((a.runGroupIds || []).includes(dup.id)) {
          a.runGroupIds = Array.from(new Set(a.runGroupIds.map((id) => (id === dup.id ? survivor.id : id))));
          await dbPut("attachments", a);
        }
      }
      for (const r of await dbGetAll("runs")) {
        let touched = false;
        for (const mt of r.missionTimings || []) if (mt.runGroupId === dup.id) { mt.runGroupId = survivor.id; mt.runGroupName = survivor.name; touched = true; }
        if (touched) await dbPut("runs", r);
      }
      dup.deleted = true;
      dup.deletedAt = Date.now();
      await dbPut("runGroups", dup);
    }
    mergedAny = true;
  }
  return mergedAny;
}
async function restoreDeletedRunGroup(id) {
  const g = await dbGet("runGroups", id);
  if (!g) return;
  delete g.deleted;
  delete g.deletedAt;
  g.restoredAt = Date.now(); // lets this restore win over older "deleted" copies during team sync
  await dbPut("runGroups", g);
  await loadRunGroups();
  await loadMissions();
  renderRunGroups();
  syncToTeamDrive();
}

// Missions carry a global .order spanning every run group, so guided-run
// traversal and CSV export can just sort state.missions and get the right
// sequence. This recomputes it from (run-group order, mission's order within
// that group) any time the grouping structure changes.
async function recomputeGlobalMissionOrder() {
  const groups = (await dbGetAll("runGroups")).filter((g) => !g.deleted).sort((a, b) => a.order - b.order);
  const allMissions = (await dbGetAll("missions")).filter((m) => !m.deleted);
  let globalIdx = 0;
  for (const g of groups) {
    const groupMissions = allMissions.filter((m) => m.runGroupId === g.id).sort((a, b) => a.order - b.order);
    for (const m of groupMissions) { m.order = globalIdx++; await dbPut("missions", m); }
  }
  const orphans = allMissions.filter((m) => !groups.some((g) => g.id === m.runGroupId)).sort((a, b) => a.order - b.order);
  for (const m of orphans) { m.order = globalIdx++; await dbPut("missions", m); }
}

async function loadMissions() {
  state.missions = (await dbGetAll("missions")).filter((m) => !m.deleted).sort((a, b) => a.order - b.order);
  state.missions.forEach((m) => { if (!m.tasks) m.tasks = []; if (m.taskSeq === undefined) m.taskSeq = 0; });
  let anyChanged = false;
  for (const m of state.missions) {
    const synced = syncMissionFromBank(m);
    const added = autoAddNewBankTasks(m);
    if (synced || added) { await dbPut("missions", m); anyChanged = true; }
  }
  if (anyChanged) syncToTeamDrive();
}
// Season tasks added after the team had already set up its Runs. Each one is
// added once, right after its "anchor" task, to whichever Run's copy of the
// mission has that anchor — so it shows up without anyone re-adding the
// mission. The added task gets a fixed id (mission id + bank task id), so two
// devices doing this at the same moment produce the exact same record
// instead of two copies. m.autoAddedBankTasks remembers it was done, so
// removing the task from a Run afterwards keeps it removed.
const AUTO_ADD_BANK_TASKS = [
  { bankTaskId: "sm-2-t1", after: "sm-2-t0" }, // Exploding Seeds: seed collected (tracking only)
  { bankTaskId: "sm-9-t3", after: "sm-9-t2" }, // Research Platform: seed collected (tracking only)
];
function autoAddNewBankTasks(m) {
  let changed = false;
  for (const { bankTaskId, after } of AUTO_ADD_BANK_TASKS) {
    if ((m.autoAddedBankTasks || []).includes(bankTaskId)) continue;
    const tasks = m.tasks || [];
    const anchorIdx = tasks.findIndex((t) => !t.deleted && t.bankTaskId === after);
    if (anchorIdx < 0) continue; // this copy doesn't do that part of the mission
    m.autoAddedBankTasks = [...(m.autoAddedBankTasks || []), bankTaskId];
    changed = true;
    // Already on some Run (added by hand, or sitting in the trash) — leave it.
    if (state.missions.some((x) => (x.tasks || []).some((t) => t.bankTaskId === bankTaskId))) continue;
    const bt = SEASON_MISSIONS.flatMap((bm) => bm.tasks).find((t) => t.id === bankTaskId);
    if (!bt) continue;
    tasks.splice(anchorIdx + 1, 0, { ...JSON.parse(JSON.stringify(bt)), id: `${m.id}-${bankTaskId}`, bankTaskId });
    m.tasks = tasks;
  }
  return changed;
}
// Assigned missions are deep-copied from SEASON_MISSIONS when picked (see
// openPickMissionTasksModal) so each Run's copy can be scored independently,
// but each keeps a bankMissionId, and each task a bankTaskId, pointing back
// to the bank. Re-apply the bank's current name/points/max onto every
// loaded mission (and its tasks) so editing SEASON_MISSIONS — e.g. changing
// a mission's max points — propagates to every Run that already has that
// mission assigned, without having to re-add it. Record identity
// (id/order/runGroupId), completion state (rawScores, keyed by task.id),
// and deleted flags are never touched. Tasks that were never selected for a
// given Run stay that way — this only updates tasks already assigned, it
// never adds ones newly added to the bank after the fact.
function syncMissionFromBank(m) {
  const bm = SEASON_MISSIONS.find((x) => x.id === m.bankMissionId);
  if (!bm) return false; // bank mission removed/renumbered id — leave the snapshot as-is
  let changed = false;
  if (m.name !== bm.name) { m.name = bm.name; changed = true; }
  if (m.number !== bm.number) { m.number = bm.number; changed = true; }
  for (const t of m.tasks || []) {
    if (t.deleted || !t.bankTaskId) continue;
    const bt = (bm.tasks || []).find((x) => x.id === t.bankTaskId);
    if (!bt) continue; // bank task removed — leave this instance as-is
    if (t.name !== bt.name) { t.name = bt.name; changed = true; }
    if (t.type !== bt.type) { t.type = bt.type; changed = true; }
    if (t.points !== bt.points) { t.points = bt.points; changed = true; }
    if (t.max !== bt.max) { t.max = bt.max; changed = true; }
    if (t.pointsPerUnit !== bt.pointsPerUnit) { t.pointsPerUnit = bt.pointsPerUnit; changed = true; }
  }
  return changed;
}
// The season's missions, hardcoded and read-only — not stored in the
// database or synced at all, specifically so there's nothing left to
// duplicate, migrate, or get out of sync between devices. Seeded from the
// official BIOGLOW (2026-27) Robot Game Rulebook; a couple of missions
// needed hand-reconstruction because the rulebook PDF's two-column layout
// scrambled some scoring text during extraction (see notes below) — double
// check point values / task splits against the real rulebook before relying
// on this for real. If anything here needs to change, it has to be edited
// in code (ask Claude, or edit the SEASON_MISSIONS constant directly).
const SEASON_MISSIONS = [
  { id: "sm-1", number: 1, name: "Drone Survey", tasks: [
    { id: "sm-1-t0", name: "Drone no longer touching the mat", type: "bool", points: 20 },
    { id: "sm-1-t1", name: "Bonus: LiDAR map flipped, scan marker at least partly in survey area", type: "bool", points: 10 },
  ] },
  { id: "sm-2", number: 2, name: "Exploding Seeds", tasks: [
    { id: "sm-2-t0", name: "Seeds no longer touching the stalk (each)", type: "number", max: 3, pointsPerUnit: 10 }, // exact seed count unclear — verify max
    { id: "sm-2-t1", name: "Seed collected (tracking only)", type: "bool", points: 0 },
  ] },
  { id: "sm-3", number: 3, name: "Flip the Rock", tasks: [
    { id: "sm-3-t0", name: "Research flag is down", type: "bool", points: 20 },
    { id: "sm-3-t1", name: "Bonus: rock returned to original starting position", type: "bool", points: 10 },
  ] },
  { id: "sm-4", number: 4, name: "Lucky Leaves", tasks: [
    { id: "sm-4-t0", name: "One leaf completely removed from nest", type: "bool", points: 10 },
    { id: "sm-4-t1", name: "Bonus: second leaf removed + katydid in original position", type: "bool", points: 20 },
  ] },
  { id: "sm-5", number: 5, name: "Reaching Roots", tasks: [
    { id: "sm-5-t0", name: "Plant root extended", type: "choice", options: [{ label: "Partially extended", points: 10 }, { label: "Completely extended", points: 20 }] },
  ] },
  { id: "sm-6", number: 6, name: "Leafcutter Frenzy", tasks: [
    { id: "sm-6-t0", name: "Ant touching nest + leaf fragment contained (each)", type: "number", max: 4, pointsPerUnit: 10 },
  ] },
  { id: "sm-7", number: 7, name: "Humongous Fungus", tasks: [
    { id: "sm-7-t0", name: "Mycelium completely extended", type: "bool", points: 20 },
    { id: "sm-7-t1", name: "Bonus: connection with opposing team's root (up to 2)", type: "number", max: 2, pointsPerUnit: 10 },
  ] },
  { id: "sm-8", number: 8, name: "Tangled", tasks: [
    { id: "sm-8-t0", name: "Vine touching the mat", type: "bool", points: 30 },
  ] },
  { id: "sm-9", number: 9, name: "Research Platform", tasks: [
    { id: "sm-9-t0", name: "Research platform raised", type: "bool", points: 10 },
    { id: "sm-9-t1", name: "Camera trap deployed", type: "bool", points: 10 },
    { id: "sm-9-t2", name: "The seed is no longer touching the tree", type: "bool", points: 10 },
    { id: "sm-9-t3", name: "Seed collected (tracking only)", type: "bool", points: 0 },
  ] },
  // Mission 10 isn't assigned to a Run like the others — it's tracked
  // automatically per-run (like Precision Tokens) via the spider/snail
  // icons on the side widget during a Guided Run. See mission10Bonus().
  // Each critter is worth 10 on its own (max 20), lost independently —
  // knocking over just the spider only costs the spider's 10, not both.
  { id: "sm-10", number: 10, name: "Fragile Microhabitats", notAssignable: true, tasks: [
    { id: "sm-10-t0", name: "Spider undisturbed for the whole run", type: "bool", points: 10 },
    { id: "sm-10-t1", name: "Snail undisturbed for the whole run", type: "bool", points: 10 },
  ] },
  { id: "sm-11", number: 11, name: "Window to the Past", tasks: [
    { id: "sm-11-t0", name: "Root cover down, touching the mat", type: "bool", points: 20 },
    { id: "sm-11-t1", name: "Seed collected (tracking only)", type: "bool", points: 0 },
  ] },
  { id: "sm-12", number: 12, name: "Forest Elder", tasks: [
    { id: "sm-12-t0", name: "Cane completely raised, touching the tree", type: "bool", points: 20 },
    { id: "sm-12-t1", name: "Support tie around the post", type: "bool", points: 10 },
    { id: "sm-12-t2", name: "Seed collected (tracking only)", type: "bool", points: 0 },
  ] },
  { id: "sm-13", number: 13, name: "Keystone Species", tasks: [
    { id: "sm-13-t0", name: "Keystone species on restoration platform + young trees raised", type: "bool", points: 30 },
  ] },
  { id: "sm-14", number: 14, name: "Seeds of Renewal", tasks: [
    { id: "sm-14-t0", name: "Seeds contained within replantation station (each)", type: "number", max: 4, pointsPerUnit: 5 },
    { id: "sm-14-t1", name: "Bonus: seeds also touching the mat (each)", type: "number", max: 4, pointsPerUnit: 5 },
  ] },
  { id: "sm-15", number: 15, name: "Biocentric Architecture", tasks: [
    { id: "sm-15-t0", name: "Nesting canopy raised", type: "bool", points: 10 },
    { id: "sm-15-t1", name: "Garden skylight completely in", type: "bool", points: 10 },
    { id: "sm-15-t2", name: "Compost hatch completely opened, touching the mat", type: "bool", points: 10 },
    { id: "sm-15-t3", name: "Environmental bonus (compost hatch)", type: "bool", points: 10 },
  ] },
];
// Previous names of season tasks that have since been renamed (by bank task
// id) — only used so importing an older exported scoresheet still matches.
const RENAMED_TASK_OLD_NAMES = {
  "sm-15-t3": ["Environmental bonus (matches the dock's ecological need)"],
};
// A bank task is "used" once it's been copied onto some Run's mission list
// (tracked via bankTaskId on the copy) — this is what makes "only use each
// mission once" and "assign part of a mission" work: each task in the bank
// can only be claimed by one Run at a time, and a bank mission with some
// tasks claimed and others not is exactly a partially-assigned mission.
function usedBankTaskIds() {
  const used = new Set();
  for (const m of state.missions) {
    for (const t of visibleTasks(m)) {
      if (t.bankTaskId) used.add(t.bankTaskId);
    }
  }
  return used;
}
// Deleted tasks stay in mission.tasks (so they can be restored later) — every
// place that displays or scores a mission's tasks should read through this,
// not mission.tasks directly, so a soft-deleted task doesn't show up in the
// UI or count towards scoring while it's sitting in the trash.
function visibleTasks(mission) { return (mission.tasks || []).filter((t) => !t.deleted); }
async function restoreDeletedMission(id) {
  const m = await dbGet("missions", id);
  if (!m) return;
  delete m.deleted;
  delete m.deletedAt;
  m.restoredAt = Date.now(); // lets this restore win over older "deleted" copies during team sync
  await dbPut("missions", m);
  await recomputeGlobalMissionOrder();
  await loadMissions();
  renderRunGroups();
  syncToTeamDrive();
}
async function restoreDeletedTask(missionId, taskId, storeName = "missions") {
  const m = await dbGet(storeName, missionId);
  if (!m) return;
  const t = (m.tasks || []).find((tt) => tt.id === taskId);
  if (!t) return;
  delete t.deleted;
  delete t.deletedAt;
  await dbPut(storeName, m);
  await loadMissions();
  renderRunGroups();
  syncToTeamDrive();
}

function taskSubLabel(t) {
  if (t.type === "bool") return `Yes/No · ${taskMaxPoints(t)} pts`;
  if (t.type === "number") return `Count 0–${t.max} · ${t.pointsPerUnit} pt/each · max ${taskMaxPoints(t)}`;
  return `Multi-state · max ${taskMaxPoints(t)} pts`;
}

// ---- Mission Bank (season-wide mission library — read-only, hardcoded) ----

function renderMissionBank() {
  const list = document.getElementById("missionbank-list");
  if (!list) return;
  list.innerHTML = "";
  const used = usedBankTaskIds();
  SEASON_MISSIONS.forEach((m) => {
    const expanded = state.expandedBankMissions.has(m.id);
    const usedCount = m.tasks.filter((t) => used.has(t.id)).length;
    const wrap = document.createElement("div");
    wrap.dataset.bmid = m.id;
    wrap.className = "mission-group";
    wrap.innerHTML = `
      <div class="mission-row mission-group-head mission-expand-target" data-act="expand">
        <span class="mission-expand-chevron">${expanded ? "&#9660;" : "&#9654;"}</span>
        <div class="m-info">
          <div class="m-name">#${esc(m.number)} ${esc(m.name)}</div>
          <div class="m-sub">${m.tasks.length} task${m.tasks.length === 1 ? "" : "s"} &middot; max ${missionMaxPoints(m)} pts &middot; ${m.notAssignable ? "tracked automatically, like Precision Tokens (not assignable to a Run)" : (usedCount ? `${usedCount}/${m.tasks.length} assigned to a Run` : "not yet assigned")}</div>
        </div>
      </div>
      <div class="task-list" ${expanded ? "" : "hidden"}></div>
    `;
    wrap.querySelector('[data-act="expand"]').addEventListener("click", () => {
      if (expanded) state.expandedBankMissions.delete(m.id); else state.expandedBankMissions.add(m.id);
      renderMissionBank();
    });
    if (expanded) renderTaskList(wrap.querySelector(".task-list"), m, { readOnly: true });
    list.appendChild(wrap);
  });
}

// Adding a mission to a Run now pulls from the bank instead of typing a new
// one from scratch: pick a bank mission, then pick which of its still-unused
// tasks go to this Run (supports splitting one mission's tasks across
// multiple Runs — whatever's left unchecked stays available for another Run).
function openAddMissionFromBankModal(group) {
  const used = usedBankTaskIds();
  const available = SEASON_MISSIONS
    .filter((bm) => !bm.notAssignable)
    .map((bm) => ({ bm, remaining: visibleTasks(bm).filter((t) => !used.has(t.id)) }))
    .filter((x) => x.remaining.length > 0);
  if (!available.length) {
    openModal(`
      <h2>Add mission</h2>
      <p class="empty-sub">Every mission in the bank is already fully assigned to a Run. Add more missions, or free some up, in Missions &amp; Tasks first.</p>
      <div class="modal-actions"><button class="btn btn-ghost" id="m-cancel" type="button">Close</button></div>
    `);
    document.getElementById("m-cancel").addEventListener("click", closeModal);
    return;
  }
  openModal(`
    <h2>Add mission to ${esc(runGroupDisplayName(group))}</h2>
    <p class="empty-sub">Pick a mission from the bank. If it's split across Runs, you'll choose which tasks next.</p>
    <div class="iter-attachment-grid">
      ${available.map(({ bm, remaining }) => `
        <button type="button" class="iter-attachment-btn" data-bmid="${bm.id}">
          ${bm.number != null ? `#${esc(bm.number)} ` : ""}${esc(bm.name)}
          <span style="display:block; font-weight:400; font-size:0.8em; opacity:0.75;">${remaining.length}${remaining.length !== visibleTasks(bm).length ? ` of ${visibleTasks(bm).length}` : ""} task${remaining.length === 1 ? "" : "s"} available</span>
        </button>
      `).join("")}
    </div>
    <div class="modal-actions"><button class="btn btn-ghost" id="m-cancel" type="button">Cancel</button></div>
  `);
  document.getElementById("m-cancel").addEventListener("click", closeModal);
  document.querySelectorAll(".iter-attachment-grid [data-bmid]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const bm = SEASON_MISSIONS.find((x) => x.id === btn.dataset.bmid);
      openPickMissionTasksModal(bm, group);
    });
  });
}

// `existingMission` set = adding more of this bank mission's unused tasks
// onto a mission that's already in a Run, instead of creating a new one.
function openPickMissionTasksModal(bankMission, group, existingMission = null) {
  const used = usedBankTaskIds();
  const remaining = visibleTasks(bankMission).filter((t) => !used.has(t.id));
  if (!remaining.length) { showSimpleToast("Every task in this mission is already assigned to a Run."); return; }
  const targetName = group ? runGroupDisplayName(group) : "this mission";
  openModal(`
    <h2>${esc(bankMission.name)}</h2>
    <p class="empty-sub">Choose which tasks go to ${esc(targetName)}. Leave some unchecked if this mission is split across multiple Runs.</p>
    <div class="checkbox-list">
      ${remaining.map((t) => `
        <label class="checkbox-row checkbox-row-standalone">
          <input type="checkbox" checked data-tid="${t.id}"> ${esc(t.name)} <span style="opacity:0.7;">(${taskSubLabel(t)})</span>
        </label>
      `).join("")}
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" id="m-cancel" type="button">Cancel</button>
      <button class="btn btn-primary" id="m-save" type="button">Add</button>
    </div>
  `);
  document.getElementById("m-cancel").addEventListener("click", closeModal);
  document.getElementById("m-save").addEventListener("click", async () => {
    const checkedIds = Array.from(document.querySelectorAll("[data-tid]:checked")).map((el) => el.dataset.tid);
    if (!checkedIds.length) { alert("Pick at least one task."); return; }
    const selectedTasks = remaining
      .filter((t) => checkedIds.includes(t.id))
      .map((t) => ({ ...JSON.parse(JSON.stringify(t)), id: crypto.randomUUID(), bankTaskId: t.id }));
    if (existingMission) {
      existingMission.tasks = [...visibleTasks(existingMission), ...selectedTasks, ...existingMission.tasks.filter((t) => t.deleted)];
      await dbPut("missions", existingMission);
      closeModal();
      state.expandedMissions.add(existingMission.id);
      await loadMissions();
      renderRunGroups();
      syncToTeamDrive();
      return;
    }
    const record = {
      id: crypto.randomUUID(), order: 9999, runGroupId: group.id,
      number: bankMission.number, name: bankMission.name, bankMissionId: bankMission.id,
      tasks: selectedTasks, taskSeq: selectedTasks.length,
    };
    const id = await dbPut("missions", record);
    closeModal();
    state.expandedMissions.add(id);
    state.expandedRunGroups.add(group.id);
    await recomputeGlobalMissionOrder();
    await loadMissions();
    renderRunGroups();
    syncToTeamDrive();
  });
}

// ---- Runs (leave-and-return trips), each holding several missions ----

function renderOrderToolbarTop() {
  const el = document.getElementById("order-toolbar-top");
  const editing = state.editingAllOrder;
  el.innerHTML = editing
    ? `<div class="edit-mode-toolbar">
         <div class="btn-group">
           <button type="button" class="btn btn-ghost btn-sm" id="btn-import-missions">Import CSV</button>
           <button type="button" class="btn btn-amber btn-sm" id="btn-add-rungroup">+ Run</button>
         </div>
         <div class="btn-group"><button type="button" class="btn btn-ghost btn-sm" id="btn-cancel-order-all">Cancel</button><button type="button" class="btn btn-primary btn-sm" id="btn-save-order-all">Save</button></div>
       </div>`
    : `<button type="button" class="btn btn-ghost btn-sm" id="btn-edit-order-all">&#9998;&#65039; Edit</button>`;
  if (editing) {
    document.getElementById("btn-add-rungroup").addEventListener("click", () => openRunGroupModal(null));
    document.getElementById("btn-import-missions").addEventListener("click", openImportMissionsModal);
    document.getElementById("btn-save-order-all").addEventListener("click", saveAllOrder);
    document.getElementById("btn-cancel-order-all").addEventListener("click", async () => {
      state.editingAllOrder = false;
      if (runsEditSessionSnapshot) {
        await restoreStores(runsEditSessionSnapshot);
        runsEditSessionSnapshot = null;
      } else {
        await loadMissions();
        await loadRunGroups();
      }
    });
  } else {
    document.getElementById("btn-edit-order-all").addEventListener("click", async () => {
      runsEditSessionSnapshot = await snapshotStores(["runGroups", "missions"]);
      state.editingAllOrder = true;
      renderRunGroups();
    });
  }
}

async function saveAllOrder() {
  await persistPendingRunsOrder();
  await recomputeGlobalMissionOrder();
  state.editingAllOrder = false;
  runsEditSessionSnapshot = null;
  await loadMissions();
  await loadRunGroups();
  syncToTeamDrive();
}
// Copies the order rows currently sit in on screen (after any drags) into
// `state`, without touching the DB. Only rows that are actually rendered are
// read — a collapsed Run or Mission simply keeps the order it already had —
// so this is safe to call before every re-render in edit mode (expanding,
// collapsing, tapping an arrow) without losing a drag.
function syncRunsOrderFromDOM() {
  if (!state.editingAllOrder) return;
  const list = document.getElementById("rungroup-list");
  if (!list) return;
  const groupEls = [...list.querySelectorAll(":scope > [data-gid]")];
  groupEls.forEach((el, idx) => {
    const g = state.runGroups.find((x) => x.id === el.dataset.gid);
    if (g) g.order = idx;
  });
  state.runGroups.sort((a, b) => a.order - b.order);

  list.querySelectorAll(":scope > [data-gid] > .task-list, :scope > [data-unassigned] > .task-list").forEach((container) => {
    [...container.querySelectorAll(":scope > [data-mid]")].forEach((mEl, idx) => {
      const m = state.missions.find((x) => x.id === mEl.dataset.mid);
      if (m) m.order = idx;
    });
  });

  list.querySelectorAll("[data-mid]").forEach((mEl) => {
    const m = state.missions.find((x) => x.id === mEl.dataset.mid);
    if (!m) return;
    const taskEls = [...mEl.querySelectorAll(":scope > .task-list > [data-tid]")];
    if (!taskEls.length) return;
    const reordered = taskEls.map((te) => m.tasks.find((t) => t.id === te.dataset.tid)).filter(Boolean);
    if (reordered.length === visibleTasks(m).length) {
      m.tasks = [...reordered, ...m.tasks.filter((t) => t.deleted)];
    }
  });
}
// Writes the pending run/mission/task order to the DB without leaving edit
// mode. Also called before edit modals save, so an unsaved move isn't lost
// when they reload from the DB.
async function persistPendingRunsOrder() {
  if (!state.editingAllOrder) return;
  syncRunsOrderFromDOM();
  for (const g of state.runGroups) await dbPut("runGroups", g);
  for (const m of state.missions) await dbPut("missions", m);
}
// Swaps an item with its neighbour (dir = -1 up, +1 down) inside a list
// sorted by `.order`, then renumbers that list 0..n-1.
function swapByOrder(items, item, dir) {
  const sorted = items.slice().sort((a, b) => a.order - b.order);
  const i = sorted.indexOf(item);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= sorted.length) return false;
  [sorted[i], sorted[j]] = [sorted[j], sorted[i]];
  sorted.forEach((x, idx) => { x.order = idx; });
  return true;
}
function missionSiblings(m) {
  const inGroup = state.runGroups.some((g) => g.id === m.runGroupId);
  return state.missions.filter((x) => (inGroup ? x.runGroupId === m.runGroupId : !state.runGroups.some((g) => g.id === x.runGroupId)));
}
function moveRunGroup(g, dir) {
  syncRunsOrderFromDOM();
  if (swapByOrder(state.runGroups, g, dir)) state.runGroups.sort((a, b) => a.order - b.order);
  renderRunGroups();
}
function moveMission(m, dir) {
  syncRunsOrderFromDOM();
  swapByOrder(missionSiblings(m), m, dir);
  renderRunGroups();
}
function moveTask(mission, t, dir) {
  syncRunsOrderFromDOM();
  const vis = visibleTasks(mission);
  const i = vis.indexOf(t), j = i + dir;
  if (i >= 0 && j >= 0 && j < vis.length) {
    [vis[i], vis[j]] = [vis[j], vis[i]];
    mission.tasks = [...vis, ...mission.tasks.filter((x) => x.deleted)];
  }
  renderRunGroups();
}
function orderArrowsHTML(isFirst, isLast) {
  return `<span class="order-arrows">
    <button type="button" class="btn-icon order-arrow" data-act="up" title="Move up" ${isFirst ? "disabled" : ""}>&#9650;</button>
    <button type="button" class="btn-icon order-arrow" data-act="down" title="Move down" ${isLast ? "disabled" : ""}>&#9660;</button>
  </span>`;
}
function wireOrderArrows(rowHead, onMove) {
  rowHead.querySelector(':scope > .order-arrows [data-act="up"]')?.addEventListener("click", (e) => { e.stopPropagation(); onMove(-1); });
  rowHead.querySelector(':scope > .order-arrows [data-act="down"]')?.addEventListener("click", (e) => { e.stopPropagation(); onMove(1); });
}
// Expand/collapse that works in both view and edit mode — in edit mode the
// on-screen order is captured first so the re-render doesn't undo a drag.
// Collapsing a Run (or Unassigned) also collapses every mission inside it,
// so reopening it later shows a tidy list instead of whatever was left open.
function toggleExpanded(set, key) {
  syncRunsOrderFromDOM();
  if (set.has(key)) {
    set.delete(key);
    if (set === state.expandedRunGroups) {
      const isUnassigned = key === "unassigned";
      state.missions
        .filter((m) => (isUnassigned ? !state.runGroups.some((g) => g.id === m.runGroupId) : m.runGroupId === key))
        .forEach((m) => state.expandedMissions.delete(m.id));
    }
  } else {
    set.add(key);
  }
  renderRunGroups();
}

function renderRunGroups() {
  renderOrderToolbarTop();
  const list = document.getElementById("rungroup-list");
  const editing = state.editingAllOrder;
  const hint = document.getElementById("runs-edit-hint");
  if (hint) hint.hidden = !editing;
  // Reordering is done with the ▲/▼ buttons now, not dragging — clear out
  // any Sortable instance an older render left on the list.
  const staleList = sortableInstances.get(list);
  if (staleList) { staleList.destroy(); sortableInstances.delete(list); }
  list.innerHTML = "";
  if (!state.runGroups.length) {
    list.innerHTML = `<p class="empty-sub">No runs yet.${editing ? " Tap + Run to add one, then add the missions it covers." : " Tap Edit to add one."}</p>`;
  }

  const groups = state.runGroups.slice().sort((a, b) => a.order - b.order);
  groups.forEach((g, gi) => {
    const wrap = document.createElement("div");
    wrap.dataset.gid = g.id;
    wrap.className = "mission-group";
    const expanded = state.expandedRunGroups.has(g.id);
    const groupMissions = getLegMissions(g);
    wrap.innerHTML = `
      <div class="mission-row mission-group-head mission-expand-target" data-act="expand">
        <span class="mission-expand-chevron">${expanded ? "&#9660;" : "&#9654;"}</span>
        <div class="m-info">
          <div class="m-name">${esc(runGroupDisplayName(g))}</div>
          <div class="m-sub">${groupMissions.length} mission${groupMissions.length === 1 ? "" : "s"}</div>
        </div>
        ${editing ? `${orderArrowsHTML(gi === 0, gi === groups.length - 1)}<button class="btn-icon" data-act="edit" title="Rename">&#9998;&#65039;</button><button class="btn-icon" data-act="del" title="Delete">&#128465;&#65039;</button>` : ""}
      </div>
      <div class="task-list" ${expanded ? "" : "hidden"}></div>
    `;
    const head = wrap.querySelector(".mission-group-head");
    head.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      toggleExpanded(state.expandedRunGroups, g.id);
    });
    if (editing) {
      wireOrderArrows(head, (dir) => moveRunGroup(g, dir));
      head.querySelector('[data-act="edit"]').addEventListener("click", () => openRunGroupModal(g));
      head.querySelector('[data-act="del"]').addEventListener("click", async () => {
        const displayName = runGroupDisplayName(g);
        if (!confirm(`Delete "${displayName}"? Its missions move to "Unassigned" rather than being deleted.`)) return;
        await persistPendingRunsOrder();
        g.deleted = true;
        g.deletedAt = Date.now();
        await dbPut("runGroups", g);
        await loadRunGroups();
        await loadMissions();
        renderRunGroups();
        syncToTeamDrive();
        showUndoToast(`Deleted "${displayName}".`, async () => {
          await restoreDeletedRunGroup(g.id);
        });
      });
    }
    if (expanded) {
      const container = wrap.querySelector(".task-list");
      renderMissionRows(container, groupMissions, g);
      if (editing) {
        const addBtn = document.createElement("button");
        addBtn.type = "button";
        addBtn.className = "btn btn-ghost btn-sm btn-add-inline";
        addBtn.innerHTML = "&#43; Add mission";
        addBtn.addEventListener("click", async () => { await persistPendingRunsOrder(); openAddMissionFromBankModal(g); });
        container.appendChild(addBtn);
      } else if (!groupMissions.length) {
        container.innerHTML = `<p class="empty-sub">No missions yet — tap Edit to add some.</p>`;
      }
    }
    list.appendChild(wrap);
  });

  const orphans = state.missions
    .filter((m) => !state.runGroups.some((g) => g.id === m.runGroupId))
    .sort((a, b) => a.order - b.order);
  if (orphans.length) {
    const orphanWrap = document.createElement("div");
    orphanWrap.className = "mission-group unassigned-group";
    orphanWrap.dataset.unassigned = "1";
    const orphanExpanded = state.expandedRunGroups.has("unassigned");
    orphanWrap.innerHTML = `
      <div class="mission-row mission-group-head mission-expand-target" data-act="expand">
        <span class="mission-expand-chevron">${orphanExpanded ? "&#9660;" : "&#9654;"}</span>
        <div class="m-info">
          <div class="m-name">Unassigned</div>
          <div class="m-sub">${orphans.length} mission${orphans.length === 1 ? "" : "s"} without a run${editing ? " — tap &#9998;&#65039; on one to move it into a Run" : ""}</div>
        </div>
      </div>
      <div class="task-list" ${orphanExpanded ? "" : "hidden"}></div>
    `;
    orphanWrap.querySelector(".mission-group-head").addEventListener("click", () => toggleExpanded(state.expandedRunGroups, "unassigned"));
    if (orphanExpanded) renderMissionRows(orphanWrap.querySelector(".task-list"), orphans, null);
    list.appendChild(orphanWrap);
  }
}

// One row per mission inside a Run (or the Unassigned bucket). Collapsed by
// default in both view and edit mode, so the list stays short on a phone.
function renderMissionRows(container, missions, group) {
  const editing = state.editingAllOrder;
  container.innerHTML = "";
  missions.forEach((m, mi) => {
    const expanded = state.expandedMissions.has(m.id);
    const tasks = visibleTasks(m);
    const row = document.createElement("div");
    row.className = "mission-group";
    row.dataset.mid = m.id;
    row.innerHTML = `
      <div class="mission-row mission-group-head mission-expand-target" data-act="expand">
        <span class="mission-expand-chevron">${expanded ? "&#9660;" : "&#9654;"}</span>
        <div class="m-info">
          <div class="m-name">${esc(m.name)}</div>
          <div class="m-sub">${tasks.length} task${tasks.length === 1 ? "" : "s"} · max ${missionMaxPoints(m)} pts</div>
        </div>
        ${editing ? `${orderArrowsHTML(mi === 0, mi === missions.length - 1)}<button class="btn-icon" data-act="edit" title="Edit / move to another Run">&#9998;&#65039;</button><button class="btn-icon" data-act="del" title="Remove from this Run">&#128465;&#65039;</button>` : ""}
      </div>
      <div class="task-list" ${expanded ? "" : "hidden"}></div>
    `;
    const head = row.querySelector(".mission-group-head");
    head.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      toggleExpanded(state.expandedMissions, m.id);
    });
    if (editing) {
      wireOrderArrows(head, (dir) => moveMission(m, dir));
      head.querySelector('[data-act="edit"]').addEventListener("click", () => openMissionNameModal(m, group));
      head.querySelector('[data-act="del"]').addEventListener("click", async () => {
        if (!confirm(`Remove mission "${m.name}" and all its tasks from this Run?`)) return;
        await persistPendingRunsOrder();
        m.deleted = true;
        m.deletedAt = Date.now();
        await dbPut("missions", m);
        await loadMissions();
        renderRunGroups();
        syncToTeamDrive();
        showUndoToast(`Removed mission "${m.name}".`, async () => {
          await restoreDeletedMission(m.id);
        });
      });
    }
    if (expanded) {
      const taskListEl = row.querySelector(".task-list");
      renderTaskList(taskListEl, m);
      if (editing) {
        const bm = SEASON_MISSIONS.find((x) => x.id === m.bankMissionId);
        const used = usedBankTaskIds();
        const canAdd = bm ? visibleTasks(bm).some((t) => !used.has(t.id)) : true;
        if (canAdd) {
          const addBtn = document.createElement("button");
          addBtn.type = "button";
          addBtn.className = "btn btn-ghost btn-sm btn-add-inline";
          addBtn.innerHTML = "&#43; Add task";
          addBtn.addEventListener("click", async () => {
            await persistPendingRunsOrder();
            if (bm) openPickMissionTasksModal(bm, group, m);
            else openTaskModal(m, null);
          });
          taskListEl.appendChild(addBtn);
        }
      }
    }
    container.appendChild(row);
  });
}

function openRunGroupModal(g) {
  const isEdit = !!g;
  const previewNum = isEdit ? runGroupNumber(g) : state.runGroups.length + 1;
  openModal(`
    <h2>${isEdit ? "Rename run" : "New run"}</h2>
    <p class="empty-sub">This will be <strong>Run ${previewNum}</strong> — the number is automatic based on order. Give it a nickname if you want one.</p>
    <div class="field"><label>Nickname (optional)</label><input class="text-input" id="rg-name" value="${isEdit ? esc(g.name || "") : ""}" placeholder="e.g. Flower"></div>
    <div class="modal-actions">
      <button class="btn btn-ghost" id="m-cancel" type="button">Cancel</button>
      <button class="btn btn-primary" id="m-save" type="button">Save</button>
    </div>
  `);
  document.getElementById("m-cancel").addEventListener("click", closeModal);
  document.getElementById("m-save").addEventListener("click", async () => {
    const name = document.getElementById("rg-name").value.trim();
    await persistPendingRunsOrder();
    const record = isEdit ? g : { id: crypto.randomUUID(), order: state.runGroups.length };
    record.name = name;
    const id = await dbPut("runGroups", record);
    closeModal();
    if (!isEdit) { state.expandedRunGroups.add(id); }
    await loadRunGroups();
    syncToTeamDrive();
  });
}

function openMissionNameModal(m, group) {
  const isEdit = !!m;
  // Missions pulled from the season list get their name/number/points from
  // SEASON_MISSIONS on every load (syncMissionFromBank), so editing those
  // here would just get overwritten — only the Run it belongs to is editable.
  const fromBank = isEdit && SEASON_MISSIONS.some((x) => x.id === m.bankMissionId);
  const liveGroupIds = new Set(state.runGroups.map((g) => g.id));
  const currentGroupId = isEdit ? (liveGroupIds.has(m.runGroupId) ? m.runGroupId : "") : (group?.id || "");
  const runOptions = state.runGroups.slice().sort((a, b) => a.order - b.order)
    .map((g) => `<option value="${g.id}" ${g.id === currentGroupId ? "selected" : ""}>${esc(runGroupDisplayName(g))}</option>`).join("")
    + `<option value="" ${!currentGroupId ? "selected" : ""}>Unassigned</option>`;
  openModal(`
    <h2>${fromBank ? esc(m.name) : (isEdit ? "Edit mission" : "New mission")}</h2>
    ${fromBank ? `<p class="empty-sub">Name and points come from the season's official mission list.</p>` : `
    <div class="field"><label>Official mission number</label><input class="text-input" id="m-mission-number" type="number" value="${isEdit && m.number != null ? m.number : ""}" placeholder="e.g. 7"></div>
    <div class="field"><label>Mission name</label><input class="text-input" id="m-mission-name" value="${isEdit ? esc(m.name) : ""}" placeholder="e.g. Coral nursery"></div>`}
    <div class="field"><label>Which Run is this mission in?</label><select class="text-input" id="m-mission-run">${runOptions}</select></div>
    <div class="modal-actions">
      <button class="btn btn-ghost" id="m-cancel" type="button">Cancel</button>
      <button class="btn btn-primary" id="m-save" type="button">Save</button>
    </div>
  `);
  document.getElementById("m-cancel").addEventListener("click", closeModal);
  document.getElementById("m-save").addEventListener("click", async () => {
    let name = null, numberVal = null;
    if (!fromBank) {
      name = document.getElementById("m-mission-name").value.trim();
      if (!name) { alert("Name this mission."); return; }
      numberVal = document.getElementById("m-mission-number").value.trim();
    }
    const newGroupId = document.getElementById("m-mission-run").value || null;
    await persistPendingRunsOrder();
    const record = isEdit ? m : { id: crypto.randomUUID(), order: 9999, tasks: [], taskSeq: 0 };
    if (!fromBank) {
      record.name = name;
      record.number = numberVal === "" ? null : Number(numberVal);
    }
    if ((record.runGroupId || null) !== newGroupId) {
      record.runGroupId = newGroupId;
      record.order = 9999; // lands at the end of its new Run
    }
    const id = await dbPut("missions", record);
    closeModal();
    if (!isEdit) state.expandedMissions.add(id);
    state.expandedRunGroups.add(newGroupId || "unassigned");
    await recomputeGlobalMissionOrder();
    await loadMissions();
    renderRunGroups();
    syncToTeamDrive();
  });
}

function optionRowHtml(label = "", points = 0) {
  return `<div class="option-row">
    <input class="text-input" placeholder="Option label" value="${esc(label)}" data-f="label">
    <input type="number" placeholder="pts" value="${points}" data-f="points">
    <button class="btn-icon" data-act="rm-option">&#10005;</button>
  </div>`;
}

function renderTaskList(container, mission, opts = {}) {
  const editing = opts.readOnly ? false : state.editingAllOrder;
  container.innerHTML = "";
  const tasks = visibleTasks(mission);
  tasks.forEach((t, ti) => {
    const row = document.createElement("div");
    row.dataset.tid = t.id;
    row.className = "task-row";
    // Tasks copied from the season list get their name/points re-synced from
    // it on every load, so they're reorder/remove only — no edit button.
    row.innerHTML = `
      <div class="m-info">
        <div class="m-name">${esc(t.name)}</div>
        <div class="m-sub">${taskSubLabel(t)}</div>
      </div>
      ${editing ? `${orderArrowsHTML(ti === 0, ti === tasks.length - 1)}${t.bankTaskId ? "" : `<button class="btn-icon" data-act="edit" title="Edit">&#9998;&#65039;</button>`}<button class="btn-icon" data-act="del" title="Remove">&#128465;&#65039;</button>` : ""}
    `;
    if (editing) {
      wireOrderArrows(row, (dir) => moveTask(mission, t, dir));
      row.querySelector('[data-act="edit"]')?.addEventListener("click", () => openTaskModal(mission, t));
      row.querySelector('[data-act="del"]').addEventListener("click", async () => {
        if (!confirm(`Remove task "${t.name}"?`)) return;
        await persistPendingRunsOrder();
        t.deleted = true;
        t.deletedAt = Date.now();
        await dbPut("missions", mission);
        await loadMissions();
        renderRunGroups();
        syncToTeamDrive();
        showUndoToast(`Removed task "${t.name}".`, async () => {
          await restoreDeletedTask(mission.id, t.id);
        });
      });
    }
    container.appendChild(row);
  });
}

function openTaskModal(mission, t, opts = {}) {
  const storeName = opts.storeName || "missions";
  const onChange = opts.onChange || (async () => { await loadMissions(); renderRunGroups(); });
  const expandSet = opts.expandSet || state.expandedMissions;
  const isEdit = !!t;
  const type = t?.type || "bool";
  openModal(`
    <h2>${isEdit ? "Edit task" : "New task"}</h2>
    <p class="empty-sub">Mission: ${esc(mission.name)}</p>
    <div class="field"><label>Task name</label><input class="text-input" id="t-name" value="${isEdit ? esc(t.name) : ""}" placeholder="e.g. Sample in habitat"></div>
    <div class="field"><label>Scoring type</label>
      <select class="text-input" id="t-type">
        <option value="bool" ${type === "bool" ? "selected" : ""}>Yes / No</option>
        <option value="number" ${type === "number" ? "selected" : ""}>Counted objects</option>
        <option value="choice" ${type === "choice" ? "selected" : ""}>Multiple states</option>
      </select>
    </div>
    <div id="t-type-fields"></div>
    <div class="modal-actions">
      <button class="btn btn-ghost" id="m-cancel">Cancel</button>
      <button class="btn btn-primary" id="m-save">Save</button>
    </div>
  `);
  function renderTypeFields() {
    const ty = document.getElementById("t-type").value;
    const box = document.getElementById("t-type-fields");
    if (ty === "bool") {
      box.innerHTML = `<div class="field"><label>Points when achieved</label><input type="number" class="text-input" id="t-bool-points" value="${isEdit && t.type === "bool" ? t.points : 20}"></div>`;
    } else if (ty === "number") {
      box.innerHTML = `
        <div class="field"><label>Max count</label><input type="number" class="text-input" id="t-num-max" value="${isEdit && t.type === "number" ? t.max : 5}"></div>
        <div class="field"><label>Points per unit</label><input type="number" class="text-input" id="t-num-ppu" value="${isEdit && t.type === "number" ? t.pointsPerUnit : 10}"></div>`;
    } else {
      const opts = (isEdit && t.type === "choice" && t.options.length) ? t.options : [{ label: "Partial", points: 10 }, { label: "Full", points: 20 }];
      box.innerHTML = `<div class="field"><label>States (in addition to "not achieved" = 0 pts)</label>
        <div class="options-editor" id="t-options">${opts.map((o) => optionRowHtml(o.label, o.points)).join("")}</div>
        <button class="btn btn-ghost" id="t-add-option" type="button" style="margin-top:8px;">+ Add state</button>
      </div>`;
      document.getElementById("t-add-option").addEventListener("click", () => {
        document.getElementById("t-options").insertAdjacentHTML("beforeend", optionRowHtml("", 0));
        bindOptionRemovers();
      });
      bindOptionRemovers();
    }
  }
  function bindOptionRemovers() {
    document.querySelectorAll('[data-act="rm-option"]').forEach((btn) => { btn.onclick = () => btn.closest(".option-row").remove(); });
  }
  renderTypeFields();
  document.getElementById("t-type").addEventListener("change", renderTypeFields);
  document.getElementById("m-cancel").addEventListener("click", closeModal);
  document.getElementById("m-save").addEventListener("click", async () => {
    const name = document.getElementById("t-name").value.trim();
    if (!name) { alert("Name this task."); return; }
    const ty = document.getElementById("t-type").value;
    await persistPendingRunsOrder();
    const record = isEdit ? t : { id: crypto.randomUUID() };
    record.name = name; record.type = ty;
    if (ty === "bool") {
      record.points = Number(document.getElementById("t-bool-points").value) || 0;
      delete record.max; delete record.pointsPerUnit; delete record.options;
    } else if (ty === "number") {
      record.max = Number(document.getElementById("t-num-max").value) || 0;
      record.pointsPerUnit = Number(document.getElementById("t-num-ppu").value) || 0;
      delete record.points; delete record.options;
    } else {
      const rows = document.querySelectorAll("#t-options .option-row");
      record.options = Array.from(rows).map((r) => ({
        label: r.querySelector('[data-f="label"]').value.trim() || "State",
        points: Number(r.querySelector('[data-f="points"]').value) || 0,
      }));
      delete record.points; delete record.max; delete record.pointsPerUnit;
    }
    if (!isEdit) { mission.tasks.push(record); }
    await dbPut(storeName, mission);
    closeModal();
    await onChange();
    expandSet.add(mission.id);
    syncToTeamDrive();
  });
}

// ---- Import missions CSV ----
const EXAMPLE_MISSIONS_CSV =
`Run,Mission,Task,Type,Points,Max,PointsPerUnit,Options
Run 1,M01 Coral Nursery,Place sample in nursery,bool,20,,,
Run 1,M01 Coral Nursery,Samples relocated,number,,4,10,
Run 1,M02 Reef Restoration,Restoration state,choice,,,,Partial:10;Full:20
Run 2,M03 Salvage Operation,Ship raised,bool,20,,,
`;

function openImportMissionsModal() {
  openModal(`
    <h2>Import missions</h2>
    <p class="empty-sub">Upload a CSV with columns <strong>Run, Mission, Task, Type, Points, Max, PointsPerUnit, Options</strong>. The Run column groups missions into leave-and-return trips (created automatically if they don't exist yet — leave it blank to use your first run). Rows sharing a Mission name are grouped together. <strong>Type</strong> is <code>bool</code>, <code>number</code>, or <code>choice</code>. For <code>choice</code> rows, put states in <strong>Options</strong> as <code>Label:Points;Label:Points</code>. Importing adds to what's already there rather than replacing it.</p>
    <div class="modal-actions">
      <button class="btn btn-ghost" id="m-example">Download example CSV</button>
      <button class="btn btn-primary" id="m-choose">Choose CSV file</button>
    </div>
  `);
  document.getElementById("m-example").addEventListener("click", () => download("missions-example.csv", EXAMPLE_MISSIONS_CSV, "text/csv"));
  document.getElementById("m-choose").addEventListener("click", () => { closeModal(); document.getElementById("file-import-missions").click(); });
}

document.getElementById("file-import-missions").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const rows = parseCSV(await file.text());
  if (!rows.length) { alert("That file looks empty."); return; }
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const col = (name) => header.indexOf(name);
  const iRun = col("run"), iMission = col("mission"), iTask = col("task"), iType = col("type"), iPoints = col("points"), iMax = col("max"), iPpu = col("pointsperunit"), iOptions = col("options");
  if (iMission === -1 || iTask === -1 || iType === -1) { alert("CSV needs at least Mission, Task, and Type columns."); return; }
  if (!state.runGroups.length) {
    const gid = crypto.randomUUID();
    await dbPut("runGroups", { id: gid, name: "", order: 0 });
    state.runGroups = await dbGetAll("runGroups");
  }
  const dataRows = rows.slice(1);
  let missionsAdded = 0, tasksAdded = 0, runsAdded = 0;
  for (const r of dataRows) {
    const missionName = (r[iMission] || "").trim();
    const taskName = (r[iTask] || "").trim();
    const type = (r[iType] || "").trim().toLowerCase();
    const runName = iRun !== -1 ? (r[iRun] || "").trim() : "";
    if (!missionName || !taskName || !["bool", "number", "choice"].includes(type)) continue;

    let group = runName ? state.runGroups.find((g) => g.name.toLowerCase() === runName.toLowerCase()) : state.runGroups[0];
    if (runName && !group) {
      const gid = crypto.randomUUID();
      await dbPut("runGroups", { id: gid, name: runName, order: state.runGroups.length });
      group = { id: gid, name: runName, order: state.runGroups.length };
      state.runGroups.push(group);
      runsAdded++;
    }

    let mission = state.missions.find((m) => m.name.toLowerCase() === missionName.toLowerCase());
    if (!mission) {
      mission = { id: crypto.randomUUID(), order: 9999, name: missionName, tasks: [], taskSeq: 0, runGroupId: group.id };
      await dbPut("missions", mission);
      state.missions.push(mission);
      missionsAdded++;
    }
    const task = { id: crypto.randomUUID(), name: taskName, type };
    if (type === "bool") task.points = Number(r[iPoints]) || 0;
    else if (type === "number") { task.max = Number(r[iMax]) || 0; task.pointsPerUnit = Number(r[iPpu]) || 0; }
    else if (type === "choice") {
      task.options = (r[iOptions] || "").split(";").map((s) => s.trim()).filter(Boolean).map((pair) => {
        const [label, pts] = pair.split(":");
        return { label: (label || "State").trim(), points: Number(pts) || 0 };
      });
    }
    mission.tasks.push(task);
    await dbPut("missions", mission);
    tasksAdded++;
  }
  await recomputeGlobalMissionOrder();
  await loadMissions();
  await loadRunGroups();
  syncToTeamDrive();
  alert(`Imported ${tasksAdded} task${tasksAdded === 1 ? "" : "s"} across ${missionsAdded} new mission${missionsAdded === 1 ? "" : "s"} and ${runsAdded} new run${runsAdded === 1 ? "" : "s"} (plus any matched into existing ones).`);
});

// ==========================================================
// GUIDED PRACTICE GAME RUNS
// ==========================================================
document.getElementById("btn-start-run").addEventListener("click", startGuidedRun);
document.getElementById("run-filter-from").addEventListener("change", renderRuns);
document.getElementById("run-filter-to").addEventListener("change", renderRuns);
document.getElementById("btn-clear-run-filter").addEventListener("click", () => {
  document.getElementById("run-filter-from").value = "";
  document.getElementById("run-filter-to").value = "";
  renderRuns();
});

// ---- Sound effects ----
// Official FLL match audio is copyrighted by FIRST, so these files aren't
// included by default — drop your own MP3s in a `sounds/` folder next to
// index.html with these exact names and they'll play automatically; if a
// file is missing, playback just silently no-ops.
const SOUND_FILES = {
  start: "sounds/start-horn.mp3",
  thirty: "sounds/thirty-seconds.mp3",
  buzzer: "sounds/buzzer.mp3",
};
// Web Audio API instead of <audio> elements: HTMLMediaElement playback has
// real, inconsistent latency (seek + decode pipeline) even after being
// "unlocked" once. Decoding every sound into an AudioBuffer up front means
// actually playing it later is just starting a buffer — effectively instant.
let audioCtx = null;
const audioBuffers = {};
function getAudioCtx() {
  if (!audioCtx) {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    audioCtx = new Ctor();
  }
  return audioCtx;
}
async function preloadSound(key) {
  const ctx = getAudioCtx();
  if (!ctx) return;
  try {
    const resp = await fetch(SOUND_FILES[key]);
    if (!resp.ok) return; // file not shipped (copyrighted audio) — fine, playback just no-ops
    const arr = await resp.arrayBuffer();
    audioBuffers[key] = await ctx.decodeAudioData(arr);
  } catch (e) { /* missing/undecodable file — playSound will just no-op below */ }
}
function preloadAllSounds() { Object.keys(SOUND_FILES).forEach(preloadSound); }
function unlockAllSounds() {
  // Must be called from directly inside a click handler (a real user
  // gesture) — this is what lets the AudioContext actually produce sound on
  // iOS/Chrome's autoplay policies. Decoding already happened at load time.
  const ctx = getAudioCtx();
  if (ctx && ctx.state === "suspended") ctx.resume();
}
function playSound(key) {
  const ctx = getAudioCtx();
  const buf = audioBuffers[key];
  if (!ctx || !buf) return; // missing file — silently no-op, same as before
  if (ctx.state === "suspended") ctx.resume();
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start(0);
  return src;
}
// Plays a sound and resolves once it actually finishes — using the buffer's
// real decoded duration, with a fallback timer in case the file is missing
// (the app ships without the copyrighted FLL audio by default).
function playSoundAndWait(key, fallbackMs) {
  return new Promise((resolve) => {
    const ctx = getAudioCtx();
    const buf = audioBuffers[key];
    if (!ctx || !buf) { setTimeout(resolve, fallbackMs); return; }
    if (ctx.state === "suspended") ctx.resume();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    let done = false;
    const finish = () => { if (done) return; done = true; resolve(); };
    src.onended = finish;
    setTimeout(finish, buf.duration * 1000 + 100); // safety net alongside onended
    src.start(0);
  });
}

// ---- Precision tokens + Mission 10 side widget ----
// Small vertical rectangle that floats over the guided-run screen: a coin
// (Precision Tokens, counts down 6→0 same as before) stacked above two
// critter icons for Mission 10 (spider, snail) — click one when that object
// gets knocked down mid-run to gray it out and drop the flat Mission 10
// bonus. Mission 10 is never assigned to a Run's mission list, so this is
// the only place its state lives.
function precisionTokenWidgetHTML(withJump = false) {
  const run = state.guidedRun?.run;
  const remaining = run?.precisionTokensRemaining ?? 0;
  const spiderDown = !!run?.mission10SpiderDown;
  const snailDown = !!run?.mission10SnailDown;
  return `
    <div class="side-widget" id="grn-side-widget">
      <div class="side-widget-tokens" title="Precision Tokens left">
        <button type="button" class="side-widget-step" id="grn-token-plus" title="Give a token back" ${remaining >= PRECISION_TOKENS_START ? "disabled" : ""}>&#43;</button>
        <button type="button" class="side-widget-use" id="grn-token-minus" title="Use a precision token" ${remaining <= 0 ? "disabled" : ""}>
          <span class="side-widget-use-sign">&minus;</span>
          <span class="side-widget-icon">&#129689;</span>
          <span class="side-widget-count" id="grn-token-count">${remaining}</span>
        </button>
      </div>
      <button type="button" class="side-widget-btn side-widget-critter${spiderDown ? " is-down" : ""}" id="grn-m10-spider" title="Mission 10: spider knocked down">
        <span class="side-widget-icon">&#128375;&#65039;</span>
      </button>
      <button type="button" class="side-widget-btn side-widget-critter${snailDown ? " is-down" : ""}" id="grn-m10-snail" title="Mission 10: snail knocked down">
        <span class="side-widget-icon">&#128012;</span>
      </button>
      ${withJump ? `<button type="button" class="side-widget-btn side-widget-jump" id="grn-jump" title="Jump to the latest task">&#8595;</button>` : ""}
    </div>
  `;
}
function wirePrecisionTokenButton() {
  document.getElementById("grn-token-minus")?.addEventListener("click", () => adjustPrecisionTokens(-1));
  document.getElementById("grn-token-plus")?.addEventListener("click", () => adjustPrecisionTokens(1));
  document.querySelectorAll(".side-widget-critter").forEach((btn) => {
    btn.addEventListener("click", () => toggleMission10Object(btn.id === "grn-m10-spider" ? "Spider" : "Snail"));
  });
}
function refreshLiveScore() {
  const pointsEl = document.getElementById("grn-points");
  if (pointsEl) pointsEl.textContent = `${liveScoreHTML()} pts`;
}
async function toggleMission10Object(which) {
  const run = state.guidedRun?.run;
  if (!run) return;
  const key = `mission10${which}Down`;
  run[key] = !run[key];
  recordScoreChanges();
  await dbPut("runs", run);
  const btn = document.getElementById(`grn-m10-${which.toLowerCase()}`);
  if (btn) btn.classList.toggle("is-down", !!run[key]);
  refreshLiveScore();
}
// Tokens can go back up as well as down (e.g. a mis-tap, or a referee
// call that gets reversed) but always stay between 0 and the starting 6.
async function adjustPrecisionTokens(delta) {
  const run = state.guidedRun?.run;
  if (!run) return;
  const current = run.precisionTokensRemaining ?? 0;
  const next = Math.max(0, Math.min(PRECISION_TOKENS_START, current + delta));
  if (next === current) return;
  run.precisionTokensRemaining = next;
  // Update the screen first so taps feel instant, then save.
  const el = document.getElementById("grn-token-count");
  if (el) el.textContent = next;
  const minus = document.getElementById("grn-token-minus");
  const plus = document.getElementById("grn-token-plus");
  if (minus) minus.disabled = next <= 0;
  if (plus) plus.disabled = next >= PRECISION_TOKENS_START;
  refreshLiveScore();
  recordScoreChanges();
  await dbPut("runs", run);
}

// ---- Helpers for navigating Run groups (legs) and their missions ----
function getLegMissions(leg) {
  return state.missions.filter((m) => m.runGroupId === leg.id).sort((a, b) => a.order - b.order);
}
// The run number is never stored — it's always derived from current order,
// so it stays correct automatically as runs get added, deleted, or reordered.
// The name field is just a nickname on top of that ("Flower", "Spinny"),
// not a replacement for it.
function runGroupNumber(g) {
  const sorted = state.runGroups.slice().sort((a, b) => a.order - b.order);
  const idx = sorted.findIndex((x) => x.id === g.id);
  return idx >= 0 ? idx + 1 : null;
}
function runGroupDisplayName(g) {
  const num = runGroupNumber(g);
  const label = num != null ? `Run ${num}` : "Run";
  return g.name ? `${label} - ${g.name}` : label;
}
// How a game run is named everywhere it's shown (and in the Sheets export):
// short month + day + its number that day, e.g. "Nov. 13 #3". Worked out
// from when it started rather than stored, so it stays unique and in order
// even after runs are deleted or synced in from teammates.
const SHORT_MONTHS = ["Jan.", "Feb.", "Mar.", "Apr.", "May", "June", "July", "Aug.", "Sept.", "Oct.", "Nov.", "Dec."];
function shortMonthDay(ts) {
  const d = new Date(ts);
  return `${SHORT_MONTHS[d.getMonth()]} ${d.getDate()}`;
}
function runDisplayLabel(run) {
  // A name typed in the saved-run editor (e.g. "Regionals #1") replaces the
  // automatic one everywhere, including the Sheets export.
  const custom = String(run?.customName || "").trim();
  if (custom) return custom;
  if (!run || !run.startedAt) return run?.label || "Game Run";
  const dayKey = new Date(run.startedAt).toDateString();
  // Custom-named runs don't take up a "#n" slot, so the rest stay 1, 2, 3…
  const sameDay = state.runs
    .filter((r) => r.startedAt && !String(r.customName || "").trim() && new Date(r.startedAt).toDateString() === dayKey)
    .sort((a, b) => a.startedAt - b.startedAt || String(a.id).localeCompare(String(b.id)));
  const idx = sameDay.findIndex((r) => r.id === run.id);
  // A run that isn't in state.runs (e.g. one just started, or deleted) goes after the rest.
  const num = idx >= 0 ? idx + 1 : sameDay.filter((r) => r.startedAt <= run.startedAt).length + 1;
  return `${shortMonthDay(run.startedAt)} #${num}`;
}
// The score that officially counts: the timed score when the clock ran past
// the (adjustable) 2:30 cutoff, otherwise the whole run's score.
function runOfficialTotal(run, missions = state.missions) {
  return runTimedTotal(run, missions) ?? runTotal(run, missions);
}
function nextGameRunLabel() {
  return runDisplayLabel({ startedAt: Date.now() });
}

// ---- Start flow: countdown, then horn ----
async function startGuidedRun() {
  const legsWithMissions = state.runGroups.filter((g) => getLegMissions(g).some((m) => visibleTasks(m).length));
  if (!legsWithMissions.length) {
    openModal(`<h2>No missions yet</h2><p class="empty-sub">Add runs, missions, and tasks in the Settings tab first, matching the official scoresheet.</p>
      <div class="modal-actions"><button class="btn btn-primary" id="m-close">Got it</button></div>`);
    document.getElementById("m-close").addEventListener("click", closeModal);
    return;
  }
  renderPreRunScreen();
}

function renderPreRunScreen() {
  openGuidedFullscreen(`
    <div class="gfs-header">
      <div class="guided-phase-badge">Ready?</div>
      <h2 class="gfs-mission-name">New Practice Game Run</h2>
    </div>
    <div class="gfs-body gfs-center">
      <button type="button" class="btn btn-amber btn-full gfs-big-action gfs-huge-action" id="grn-start-countdown">Tap to start countdown</button>
    </div>
    <div class="gfs-footer">
      <button type="button" class="btn-link-cancel" id="grn-cancel-pre">Cancel</button>
    </div>
  `);
  document.getElementById("grn-cancel-pre").addEventListener("click", closeGuidedFullscreen);
  document.getElementById("grn-start-countdown").addEventListener("click", () => {
    unlockAllSounds(); // must happen synchronously, right here, to count as a user gesture
    runCountdown();
  });
}

async function runCountdown() {
  const body = document.querySelector("#guided-fullscreen .gfs-body");
  const footer = document.querySelector("#guided-fullscreen .gfs-footer");
  if (footer) footer.hidden = true;
  for (const n of ["3", "2", "1"]) {
    if (body) body.innerHTML = `<div class="gfs-countdown-num">${n}</div>`;
    await new Promise((r) => setTimeout(r, 800));
  }
  if (body) body.innerHTML = `<div class="gfs-countdown-num gfs-countdown-go">GO!</div>`;
  playSound("start");
  await new Promise((r) => setTimeout(r, 400));
  await actuallyStartRun();
}

async function actuallyStartRun() {
  const now = Date.now();
  const run = {
    id: crypto.randomUUID(),
    order: state.runs.length,
    label: nextGameRunLabel(),
    date: new Date(now).toLocaleDateString(),
    startedAt: now,
    inProgress: true,
    precisionTokensRemaining: PRECISION_TOKENS_START,
    equipmentInspectionPassed: state.countEquipmentInspection,
    mission10SpiderDown: false,
    mission10SnailDown: false,
    rawScores: {},
    missionTimings: [],
    transitionTimings: [],
    notes: "",
    // Freezes today's Run group/mission/task order onto this run, so
    // reordering any of them later doesn't reshuffle how this run displays.
    orderSnapshot: captureOrderSnapshot(),
    // Whether Robot returned / Robot leaves were tracked for this run (only
    // ever in interactive mode). Off means only total time + the 2:30 mark.
    tripTracking: state.interactiveScoringEnabled && state.trackRobotTrips,
    scoreLog: [],
  };
  run.scoreLogBase = flattenScoreState(run);
  await dbPut("runs", run);
  state.guidedRun = {
    run,
    // Only Runs that actually have missions with tasks are part of the flow.
    legs: state.runGroups.filter((g) => getLegMissions(g).some((m) => visibleTasks(m).length)),
    legIdx: 0, // the Run the robot is currently out on (or about to leave for)
    phase: "out", // "out" = robot on the table; "transition" = back at base, waiting to leave
    matchStartTs: now,
    missionStartTs: now,
    loggedFlat: { ...run.scoreLogBase },
    played30: false,
    playedBuzzer: false,
    timeExpired: false,
  };
  // Interactive mode is one long scrolling page of every task that
  // auto-scrolls as you go; non-interactive goes straight to the (fully
  // editable) overview with a live timer running on it — basically a plain
  // scoresheet with a clock, fill it in as you go.
  if (state.interactiveScoringEnabled) renderInteractiveScoringPage();
  else renderGuidedOverview();
  state.guidedRun.timerHandle = setInterval(tickGuidedTimer, 100);
  // Scheduled precisely against the match clock (not the poll interval) so
  // the 30s tone fires close to on time; the buzzer itself is triggered by
  // tickGuidedTimer's own zero-crossing check below, since that re-measures
  // real elapsed time on every tick and can't drift the way a single
  // long-duration setTimeout can over a full 2:30 span.
  scheduleGuidedAlarms(state.guidedRun);
}

// ---- Continuous match clock (one clock for the whole game run, like a real FLL match) ----
const MATCH_LENGTH_MS = 150000; // 2:30, standard FLL match length
function scheduleGuidedAlarms(gr) {
  gr.timeout30 = setTimeout(() => {
    if (state.guidedRun !== gr || gr.played30) return;
    gr.played30 = true;
    playSound("thirty");
  }, Math.max(0, 120000 - (Date.now() - gr.matchStartTs)));
  gr.timeoutBuzzer = setTimeout(() => {
    if (state.guidedRun !== gr || gr.timeExpired) return;
    handleTimeExpired();
  }, Math.max(0, MATCH_LENGTH_MS - (Date.now() - gr.matchStartTs)));
}
function currentTimerDisplay() {
  const elapsed = Date.now() - state.guidedRun.matchStartTs;
  const remaining = MATCH_LENGTH_MS - elapsed;
  if (remaining >= 0) return fmtDuration(remaining);
  return `+${fmtDuration(-remaining)}`; // overtime — scoring continues until End is tapped
}
function tickGuidedTimer() {
  if (!state.guidedRun) return;
  const elapsed = Date.now() - state.guidedRun.matchStartTs;
  const remaining = MATCH_LENGTH_MS - elapsed;
  const el = document.getElementById("grn-timer");
  const header = document.querySelector(".gfs-header");
  if (el) el.textContent = currentTimerDisplay();
  if (header) header.classList.toggle("header-danger", remaining <= 0);
  if (remaining <= 0 && !state.guidedRun.timeExpired) handleTimeExpired();
}
function handleTimeExpired() {
  if (!state.guidedRun || state.guidedRun.timeExpired) return;
  const gr = state.guidedRun;
  gr.timeExpired = true;
  const header = document.querySelector(".gfs-header");
  if (header) header.classList.add("header-danger");

  gr.run.timeExpiredAt = Date.now();

  // Freeze the score exactly as it stood when time ran out. New runs work
  // the timed score out from the score log instead (so the cutoff can be
  // moved later), but this is kept as a fallback copy.
  gr.run.timedSnapshot = {
    rawScores: JSON.parse(JSON.stringify(gr.run.rawScores || {})),
    precisionTokensRemaining: gr.run.precisionTokensRemaining,
    equipmentInspectionPassed: gr.run.equipmentInspectionPassed,
    mission10SpiderDown: gr.run.mission10SpiderDown,
    mission10SnailDown: gr.run.mission10SnailDown,
  };
  dbPut("runs", gr.run);
  playSound("buzzer");
  const el = document.getElementById("grn-timer");
  if (el) el.textContent = currentTimerDisplay();
  refreshLiveScore(); // switch the points line to "timed / final" right away
  updateOverviewTotal(); // same for the plain-scoring overview, if that's what's showing
}
function stopGuidedTimer() {
  if (state.guidedRun?.timerHandle) clearInterval(state.guidedRun.timerHandle);
  if (state.guidedRun?.timeout30) clearTimeout(state.guidedRun.timeout30);
  if (state.guidedRun?.timeoutBuzzer) clearTimeout(state.guidedRun.timeoutBuzzer);
}
function liveTimerHTML() {
  return currentTimerDisplay();
}
function liveScoreHTML() {
  if (!state.guidedRun) return "0 / 0";
  const { run } = state.guidedRun;
  const timed = runTimedTotal(run, state.missions);
  const finalScore = runTotal(run, state.missions);
  return timed == null ? `${finalScore}` : `${timed} timed / ${finalScore} final`;
}

function openGuidedFullscreen(html) {
  let el = document.getElementById("guided-fullscreen");
  if (!el) {
    el = document.createElement("div");
    el.id = "guided-fullscreen";
    el.className = "guided-fullscreen";
    document.body.appendChild(el);
  }
  el.classList.remove("gfs-frozen"); // never let a leftover freeze from a
  // cancelled/timed-out run block the next run's buttons
  el.innerHTML = html;
  el.hidden = false;
}
function closeGuidedFullscreen() {
  const el = document.getElementById("guided-fullscreen");
  if (el) { el.hidden = true; el.innerHTML = ""; el.classList.remove("gfs-frozen"); }
}

function cancelGuidedRunLink() {
  const reopened = !!state.guidedRun?.reopened;
  return `<button type="button" class="gfs-cancel-x" id="grn-cancel" title="${reopened ? "Close (stays incomplete)" : "Cancel this game run"}">&#10005;</button>`;
}
function gfsHeaderTopHTML(badgeText, showBack, backEnabled) {
  // "End" only makes sense while the clock is still running.
  const showEnd = state.guidedRun && !state.guidedRun.run.finishedAt;
  return `<div class="gfs-header-top">
    ${cancelGuidedRunLink()}
    ${showBack ? `<button type="button" class="gfs-back-btn" id="grn-back" ${backEnabled ? "" : "disabled"}>&#8592;</button>` : ""}
    <div class="guided-phase-badge" id="grn-badge">${badgeText}</div>
    ${showEnd ? `<button type="button" class="gfs-end-btn" id="grn-end" title="End this game run now">&#127937; End</button>` : ""}
  </div>`;
}
// Wires the header's ✕ (discard) and End buttons — every guided-run screen calls this.
function wireCancelLink() {
  document.getElementById("grn-cancel").addEventListener("click", async () => {
    const gr = state.guidedRun;
    if (!gr) { closeGuidedFullscreen(); return; }
    if (gr.reopened) {
      // A reopened incomplete run: everything tapped is already saved, so ✕
      // just closes it (still incomplete) instead of throwing it away.
      state.guidedRun = null;
      closeGuidedFullscreen();
      await loadRuns();
      return;
    }
    if (!confirm("Cancel and discard this practice game run? Nothing from it will be saved.")) return;
    stopGuidedTimer();
    // Soft-deleted (not removed outright) so the discard reaches the team
    // too — otherwise a copy that already synced would come back as an
    // incomplete run on every device.
    gr.run.deleted = true;
    gr.run.deletedAt = Date.now();
    await dbPut("runs", gr.run);
    state.guidedRun = null;
    closeGuidedFullscreen();
    await loadRuns();
    syncToTeamDrive();
  });
  document.getElementById("grn-end")?.addEventListener("click", endGuidedRunEarly);
}
// Stops the clock right now and jumps to the Final Overview, where scores
// can still be fixed before Save & Finish. Asks first, since it can't be
// undone (the clock doesn't restart).
async function endGuidedRunEarly() {
  const gr = state.guidedRun;
  if (!gr || gr.run.finishedAt) return;
  // The clock stops the instant End is tapped — not when the prompt below is
  // confirmed — so time spent reading it never gets counted.
  const now = Date.now();
  if (!confirm("End this game run now? The clock stops and you'll go to the final overview to review and save.")) return;
  if (state.guidedRun !== gr || gr.run.finishedAt) return;
  stopGuidedTimer();
  const { run } = gr;
  // If we were partway through a mission, keep how long it had taken so far.
  if (gr.screen === "task" && run.tripTracking && gr.phase === "out") {
    const leg = gr.legs[gr.legIdx];
    const mission = leg ? scoreableLegMissions(leg).find((m) => !run.missionTimings.some((t) => t.missionId === m.id)) : null;
    if (mission) {
      run.missionTimings.push({ missionId: mission.id, missionName: mission.name, runGroupId: leg.id, runGroupName: leg.name, startTs: gr.missionStartTs, endTs: now, durationMs: now - gr.missionStartTs, endedEarly: true });
    }
  }
  run.endedEarly = true;
  run.finishedAt = now;
  run.totalTimeMs = now - gr.matchStartTs;
  await dbPut("runs", run);
  renderGuidedOverview();
}

// A task counts as "complete" once it has any score entered — not
// necessarily full points.
function isTaskComplete(t, raw) {
  const v = raw[t.id];
  if (t.type === "bool") return !!v;
  if (t.type === "number") return (Number(v) || 0) > 0;
  return v !== null && v !== undefined && v !== "";
}

// Small row-style task display, used only by the editable Final Overview
// (where you see every task in every mission at once, not one at a time).
function taskRowHTML(t, raw) {
  const max = taskMaxPoints(t);
  if (t.type === "bool") {
    const on = !!raw[t.id];
    return `<div class="gfs-task-row gfs-task-row-wrap" data-tid="${t.id}" data-type="bool">
      <span class="gfs-task-name">${esc(t.name)} <span class="gfs-task-pts">${on ? max : 0} / ${max}</span></span>
      <div class="gfs-choice-strip">
        <button type="button" class="gfs-choice-btn${on ? " active" : ""}" data-tid="${t.id}" data-val="yes">Yes</button>
        <button type="button" class="gfs-choice-btn${!on ? " active" : ""}" data-tid="${t.id}" data-val="no">No</button>
      </div>
    </div>`;
  }
  if (t.type === "number") {
    const val = raw[t.id] ?? 0;
    const btns = Array.from({ length: (t.max || 0) + 1 }, (_, i) =>
      `<button type="button" class="gfs-num-btn${val === i ? " active" : ""}" data-tid="${t.id}" data-val="${i}">${i}</button>`
    ).join("");
    return `<div class="gfs-task-row gfs-task-row-wrap" data-tid="${t.id}" data-type="number">
      <span class="gfs-task-name">${esc(t.name)} <span class="gfs-task-pts">${pointsFromRawTask(t, val)} / ${max}</span></span>
      <div class="gfs-num-strip">${btns}</div>
    </div>`;
  }
  const cur = raw[t.id] ?? "";
  const btns = [`<button type="button" class="gfs-choice-btn${cur === "" ? " active" : ""}" data-tid="${t.id}" data-val="">Not achieved</button>`]
    .concat((t.options || []).map((o, i) => `<button type="button" class="gfs-choice-btn${String(cur) === String(i) ? " active" : ""}" data-tid="${t.id}" data-val="${i}">${esc(o.label)}</button>`))
    .join("");
  return `<div class="gfs-task-row gfs-task-row-wrap" data-tid="${t.id}" data-type="choice">
    <span class="gfs-task-name">${esc(t.name)} <span class="gfs-task-pts">${pointsFromRawTask(t, cur)} / ${max}</span></span>
    <div class="gfs-choice-strip">${btns}</div>
  </div>`;
}

// ---- Interactive scoring: one long scrolling page ----
// Every Run → Mission → Task is laid out on a single page. Scoring a task
// auto-scrolls to the next one, so it flows just like a step-by-step prompt,
// but you can scroll back up to fix something or down to skip ahead at any
// point. The ↓ button on the side widget jumps back to the latest task.
//
// With robot-trip tracking on (Settings → App Settings), each Run ends in a
// "Robot returned" button and the next one starts with "Robot leaves",
// timing every mission and transition like before. With it off, those are
// gone and only the total time (and the 2:30 mark) is tracked.
function scoreableLegMissions(leg) { return getLegMissions(leg).filter((m) => visibleTasks(m).length); }
// "Answered" = any value at all was tapped, even Incomplete / 0 / Not achieved.
function isTaskAnswered(t, raw) { return Object.prototype.hasOwnProperty.call(raw, t.id); }
function iscFlatTasks() {
  const out = [];
  state.guidedRun.legs.forEach((leg, legIdx) => scoreableLegMissions(leg).forEach((mission) =>
    visibleTasks(mission).forEach((task) => out.push({ legIdx, mission, task }))));
  return out;
}
// Whether Run `i`'s trip is over (robot back at base) under trip tracking.
function iscLegIsOver(i) {
  const gr = state.guidedRun;
  return i < gr.legIdx || (i === gr.legIdx && gr.phase === "transition");
}
// Where "latest" is: the first unscored task after the furthest one scored
// so far (within the Run the robot is out on, when trips are tracked). Once
// everything there is scored, it's the Robot returned / Finish button.
function iscLatestTargetId() {
  const gr = state.guidedRun;
  const raw = gr.run.rawScores;
  const tracking = gr.run.tripTracking;
  if (tracking && gr.phase === "transition") return `isc-leave-${gr.legIdx + 1}`;
  const scope = iscFlatTasks().filter((x) => !tracking || x.legIdx === gr.legIdx);
  let lastAnswered = -1;
  scope.forEach((x, i) => { if (isTaskAnswered(x.task, raw)) lastAnswered = i; });
  const next = scope.slice(lastAnswered + 1).find((x) => !isTaskAnswered(x.task, raw));
  if (next) return `isc-task-${next.task.id}`;
  return tracking ? `isc-return-${gr.legIdx}` : "isc-finish";
}
// Where to auto-scroll after scoring `taskId`: the next unscored task after
// it (in the same Run, when trips are tracked). Fixing something in a Run
// that's already over sends you back to wherever things are now.
function iscNextTargetIdAfter(taskId) {
  const gr = state.guidedRun;
  const raw = gr.run.rawScores;
  const tracking = gr.run.tripTracking;
  const flat = iscFlatTasks();
  const idx = flat.findIndex((x) => x.task.id === taskId);
  const here = flat[idx];
  if (!here) return iscLatestTargetId();
  if (tracking && iscLegIsOver(here.legIdx)) return iscLatestTargetId();
  const next = flat.slice(idx + 1).find((x) => (!tracking || x.legIdx === here.legIdx) && !isTaskAnswered(x.task, raw));
  if (next) return `isc-task-${next.task.id}`;
  if (!tracking) return "isc-finish";
  return here.legIdx === gr.legIdx ? `isc-return-${gr.legIdx}` : iscLatestTargetId();
}
function iscScrollTo(id, smooth = true) {
  const el = document.getElementById(id);
  if (el) el.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "center" });
}
function iscBadgeText() {
  const gr = state.guidedRun;
  if (!gr.run.tripTracking) return "Scoring";
  if (gr.phase === "transition") return `Transition → ${runGroupDisplayName(gr.legs[gr.legIdx + 1])}`;
  return runGroupDisplayName(gr.legs[gr.legIdx]);
}

function iscTaskCardHTML(t, raw) {
  const answered = isTaskAnswered(t, raw);
  const max = taskMaxPoints(t);
  const v = raw[t.id];
  let controls;
  if (t.type === "bool") {
    controls = `<div class="isc-bool">
      <button type="button" class="isc-btn isc-btn-yes${answered && v ? " active" : ""}" data-tid="${t.id}" data-val="yes">Complete</button>
      <button type="button" class="isc-btn isc-btn-no${answered && !v ? " active" : ""}" data-tid="${t.id}" data-val="no">Incomplete</button>
    </div>`;
  } else if (t.type === "number") {
    controls = `<div class="isc-strip">${Array.from({ length: (t.max || 0) + 1 }, (_, i) =>
      `<button type="button" class="isc-btn isc-btn-num${answered && Number(v) === i ? (i === 0 ? " active-zero" : " active") : ""}" data-tid="${t.id}" data-val="${i}">${i}</button>`
    ).join("")}</div>`;
  } else {
    const none = answered && (v === null || v === "");
    controls = `<div class="isc-strip">
      <button type="button" class="isc-btn${none ? " active-zero" : ""}" data-tid="${t.id}" data-val="">Not achieved</button>
      ${(t.options || []).map((o, i) => `<button type="button" class="isc-btn${answered && !none && String(v) === String(i) ? " active" : ""}" data-tid="${t.id}" data-val="${i}">${esc(o.label)}</button>`).join("")}
    </div>`;
  }
  return `<div class="isc-task${answered ? " is-answered" : ""}" id="isc-task-${t.id}" data-type="${t.type}">
    <div class="isc-task-head">
      <span class="isc-task-name">${esc(t.name)}</span>
      <span class="gfs-task-pts">${answered ? pointsFromRawTask(t, v) : "&ndash;"} / ${max}</span>
    </div>
    ${controls}
  </div>`;
}
function iscReturnBlockHTML(i) {
  const gr = state.guidedRun;
  const leg = gr.legs[i];
  const isLast = i === gr.legs.length - 1;
  if (iscLegIsOver(i)) {
    const at = gr.tripTimes[`return-${i}`];
    return `<div class="isc-trip is-done" id="isc-return-${i}">&#10003; Robot returned${at != null ? ` <span class="gfs-task-pts">at ${fmtDuration(at)}</span>` : ""}</div>`;
  }
  const active = i === gr.legIdx && gr.phase === "out";
  const unscored = scoreableLegMissions(leg).reduce((n, m) => n + visibleTasks(m).filter((t) => !isTaskAnswered(t, gr.run.rawScores)).length, 0);
  const hint = active && unscored ? `<p class="empty-sub isc-trip-hint">${unscored} task${unscored === 1 ? "" : "s"} in this run not scored yet &mdash; you can still scroll back and fix them later.</p>` : "";
  return `<div class="isc-trip" id="isc-return-${i}">
    <button type="button" class="btn btn-primary btn-full gfs-big-action" data-act="return" ${active ? "" : "disabled"}>${isLast ? "Robot returned &mdash; finish game run" : "Robot returned"}</button>
    ${hint}
  </div>`;
}
function iscLeaveBlockHTML(i) {
  const gr = state.guidedRun;
  const leg = gr.legs[i];
  if (i <= gr.legIdx) {
    const t = (gr.run.transitionTimings || []).find((x) => x.beforeRunGroupId === leg.id);
    return `<div class="isc-trip is-done" id="isc-leave-${i}">&#10003; Robot left${t ? ` <span class="gfs-task-pts">operation time ${fmtDuration(t.durationMs)}</span>` : ""}</div>`;
  }
  const active = i === gr.legIdx + 1 && gr.phase === "transition";
  return `<div class="isc-trip" id="isc-leave-${i}">
    <button type="button" class="btn btn-amber btn-full gfs-big-action" data-act="leave" ${active ? "" : "disabled"}>Robot leaves for ${esc(runGroupDisplayName(leg))}</button>
  </div>`;
}
function renderIscBody() {
  const gr = state.guidedRun;
  const body = document.getElementById("isc-body");
  if (!gr || !body) return;
  const { run } = gr;
  const raw = run.rawScores;
  const tracking = run.tripTracking;
  const html = gr.legs.map((leg, i) => {
    const missions = scoreableLegMissions(leg);
    const legScore = missions.reduce((s, m) => s + missionScoreForRun(m, run), 0);
    const legMax = missions.reduce((s, m) => s + missionMaxPoints(m), 0);
    const missionsHTML = missions.map((m) => {
      const tasks = visibleTasks(m);
      const allDone = tasks.every((t) => isTaskAnswered(t, raw));
      const timing = (run.missionTimings || []).find((t) => t.missionId === m.id);
      return `<div class="isc-mission${allDone ? " is-done" : ""}">
        <div class="isc-mission-head">
          <span class="isc-mission-name">${allDone ? "&#10003; " : ""}${esc(m.name)}</span>
          <span class="gfs-task-pts">${missionScoreForRun(m, run)} / ${missionMaxPoints(m)}${timing ? ` &middot; ${fmtDuration(timing.durationMs)}` : ""}</span>
        </div>
        <div class="isc-task-list">${tasks.map((t) => iscTaskCardHTML(t, raw)).join("")}</div>
      </div>`;
    }).join("");
    const isCurrent = tracking && i === gr.legIdx && gr.phase === "out";
    return `<section class="isc-run${isCurrent ? " is-current-run" : ""}">
      <h3 class="isc-run-head"><span>${esc(runGroupDisplayName(leg))}</span><span class="gfs-task-pts">${legScore} / ${legMax}</span></h3>
      ${tracking && i > 0 ? iscLeaveBlockHTML(i) : ""}
      ${missionsHTML}
      ${tracking ? iscReturnBlockHTML(i) : ""}
    </section>`;
  }).join("") + (tracking ? "" : `<div class="isc-trip" id="isc-finish">
      <button type="button" class="btn btn-primary btn-full gfs-big-action" data-act="finish">&#127937; Finish game run</button>
      <p class="empty-sub isc-trip-hint">Stops the clock and goes to the final overview.</p>
    </div>`);
  const scrollTop = body.scrollTop;
  body.innerHTML = html;
  body.scrollTop = scrollTop;
  document.getElementById(iscLatestTargetId())?.classList.add("is-latest");
  const badge = document.getElementById("grn-badge");
  if (badge) badge.textContent = iscBadgeText();
}
function renderInteractiveScoringPage() {
  const gr = state.guidedRun;
  gr.screen = "task";
  gr.tripTimes = gr.tripTimes || {};
  openGuidedFullscreen(`
    <div class="gfs-header">
      ${gfsHeaderTopHTML(esc(iscBadgeText()), false, false)}
      <div class="gfs-timer-row">
        <div class="gfs-timer" id="grn-timer">${liveTimerHTML()}</div>
        <div class="gfs-points" id="grn-points">${liveScoreHTML()} pts</div>
      </div>
    </div>
    ${precisionTokenWidgetHTML(true)}
    <div class="gfs-body isc-body" id="isc-body"></div>
  `);
  wireCancelLink();
  wirePrecisionTokenButton();
  document.getElementById("grn-jump").addEventListener("click", () => iscScrollTo(iscLatestTargetId()));
  document.getElementById("isc-body").addEventListener("click", onIscBodyClick);
  renderIscBody();
  requestAnimationFrame(() => iscScrollTo(iscLatestTargetId(), false));
}
function onIscBodyClick(e) {
  const btn = e.target.closest("button");
  const gr = state.guidedRun;
  if (!btn || btn.disabled || !gr || gr.run.finishedAt) return;
  if (btn.dataset.act === "return") { iscRobotReturned(); return; }
  if (btn.dataset.act === "leave") { iscRobotLeaves(); return; }
  if (btn.dataset.act === "finish") { iscFinishRun(); return; }
  const card = btn.closest(".isc-task");
  const tid = btn.dataset.tid;
  if (!card || tid == null) return;
  const raw = gr.run.rawScores;
  const v = btn.dataset.val;
  if (card.dataset.type === "bool") raw[tid] = v === "yes";
  else if (card.dataset.type === "number") raw[tid] = Number(v);
  else raw[tid] = v === "" ? null : Number(v);
  iscMaybeRecordMissionTiming(tid);
  recordScoreChanges();
  dbPut("runs", gr.run); // save every tap, so a reload/crash mid-run doesn't lose it
  refreshLiveScore();
  renderIscBody();
  iscScrollTo(iscNextTargetIdAfter(tid));
}
// Trip tracking only: a mission's time runs from when the previous one was
// finished (or the robot left base) to when its last task first gets scored.
function iscMaybeRecordMissionTiming(taskId) {
  const gr = state.guidedRun;
  const { run } = gr;
  if (!run.tripTracking || gr.phase !== "out") return;
  const leg = gr.legs[gr.legIdx];
  const mission = scoreableLegMissions(leg).find((m) => visibleTasks(m).some((t) => t.id === taskId));
  if (!mission || run.missionTimings.some((t) => t.missionId === mission.id)) return;
  if (!visibleTasks(mission).every((t) => isTaskAnswered(t, run.rawScores))) return;
  const now = Date.now();
  run.missionTimings.push({ missionId: mission.id, missionName: mission.name, runGroupId: leg.id, runGroupName: leg.name, startTs: gr.missionStartTs, endTs: now, durationMs: now - gr.missionStartTs });
  gr.missionStartTs = now;
}
function iscRobotReturned() {
  const gr = state.guidedRun;
  if (gr.phase !== "out") return;
  const now = Date.now();
  gr.tripTimes[`return-${gr.legIdx}`] = now - gr.matchStartTs;
  if (gr.legIdx >= gr.legs.length - 1) { iscFinishRun(now); return; }
  gr.phase = "transition";
  gr.transitionStartTs = now;
  renderIscBody();
  iscScrollTo(`isc-leave-${gr.legIdx + 1}`);
}
function iscRobotLeaves() {
  const gr = state.guidedRun;
  if (gr.phase !== "transition") return;
  const now = Date.now();
  const nextLeg = gr.legs[gr.legIdx + 1];
  gr.run.transitionTimings.push({ beforeRunGroupId: nextLeg.id, durationMs: now - gr.transitionStartTs });
  gr.legIdx++;
  gr.phase = "out";
  gr.missionStartTs = now;
  dbPut("runs", gr.run);
  renderIscBody();
  iscScrollTo(iscLatestTargetId());
}
async function iscFinishRun(now = Date.now()) {
  const gr = state.guidedRun;
  if (!gr || gr.run.finishedAt) return;
  stopGuidedTimer();
  gr.run.finishedAt = now;
  gr.run.totalTimeMs = now - gr.matchStartTs;
  await dbPut("runs", gr.run);
  renderGuidedOverview();
}

function renderGuidedOverview() {
  const { run } = state.guidedRun;
  state.guidedRun.screen = "overview";
  const isLive = !run.finishedAt; // non-interactive mode reaches this screen while the clock is still running
  openGuidedFullscreen(`
    <div class="gfs-header">
      ${gfsHeaderTopHTML(isLive ? "Scoring" : "Final overview", false, false)}
      <h2 class="gfs-mission-name">${esc(runDisplayLabel(run))}</h2>
      ${isLive ? `
        <div class="gfs-timer-row" style="justify-content:center; gap:24px;">
          <div class="gfs-timer" id="grn-timer">${liveTimerHTML()}</div>
          <div class="gfs-timer" id="gfs-overview-total">${scoreDisplayHTML(run, state.missions)}</div>
        </div>
        <div class="gfs-timer-label">time left &middot; score &middot; fill in scores below as you go</div>
      ` : `
        <div class="gfs-timer" id="gfs-overview-total">${scoreDisplayHTML(run, state.missions)}</div>
        <div class="gfs-timer-label">${fmtDuration(run.totalTimeMs)} total time${run.endedEarly ? " (ended early)" : ""} &middot; review below or save now</div>
      `}
      <button class="btn btn-primary btn-full" id="grn-save-top" type="button" style="margin-top:12px;">&#10003; Save &amp; Finish</button>
    </div>
    <div class="gfs-body" id="gfs-overview-body"></div>
    <div class="gfs-footer">
      <button class="btn btn-primary btn-full" id="grn-save-bottom" type="button">Save &amp; Finish</button>
    </div>
  `);
  renderOverviewBody();
  wireCancelLink();
  document.getElementById("grn-save-top").addEventListener("click", finalizeGuidedRun);
  document.getElementById("grn-save-bottom").addEventListener("click", finalizeGuidedRun);
}

function renderOverviewBody() {
  const { run } = state.guidedRun;
  // Log the tap first, so the "last task counted" picker drawn below already
  // includes it (while the clock runs it's a normal timed entry; after the
  // run it's logged as entered-after-the-run — see recordPostRunChanges).
  recordScoreChanges();
  const body = document.getElementById("gfs-overview-body");
  const inspectionOn = !!run.equipmentInspectionPassed;
  const tokensLeft = run.precisionTokensRemaining ?? 0;
  const bonusHTML = `<div class="gfs-section">
    <h3>Bonuses</h3>
    <div class="gfs-task-row gfs-task-row-wrap">
      <span class="gfs-task-name">Equipment Inspection <span class="gfs-task-pts">${inspectionOn ? EQUIPMENT_INSPECTION_BONUS : 0} / ${EQUIPMENT_INSPECTION_BONUS}</span></span>
      <div class="gfs-choice-strip">
        <button type="button" class="gfs-choice-btn${inspectionOn ? " active" : ""}" data-special="inspection" data-val="yes">Yes</button>
        <button type="button" class="gfs-choice-btn${!inspectionOn ? " active" : ""}" data-special="inspection" data-val="no">No</button>
      </div>
    </div>
    <div class="gfs-task-row gfs-task-row-wrap">
      <span class="gfs-task-name">Precision Tokens Left <span class="gfs-task-pts">+${precisionTokenBonus(tokensLeft)} pts</span></span>
      <div class="gfs-num-strip">${Array.from({ length: 7 }, (_, i) =>
        `<button type="button" class="gfs-num-btn${tokensLeft === i ? " active" : ""}" data-special="tokens" data-val="${i}">${i}</button>`
      ).join("")}</div>
    </div>
    ${mission10BonusRowHTML(run)}
  </div>`;
  // Once the clock has stopped, the official 2:30 cutoff can be moved.
  const cutoffHTML = run.finishedAt ? timedCutoffControlHTML(run) : "";
  body.innerHTML = cutoffHTML + bonusHTML + state.runGroups.map((leg) => {
    const legMissions = getLegMissions(leg);
    const missionsHTML = legMissions.map((m) => {
      const score = missionScoreForRun(m, run);
      const max = missionMaxPoints(m);
      const timing = (run.missionTimings || []).find((t) => t.missionId === m.id);
      const rows = visibleTasks(m).map((t) => taskRowHTML(t, run.rawScores)).join("") || `<p class="empty-sub">No tasks.</p>`;
      return `<div class="gfs-subsection">
        <h4>${esc(m.name)} <span class="gfs-task-pts">${score} / ${max}${timing ? ` &middot; ${fmtDuration(timing.durationMs)}` : ""}</span></h4>
        <div class="gfs-task-list">${rows}</div>
      </div>`;
    }).join("");
    return `<div class="gfs-section">
      <h3>${esc(runGroupDisplayName(leg))}</h3>
      ${missionsHTML || `<p class="empty-sub">No missions in this run.</p>`}
    </div>`;
  }).join("");
  bindOverviewEvents();
  bindTimedCutoffControl("#gfs-overview-body", run, () => { updateOverviewTotal(); dbPut("runs", run); });
  updateOverviewTotal();
  dbPut("runs", run); // every overview tap re-renders through here — save it as it happens
}

function bindOverviewEvents() {
  document.querySelectorAll('#gfs-overview-body [data-special="inspection"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.guidedRun.run.equipmentInspectionPassed = btn.dataset.val === "yes";
      renderOverviewBody();
    });
  });
  document.querySelectorAll('#gfs-overview-body [data-special="tokens"]').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.guidedRun.run.precisionTokensRemaining = Number(btn.dataset.val);
      renderOverviewBody();
    });
  });
  bindMission10BonusRow("#gfs-overview-body", state.guidedRun.run, renderOverviewBody);
  document.querySelectorAll('#gfs-overview-body [data-type="bool"] .gfs-choice-btn').forEach((btn) => {
    btn.addEventListener("click", () => {
      state.guidedRun.run.rawScores[btn.dataset.tid] = btn.dataset.val === "yes";
      renderOverviewBody();
    });
  });
  document.querySelectorAll("#gfs-overview-body .gfs-num-btn:not([data-special])").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.guidedRun.run.rawScores[btn.dataset.tid] = Number(btn.dataset.val);
      renderOverviewBody();
    });
  });
  document.querySelectorAll('#gfs-overview-body [data-type="choice"] .gfs-choice-btn').forEach((btn) => {
    btn.addEventListener("click", () => {
      const v = btn.dataset.val;
      state.guidedRun.run.rawScores[btn.dataset.tid] = v === "" ? null : Number(v);
      renderOverviewBody();
    });
  });
}

function updateOverviewTotal() {
  const el = document.getElementById("gfs-overview-total");
  if (el) el.innerHTML = scoreDisplayHTML(state.guidedRun.run, state.missions);
}

// Opens an incomplete game run — from any device, started by anyone — in
// the editable Final Overview, with the clock stopped. Every tap saves and
// syncs like normal, and Save & Finish turns it into a regular saved run.
async function reopenIncompleteRun(id) {
  if (state.guidedRun) return;
  const run = await dbGet("runs", id); // freshest copy, including anything a teammate synced
  if (!run || run.deleted || !run.inProgress) { await loadRuns(); return; }
  const idleMs = Date.now() - (run.updatedAt || 0);
  if (run.updatedAt && idleMs < 3 * 60 * 1000) {
    const mins = Math.max(1, Math.round(idleMs / 60000));
    if (!confirm(`This game run was changed ${mins} min ago — someone may still be scoring it on another device. If you both edit it, the last change saved wins. Open it anyway?`)) return;
  }
  run.rawScores = run.rawScores || {};
  run.missionTimings = run.missionTimings || [];
  run.transitionTimings = run.transitionTimings || [];
  if (!run.finishedAt) {
    // The clock is long gone, so the run ends where the last thing was
    // scored on it (or wherever it had already been ended).
    const lastScoredMs = (run.scoreLog || []).reduce((mx, e) => Math.max(mx, e.ms || 0), 0);
    run.totalTimeMs = run.totalTimeMs ?? lastScoredMs;
    run.finishedAt = (run.startedAt || Date.now()) + run.totalTimeMs;
    if (run.totalTimeMs < MATCH_LENGTH_MS) run.endedEarly = true;
  }
  const legs = state.runGroups.filter((g) => getLegMissions(g).some((m) => visibleTasks(m).length));
  state.guidedRun = {
    run,
    reopened: true,
    legs,
    legIdx: Math.max(0, legs.length - 1),
    phase: "out",
    matchStartTs: run.startedAt || Date.now(),
    missionStartTs: Date.now(),
    loggedFlat: flattenScoreState(run),
    played30: true,
    playedBuzzer: true,
    timeExpired: true,
    screen: "overview",
  };
  renderGuidedOverview();
}
async function finalizeGuidedRun() {
  stopGuidedTimer();
  const { run } = state.guidedRun;
  if (!run.finishedAt) {
    const now = Date.now();
    run.finishedAt = now;
    run.totalTimeMs = now - state.guidedRun.matchStartTs;
  }
  run.inProgress = false;
  await dbPut("runs", run);
  state.guidedRun = null;
  closeGuidedFullscreen();
  await loadRuns();
  syncToTeamDrive();
}
// ---- Saved game runs / analysis ----
async function loadRuns() {
  state.runs = (await dbGetAll("runs")).filter((r) => !r.deleted).sort((a, b) => a.order - b.order);
  renderRuns();
}
async function restoreDeletedRun(id) {
  const run = await dbGet("runs", id);
  if (!run) return;
  delete run.deleted;
  delete run.deletedAt;
  run.restoredAt = Date.now(); // lets this restore win over older "deleted" copies during team sync
  await dbPut("runs", run);
  await loadRuns();
  syncToTeamDrive();
}
async function restoreDeletedEntry(entry) {
  delete entry.deleted;
  delete entry.deletedAt;
  entry.restoredAt = Date.now(); // lets this restore win over older "deleted" copies during team sync
  delete entry.deletedWithAttachmentId;
  await dbPut("entries", entry);
  renderAttachmentChips();
  await renderEntryList();
  await renderIterationTotal();
  renderAttachmentsSetup();
  syncToTeamDrive();
}

// ---- Recently Deleted (cloud-restorable trash) ----
// Every delete in this app is a soft delete now — this is the "later" undo,
// separate from and longer-lived than the immediate 8-second toast: restore
// any specific item, any time, not just right after deleting it.
async function openRecentlyDeletedModal() {
  const [allAttachments, allEntries, allRunGroups, allMissions, allRuns] = await Promise.all([
    dbGetAll("attachments"), dbGetAll("entries"), dbGetAll("runGroups"), dbGetAll("missions"), dbGetAll("runs"),
  ]);
  const deletedAttachments = allAttachments.filter((a) => a.deleted);
  const deletedEntries = allEntries.filter((e) => e.deleted);
  const deletedRunGroups = allRunGroups.filter((g) => g.deleted);
  const deletedMissions = allMissions.filter((m) => m.deleted);
  const deletedTasks = [];
  allMissions.forEach((m) => { (m.tasks || []).forEach((t) => { if (t.deleted) deletedTasks.push({ mission: m, task: t }); }); });
  const deletedRuns = allRuns.filter((r) => r.deleted);
  const totalCount = deletedAttachments.length + deletedEntries.length + deletedRunGroups.length + deletedMissions.length + deletedTasks.length + deletedRuns.length;

  openModal(`
    <h2>Recently Deleted</h2>
    ${totalCount === 0 ? `<p class="empty-sub">Nothing deleted.</p>` : `<div id="rd-sections"></div>`}
    <div class="modal-actions"><button class="btn btn-ghost btn-full" id="m-close" type="button">Close</button></div>
  `);
  document.getElementById("m-close").addEventListener("click", closeModal);
  if (totalCount === 0) return;
  const container = document.getElementById("rd-sections");

  function addSection(title, items, nameFn, deletedAtFn, onRestore) {
    if (!items.length) return;
    const section = document.createElement("div");
    section.className = "gfs-section";
    section.innerHTML = `<h3>${esc(title)}</h3>`;
    const list = document.createElement("div");
    list.className = "mission-list";
    const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
    items.forEach((item) => {
      const deletedAt = deletedAtFn(item);
      const daysLeft = Math.max(0, Math.ceil((deletedAt + THIRTY_DAYS_MS - Date.now()) / (24 * 60 * 60 * 1000)));
      const daysLeftText = daysLeft === 0 ? "Less than a day left" : `${daysLeft} day${daysLeft === 1 ? "" : "s"} left`;
      const row = document.createElement("div");
      row.className = "mission-row";
      row.innerHTML = `
        <div class="m-info">
          <div class="m-name">${esc(nameFn(item))}</div>
          <div class="m-sub">${daysLeftText}</div>
        </div>
        <button class="btn btn-ghost">Restore</button>
      `;
      row.querySelector("button").addEventListener("click", async () => {
        await onRestore(item);
        closeModal();
        openRecentlyDeletedModal();
      });
      list.appendChild(row);
    });
    section.appendChild(list);
    container.appendChild(section);
  }

  addSection("Attachments", deletedAttachments, (a) => a.name, (a) => a.deletedAt, (a) => restoreDeletedAttachment(a.id));
  addSection("Log entries", deletedEntries, (e) => e.whatChanged || e.whyChanged || "Entry", (e) => e.deletedAt, (e) => restoreDeletedEntry(e));
  addSection("Runs", deletedRunGroups, (g) => g.name, (g) => g.deletedAt, (g) => restoreDeletedRunGroup(g.id));
  addSection("Missions", deletedMissions, (m) => m.name, (m) => m.deletedAt, (m) => restoreDeletedMission(m.id));
  addSection("Tasks", deletedTasks, ({ mission, task }) => `${task.name} (in ${mission.name})`, ({ task }) => task.deletedAt, ({ mission, task }) => restoreDeletedTask(mission.id, task.id));
  addSection("Game runs", deletedRuns, (r) => runDisplayLabel(r), (r) => r.deletedAt, (r) => restoreDeletedRun(r.id));
}

function getRunDateFilterRange() {
  const fromVal = document.getElementById("run-filter-from")?.value;
  const toVal = document.getElementById("run-filter-to")?.value;
  return {
    from: fromVal ? new Date(fromVal).getTime() : -Infinity,
    to: toVal ? new Date(toVal).getTime() : Infinity,
  };
}

// Today / Yesterday / "Mon, Jul 21" — whichever reads fastest at a glance.
function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

function renderRuns() {
  const list = document.getElementById("run-list");
  const stats = document.getElementById("run-stats");
  list.innerHTML = "";
  // Sorted by when each game run started (not its stored order), so a run
  // synced in from a teammate or saved later still lands under the right day.
  const allCompleted = state.runs.filter((r) => !r.inProgress)
    .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0) || String(a.id).localeCompare(String(b.id)));
  const incomplete = state.runs.filter((r) => r.inProgress);
  const { from, to } = getRunDateFilterRange();
  const completed = allCompleted.filter((r) => { const t = r.startedAt || 0; return t >= from && t <= to; });

  if (!allCompleted.length && !incomplete.length) {
    list.innerHTML = `<p class="empty-sub">No practice game runs yet. Click Start New Practice Game Run to begin tracking your progress.</p>`;
    stats.innerHTML = "";
    return;
  }
  if (!completed.length) {
    list.innerHTML = `<p class="empty-sub">No completed game runs in that date range (${allCompleted.length} saved in total).</p>`;
  }

  if (completed.length) {
    const totals = completed.map((r) => runTotal(r, state.missions));
    const best = Math.max(...totals);
    const avg = totals.reduce((a, b) => a + b, 0) / totals.length;
    const avgGameTime = completed.reduce((s, r) => s + (r.totalTimeMs || 0), 0) / completed.length;
    const filtered = completed.length !== allCompleted.length;
    stats.innerHTML = `
      <div class="stat-box"><span class="stat-num">${completed.length}${filtered ? `<span class="stat-of"> / ${allCompleted.length}</span>` : ""}</span><span class="stat-label">${filtered ? "Game runs shown" : "Saved game runs"}</span></div>
      <div class="stat-box"><span class="stat-num">${best}</span><span class="stat-label">Best score</span></div>
      <div class="stat-box"><span class="stat-num">${avg.toFixed(1)}</span><span class="stat-label">Avg score</span></div>
      <div class="stat-box"><span class="stat-num">${fmtDuration(avgGameTime)}</span><span class="stat-label">Avg game time</span></div>
    `;
  } else {
    stats.innerHTML = "";
  }

  incomplete.forEach((run) => {
    const card = document.createElement("div");
    card.className = "run-card run-card-incomplete run-card-clickable";
    card.innerHTML = `
      <div class="rc-row">
        <div class="rc-title-block">
          <div class="run-title">${esc(runDisplayLabel(run))}</div>
          <div class="run-date">incomplete run &middot; tap to finish or edit</div>
        </div>
        <div class="rc-stat"><span class="rc-stat-val">${runTotal(run, state.missions)}</span><span class="rc-stat-label">so far</span></div>
        <button class="btn-icon rc-icon-btn" data-act="del" title="Delete">&#128465;&#65039;</button>
      </div>
    `;
    card.addEventListener("click", () => reopenIncompleteRun(run.id));
    card.querySelector('[data-act="del"]').addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!confirm(`Delete incomplete game run "${runDisplayLabel(run)}"?`)) return;
      run.deleted = true;
      run.deletedAt = Date.now();
      await dbPut("runs", run);
      await loadRuns();
      syncToTeamDrive();
      showUndoToast(`Deleted "${runDisplayLabel(run)}".`, async () => {
        await restoreDeletedRun(run.id);
      });
    });
    list.appendChild(card);
  });

  let lastDayKey = null;
  completed.slice().reverse().forEach((run) => {
    const dayKey = new Date(run.startedAt || 0).toDateString();
    if (dayKey !== lastDayKey) {
      lastDayKey = dayKey;
      const header = document.createElement("div");
      header.className = "run-day-header";
      header.textContent = dayLabel(run.startedAt || 0);
      list.appendChild(header);
    }
    const finalTotal = runTotal(run, state.missions);
    const timedTotal = runOfficialTotal(run);
    const avgOp = breakdownAvgOpTime(run);
    const card = document.createElement("div");
    card.className = "run-card run-card-clickable";
    card.innerHTML = `
      <div class="rc-row">
        <div class="rc-title-block">
          <div class="run-title">${esc(runDisplayLabel(run))}</div>
          <div class="run-date">${run.startedAt ? esc(new Date(run.startedAt).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })) : esc(run.date || "")}</div>
        </div>
        <div class="rc-stat"><span class="rc-stat-val">${timedTotal}</span><span class="rc-stat-label">timed</span></div>
        <div class="rc-stat"><span class="rc-stat-val">${finalTotal}</span><span class="rc-stat-label">final</span></div>
        <div class="rc-stat"><span class="rc-stat-val">${fmtDuration(run.totalTimeMs || 0)}</span><span class="rc-stat-label">time</span></div>
        <div class="rc-stat"><span class="rc-stat-val">${avgOp !== null ? fmtDuration(avgOp) : "&mdash;"}</span><span class="rc-stat-label">avg op</span></div>
        <button class="btn-icon rc-icon-btn" data-act="del" title="Delete">&#128465;&#65039;</button>
      </div>
    `;
    card.addEventListener("click", () => renderRunBreakdown(run));
    card.querySelector('[data-act="del"]').addEventListener("click", async (ev) => {
      ev.stopPropagation();
      if (!confirm(`Delete game run "${runDisplayLabel(run)}"?`)) return;
      run.deleted = true;
      run.deletedAt = Date.now();
      await dbPut("runs", run);
      await loadRuns();
      syncToTeamDrive();
      showUndoToast(`Deleted "${runDisplayLabel(run)}".`, async () => {
        await restoreDeletedRun(run.id);
      });
    });
    list.appendChild(card);
  });
}

function breakdownAvgOpTime(run) {
  const transitions = run.transitionTimings || [];
  if (!transitions.length) return null;
  return transitions.reduce((s, t) => s + t.durationMs, 0) / transitions.length;
}
function breakdownTimeLabelHTML(run, avgOp) {
  const cutoffNote = run.timedCutoffMs != null ? ` &middot; official cutoff ${fmtDuration(run.timedCutoffMs)}` : "";
  const opNote = run.tripTracking === false ? "" : ` &middot; avg operation time ${avgOp !== null ? fmtDuration(avgOp) : "&mdash;"}`;
  return `${fmtDuration(run.totalTimeMs || 0)} total time${opNote}${cutoffNote}`;
}
function renderRunBreakdown(run) {
  state.breakdown = { run, editing: false, tab: "scores" };
  const avgOp = breakdownAvgOpTime(run);
  openGuidedFullscreen(`
    <div class="gfs-header">
      <div class="gfs-header-top">
        <button type="button" class="gfs-back-btn" id="brk-back">&#8592;</button>
        <button type="button" class="brk-edit-icon-btn" id="brk-edit-btn" title="Edit">&#9998;&#65039;</button>
        <div class="guided-phase-badge">${esc(runDisplayLabel(run))}</div>
      </div>
      <div class="gfs-timer" id="brk-total">${scoreDisplayHTML(run, state.missions)}</div>
      <div class="gfs-timer-label" id="brk-time-label">${breakdownTimeLabelHTML(run, avgOp)}</div>
      <div class="brk-tabs">
        <button type="button" class="brk-tab-btn" data-tab="scores">Scores</button>
        <button type="button" class="brk-tab-btn" data-tab="timing">Timing</button>
      </div>
    </div>
    <div class="gfs-body" id="brk-body"></div>
    <div class="gfs-footer" id="brk-footer">
      <button type="button" class="btn btn-primary btn-full" id="brk-close-btn">Close</button>
    </div>
  `);
  // While editing, the ← becomes ✕: it cancels the edit (throwing away
  // every change made since tapping ✏️) instead of leaving the screen.
  document.getElementById("brk-back").addEventListener("click", () => {
    const b = state.breakdown;
    if (b.editing) cancelBreakdownEdit();
    else closeGuidedFullscreen();
  });
  document.getElementById("brk-close-btn").addEventListener("click", closeGuidedFullscreen);
  document.getElementById("brk-edit-btn").addEventListener("click", async () => {
    const b = state.breakdown;
    const wasEditing = b.editing;
    // Edits change the run in place as you tap, so remember exactly how it
    // was before editing started — that's what ✕ puts back.
    if (!wasEditing) b.beforeEdit = JSON.parse(JSON.stringify(b.run));
    // Flip the screen right away (so the tap feels instant and closing the
    // screen mid-save can't break anything), then save in the background.
    b.editing = !b.editing;
    renderBreakdownTabs();
    if (wasEditing) {
      b.beforeEdit = null;
      await dbPut("runs", b.run);
      await loadRuns();
      syncToTeamDrive();
    }
  });
  renderBreakdownTabs();
}

// Puts the run back exactly as it was when ✏️ was tapped. Nothing was
// saved while editing, so there's nothing to undo in storage.
function cancelBreakdownEdit() {
  const b = state.breakdown;
  if (!b || !b.editing) return;
  if (b.beforeEdit) {
    Object.keys(b.run).forEach((k) => { delete b.run[k]; });
    Object.assign(b.run, JSON.parse(JSON.stringify(b.beforeEdit)));
  }
  b.beforeEdit = null;
  b.editing = false;
  renderBreakdownTabs();
  refreshBreakdownTotal();
}
function renderBreakdownTabs() {
  const b = state.breakdown;
  document.querySelectorAll(".brk-tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === b.tab);
    btn.onclick = () => { b.tab = btn.dataset.tab; renderBreakdownTabs(); };
  });
  const editBtn = document.getElementById("brk-edit-btn");
  if (editBtn) {
    editBtn.hidden = b.tab !== "scores";
    // Icon only: ✏️ to start editing, ✓ to save. Close is hidden while editing so it can't be mistaken for Save.
    editBtn.innerHTML = b.editing ? "&#10003;" : "&#9998;&#65039;";
    editBtn.title = b.editing ? "Save changes" : "Edit";
    editBtn.classList.toggle("is-saving", b.editing);
  }
  const backBtn = document.getElementById("brk-back");
  if (backBtn) {
    backBtn.innerHTML = b.editing ? "&#10005;" : "&#8592;";
    backBtn.title = b.editing ? "Cancel editing (discard changes)" : "Back";
  }
  const footer = document.getElementById("brk-footer");
  if (footer) footer.hidden = b.editing;
  if (b.tab === "scores") renderBreakdownScoresTab();
  else renderBreakdownTimingTab();
}

function renderBreakdownScoresTab() {
  const { run, editing } = state.breakdown;
  // Same as the Final Overview: score changes made here show up in the
  // "last task counted" picker. (✕ throws these entries away with the edit.)
  if (editing) recordPostRunChanges(run);
  const body = document.getElementById("brk-body");
  const inspectionOn = !!run.equipmentInspectionPassed;
  const tokensLeft = run.precisionTokensRemaining ?? 0;
  const bonusHTML = `<div class="gfs-section">
    <h3>Bonuses</h3>
    <div class="gfs-task-row gfs-task-row-wrap">
      <span class="gfs-task-name">Equipment Inspection <span class="gfs-task-pts">${inspectionOn ? EQUIPMENT_INSPECTION_BONUS : 0} / ${EQUIPMENT_INSPECTION_BONUS}</span></span>
      <div class="gfs-choice-strip">
        <button type="button" class="gfs-choice-btn${inspectionOn ? " active" : ""}" data-special="inspection" data-val="yes">Yes</button>
        <button type="button" class="gfs-choice-btn${!inspectionOn ? " active" : ""}" data-special="inspection" data-val="no">No</button>
      </div>
    </div>
    <div class="gfs-task-row gfs-task-row-wrap">
      <span class="gfs-task-name">Precision Tokens Left <span class="gfs-task-pts">+${precisionTokenBonus(tokensLeft)} pts</span></span>
      <div class="gfs-num-strip">${Array.from({ length: 7 }, (_, i) =>
        `<button type="button" class="gfs-num-btn${tokensLeft === i ? " active" : ""}" data-special="tokens" data-val="${i}">${i}</button>`
      ).join("")}</div>
    </div>
    ${mission10BonusRowHTML(run)}
  </div>`;
  const sectionsHTML = runBreakdownSections(run).map(({ name, missions }) => {
    const missionsHTML = missions.map((m) => {
      const score = missionScoreForRun(m, run);
      const max = missionMaxPoints(m);
      const timing = (run.missionTimings || []).find((t) => t.missionId === m.id);
      const rows = orderedTasksForRun(m, run).map((t) => taskRowHTML(t, run.rawScores || {})).join("") || `<p class="empty-sub">No tasks.</p>`;
      return `<div class="gfs-subsection">
        <h4>${esc(m.name)} <span class="gfs-task-pts">${score} / ${max}${timing ? ` &middot; ${fmtDuration(timing.durationMs)}` : ""}</span></h4>
        <div class="gfs-task-list">${rows}</div>
      </div>`;
    }).join("");
    return `<div class="gfs-section">
      <h3>${esc(name)}</h3>
      ${missionsHTML || `<p class="empty-sub">No missions in this run.</p>`}
    </div>`;
  }).join("");
  body.className = "gfs-body" + (editing ? "" : " brk-readonly");
  body.innerHTML = (editing ? runDetailsEditorHTML(run) + timedCutoffControlHTML(run) : "") + bonusHTML + sectionsHTML;
  if (editing) bindBreakdownEditEvents();
}

// ---- Saved-run editor: name, date and time ----
// For a run scored later than it happened (e.g. competition scores entered
// afterwards): give it a name like "Regionals #1" and the real date/time.
// Blank name = the automatic "Dec. 6 #2" style name, same as always.
const pad2 = (n) => String(n).padStart(2, "0");
function localDateValue(ts) { const d = new Date(ts); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function localTimeValue(ts) { const d = new Date(ts); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`; }
function autoRunLabel(run) { return runDisplayLabel({ ...run, customName: "" }); }
function runDetailsEditorHTML(run) {
  const start = run.startedAt || Date.now();
  return `<div class="gfs-section run-details-section">
    <h3>Game run details</h3>
    <label class="field"><span class="run-details-label">Name</span>
      <input type="text" class="text-input" id="brk-run-name" maxlength="60" placeholder="${esc(autoRunLabel(run))}" value="${esc(run.customName || "")}"></label>
    <div class="run-filter-row run-details-row">
      <label class="field"><span class="run-details-label">Date</span><input type="date" class="text-input" id="brk-run-date" value="${localDateValue(start)}"></label>
      <label class="field"><span class="run-details-label">Time</span><input type="time" class="text-input" id="brk-run-time" value="${localTimeValue(start)}"></label>
    </div>
    <p class="empty-sub">Leave the name blank to use the automatic one. Change the date and time if this game run was scored later than it actually happened.</p>
  </div>`;
}
// Moves the whole run to a new start time: every stored clock time on it
// shifts by the same amount, so its timings and 2:30 mark stay intact.
function shiftRunStart(run, newStart) {
  const delta = newStart - (run.startedAt || newStart);
  if (!delta) return;
  run.startedAt = newStart;
  if (run.finishedAt) run.finishedAt += delta;
  if (run.timeExpiredAt) run.timeExpiredAt += delta;
  (run.missionTimings || []).forEach((t) => {
    if (t.startTs != null) t.startTs += delta;
    if (t.endTs != null) t.endTs += delta;
  });
  run.date = new Date(newStart).toLocaleDateString();
}
function bindRunDetailsEditor(run) {
  const nameEl = document.getElementById("brk-run-name");
  const dateEl = document.getElementById("brk-run-date");
  const timeEl = document.getElementById("brk-run-time");
  if (!nameEl || !dateEl || !timeEl) return;
  const refreshLabels = () => {
    const badge = document.querySelector("#guided-fullscreen .guided-phase-badge");
    if (badge) badge.textContent = runDisplayLabel(run);
    nameEl.placeholder = autoRunLabel(run);
  };
  nameEl.addEventListener("input", () => {
    if (nameEl.value.trim()) run.customName = nameEl.value;
    else delete run.customName;
    refreshLabels();
  });
  const applyDateTime = () => {
    const [y, mo, d] = dateEl.value.split("-").map(Number);
    const [h, mi] = timeEl.value.split(":").map(Number);
    if (!y || !mo || !d || Number.isNaN(h) || Number.isNaN(mi)) return; // half-typed — wait for a full value
    const old = new Date(run.startedAt || Date.now());
    // Keep the original seconds, so re-saving the same time moves nothing.
    shiftRunStart(run, new Date(y, mo - 1, d, h, mi, old.getSeconds(), old.getMilliseconds()).getTime());
    refreshLabels();
  };
  dateEl.addEventListener("change", applyDateTime);
  timeEl.addEventListener("change", applyDateTime);
}

function bindBreakdownEditEvents() {
  const { run } = state.breakdown;
  bindRunDetailsEditor(run);
  document.querySelectorAll('#brk-body [data-special="inspection"]').forEach((btn) => {
    btn.addEventListener("click", () => { run.equipmentInspectionPassed = btn.dataset.val === "yes"; renderBreakdownScoresTab(); refreshBreakdownTotal(); });
  });
  document.querySelectorAll('#brk-body [data-special="tokens"]').forEach((btn) => {
    btn.addEventListener("click", () => { run.precisionTokensRemaining = Number(btn.dataset.val); renderBreakdownScoresTab(); refreshBreakdownTotal(); });
  });
  bindMission10BonusRow("#brk-body", run, () => { renderBreakdownScoresTab(); refreshBreakdownTotal(); });
  bindTimedCutoffControl("#brk-body", run, refreshBreakdownTotal);
  document.querySelectorAll('#brk-body [data-type="bool"] .gfs-choice-btn').forEach((btn) => {
    btn.addEventListener("click", () => { run.rawScores[btn.dataset.tid] = btn.dataset.val === "yes"; renderBreakdownScoresTab(); refreshBreakdownTotal(); });
  });
  document.querySelectorAll("#brk-body .gfs-num-btn:not([data-special])").forEach((btn) => {
    btn.addEventListener("click", () => { run.rawScores[btn.dataset.tid] = Number(btn.dataset.val); renderBreakdownScoresTab(); refreshBreakdownTotal(); });
  });
  document.querySelectorAll('#brk-body [data-type="choice"] .gfs-choice-btn').forEach((btn) => {
    btn.addEventListener("click", () => {
      const v = btn.dataset.val;
      run.rawScores[btn.dataset.tid] = v === "" ? null : Number(v);
      renderBreakdownScoresTab();
      refreshBreakdownTotal();
    });
  });
}
function refreshBreakdownTotal() {
  const { run } = state.breakdown;
  const el = document.getElementById("brk-total");
  if (el) el.innerHTML = scoreDisplayHTML(run, state.missions);
  const label = document.getElementById("brk-time-label");
  if (label) label.innerHTML = breakdownTimeLabelHTML(run, breakdownAvgOpTime(run));
}

function renderBreakdownTimingTab() {
  const { run } = state.breakdown;
  const body = document.getElementById("brk-body");
  const missionTimings = run.missionTimings || [];
  const transitions = run.transitionTimings || [];
  // "Time ran out" marker: drawn right before whichever mission was in
  // progress the instant the buzzer sounded (see handleTimeExpired). If
  // that mission was never actually finished (e.g. the run was ended right
  // after the buzzer), it has no row of its own here at all, so the marker just lands at
  // the very end of what *was* completed instead — still "before" it, since
  // there's nothing to be before.
  if (run.tripTracking === false) {
    body.className = "gfs-body";
    body.innerHTML = `<p class="empty-sub">Robot trip tracking was off for this game run, so only the total time (${fmtDuration(run.totalTimeMs || 0)}) was recorded.</p>`;
    return;
  }
  // Newer runs work out where the marker goes from the official cutoff
  // (which can be moved), using each mission's recorded start/end times.
  let showMarker = !!run.timeExpiredAt;
  let markerMissionId = run.timeExpiredMissionId;
  let markerElapsedMs = run.timeExpiredMissionElapsedMs;
  if (runHasAdjustableCutoff(run)) {
    const cutoffTs = (run.startedAt || 0) + runTimedCutoffMs(run);
    showMarker = runTimedState(run) != null;
    const mt = missionTimings.find((t) => t.endTs != null && t.endTs > cutoffTs);
    markerMissionId = mt ? mt.missionId : null;
    markerElapsedMs = mt && mt.startTs != null && cutoffTs > mt.startTs ? cutoffTs - mt.startTs : null;
  }
  let timeMarkerInserted = !showMarker;
  const timeMarkerHTML = () => {
    const elapsed = markerElapsedMs != null ? fmtDuration(markerElapsedMs) : null;
    const what = run.timedCutoffMs != null ? `Official cutoff (${fmtDuration(run.timedCutoffMs)})` : "Time ran out";
    return `<div class="brk-time-marker"><span class="brk-time-marker-line"></span><span class="brk-time-marker-label">&#9201;&#65039; ${what}${elapsed ? ` &middot; ${elapsed} into this mission` : ""}</span></div>`;
  };
  let html = "";
  let transIdx = 0;
  let lastGroupId;
  let groupRows = "";
  let groupTotal = 0;
  let groupName = "";
  const flushGroup = () => {
    if (!groupName) return;
    html += `<div class="gfs-section">
      <h3>${esc(groupName)} <span class="gfs-task-pts">${fmtDuration(groupTotal)}</span></h3>
      <div class="gfs-task-list">${groupRows}</div>
    </div>`;
  };
  missionTimings.forEach((mt) => {
    if (lastGroupId !== undefined && mt.runGroupId !== lastGroupId) {
      flushGroup();
      if (transitions[transIdx]) {
        html += `<p class="empty-sub brk-transition-row">Operation time: ${fmtDuration(transitions[transIdx].durationMs)}</p>`;
        transIdx++;
      }
      groupRows = "";
      groupTotal = 0;
    }
    if (!timeMarkerInserted && mt.missionId === markerMissionId) {
      groupRows += timeMarkerHTML();
      timeMarkerInserted = true;
    }
    groupName = mt.runGroupName;
    groupTotal += mt.durationMs;
    groupRows += `<div class="gfs-task-row"><span class="gfs-task-name">${esc(mt.missionName)}</span><span class="gfs-task-pts">${fmtDuration(mt.durationMs)}</span></div>`;
    lastGroupId = mt.runGroupId;
  });
  if (!timeMarkerInserted && groupName) { groupRows += timeMarkerHTML(); timeMarkerInserted = true; }
  flushGroup();
  if (!timeMarkerInserted) html += timeMarkerHTML(); // nothing was completed at all before time ran out
  const avgOpTime = transitions.length ? transitions.reduce((s, t) => s + t.durationMs, 0) / transitions.length : 0;
  body.className = "gfs-body";
  body.innerHTML = `<p class="empty-sub">Avg operation time: ${transitions.length ? fmtDuration(avgOpTime) : "—"}</p>`
    + (html || `<p class="empty-sub">No timing data recorded for this run.</p>`);
}

// ==========================================================
// ANALYSIS TAB — across every completed run, not just one
// ==========================================================
state.analysis = { subTab: "trend", dateFrom: null, dateTo: null, showTimeCols: true, trendSpacing: null, trendScore: "timed" };
try { if (localStorage.getItem("barp-analysis-trend-score") === "final") state.analysis.trendScore = "final"; } catch (e) {}
try { state.analysis.showTimeCols = localStorage.getItem("barp-analysis-show-time") !== "0"; } catch (e) {}

function renderAnalysisTab() {
  document.querySelectorAll(".analysis-tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === state.analysis.subTab);
    btn.onclick = () => { state.analysis.subTab = btn.dataset.tab; renderAnalysisTab(); };
  });
  const trendBody = document.getElementById("analysis-trend-body");
  const missionsBody = document.getElementById("analysis-missions-body");
  if (state.analysis.subTab === "trend") {
    trendBody.hidden = false;
    missionsBody.hidden = true;
    renderScoreTrendChart();
  } else {
    trendBody.hidden = true;
    missionsBody.hidden = false;
    renderMissionsAnalysisTable();
  }
}

function fmtPct(x) { return x == null ? "—" : `${Math.round(x * 100)}%`; }
function fmtPPS(x) { return x == null ? "—" : x.toFixed(2); }

// A task/mission's "success rate" is its average earned points as a percent
// of max — this handles partial-credit tasks (number/choice) properly, not
// just plain achieved/not-achieved.
// `completed` is passed in (rather than recomputed from state.runs here) so
// callers can scope this to a date range (in-app Analysis filter) or to
// every run ever (Google Sheets export) using the exact same logic.
function computeMissionAnalytics(completed) {
  return state.missions.map((m) => {
    const max = missionMaxPoints(m);
    const scores = completed.map((r) => missionScoreForRun(m, r));
    const successRate = max > 0 && completed.length ? (scores.reduce((a, b) => a + b, 0) / completed.length) / max : null;
    const timings = completed.flatMap((r) => (r.missionTimings || []).filter((t) => t.missionId === m.id).map((t) => t.durationMs));
    const avgTimeMs = timings.length ? timings.reduce((a, b) => a + b, 0) / timings.length : null;
    const avgPoints = completed.length ? scores.reduce((a, b) => a + b, 0) / completed.length : null;
    const pointsPerSec = avgTimeMs && avgPoints != null ? avgPoints / (avgTimeMs / 1000) : null;
    return { mission: m, successRate, avgTimeMs, pointsPerSec, order: m.order };
  });
}
function computeTaskAnalytics(mission, completed) {
  return visibleTasks(mission).map((t, idx) => {
    const max = taskMaxPoints(t);
    let successRate;
    if (max > 0) {
      const scores = completed.map((r) => pointsFromRawTask(t, (r.rawScores || {})[t.id]));
      successRate = completed.length ? (scores.reduce((a, b) => a + b, 0) / completed.length) / max : null;
    } else if (t.type === "bool") {
      // 0-point "tracking only" tasks (e.g. Seed collected) have no points
      // to average, so success rate is just how often it happened.
      successRate = completed.length ? completed.filter((r) => !!(r.rawScores || {})[t.id]).length / completed.length : null;
    } else {
      successRate = null;
    }
    return { task: t, successRate, order: idx };
  });
}
// Bonuses that score every run but aren't part of state.missions at all —
// Mission 10 is deliberately excluded from ever being assignable to a Run
// (see notAssignable above), and Precision Tokens / Equipment Inspection
// were never "missions" in the first place — so none of the three ever
// showed up in the Missions Analysis table. These give each the same
// {successRate, avgTimeMs, pointsPerSec} shape as a real mission row (time
// isn't tracked for any of them, so avgTimeMs/pointsPerSec stay null), plus
// task-shaped subRows so Mission 10's Spider/Snail can each get their own
// line, matching how a real mission's tasks break out underneath it.
function computeBonusAnalytics(completed) {
  const n = completed.length;
  const rate = (fn, max) => (n && max ? completed.reduce((s, r) => s + fn(r), 0) / n / max : null);
  return [
    {
      name: "Equipment Inspection",
      successRate: n ? completed.filter((r) => r.equipmentInspectionPassed).length / n : null,
      avgTimeMs: null, pointsPerSec: null, subRows: [],
    },
    {
      name: "Precision Tokens",
      successRate: rate((r) => precisionTokenBonus(r.precisionTokensRemaining ?? 0), PRECISION_TOKEN_BONUS[PRECISION_TOKENS_START]),
      avgTimeMs: null, pointsPerSec: null, subRows: [],
    },
    {
      name: "Fragile Microhabitats (Mission 10)",
      successRate: rate((r) => mission10Bonus(r), MISSION10_BONUS),
      avgTimeMs: null, pointsPerSec: null,
      subRows: [
        { name: "Spider undisturbed for the whole run", successRate: n ? completed.filter((r) => !r.mission10SpiderDown).length / n : null },
        { name: "Snail undisturbed for the whole run", successRate: n ? completed.filter((r) => !r.mission10SnailDown).length / n : null },
      ],
    },
  ];
}

// ---- Score Trend chart ----
// Plots each run's official score (the timed score at the 2:30 cutoff when
// the clock ran past it), with a horizontal gridline every 100 points. Up to
// 10 runs fit the width; past that the plot keeps a fixed spacing per run and
// scrolls sideways, and can be zoomed by pinching (or ctrl/trackpad-pinch +
// scroll wheel on a computer, or the − / + buttons).
let scoreTrendOutsideClickWired = false;
const TREND_H = 220, TREND_PAD_T = 14, TREND_PAD_B = 12, TREND_AXIS_W = 36, TREND_PAD_X = 14;
const TREND_SCROLL_THRESHOLD = 10, TREND_DEFAULT_SPACING = 36, TREND_MAX_SPACING = 160;
function renderScoreTrendChart() {
  const container = document.getElementById("analysis-trend-body");
  const filterHTML = analysisDateFilterHTML();
  const completed = filterRunsByAnalysisDateRange(state.runs.filter((r) => !r.inProgress))
    .sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  if (completed.length < 2) {
    const ranged = state.analysis.dateFrom || state.analysis.dateTo;
    container.innerHTML = filterHTML + `<p class="empty-sub">Need at least 2 completed game runs${ranged ? " in this date range" : ""} to show a trend.</p>`;
    bindAnalysisDateFilterEvents(container);
    return;
  }
  const n = completed.length;
  const showFinal = state.analysis.trendScore === "final";
  const timeds = completed.map((r) => runOfficialTotal(r));
  const finals = completed.map((r) => runTotal(r, state.missions));
  const scores = showFinal ? finals : timeds;
  const otherScores = showFinal ? timeds : finals;
  const scoreToggleHTML = `<div class="trend-score-toggle">
    <button type="button" class="analysis-tab-btn${showFinal ? "" : " active"}" data-trend-score="timed">Timed score</button>
    <button type="button" class="analysis-tab-btn${showFinal ? " active" : ""}" data-trend-score="final">Final score</button>
  </div>`;
  const maxY = Math.max(100, Math.ceil(Math.max(...scores) / 100) * 100);
  const plotH = TREND_H - TREND_PAD_T - TREND_PAD_B;
  const yFor = (v) => TREND_PAD_T + plotH - (v / maxY) * plotH;
  const ticks = [];
  for (let v = 0; v <= maxY; v += 100) ticks.push(v);
  const scrollable = n > TREND_SCROLL_THRESHOLD;

  container.innerHTML = filterHTML + scoreToggleHTML + `
    <div class="trend-chart">
      <svg class="trend-yaxis" width="${TREND_AXIS_W}" height="${TREND_H}" viewBox="0 0 ${TREND_AXIS_W} ${TREND_H}">
        ${ticks.map((v) => `<text x="${TREND_AXIS_W - 4}" y="${(yFor(v) + 3).toFixed(1)}" font-size="10" text-anchor="end" fill="var(--text-soft)">${v}</text>`).join("")}
      </svg>
      <div class="trend-scroll${scrollable ? " is-scrollable" : ""}" id="trend-scroll"><div class="trend-plot" id="trend-plot"></div></div>
    </div>
    ${scrollable ? `<div class="trend-zoom-row">
      <button type="button" class="btn btn-ghost btn-sm" id="trend-zoom-out" title="Zoom out">&minus;</button>
      <button type="button" class="btn btn-ghost btn-sm" id="trend-zoom-in" title="Zoom in">+</button>
      <span class="empty-sub">Pinch to zoom &middot; swipe to scroll</span>
    </div>` : ""}
    <p class="empty-sub" style="text-align:center;">${n} completed runs &middot; ${showFinal ? "final scores (everything scored)" : "timed scores (at the 2:30 cutoff)"} &middot; tap a point for details</p>
  `;
  bindAnalysisDateFilterEvents(container);
  container.querySelectorAll("[data-trend-score]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.analysis.trendScore = btn.dataset.trendScore;
      try { localStorage.setItem("barp-analysis-trend-score", state.analysis.trendScore); } catch (e) {}
      renderScoreTrendChart();
    });
  });

  const scrollEl = document.getElementById("trend-scroll");
  const plotEl = document.getElementById("trend-plot");
  let spacing = 0;
  const draw = () => {
    const viewW = scrollEl.clientWidth || 300;
    const fitSpacing = (viewW - 2 * TREND_PAD_X) / (n - 1);
    spacing = scrollable
      ? Math.max(fitSpacing, Math.min(TREND_MAX_SPACING, state.analysis.trendSpacing ?? TREND_DEFAULT_SPACING))
      : fitSpacing;
    const plotW = Math.max(viewW, 2 * TREND_PAD_X + (n - 1) * spacing);
    const xFor = (i) => TREND_PAD_X + i * spacing;
    const grid = ticks.map((v) => `<line x1="0" y1="${yFor(v).toFixed(1)}" x2="${plotW}" y2="${yFor(v).toFixed(1)}" stroke="var(--line)" stroke-width="1"/>`).join("");
    const pts = scores.map((s, i) => [xFor(i), yFor(s)]);
    const pathD = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
    const r = spacing < 20 ? 4.5 : 6.5;
    const dots = pts.map((p, i) =>
      `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="${r}" fill="var(--moss)" stroke="var(--paper)" stroke-width="1.5" data-run-idx="${i}" style="cursor:pointer;"></circle>`
    ).join("");
    plotEl.style.width = `${plotW}px`;
    plotEl.innerHTML = `
      <svg width="${plotW}" height="${TREND_H}" viewBox="0 0 ${plotW} ${TREND_H}" style="display:block;">
        ${grid}
        <path d="${pathD}" fill="none" stroke="var(--moss)" stroke-width="2.5" stroke-linejoin="round"/>
        ${dots}
      </svg>
      <div id="trend-tooltip" class="trend-tooltip" hidden></div>`;
  };
  draw();
  if (scrollable) scrollEl.scrollLeft = scrollEl.scrollWidth; // start on the most recent runs

  // Tap a point → details (delegated, since zooming redraws the plot).
  scrollEl.addEventListener("click", (e) => {
    const circle = e.target.closest("circle[data-run-idx]");
    if (!circle) return;
    e.stopPropagation();
    const i = Number(circle.dataset.runIdx);
    const run = completed[i];
    const timeStr = run.totalTimeMs != null ? fmtDuration(run.totalTimeMs) : null;
    const finalNote = otherScores[i] !== scores[i] ? ` <span style="opacity:0.7;">(${otherScores[i]} ${showFinal ? "timed" : "final"})</span>` : "";
    const tooltip = document.getElementById("trend-tooltip");
    tooltip.innerHTML = `<strong>${esc(runDisplayLabel(run))}</strong><br>${scores[i]} pts${finalNote}${timeStr ? ` &middot; ${timeStr}` : ""}`;
    // Clamped so a dot near an edge can't push the tooltip outside the plot.
    const plotW = plotEl.offsetWidth;
    const cx = parseFloat(circle.getAttribute("cx"));
    tooltip.hidden = false;
    // Keep it inside the visible part of the chart: measured width for the
    // sides, and flipped below the point when the point is near the top.
    const half = tooltip.offsetWidth / 2 + 4;
    const viewL = scrollEl.scrollLeft, viewR = viewL + scrollEl.clientWidth;
    tooltip.style.left = `${Math.min(Math.min(plotW, viewR) - half, Math.max(viewL + half, cx))}px`;
    const cy = parseFloat(circle.getAttribute("cy"));
    const below = cy < tooltip.offsetHeight + 16;
    tooltip.style.top = `${cy}px`;
    tooltip.style.transform = below ? "translate(-50%, 14px)" : "translate(-50%, calc(-100% - 12px))";
  });
  if (!scoreTrendOutsideClickWired) {
    scoreTrendOutsideClickWired = true;
    document.addEventListener("click", () => {
      const t = document.getElementById("trend-tooltip");
      if (t) t.hidden = true;
    });
  }
  if (!scrollable) return;

  // Zoom keeps whatever run is under `clientX` (the pinch midpoint) in place.
  const zoomTo = (newSpacing, clientX) => {
    const rect = scrollEl.getBoundingClientRect();
    const anchor = (clientX ?? rect.left + rect.width / 2) - rect.left;
    const runPos = (scrollEl.scrollLeft + anchor - TREND_PAD_X) / spacing;
    state.analysis.trendSpacing = Math.min(TREND_MAX_SPACING, Math.max(4, newSpacing));
    draw();
    state.analysis.trendSpacing = spacing; // store what was actually applied (after clamping to fit)
    scrollEl.scrollLeft = TREND_PAD_X + runPos * spacing - anchor;
  };
  document.getElementById("trend-zoom-in").addEventListener("click", (e) => { e.stopPropagation(); zoomTo(spacing * 1.5); });
  document.getElementById("trend-zoom-out").addEventListener("click", (e) => { e.stopPropagation(); zoomTo(spacing / 1.5); });
  let pinch = null;
  const touchDist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  scrollEl.addEventListener("touchstart", (e) => {
    if (e.touches.length === 2) pinch = { d0: touchDist(e.touches), s0: spacing };
  }, { passive: true });
  scrollEl.addEventListener("touchmove", (e) => {
    if (!pinch || e.touches.length !== 2) return;
    e.preventDefault();
    const mid = (e.touches[0].clientX + e.touches[1].clientX) / 2;
    zoomTo(pinch.s0 * (touchDist(e.touches) / pinch.d0), mid);
  }, { passive: false });
  scrollEl.addEventListener("touchend", (e) => { if (e.touches.length < 2) pinch = null; });
  // Trackpad pinch (and ctrl + scroll wheel) on a computer.
  scrollEl.addEventListener("wheel", (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    zoomTo(spacing * Math.exp(-e.deltaY * 0.01), e.clientX);
  }, { passive: false });
}

// Same red-yellow-green palette as the XLSX export's conditional formatting,
// so the in-app view and the exported spreadsheet read the same way.
function heatColor(t) {
  t = t == null ? 0.5 : Math.max(0, Math.min(1, t));
  const red = [0xF8, 0x69, 0x6B], yellow = [0xFF, 0xEB, 0x84], green = [0x63, 0xBE, 0x7B];
  const [c1, c2, localT] = t < 0.5 ? [red, yellow, t / 0.5] : [yellow, green, (t - 0.5) / 0.5];
  const mix = (i) => Math.round(c1[i] + (c2[i] - c1[i]) * localT);
  return `rgb(${mix(0)},${mix(1)},${mix(2)})`;
}
// Normalizes a value to 0 (worst) - 1 (best) relative to the min/max across
// every mission (or task) being shown — "invert" is for stats where lower is
// actually better (time taken).
function heatFrac(value, values, invert) {
  if (value == null) return null;
  const real = values.filter((v) => v != null);
  if (!real.length) return null;
  const min = Math.min(...real), max = Math.max(...real);
  if (min === max) return 0.5;
  const t = (value - min) / (max - min);
  return invert ? 1 - t : t;
}
function heatCellHTML(text, frac) {
  return frac == null
    ? `<td>${text}</td>`
    : `<td style="background:${heatColor(frac)}; color:#1a1a1a;">${text}</td>`;
}

// Date range filter for the Missions analysis — lives only in memory (not
// persisted), same lifespan as the rest of state.analysis.
function filterRunsByAnalysisDateRange(runs) {
  const { dateFrom, dateTo } = state.analysis;
  if (!dateFrom && !dateTo) return runs;
  const fromTs = dateFrom ? new Date(`${dateFrom}T00:00:00`).getTime() : null;
  const toTs = dateTo ? new Date(`${dateTo}T23:59:59.999`).getTime() : null;
  return runs.filter((r) => {
    if (!r.startedAt) return true; // undated runs stay visible rather than silently vanishing
    if (fromTs != null && r.startedAt < fromTs) return false;
    if (toTs != null && r.startedAt > toTs) return false;
    return true;
  });
}
// Scoped to one sub-tab's container: both Score Trend and Missions draw
// their own copy of this filter, so looking it up by a page-wide id used to
// grab the hidden tab's copy and leave the visible one doing nothing.
function bindAnalysisDateFilterEvents(container) {
  const fromEl = container.querySelector('[data-date="from"]');
  const toEl = container.querySelector('[data-date="to"]');
  const clearEl = container.querySelector('[data-date="clear"]');
  // One date range shared by both Analysis sub-tabs (Score Trend + Missions).
  if (fromEl) fromEl.addEventListener("change", () => { state.analysis.dateFrom = fromEl.value || null; renderAnalysisTab(); });
  if (toEl) toEl.addEventListener("change", () => { state.analysis.dateTo = toEl.value || null; renderAnalysisTab(); });
  if (clearEl) clearEl.addEventListener("click", () => { state.analysis.dateFrom = null; state.analysis.dateTo = null; renderAnalysisTab(); });
}
function analysisDateFilterHTML() {
  const { dateFrom, dateTo } = state.analysis;
  return `
    <div class="run-filter-row">
      <label class="field" style="margin-bottom:0;"><span style="display:block; font-size:0.72rem; color:var(--text-soft); text-transform:uppercase; letter-spacing:0.03em;">From</span><input type="date" data-date="from" class="text-input" value="${dateFrom || ""}"></label>
      <label class="field" style="margin-bottom:0;"><span style="display:block; font-size:0.72rem; color:var(--text-soft); text-transform:uppercase; letter-spacing:0.03em;">To</span><input type="date" data-date="to" class="text-input" value="${dateTo || ""}"></label>
      <button type="button" class="btn btn-ghost btn-sm" data-date="clear">Clear</button>
    </div>
  `;
}
function renderMissionsAnalysisTable() {
  const body = document.getElementById("analysis-missions-body");
  const showTime = state.analysis.showTimeCols;
  const filterHTML = analysisDateFilterHTML() + `
    <label class="checkbox-row checkbox-row-standalone"><input type="checkbox" id="analysis-show-time"${showTime ? " checked" : ""}> Show time columns (Pts/sec and Time)</label>`;
  const bindTop = () => {
    bindAnalysisDateFilterEvents(body);
    document.getElementById("analysis-show-time").addEventListener("change", (e) => {
      state.analysis.showTimeCols = e.target.checked;
      try { localStorage.setItem("barp-analysis-show-time", e.target.checked ? "1" : "0"); } catch (err) {}
      renderMissionsAnalysisTable();
    });
  };
  const completed = filterRunsByAnalysisDateRange(state.runs.filter((r) => !r.inProgress));
  if (!completed.length) {
    body.innerHTML = filterHTML + `<p class="empty-sub">No completed game runs in this range.</p>`;
    bindTop();
    return;
  }
  const data = computeMissionAnalytics(completed).sort((a, b) => a.order - b.order);
  const bonusData = computeBonusAnalytics(completed);
  const ppsVals = data.map((d) => d.pointsPerSec);
  const timeVals = data.map((d) => d.avgTimeMs);

  const missionRowHTML = (name, successRate, pointsPerSec, avgTimeMs, subRowsHTML) => `
    <tr class="analysis-mission-row">
      <td class="analysis-mission-name">${esc(name)}</td>
      ${showTime ? heatCellHTML(fmtPPS(pointsPerSec), heatFrac(pointsPerSec, ppsVals, false)) : ""}
      ${showTime ? heatCellHTML(avgTimeMs != null ? fmtDuration(avgTimeMs) : "—", heatFrac(avgTimeMs, timeVals, true)) : ""}
      ${heatCellHTML(fmtPct(successRate), successRate)}
    </tr>
    ${subRowsHTML}
  `;
  const subRowHTML = (name, tsr) => `
    <tr class="analysis-task-row">
      <td class="analysis-subtable-name">${esc(name)}</td>
      ${showTime ? "<td></td><td></td>" : ""}
      ${heatCellHTML(fmtPct(tsr), tsr)}
    </tr>
  `;

  const rows = data.map(({ mission, successRate, pointsPerSec, avgTimeMs }) => {
    const taskData = computeTaskAnalytics(mission, completed).sort((a, b) => a.order - b.order);
    const taskRowsHTML = taskData.length
      ? taskData.map(({ task, successRate: tsr }) => subRowHTML(task.name, tsr)).join("")
      : `<tr class="analysis-task-row"><td class="analysis-subtable-name" colspan="${showTime ? 4 : 2}"><p class="empty-sub" style="margin:4px 0;">No tasks in this mission.</p></td></tr>`;
    return missionRowHTML(mission.name, successRate, pointsPerSec, avgTimeMs, taskRowsHTML);
  }).join("") + bonusData.map(({ name, successRate, pointsPerSec, avgTimeMs, subRows }) => {
    const subRowsHTML = subRows.map((s) => subRowHTML(s.name, s.successRate)).join("");
    return missionRowHTML(name, successRate, pointsPerSec, avgTimeMs, subRowsHTML);
  }).join("");

  body.innerHTML = filterHTML + `
    <table class="analysis-table">
      <thead><tr><th>Mission</th>${showTime ? "<th>Pts/sec</th><th>Time</th>" : ""}<th>Success</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="empty-sub">Green = best, red = worst. Success is colored on a fixed 0–100% scale${showTime ? "; Pts/sec and Time are relative to your other missions" : ""}.</p>
  `;
  bindTop();
}

// ---- Scoresheet-style CSV export ----
function colLetter(n) {
  // 1-indexed spreadsheet column letters: 1 -> A, 26 -> Z, 27 -> AA, ...
  let s = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}
// Shared by the CSV and XLSX exporters/importer. A "Number" task (e.g. up to
// 4 objects delivered) becomes one row per unit; a "Choice" task becomes one
// row per option. Each resulting row is a genuine binary flag — lossless,
// unlike a single row trying to represent a count or a selection.
function buildScoreRowDefs() {
  const sortedGroups = state.runGroups.slice().sort((a, b) => a.order - b.order);
  const groupNumberById = Object.fromEntries(sortedGroups.map((g, i) => [g.id, i + 1]));
  const groupsById = Object.fromEntries(sortedGroups.map((g) => [g.id, g]));

  const rows = [];
  state.missions.forEach((mission) => {
    const group = groupsById[mission.runGroupId];
    const runName = group ? group.name : "Unassigned";
    const runNum = group ? groupNumberById[group.id] : "";
    visibleTasks(mission).forEach((task) => {
      const base = { mission, task, runName, runNum };
      if (task.type === "number") {
        const max = task.max || 0;
        for (let unit = 1; unit <= max; unit++) {
          rows.push({ ...base, notes: `${task.name} (unit ${unit} of ${max})`, pts: task.pointsPerUnit || 1,
            flagged: (run) => (Number((run.rawScores || {})[task.id]) || 0) >= unit });
        }
      } else if (task.type === "choice") {
        (task.options || []).forEach((opt, idx) => {
          rows.push({ ...base, notes: `${task.name} (option: ${opt.label})`, pts: opt.points || 0,
            flagged: (run) => (run.rawScores || {})[task.id] === idx });
        });
      } else {
        rows.push({ ...base, notes: task.name, pts: taskMaxPoints(task),
          flagged: (run) => !!(run.rawScores || {})[task.id] });
      }
    });
  });
  return rows;
}

function buildScoresheetCSV(runs) {
  const rows = buildScoreRowDefs();

  // Run-flag columns start right after "M#,Official Name,Notes,Pts,Name,#"
  // (6 columns), so the first flag column is G, matching the template.
  const firstFlagCol = 7;
  const lastFlagCol = firstFlagCol + runs.length - 1;
  const flagRangeFor = (rowNum) => `${colLetter(firstFlagCol)}${rowNum}:${colLetter(lastFlagCol)}${rowNum}`;
  const bonusRowCount = 2; // Precision Token Points, Equipment Inspection
  const lastDataRow = rows.length + 1 + bonusRowCount; // +1 for header row
  const lastTaskRow = rows.length + 1; // last row that has a Success Rate formula
  const successRateColLetter = colLetter(lastFlagCol + 1);

  // Row 1: per-run total-score formulas (SUMPRODUCT of each row's points
  // against that run's flags) — matches the template exactly, these are
  // live formulas, not just the run's label as plain text.
  const headerRunCells = runs.map((r, i) => `=SUMPRODUCT($D2:$D${lastDataRow},${colLetter(firstFlagCol + i)}2:${colLetter(firstFlagCol + i)}${lastDataRow})`);
  const header = ["M#", "Official Name", "Task", "Pts", "Name", "#", ...headerRunCells, "Success Rate", "", `=AVERAGE(${successRateColLetter}2:${successRateColLetter}${lastTaskRow})`];
  const lines = [header.map(csvEscape).join(",")];

  rows.forEach((row, i) => {
    const { mission, notes, pts, runName, runNum, flagged } = row;
    const rowNum = i + 2; // +2: header is row 1, data starts at row 2
    const flags = runs.map((r) => (flagged(r) ? "1" : ""));
    // A real spreadsheet formula (not a pre-computed number) so it recalculates
    // if the flags are ever edited after export/import — matches the
    // template's own Success Rate formula pattern exactly.
    const successRateFormula = runs.length
      ? `=SUM(${flagRangeFor(rowNum)})/COUNTIF(${colLetter(firstFlagCol)}$1:${colLetter(lastFlagCol)}$1,">100")`
      : "";
    const rowVals = [mission.number ?? "", mission.name, notes, pts, runName, runNum, ...flags, successRateFormula];
    lines.push(rowVals.map(csvEscape).join(","));
  });

  const tokenRow = ["", "", "", 1, "Precision Token Points", "", ...runs.map((r) => String(precisionTokenBonus(r.precisionTokensRemaining ?? 0)))];
  lines.push(tokenRow.map(csvEscape).join(","));
  const inspectionRow = ["", "", "", 1, "Equipment Inspection", "", ...runs.map((r) => String(r.equipmentInspectionPassed ? EQUIPMENT_INSPECTION_BONUS : 0))];
  lines.push(inspectionRow.map(csvEscape).join(","));

  return lines.join("\n");
}

const RUNS_PER_SHEET = 10; // matches the template's fixed 10 run columns (G:P)

function sheetTitleForRuns(runsChunk, sheetIdx) {
  if (!runsChunk.length) return "Runs";
  const fmt = (ts) => { const d = new Date(ts); return `${d.getMonth() + 1}-${d.getDate()}`; };
  const times = runsChunk.map((r) => r.startedAt || 0);
  const lo = fmt(Math.min(...times)), hi = fmt(Math.max(...times));
  const label = lo === hi ? lo : `${lo}_${hi}`;
  return `Runs ${label}`.slice(0, 31); // Excel sheet name hard limit
}

function buildScoresheetSheet(wb, sheetName, rows, runsChunk) {
  const ws = wb.addWorksheet(sheetName);
  const firstFlagCol = 7; // G
  const lastFlagCol = firstFlagCol + RUNS_PER_SHEET - 1; // always P — fixed 10 columns
  const firstFlagLetter = colLetter(firstFlagCol);
  const lastFlagLetter = colLetter(lastFlagCol);
  const successRateCol = lastFlagCol + 1;
  const successRateLetter = colLetter(successRateCol);
  const bonusRowCount = 2;
  const lastDataRow = rows.length + 1 + bonusRowCount;
  const lastTaskRow = rows.length + 1;

  const headerLabels = ["M#", "Official Name", "Task", "Pts", "Name", "#"];
  headerLabels.forEach((label, i) => {
    const cell = ws.getCell(1, i + 1);
    cell.value = label;
    cell.font = { bold: true };
  });
  for (let i = 0; i < RUNS_PER_SHEET; i++) {
    const col = firstFlagCol + i;
    const cell = ws.getCell(1, col);
    cell.value = { formula: `SUMPRODUCT($D2:$D${lastDataRow},${colLetter(col)}2:${colLetter(col)}${lastDataRow})` };
    cell.font = { bold: true, color: { argb: "FFFF0000" } };
  }
  const rateHeaderCell = ws.getCell(1, successRateCol);
  rateHeaderCell.value = "Success Rate";
  rateHeaderCell.font = { bold: true };
  rateHeaderCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF00FF00" } };
  const avgCell = ws.getCell(1, successRateCol + 2);
  avgCell.value = { formula: `AVERAGE(${successRateLetter}2:${successRateLetter}${lastTaskRow})` };
  avgCell.font = { bold: true, color: { argb: "FFFFFF00" } };
  avgCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFF0000" } };
  avgCell.numFmt = "0%";

  rows.forEach((row, i) => {
    const { mission, notes, pts, runName, runNum, flagged } = row;
    const rowNum = i + 2;
    ws.getCell(rowNum, 1).value = mission.number ?? null;
    ws.getCell(rowNum, 2).value = mission.name;
    ws.getCell(rowNum, 3).value = notes;
    ws.getCell(rowNum, 4).value = pts;
    ws.getCell(rowNum, 5).value = runName;
    ws.getCell(rowNum, 6).value = runNum || null;
    for (let ci = 0; ci < RUNS_PER_SHEET; ci++) {
      const r = runsChunk[ci]; // undefined past the actual run count — leave blank
      ws.getCell(rowNum, firstFlagCol + ci).value = r && flagged(r) ? 1 : null;
    }
    const rateCell = ws.getCell(rowNum, successRateCol);
    rateCell.value = {
      formula: `SUM(${firstFlagLetter}${rowNum}:${lastFlagLetter}${rowNum})/COUNTIF(${firstFlagLetter}$1:${lastFlagLetter}$1,">100")`,
    };
    rateCell.numFmt = "0%";
  });

  [["Precision Token Points", (r) => precisionTokenBonus(r.precisionTokensRemaining ?? 0)],
   ["Equipment Inspection", (r) => (r.equipmentInspectionPassed ? EQUIPMENT_INSPECTION_BONUS : 0)]]
    .forEach(([label, valueFn], bi) => {
      const rowNum = lastTaskRow + 1 + bi;
      ws.getCell(rowNum, 4).value = 1;
      ws.getCell(rowNum, 5).value = label;
      for (let ci = 0; ci < RUNS_PER_SHEET; ci++) {
        const r = runsChunk[ci];
        ws.getCell(rowNum, firstFlagCol + ci).value = r ? valueFn(r) : null;
      }
    });

  // Category-row banding: light blue across A:SuccessRate for every task row
  // whose "#" (category number) is odd — matches the template exactly.
  ws.addConditionalFormatting({
    ref: `A2:${successRateLetter}${lastTaskRow}`,
    rules: [{
      type: "expression",
      formulae: ["ISODD($F2)"],
      style: { fill: { type: "pattern", pattern: "solid", bgColor: { argb: "FFCFE2F3" } } },
    }],
  });
  // Red-yellow-green heatmap on the Success Rate column — fixed 0%/50%/100%
  // stops (not percentile-based) since Success Rate is inherently bounded to
  // that range, so a fixed scale is the meaningful one, not a relative one.
  ws.addConditionalFormatting({
    ref: `${successRateLetter}2:${successRateLetter}${lastTaskRow}`,
    rules: [{
      type: "colorScale",
      cfvo: [{ type: "num", value: 0 }, { type: "num", value: 0.5 }, { type: "num", value: 1 }],
      color: [{ argb: "FFFF0000" }, { argb: "FFFFFF00" }, { argb: "FF57BB8A" }],
    }],
  });

  ws.getColumn(1).width = 5;
  ws.getColumn(2).width = 18;
  ws.getColumn(3).width = 20;
  ws.getColumn(4).width = 5;
  ws.getColumn(5).width = 12;
  ws.getColumn(6).width = 5;
  for (let i = 0; i < RUNS_PER_SHEET; i++) ws.getColumn(firstFlagCol + i).width = 6;
  ws.getColumn(successRateCol).width = 8;
}

async function buildScoresheetXLSX(runs) {
  const rows = buildScoreRowDefs();
  const sortedRuns = runs.slice().sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  const chunks = [];
  for (let i = 0; i < sortedRuns.length; i += RUNS_PER_SHEET) chunks.push(sortedRuns.slice(i, i + RUNS_PER_SHEET));
  if (!chunks.length) chunks.push([]); // still produce one (blank) sheet if there are zero runs

  const wb = new ExcelJS.Workbook();
  const usedNames = new Set();
  chunks.forEach((runsChunk, i) => {
    let name = sheetTitleForRuns(runsChunk, i);
    while (usedNames.has(name)) name = `${name.slice(0, 28)} ${i}`; // guard against duplicate sheet names
    usedNames.add(name);
    buildScoresheetSheet(wb, name, rows, runsChunk);
  });

  const buf = await wb.xlsx.writeBuffer();
  return buf;
}

// Reads a scoresheet .xlsx in exactly the shape buildScoresheetXLSX produces:
// header row with M#/Official Name/Notes/Pts/Name/#, one column per run up to
// a "Success Rate" column, then two bonus rows (Precision Token Points,
// Equipment Inspection). Rows are matched back to real tasks by (mission
// name, task name); Number tasks are split into one row per unit
// ("Task (unit N of MAX)") and Choice tasks into one row per option
// ("Task (option: LABEL)") — this makes the round trip fully lossless for
// every task type, not just Yes/No.
async function importScoresheetXLSX(file) {
  const buf = await file.arrayBuffer();
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  if (!wb.worksheets.length) throw new Error("No sheet found in that file.");

  const cellText = (row, col) => {
    const v = row.getCell(col).value;
    if (v && typeof v === "object" && "result" in v) return String(v.result ?? "").trim();
    return String(v ?? "").trim();
  };
  const cellNumber = (row, col) => {
    const v = row.getCell(col).value;
    const n = v && typeof v === "object" && "result" in v ? v.result : v;
    return Number(n) || 0;
  };

  const taskLookup = new Map();
  state.missions.forEach((m) => {
    visibleTasks(m).forEach((t) => {
      const mKey = (m.name || "").trim().toLowerCase();
      taskLookup.set(`${mKey}|||${(t.name || "").trim().toLowerCase()}`, t);
      // Older names for renamed tasks, so scoresheets exported before the
      // rename still import into the right row.
      for (const oldName of RENAMED_TASK_OLD_NAMES[t.bankTaskId] || []) {
        taskLookup.set(`${mKey}|||${oldName.toLowerCase()}`, t);
      }
    });
  });
  const unitPattern = /^(.*) \(unit (\d+) of \d+\)$/;
  const optionPattern = /^(.*) \(option: (.+)\)$/;

  const importedAt = Date.now();
  const todayStr = new Date(importedAt).toLocaleDateString();
  const newRuns = [];
  let unmatchedCount = 0;
  let sheetsUsed = 0;

  for (const ws of wb.worksheets) {
    const firstFlagCol = 7; // G
    const headerRow = ws.getRow(1);
    let successRateCol = null;
    for (let c = firstFlagCol; c <= ws.columnCount + 1; c++) {
      if (cellText(headerRow, c).toLowerCase() === "success rate") { successRateCol = c; break; }
    }
    if (!successRateCol) continue; // not a scoresheet-shaped sheet — skip it rather than failing the whole import
    const runCount = successRateCol - firstFlagCol;
    if (runCount <= 0) continue;
    sheetsUsed++;

    const taskGroups = new Map(); // task.id -> { task, subRows: [{ row, unit?, optionLabel? }] }
    let tokenRow = null, inspectionRow = null;
    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const nameColText = cellText(row, 5).toLowerCase();
      if (nameColText === "precision token points") { tokenRow = row; continue; }
      if (nameColText === "equipment inspection") { inspectionRow = row; continue; }
      const notes = cellText(row, 3);
      if (!notes) continue;
      const missionName = cellText(row, 2).toLowerCase();

      let baseTaskName = notes, unit = null, optionLabel = null;
      const unitMatch = notes.match(unitPattern);
      const optionMatch = notes.match(optionPattern);
      if (unitMatch) { baseTaskName = unitMatch[1]; unit = Number(unitMatch[2]); }
      else if (optionMatch) { baseTaskName = optionMatch[1]; optionLabel = optionMatch[2]; }

      const task = taskLookup.get(`${missionName}|||${baseTaskName.trim().toLowerCase()}`);
      if (!task) { unmatchedCount++; continue; }
      if (!taskGroups.has(task.id)) taskGroups.set(task.id, { task, subRows: [] });
      taskGroups.get(task.id).subRows.push({ row, unit, optionLabel });
    }

    for (let ci = 0; ci < runCount; ci++) {
      const col = firstFlagCol + ci;
      const rawScores = {};
      taskGroups.forEach(({ task, subRows }) => {
        if (task.type === "number") {
          const count = subRows.filter((sr) => cellNumber(sr.row, col) > 0).length;
          if (count > 0) rawScores[task.id] = count;
        } else if (task.type === "choice") {
          const hit = subRows.find((sr) => cellNumber(sr.row, col) > 0);
          if (hit) {
            const idx = (task.options || []).findIndex((o) => o.label === hit.optionLabel);
            if (idx >= 0) rawScores[task.id] = idx;
          }
        } else {
          if (cellNumber(subRows[0].row, col) > 0) rawScores[task.id] = true;
        }
      });
      const tokenBonusVal = tokenRow ? cellNumber(tokenRow, col) : 0;
      const inspectionVal = inspectionRow ? cellNumber(inspectionRow, col) : 0;
      // Skip fully-blank columns — these are unused padding slots (a sheet
      // always has 10 run columns even if fewer real runs filled it), not
      // actual runs, so don't manufacture an empty run for them.
      if (!Object.keys(rawScores).length && tokenBonusVal <= 0 && inspectionVal <= 0) continue;
      newRuns.push({
        id: crypto.randomUUID(),
        order: state.runs.length + newRuns.length,
        label: `Imported Run ${newRuns.length + 1}`,
        date: todayStr,
        startedAt: importedAt + newRuns.length,
        finishedAt: importedAt + newRuns.length,
        inProgress: false,
        precisionTokensRemaining: tokensFromPrecisionBonus(tokenBonusVal),
        equipmentInspectionPassed: inspectionVal > 0,
        rawScores,
        totalTimeMs: 0,
        missionTimings: [],
        transitionTimings: [],
        notes: "Imported from scoresheet XLSX",
        // No historical order info comes from the XLSX itself, so this just
        // uses whatever order things are in right now, at import time.
        orderSnapshot: captureOrderSnapshot(),
      });
    }
  }
  if (!sheetsUsed) throw new Error('Could not find a "Success Rate" column on any sheet — this doesn\'t look like a BARP scoresheet export.');
  for (const run of newRuns) await dbPut("runs", run);
  await loadRuns();
  return { importedCount: newRuns.length, unmatchedCount };
}

// Note: the in-app "Export scoresheet" / "Import scoresheet" buttons on the
// Runs view were removed. buildScoresheetCSV / buildScoresheetXLSX /
// importScoresheetXLSX below are now unused by the UI but left in place —
// writeScoreDataSheet() (Google Sheets export) still reuses buildScoreRowDefs,
// and these functions are handy to keep around if CSV/XLSX export ever needs
// to come back.

// ==========================================================
// BACKUP
// ==========================================================
document.getElementById("btn-recently-deleted").addEventListener("click", () => openRecentlyDeletedModal());
document.getElementById("btn-export-backup").addEventListener("click", async () => {
  const data = {
    version: 2,
    exportedAt: Date.now(),
    attachments: await dbGetAll("attachments"),
    entries: await dbGetAll("entries"),
    missions: await dbGetAll("missions"),
    runs: await dbGetAll("runs"),
    meta: await dbGetAll("meta"),
    runGroups: await dbGetAll("runGroups"),
  };
  download(`BARP-backups/barp-backup-${Date.now()}.json`, JSON.stringify(data, null, 2), "application/json");
});

document.getElementById("btn-import-backup").addEventListener("click", () => document.getElementById("file-import-backup").click());
document.getElementById("btn-reset-db").addEventListener("click", async () => {
  if (state.firebaseUser) {
    setSyncStatus("Syncing before reset…");
    try {
      await performFirestoreSync();
      setSyncStatus("Connected");
      if (!confirm("Everything on this device has just been synced to your team's cloud database. Reset local data now? It'll pull back down automatically the next time this device signs in.")) return;
    } catch (e) {
      setSyncStatus("Sync failed — will retry on the next change.");
      if (!confirm(`Couldn't confirm everything is synced (${e.message}). If you reset now, anything not already synced could be lost for good. Reset anyway?`)) return;
    }
  } else {
    if (!confirm("This clears everything stored on this device. You're not signed in, so nothing will pull back down automatically — sign in first if you want your data to come back afterward. Reset anyway?")) return;
  }
  resetLocalDatabase();
});
document.getElementById("file-import-backup").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  if (!confirm("This replaces everything currently stored on this device with the backup file. Continue?")) return;
  try {
    const data = JSON.parse(await file.text());
    await dbClear("attachments"); await dbClear("entries"); await dbClear("missions"); await dbClear("runs"); await dbClear("meta"); await dbClear("runGroups");
    for (const a of data.attachments || []) await dbPut("attachments", a);
    for (const en of data.entries || []) await dbPut("entries", en);
    for (const m of data.missions || []) await dbPut("missions", m);
    for (const r of data.runs || []) await dbPut("runs", r);
    for (const meta of data.meta || []) await dbPut("meta", meta);
    for (const g of data.runGroups || []) await dbPut("runGroups", g);
    await initAll();
    alert("Backup restored.");
  } catch (err) {
    alert("Couldn't read that backup file: " + err.message);
  }
});

// ---------- Firebase sign-in + Firestore sync ----------
// Firebase Auth handles the whole Google sign-in flow itself (popup, token,
// persistence) — unlike the old hand-rolled Google Identity Services setup,
// it persists sign-in across reloads on its own (stored in IndexedDB by the
// SDK), so there's no more manual silent-reissue logic needed here.
state.firebaseUser = null;
const FIRESTORE_COLLECTIONS = ["attachments", "entries", "runGroups", "missions", "runs"];
let firestoreListenersStarted = false;
let signInPromptShown = false; // only show the auto sign-in-prompt once per page load

function initFirebaseAuth() {
  if (!window.firebaseAuth) {
    window.addEventListener("firebase-ready", initFirebaseAuth, { once: true });
    return;
  }
  window.firebaseFns.onAuthStateChanged(window.firebaseAuth, (user) => {
    state.firebaseUser = user;
    renderGoogleSignInStatus();
    if (user && !firestoreListenersStarted) {
      firestoreListenersStarted = true;
      startAppVersionWatch();
      startFirestoreListeners();
      purgeOldTrash(); // re-run now that state.firebaseUser is actually set, so the Firestore-side purge (which was skipped at page load, before sign-in resolved) gets a chance to run
    }
    // Firebase Auth tries to silently restore a persisted session on load;
    // this callback firing is how we know whether that worked. If it
    // resolved with no user, the auto sign-in didn't find (or couldn't
    // restore) one — prompt once so the person doesn't have to remember to
    // dig into Settings to sync with their team. Everything still works
    // fully offline if they close it, so this never blocks anything.
    if (!user && !signInPromptShown) {
      signInPromptShown = true;
      showSignInPrompt();
    }
  });
}
function showSignInPrompt() {
  if (state.firebaseUser) return; // already signed in by the time this got called
  openModal(`
    <h2>Sign in to sync</h2>
    <p class="empty-sub">Sign in with Google to keep this device in sync with your team's data. You can keep using BARP fully offline without signing in.</p>
    <div class="modal-actions">
      <button class="btn btn-ghost" id="signin-prompt-dismiss" type="button">Not now</button>
      <button class="btn btn-primary" id="signin-prompt-btn" type="button">&#128100; Sign in with Google</button>
    </div>
  `);
  document.getElementById("signin-prompt-dismiss").addEventListener("click", () => closeModal());
  document.getElementById("signin-prompt-btn").addEventListener("click", async () => {
    if (!window.firebaseAuth) { showErrorBanner("Sign-in isn't ready yet — check your internet connection and try again."); return; }
    try {
      await window.firebaseFns.signInWithPopup(window.firebaseAuth, new window.firebaseFns.GoogleAuthProvider());
      closeModal();
    } catch (e) {
      if (e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request") {
        showErrorBanner(`Sign-in failed: ${e.message}`);
      }
    }
  });
}
function renderGoogleSignInStatus() {
  const statusEl = document.getElementById("google-signin-status");
  const signInBtn = document.getElementById("btn-google-signin");
  const signOutBtn = document.getElementById("btn-google-signout");
  const syncEl = document.getElementById("drive-sync-status");
  const signedIn = !!state.firebaseUser;
  if (statusEl) statusEl.textContent = signedIn ? `Signed in as ${state.firebaseUser.displayName || state.firebaseUser.email}.` : "Not signed in.";
  if (signInBtn) signInBtn.hidden = signedIn;
  if (signOutBtn) signOutBtn.hidden = !signedIn;
  if (syncEl) syncEl.hidden = !signedIn;
  renderAdminSheetsVisibility();
}
document.getElementById("btn-google-signin").addEventListener("click", async () => {
  if (!window.firebaseAuth) { showErrorBanner("Sign-in isn't ready yet — check your internet connection and try again."); return; }
  try {
    await window.firebaseFns.signInWithPopup(window.firebaseAuth, new window.firebaseFns.GoogleAuthProvider());
  } catch (e) {
    if (e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request") {
      showErrorBanner(`Sign-in failed: ${e.message}`);
    }
  }
});
document.getElementById("btn-google-signout").addEventListener("click", () => {
  openModal(`
    <h2>Sign out?</h2>
    <p class="empty-sub">You'll need to sign in again to keep syncing with the team — that may ask for 2-step verification again depending on your account.</p>
    <div class="modal-actions">
      <button class="btn btn-ghost" id="m-cancel" type="button">Cancel</button>
      <button class="btn btn-danger" id="m-confirm-signout" type="button">Sign Out</button>
    </div>
  `);
  document.getElementById("m-cancel").addEventListener("click", closeModal);
  document.getElementById("m-confirm-signout").addEventListener("click", async () => {
    closeModal();
    if (window.firebaseAuth) await window.firebaseFns.signOut(window.firebaseAuth);
  });
});

// ---- Google Sheets export (admin only) ----
// Change this to your own account's email — this is the only gate deciding
// who sees the Sheets export UI at all. Not a security boundary by itself
// (client-side check), but real enforcement comes from the fact that only
// this account has ever gone through the drive.file consent screen, so a
// teammate's token could never actually touch the target spreadsheet anyway.
const ADMIN_EMAIL = "wangjia228@gmail.com";

state.sheets = { accessToken: null, tokenExpiresAt: 0, spreadsheetId: null };

function renderAdminSheetsVisibility() {
  const section = document.getElementById("admin-sheets-section");
  if (!section) return;
  const isAdmin = state.firebaseUser && state.firebaseUser.email === ADMIN_EMAIL;
  section.hidden = !isAdmin;
  renderSheetsConnectStatus();
}
// The access token itself used to live only in memory, so every reload —
// even seconds after connecting — forced clicking "Connect" again, unlike
// Team Sync which resumes automatically via Firebase's own persisted
// session. Access tokens are inherently short-lived (~1hr) and can't be
// silently refreshed the way Firebase's own sign-in is, but persisting it
// means a reload *within* that hour reconnects automatically instead of
// asking you to click through the popup again for no reason.
async function loadStoredSheetsToken() {
  const rec = await dbGet("meta", "sheetsAccessToken");
  return rec?.value || null;
}
function renderSheetsConnectStatus() {
  const statusEl = document.getElementById("sheets-connect-status");
  const connectBtn = document.getElementById("btn-sheets-connect");
  if (!statusEl || !connectBtn) return;
  const connected = state.sheets.accessToken && Date.now() < state.sheets.tokenExpiresAt;
  statusEl.textContent = connected ? "Connected." : "Not connected.";
  connectBtn.textContent = connected ? "Reconnect Google Sheets" : "Connect Google Sheets";
}

async function sheetsFetch(path, options = {}) {
  if (!state.sheets.accessToken || Date.now() >= state.sheets.tokenExpiresAt) {
    throw new Error("Not connected to Google Sheets — click Connect Google Sheets first.");
  }
  const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${state.sheets.accessToken}`, "Content-Type": "application/json", ...(options.headers || {}) },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Sheets API ${res.status}: ${body.slice(0, 300)}`);
  }
  return res.json();
}
function sheetsValuesUpdate(spreadsheetId, range, values, inputOption = "USER_ENTERED") {
  return sheetsFetch(`${spreadsheetId}/values/${encodeURIComponent(range)}?valueInputOption=${inputOption}`, {
    method: "PUT",
    body: JSON.stringify({ range, values }),
  });
}
function sheetsBatchUpdate(spreadsheetId, requests) {
  return sheetsFetch(`${spreadsheetId}:batchUpdate`, {
    method: "POST",
    body: JSON.stringify({ requests }),
  });
}
// "Start fresh": deletes every tab in the export spreadsheet (a spreadsheet
// must always keep at least one, so a blank placeholder holds its place
// for a moment), recreates the standard tabs, and forgets the remembered
// Score Data tabs — so the export rewrites everything from scratch, with
// no leftover formatting, colors, filters, or stray tabs.
async function resetExportSpreadsheet(spreadsheetId) {
  try {
    return await resetExportSpreadsheetOnce(spreadsheetId);
  } catch (e) {
    // The tabs changed under us (e.g. another export) — re-read and retry once.
    if (!/already exists|No sheet with id/i.test(e.message)) throw e;
    return resetExportSpreadsheetOnce(spreadsheetId);
  }
}
async function resetExportSpreadsheetOnce(spreadsheetId) {
  const meta = await sheetsFetch(spreadsheetId);
  const newId = sheetIdMaker(meta.sheets);
  const placeholderId = newId();
  const wanted = ["Time Data", "Analysis", "Attachments", "Backup"];
  const ids = {};
  wanted.forEach((title) => { ids[title] = newId(); });
  // Everything in ONE request, which Google applies all-or-nothing: if the
  // phone sleeps or loses signal, the spreadsheet is either untouched or
  // fully reset — never left with half its tabs deleted.
  await sheetsBatchUpdate(spreadsheetId, [
    { addSheet: { properties: { sheetId: placeholderId, title: `barp-fresh-${placeholderId}` } } },
    ...meta.sheets.map((s) => ({ deleteSheet: { sheetId: s.properties.sheetId } })),
    ...wanted.map((title) => ({ addSheet: { properties: { sheetId: ids[title], title } } })),
    { deleteSheet: { sheetId: placeholderId } },
  ]);
  await dbPut("meta", { key: "scoreDataSheetIds", value: [] });
  await writeTeamSheetsConfig({ scoreDataSheetIds: [] });
  return ids;
}
// Picks tab ids up front (instead of letting Google pick them) so a new tab
// can be created and used in the same all-or-nothing request.
function sheetIdMaker(sheets) {
  const used = new Set(sheets.map((s) => s.properties.sheetId));
  return () => {
    let id;
    do { id = 1 + Math.floor(Math.random() * 2000000000); } while (used.has(id));
    used.add(id);
    return id;
  };
}
// Team-wide "someone is exporting right now" marker, so two devices don't
// rewrite the same spreadsheet at the same moment (which is what left
// half-renamed tabs and "No sheet with id" errors behind).
const EXPORT_LOCK_MS = 5 * 60 * 1000;
async function otherDeviceExportingSince() {
  const cfg = await readTeamSheetsConfig();
  const lock = cfg?.exportLock;
  if (!lock || !lock.at || Date.now() - lock.at > EXPORT_LOCK_MS) return null;
  if (lock.by === exportDeviceId()) return null;
  return lock.at;
}
function exportDeviceId() {
  try {
    let id = localStorage.getItem("barpExportDeviceId");
    if (!id) { id = crypto.randomUUID(); localStorage.setItem("barpExportDeviceId", id); }
    return id;
  } catch (e) { return "unknown"; }
}
async function setExportLock(on) {
  await writeTeamSheetsConfig({ exportLock: on ? { by: exportDeviceId(), at: Date.now() } : null });
}

async function sheetsCreateSpreadsheet() {
  const res = await fetch("https://sheets.googleapis.com/v4/spreadsheets", {
    method: "POST",
    headers: { Authorization: `Bearer ${state.sheets.accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      properties: { title: "BARP Team Export" },
      // "Score Data" isn't created up front — writeScoreDataSheet manages its
      // own tab(s) (one per 10 scored runs, named by date range).
      sheets: [{ properties: { title: "Time Data" } }, { properties: { title: "Analysis" } }, { properties: { title: "Attachments" } }, { properties: { title: "Backup" } }],
    }),
  });
  if (!res.ok) throw new Error(`Couldn't create the spreadsheet (${res.status})`);
  return res.json();
}
async function loadStoredSheetsFileId() {
  const rec = await dbGet("meta", "sheetsExportSpreadsheetId");
  return rec?.value || null;
}
function renderSheetsFileStatus() {
  const fileStatusEl = document.getElementById("sheets-file-status");
  const exportBtn = document.getElementById("btn-sheets-export");
  if (state.sheets.spreadsheetId) {
    fileStatusEl.hidden = false;
    fileStatusEl.innerHTML = `Exporting to <a href="https://docs.google.com/spreadsheets/d/${state.sheets.spreadsheetId}" target="_blank" rel="noopener">this sheet</a>.`;
    exportBtn.hidden = false;
  } else {
    fileStatusEl.hidden = true;
    exportBtn.hidden = true;
  }
  const freshRow = document.getElementById("sheets-export-fresh-row");
  if (freshRow) freshRow.hidden = exportBtn.hidden;
}

// ---- Team-shared Sheets export config ----
// The spreadsheet/folder/tab IDs used to live only in each device's own
// local meta store, so every device that connected Sheets for the first
// time created its own separate spreadsheet (and Drive photos folder) —
// that's why phone and computer ended up exporting to two different
// documents. Fixed by keeping one shared Firestore doc every device reads
// from (and writes back to) before falling back to creating something new,
// so the whole team converges on the same spreadsheet/folder/tabs.
const TEAM_SHEETS_CONFIG_DOC_ID = "sheetsExport";
async function readTeamSheetsConfig() {
  if (!state.firebaseUser || !window.firebaseDb) return null;
  try {
    const { doc, collection, getDoc } = window.firebaseFns;
    const snap = await getDoc(doc(collection(window.firebaseDb, "teamConfig"), TEAM_SHEETS_CONFIG_DOC_ID));
    return snap.exists() ? snap.data() : null;
  } catch (e) { return null; }
}
async function writeTeamSheetsConfig(patch) {
  if (!state.firebaseUser || !window.firebaseDb) return;
  try {
    const { doc, collection, setDoc } = window.firebaseFns;
    await setDoc(doc(collection(window.firebaseDb, "teamConfig"), TEAM_SHEETS_CONFIG_DOC_ID), forCloud({ ...patch, updatedAt: Date.now() }), { merge: true });
  } catch (e) { /* best-effort — local write still happened, this device just won't have shared it yet */ }
}
// Checks the team's shared spreadsheet id before falling back to whatever
// this device already has cached locally (e.g. from before this fix, or
// while offline) — only returns null if nobody, anywhere, has one yet.
async function resolveSpreadsheetId() {
  const teamConfig = await readTeamSheetsConfig();
  if (teamConfig?.spreadsheetId) {
    await dbPut("meta", { key: "sheetsExportSpreadsheetId", value: teamConfig.spreadsheetId });
    return teamConfig.spreadsheetId;
  }
  const local = await loadStoredSheetsFileId();
  if (local) { await writeTeamSheetsConfig({ spreadsheetId: local }); return local; }
  return null;
}
// If the export spreadsheet was deleted (Drive trash, permanently removed,
// etc.) since it was last used, don't just fail the export — recreate it
// fresh, the same way the very first connect would, and push the new id to
// the shared team config so every other device picks it up too.
async function verifyOrRecreateSpreadsheet(spreadsheetId, statusEl) {
  try {
    await sheetsFetch(spreadsheetId);
    return spreadsheetId;
  } catch (e) {
    if (!/Sheets API 404/.test(e.message)) throw e; // some other failure (network, auth) — don't blow away a perfectly fine sheet over it
  }
  if (statusEl) statusEl.textContent = "Your export sheet is gone — creating a new one…";
  const created = await sheetsCreateSpreadsheet();
  const newId = created.spreadsheetId;
  // A fresh spreadsheet means the old Score Data tab bookkeeping no longer
  // applies to anything real — clear it so tabs get created fresh too.
  await dbPut("meta", { key: "sheetsExportSpreadsheetId", value: newId });
  await dbPut("meta", { key: "scoreDataSheetIds", value: [] });
  await writeTeamSheetsConfig({ spreadsheetId: newId, scoreDataSheetIds: [] });
  state.sheets.spreadsheetId = newId;
  renderSheetsFileStatus();
  return newId;
}

document.getElementById("btn-sheets-connect").addEventListener("click", async () => {
  if (!window.firebaseAuth) { showErrorBanner("Sign-in isn't ready yet."); return; }
  const provider = new window.firebaseFns.GoogleAuthProvider();
  provider.addScope("https://www.googleapis.com/auth/drive.file");
  try {
    const result = await window.firebaseFns.signInWithPopup(window.firebaseAuth, provider);
    const credential = window.firebaseFns.GoogleAuthProvider.credentialFromResult(result);
    state.sheets.accessToken = credential.accessToken;
    state.sheets.tokenExpiresAt = Date.now() + 55 * 60 * 1000; // Google access tokens run ~1hr; refresh a bit early
    await dbPut("meta", { key: "sheetsAccessToken", value: { accessToken: state.sheets.accessToken, tokenExpiresAt: state.sheets.tokenExpiresAt } });
    renderSheetsConnectStatus();
    const fileStatusEl = document.getElementById("sheets-file-status");
    let spreadsheetId = await resolveSpreadsheetId();
    if (spreadsheetId) {
      // Don't just trust the cached/shared id — confirm the sheet is
      // actually still there (not deleted from Drive) before using it,
      // recreating it here too if it's gone, not only at export time.
      fileStatusEl.hidden = false;
      fileStatusEl.textContent = "Checking export sheet…";
      spreadsheetId = await verifyOrRecreateSpreadsheet(spreadsheetId, fileStatusEl);
    } else {
      fileStatusEl.hidden = false;
      fileStatusEl.textContent = "Creating your export sheet…";
      const created = await sheetsCreateSpreadsheet();
      spreadsheetId = created.spreadsheetId;
      await dbPut("meta", { key: "sheetsExportSpreadsheetId", value: spreadsheetId });
      await writeTeamSheetsConfig({ spreadsheetId });
    }
    state.sheets.spreadsheetId = spreadsheetId;
    renderSheetsFileStatus();
  } catch (e) {
    showErrorBanner(`Couldn't connect Google Sheets: ${e.message}`);
  }
});

// ---- Sheet 1: Time Data ----
// Rows are the Runs you actually set up in the app (state.runGroups — "Run
// 1", "Run 2", etc.), not the official season missions. Each week gets two
// columns: PrepTime (the transition/setup time right before that Run
// starts) and Run Time (how long that Run's missions actually took) — same
// two figures the original sheet tracked, just keyed by Run instead of by
// official mission. A "Total Time" row at the bottom sums PrepTime + Run
// Time across every Run, per week.
function computeTimeDataForSheets() {
  const completed = state.runs.filter((r) => !r.inProgress).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  function weekStart(ts) {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - d.getDay());
    return d.toISOString().slice(0, 10);
  }
  const runTimeEntries = []; // { runGroupId, weekKey, durationMs } — a Run's missions, summed, per completed game run
  const prepTimeEntries = []; // { runGroupId, weekKey, durationMs } — the transition time right before that Run started
  completed.forEach((run) => {
    const weekKey = weekStart(run.startedAt || 0);
    const groupTotals = {};
    (run.missionTimings || []).forEach((mt) => { groupTotals[mt.runGroupId] = (groupTotals[mt.runGroupId] || 0) + mt.durationMs; });
    Object.entries(groupTotals).forEach(([runGroupId, durationMs]) => runTimeEntries.push({ runGroupId, weekKey, durationMs }));
    (run.transitionTimings || []).forEach((t) => prepTimeEntries.push({ runGroupId: t.beforeRunGroupId, weekKey, durationMs: t.durationMs }));
  });
  const weekKeys = [...new Set([...runTimeEntries, ...prepTimeEntries].map((e) => e.weekKey))].sort();
  const avgSec = (entries, runGroupId, wk) => {
    const vals = entries.filter((e) => e.runGroupId === runGroupId && e.weekKey === wk).map((e) => e.durationMs);
    return vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length / 1000) : "";
  };
  const sortedGroups = state.runGroups.slice().sort((a, b) => a.order - b.order);
  const table = sortedGroups.map((g) => {
    const weeks = {};
    weekKeys.forEach((wk) => { weeks[wk] = { prep: avgSec(prepTimeEntries, g.id, wk), run: avgSec(runTimeEntries, g.id, wk) }; });
    return { runNum: runGroupNumber(g), name: runGroupDisplayName(g), weeks };
  });
  return { weekKeys, table };
}
async function writeTimeDataSheet(spreadsheetId, sheetId) {
  const { weekKeys, table } = computeTimeDataForSheets();
  // If an earlier export had more weeks (or more Run rows) than this one,
  // the old content never got cleared — values.update only touches the
  // exact range it's given, so anything beyond the new (possibly narrower)
  // range just sat there forever. Wipe a generous swath first so nothing lingers.
  await sheetsBatchUpdate(spreadsheetId, [
    { unmergeCells: { range: { sheetId, startRowIndex: 0, endRowIndex: 2, startColumnIndex: 0, endColumnIndex: 60 } } },
    { repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 500, startColumnIndex: 0, endColumnIndex: 60 },
        cell: {},
        fields: "userEnteredValue,userEnteredFormat",
    } },
  ]);
  const fmtDate = (wk) => { const d = new Date(`${wk}T00:00:00`); return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`; };
  const header1 = ["Run #", "Run Name", ...weekKeys.flatMap((wk) => [fmtDate(wk), ""])];
  const header2 = ["", "", ...weekKeys.flatMap(() => ["PrepTime", "Run Time"])];
  const dataRows = table.map((r) => [r.runNum, r.name, ...weekKeys.flatMap((wk) => [r.weeks[wk].prep, r.weeks[wk].run])]);
  const totalRow = ["Total Time", "", ...weekKeys.flatMap((wk) => {
    const sum = table.reduce((s, r) => s + (Number(r.weeks[wk].prep) || 0) + (Number(r.weeks[wk].run) || 0), 0);
    return ["", sum];
  })];
  await sheetsValuesUpdate(spreadsheetId, `'Time Data'!A1`, [header1, header2, ...dataRows, totalRow]);
  const lastRowIdx = 2 + dataRows.length; // 0-indexed row of the Total Time row
  await sheetsBatchUpdate(spreadsheetId, [
    { repeatCell: {
        range: { sheetId, startRowIndex: lastRowIdx, endRowIndex: lastRowIdx + 1, startColumnIndex: 0, endColumnIndex: 2 + weekKeys.length * 2 },
        cell: { userEnteredFormat: { textFormat: { bold: true } } },
        fields: "userEnteredFormat.textFormat",
    } },
  ]);
  const merges = weekKeys.map((_, i) => ({
    mergeCells: {
      range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 2 + i * 2, endColumnIndex: 4 + i * 2 },
      mergeType: "MERGE_ALL",
    },
  }));
  if (merges.length) await sheetsBatchUpdate(spreadsheetId, merges);
  // Auto-fit every column to its content so run names / long headers don't overflow.
  await sheetsBatchUpdate(spreadsheetId, [
    { autoResizeDimensions: { dimensions: { sheetId, dimension: "COLUMNS", startIndex: 0, endIndex: 2 + weekKeys.length * 2 } } },
  ]);
}

// ---- Sheet 2: Score Data ----
// Reuses buildScoreRowDefs() — the exact same row logic BARP's own XLSX
// export already uses (one row per Yes/No task, per unit of a Number task,
// per option of a Choice task), so this sheet's shape always matches
// whatever's actually configured in Settings, not last season's structure.
//
// Paginated the same way the local XLSX export already is: a fixed 10 run
// columns per tab (RUNS_PER_SHEET), a new tab once a tab already has 10
// scored runs in it, each tab named "Score Data <date range of the runs in
// it>". A tab's sheetId is remembered in IndexedDB (meta.scoreDataSheetIds)
// so re-exporting updates the same tabs (renaming them if their date range
// shifted) instead of creating new ones every time; a pre-pagination single
// "Score Data" tab, if one still exists, is adopted as tab #1 automatically
// the first time this runs.
function scoreDataTitleForChunk(chunk) {
  if (!chunk.length) return "Score Data";
  const fmt = (ts) => { const d = new Date(ts); return `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(2)}`; };
  const times = chunk.map((r) => r.startedAt || 0);
  const lo = fmt(Math.min(...times)), hi = fmt(Math.max(...times));
  return `Score Data ${lo === hi ? lo : `${lo} - ${hi}`}`;
}
async function loadScoreDataSheetIds(existingSheets) {
  const teamConfig = await readTeamSheetsConfig();
  if (teamConfig?.scoreDataSheetIds?.length) {
    await dbPut("meta", { key: "scoreDataSheetIds", value: teamConfig.scoreDataSheetIds });
    return teamConfig.scoreDataSheetIds.slice();
  }
  const rec = await dbGet("meta", "scoreDataSheetIds");
  if (rec?.value?.length) return rec.value.slice();
  const legacy = existingSheets.find((s) => s.properties.title === "Score Data");
  return legacy ? [legacy.properties.sheetId] : [];
}
// Writes one chunk's worth of runs (up to RUNS_PER_SHEET) into its own tab —
// same layout/formulas the single-tab version always had, just with a fixed
// 10-run-wide column range (padded blank past the actual run count, same as
// the XLSX export) and the two bonus rows the Sheets version was missing.
async function writeOneScoreDataSheet(spreadsheetId, sheetId, title, rowDefs, runsChunk) {
  const firstFlagCol = 7; // 1-indexed, column G — matches the XLSX export's own layout
  const lastFlagCol = firstFlagCol + RUNS_PER_SHEET - 1; // fixed at 10 columns (G:P), same as the XLSX export
  const successCol = lastFlagCol + 1;
  const lastTaskRow = rowDefs.length + 1; // last row with a Success Rate formula (+1 for header)
  const bonusRowCount = 2; // Precision Token Points, Equipment Inspection
  const lastDataRow = lastTaskRow + bonusRowCount;

  // Everything shifts with however many missions/tasks are configured, so a
  // *previous* export with more of either leaves stale content sitting out
  // past where this export's data now ends, never cleared. Wipe first.
  await sheetsBatchUpdate(spreadsheetId, [
    { repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 500, startColumnIndex: 0, endColumnIndex: 60 },
        cell: {},
        fields: "userEnteredValue,userEnteredFormat",
    } },
  ]);

  // Clear any conditional formatting rules already on this sheet before
  // adding fresh ones — otherwise repeated exports pile up overlapping (and
  // possibly stale/conflicting, from earlier iterations) rules instead of
  // cleanly replacing them.
  const meta = await sheetsFetch(spreadsheetId);
  const sheetMeta = meta.sheets.find((s) => s.properties.sheetId === sheetId);
  const existingRuleCount = (sheetMeta && sheetMeta.conditionalFormats || []).length;
  if (existingRuleCount > 0) {
    await sheetsBatchUpdate(spreadsheetId, Array.from({ length: existingRuleCount }, () => ({
      deleteConditionalFormatRule: { sheetId, index: 0 },
    })));
  }

  const header = ["Run #", "Name", "M#", "Official Name", "Task", "Pts", ...Array.from({ length: RUNS_PER_SHEET }, () => ""), "Success Rate"];
  const dataRows = rowDefs.map((row, i) => {
    const rowNum = i + 2;
    const flags = Array.from({ length: RUNS_PER_SHEET }, (_, ci) => (runsChunk[ci] && row.flagged(runsChunk[ci]) ? 1 : ""));
    const successFormula = runsChunk.length
      ? `=SUM(${colLetter(firstFlagCol)}${rowNum}:${colLetter(lastFlagCol)}${rowNum})/${runsChunk.length}`
      : "";
    return [row.runNum, row.runName, row.mission.number ?? "", row.mission.name, row.notes, row.pts, ...flags, successFormula];
  });
  // Precision Token Points / Equipment Inspection — same trick the CSV/XLSX
  // export uses: Pts is fixed at 1 and each run's actual bonus amount goes
  // straight into that run's flag cell, so the header SUMPRODUCT below adds
  // it in unscaled, without needing its own separate formula.
  const bonusDefs = [
    ["Precision Token Points", (r) => precisionTokenBonus(r.precisionTokensRemaining ?? 0)],
    ["Equipment Inspection", (r) => (r.equipmentInspectionPassed ? EQUIPMENT_INSPECTION_BONUS : 0)],
  ];
  const bonusRows = bonusDefs.map(([label, valueFn]) => {
    const vals = Array.from({ length: RUNS_PER_SHEET }, (_, ci) => (runsChunk[ci] ? valueFn(runsChunk[ci]) : ""));
    return ["", "", "", "", label, 1, ...vals, ""];
  });
  await sheetsValuesUpdate(spreadsheetId, `'${title}'!A1`, [header, ...dataRows, ...bonusRows]);
  const ptsCol = 6; // 1-indexed column F — matches the reordered header above
  // Header formula per run column — same SUMPRODUCT the XLSX export uses,
  // extended through the bonus rows so their points count toward the total.
  const headerFormulas = Array.from({ length: RUNS_PER_SHEET }, (_, i) => {
    const col = firstFlagCol + i;
    const run = runsChunk[i];
    // The note names the run ("Nov. 13 #3") so each total cell says which run it is.
    return [{ userEnteredValue: { formulaValue: `=SUMPRODUCT($${colLetter(ptsCol)}2:$${colLetter(ptsCol)}${lastDataRow},${colLetter(col)}2:${colLetter(col)}${lastDataRow})` }, note: run ? runDisplayLabel(run) : "" }];
  });
  await sheetsBatchUpdate(spreadsheetId, headerFormulas.map((cellData, i) => ({
    updateCells: {
      rows: [{ values: cellData }],
      fields: "userEnteredValue,note",
      start: { sheetId, rowIndex: 0, columnIndex: firstFlagCol - 1 + i },
    },
  })));
  // Colors confirmed from the reference template: red bold run-total cells,
  // light-blue ISODD category banding, and a fixed 0/50%/100% red-yellow-green
  // scale on Success Rate (not percentile-based — it's a metric that's
  // inherently bounded to 0-100%). The Success Rate header itself is left
  // plain, same as every other header on this sheet.
  await sheetsBatchUpdate(spreadsheetId, [
    { repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: successCol - 1, endColumnIndex: successCol },
        cell: { userEnteredFormat: {} },
        fields: "userEnteredFormat(backgroundColor,textFormat)",
    } },
    { repeatCell: {
        range: { sheetId, startRowIndex: 1, endRowIndex: lastTaskRow, startColumnIndex: successCol - 1, endColumnIndex: successCol },
        cell: { userEnteredFormat: { numberFormat: { type: "PERCENT", pattern: "0%" } } },
        fields: "userEnteredFormat.numberFormat",
    } },
    { repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: firstFlagCol - 1, endColumnIndex: lastFlagCol },
        cell: { userEnteredFormat: { textFormat: { bold: true, foregroundColor: { red: 1, green: 0, blue: 0 } } } },
        fields: "userEnteredFormat.textFormat",
    } },
    { addConditionalFormatRule: {
        rule: {
          ranges: [{ sheetId, startRowIndex: 1, endRowIndex: lastTaskRow, startColumnIndex: 0, endColumnIndex: successCol - 1 }],
          booleanRule: {
            condition: { type: "CUSTOM_FORMULA", values: [{ userEnteredValue: "=ISODD($A2)" }] },
            format: { backgroundColor: { red: 0.812, green: 0.886, blue: 0.953 } },
          },
        },
        index: 0,
    } },
    { addConditionalFormatRule: {
        rule: {
          ranges: [{ sheetId, startRowIndex: 1, endRowIndex: lastTaskRow, startColumnIndex: successCol - 1, endColumnIndex: successCol }],
          gradientRule: {
            minpoint: { type: "NUMBER", value: "0", color: { red: 1, green: 0, blue: 0 } },
            midpoint: { type: "NUMBER", value: "0.5", color: { red: 1, green: 1, blue: 0 } },
            maxpoint: { type: "NUMBER", value: "1", color: { red: 0.341, green: 0.745, blue: 0.541 } },
          },
        },
        index: 1,
    } },
    // Overall average success rate — a red bold number like the per-run
    // total cells above, not a solid-red-filled cell.
    { updateCells: {
        rows: [{ values: [{
          userEnteredValue: { formulaValue: `=AVERAGE(${colLetter(successCol)}2:${colLetter(successCol)}${lastTaskRow})` },
          userEnteredFormat: {
            textFormat: { bold: true, foregroundColor: { red: 1, green: 0, blue: 0 } },
            numberFormat: { type: "PERCENT", pattern: "0%" },
          },
        }] }],
        fields: "userEnteredValue,userEnteredFormat(backgroundColor,textFormat,numberFormat)",
        start: { sheetId, rowIndex: 0, columnIndex: successCol + 1 },
    } },
    // Narrow columns that only ever hold a short number — text columns
    // (Name, Official Name, Task) keep their default/wider width.
    { updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: 0, endIndex: 1 }, // Run #
        properties: { pixelSize: 35 }, fields: "pixelSize",
    } },
    { updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: 2, endIndex: 3 }, // M#
        properties: { pixelSize: 40 }, fields: "pixelSize",
    } },
    { updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: 5, endIndex: 6 }, // Pts
        properties: { pixelSize: 45 }, fields: "pixelSize",
    } },
    { updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: firstFlagCol - 1, endIndex: lastFlagCol }, // run flag columns
        properties: { pixelSize: 45 }, fields: "pixelSize",
    } },
    { updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: successCol - 1, endIndex: successCol }, // Success Rate
        properties: { pixelSize: 90 }, fields: "pixelSize",
    } },
    // Auto-fit the free-text columns (Name, Official Name, Task) so nothing overflows.
    { autoResizeDimensions: { dimensions: { sheetId, dimension: "COLUMNS", startIndex: 1, endIndex: 2 } } },
    { autoResizeDimensions: { dimensions: { sheetId, dimension: "COLUMNS", startIndex: 3, endIndex: 5 } } },
  ]);
}
// A name clash can still happen if the spreadsheet changes mid-export (e.g.
// a teammate exporting at the same moment) — re-reading it and trying once
// more sorts that out, since the second pass reuses the tab by its name.
async function writeScoreDataSheet(spreadsheetId) {
  try {
    await writeScoreDataSheetOnce(spreadsheetId);
  } catch (e) {
    if (!/already exists|No sheet with id/i.test(e.message)) throw e;
    await writeScoreDataSheetOnce(spreadsheetId);
  }
}
async function writeScoreDataSheetOnce(spreadsheetId) {
  const rowDefs = buildScoreRowDefs();
  const sortedRuns = state.runs.filter((r) => !r.inProgress).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  const chunks = [];
  for (let i = 0; i < sortedRuns.length; i += RUNS_PER_SHEET) chunks.push(sortedRuns.slice(i, i + RUNS_PER_SHEET));
  if (!chunks.length) chunks.push([]); // still produce one (blank) tab if there are zero runs

  // Tab names must be unique in a spreadsheet — two chunks covering the same
  // day(s) (e.g. 20+ runs in one day) would otherwise get identical names.
  // (Sheets ignores upper/lower case when comparing tab names, so this does too.)
  const titles = [];
  const taken = new Set();
  for (const chunk of chunks) {
    const base = scoreDataTitleForChunk(chunk);
    let t = base, n = 2;
    while (taken.has(t.trim().toLowerCase())) t = `${base} (${n++})`;
    titles.push(t);
    taken.add(t.trim().toLowerCase());
  }

  const meta = await sheetsFetch(spreadsheetId);
  // Sheets treats tab names as the same regardless of upper/lower case.
  const norm = (t) => String(t).trim().toLowerCase();
  const titleById = new Map(meta.sheets.map((s) => [s.properties.sheetId, s.properties.title]));
  const idByTitle = new Map(meta.sheets.map((s) => [norm(s.properties.title), s.properties.sheetId]));
  const stored = await loadScoreDataSheetIds(meta.sheets);

  // Pick which existing tab each chunk writes into: a tab that already has
  // the exact name first (so in the usual case nothing needs renaming at
  // all, and a tab can never be stuck holding a name another chunk needs),
  // then the one remembered from the last export, then a brand-new tab.
  const claimed = new Set();
  const sheetIds = titles.map((title) => {
    const holder = idByTitle.get(norm(title));
    if (holder != null && !claimed.has(holder)) { claimed.add(holder); return holder; }
    return null;
  });
  titles.forEach((_, i) => {
    if (sheetIds[i] != null) return;
    const id = stored[i];
    if (id != null && titleById.has(id) && !claimed.has(id)) { claimed.add(id); sheetIds[i] = id; }
  });
  // Next, reuse any other BARP Score Data / temporary tab (e.g. one left
  // behind by an export that got cut off) before making brand-new tabs.
  // Only tabs that are clearly BARP's own by name — never some other tab.
  const isBarpScoreTab = (t) => /^Score Data\b/i.test(t) || /^barp-(new|tmp|fresh)-/.test(t);
  const leftovers = meta.sheets.map((s) => s.properties)
    .filter((pr) => isBarpScoreTab(pr.title) && !claimed.has(pr.sheetId))
    .map((pr) => pr.sheetId);
  titles.forEach((_, i) => {
    if (sheetIds[i] == null && leftovers.length) { const id = leftovers.shift(); claimed.add(id); sheetIds[i] = id; }
  });
  // Any chunk still without a tab gets a new one (id picked here so it can
  // be created in the same request as everything else).
  const newId = sheetIdMaker(meta.sheets);
  const newTabs = new Set();
  titles.forEach((_, i) => {
    if (sheetIds[i] == null) { sheetIds[i] = newId(); newTabs.add(sheetIds[i]); }
  });

  // All the tab changes go out as ONE request, which Google applies in order
  // and all-or-nothing. So if the phone sleeps, loses signal, or another
  // export changes the tabs first, the spreadsheet is left exactly as it was
  // (and the retry above re-reads it) — never stuck with half-renamed
  // "barp-tmp" tabs. In order:
  //  1. move any unrelated tab sitting on a name we need out of the way
  //     (normally none, since a tab with the right name was claimed above)
  //  2. park our tabs that need renaming on temporary names
  //  3. delete leftover Score Data / temporary tabs this export doesn't use
  //     (e.g. an old "9/6 - 9/12" tab now covered by "9/6 - 11/10")
  //  4. create new tabs under their real names
  //  5. give the parked tabs their real names
  //  6. put every Score Data tab together at the front, oldest first
  const requests = [];
  const usedTitles = new Set([...titleById.values()].map(norm));
  titles.forEach((title) => {
    const holder = idByTitle.get(norm(title));
    if (holder != null && !sheetIds.includes(holder)) {
      let alt = `${title} (old)`, n = 2;
      while (usedTitles.has(norm(alt))) alt = `${title} (old ${n++})`;
      usedTitles.add(norm(alt));
      requests.push({ updateSheetProperties: { properties: { sheetId: holder, title: alt }, fields: "title" } });
    }
  });
  const needsRename = sheetIds
    .map((id, i) => (!newTabs.has(id) && titleById.get(id) !== titles[i] ? i : null))
    .filter((i) => i != null);
  needsRename.forEach((i) => {
    const park = `barp-tmp-${sheetIds[i]}`;
    if (titleById.get(sheetIds[i]) !== park) {
      requests.push({ updateSheetProperties: { properties: { sheetId: sheetIds[i], title: park }, fields: "title" } });
    }
  });
  const keep = new Set(sheetIds);
  meta.sheets.map((s) => s.properties)
    .filter((pr) => !keep.has(pr.sheetId) && isBarpScoreTab(pr.title))
    .forEach((pr) => requests.push({ deleteSheet: { sheetId: pr.sheetId } }));
  sheetIds.forEach((id, i) => {
    if (newTabs.has(id)) requests.push({ addSheet: { properties: { sheetId: id, title: titles[i] } } });
  });
  needsRename.forEach((i) => {
    requests.push({ updateSheetProperties: { properties: { sheetId: sheetIds[i], title: titles[i] }, fields: "title" } });
  });
  sheetIds.forEach((sheetId, i) => {
    requests.push({ updateSheetProperties: { properties: { sheetId, index: i }, fields: "index" } });
  });
  await sheetsBatchUpdate(spreadsheetId, requests);

  // Remember the tab list now, before writing contents, so if anything
  // below fails the next export reuses these tabs instead of tripping on them.
  await dbPut("meta", { key: "scoreDataSheetIds", value: sheetIds });
  await writeTeamSheetsConfig({ scoreDataSheetIds: sheetIds });

  for (let i = 0; i < chunks.length; i++) {
    await writeOneScoreDataSheet(spreadsheetId, sheetIds[i], titles[i], rowDefs, chunks[i]);
  }
}

// ---- Sheet 3: Analysis ----
// Reuses the exact same computations already driving the in-app Analysis
// tab. Three line charts (Score Trend, Success Rate, Total Run Time) sit
// in a row along the top; their backing data tables are written below them,
// stacked in column A. Re-running the export deletes any charts already on
// this sheet first, so repeated exports don't pile up duplicates.
async function writeAnalysisSheet(spreadsheetId, sheetId) {
  const completed = state.runs.filter((r) => !r.inProgress).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  const rowDefs = buildScoreRowDefs();
  const trendRows = completed.map((r) => [runDisplayLabel(r), runOfficialTotal(r)]);
  const trendMaxY = Math.max(100, Math.ceil(Math.max(0, ...trendRows.map((row) => row[1])) / 100) * 100);
  const successRows = completed.map((r) => {
    const total = rowDefs.length;
    const flagged = rowDefs.filter((row) => row.flagged(r)).length;
    return [runDisplayLabel(r), total ? flagged / total : ""];
  });
  // Total time for each game run, in seconds (a plain number, so the chart
  // can plot it).
  const timeRows = completed.map((r) => [runDisplayLabel(r), Number(((r.totalTimeMs || 0) / 1000).toFixed(1))]);

  // Clear old charts (same reasoning as the conditional-format cleanup on
  // Score Data: without this, every re-export would add 3 more on top).
  const meta = await sheetsFetch(spreadsheetId);
  const sheetMeta = meta.sheets.find((s) => s.properties.sheetId === sheetId);
  const existingCharts = (sheetMeta && sheetMeta.charts) || [];
  if (existingCharts.length) {
    await sheetsBatchUpdate(spreadsheetId, existingCharts.map((c) => ({ deleteEmbeddedObject: { objectId: c.chartId } })));
  }
  // Same reasoning again: if a previous export had more runs/missions than
  // this one, its data tables were taller, and the extra trailing rows
  // would otherwise never get cleared. Wipes the whole sheet (including the
  // charts-reserved rows 0-18) rather than starting at row 19 — charts are
  // separate embedded objects (deleted above) so clearing cell content under
  // them is harmless, and this is what actually got rid of old leftover data.
  await sheetsBatchUpdate(spreadsheetId, [
    { repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 500, startColumnIndex: 0, endColumnIndex: 60 },
        cell: {},
        fields: "userEnteredValue,userEnteredFormat",
    } },
  ]);

  // Layout: 0-indexed rows 0-18 are reserved for the row of charts; every
  // data table's header starts at row 19 or later.
  const CHARTS_ROWS_RESERVED = 19;
  const trendHeaderRow = CHARTS_ROWS_RESERVED;
  const trendDataStart = trendHeaderRow + 1;
  const trendDataEnd = trendDataStart + trendRows.length;
  await sheetsValuesUpdate(spreadsheetId, `'Analysis'!A${trendHeaderRow + 1}`, [["Run", "Official Score"], ...trendRows]);

  const successHeaderRow = trendDataEnd + 2;
  const successDataStart = successHeaderRow + 1;
  const successDataEnd = successDataStart + successRows.length;
  await sheetsValuesUpdate(spreadsheetId, `'Analysis'!A${successHeaderRow + 1}`, [["Run", "Success Rate"], ...successRows]);

  const timeHeaderRow = successDataEnd + 2;
  const timeDataStart = timeHeaderRow + 1;
  const timeDataEnd = timeDataStart + timeRows.length;
  await sheetsValuesUpdate(spreadsheetId, `'Analysis'!A${timeHeaderRow + 1}`, [["Run", "Total Run Time (sec)"], ...timeRows]);

  // Percent formatting only — no coloring, per your preference.
  await sheetsBatchUpdate(spreadsheetId, [
    { repeatCell: {
        range: { sheetId, startRowIndex: successDataStart, endRowIndex: successDataEnd, startColumnIndex: 1, endColumnIndex: 2 },
        cell: { userEnteredFormat: { numberFormat: { type: "PERCENT", pattern: "0%" } } },
        fields: "userEnteredFormat.numberFormat",
    } },
  ]);

  // Three charts in a row at the top, each a fixed size so they line up
  // evenly regardless of how much data feeds them. 5 columns apart, per your
  // spacing preference; columns A/B are deliberately left at their default
  // width (no auto-fit) rather than being resized to the data beneath them.
  const CHART_WIDTH = 360, CHART_HEIGHT = 250, CHART_GAP_COLS = 5;

  const charts = [
    { title: "Score Trend", axisTitle: "Official Score", dataStart: trendDataStart, dataEnd: trendDataEnd, col: 0, domainTitle: "Run", yMax: trendMaxY },
    { title: "Success Rate", axisTitle: "Success Rate", dataStart: successDataStart, dataEnd: successDataEnd, col: CHART_GAP_COLS, domainTitle: "Run" },
    { title: "Total Run Time", axisTitle: "Seconds", dataStart: timeDataStart, dataEnd: timeDataEnd, col: CHART_GAP_COLS * 2, domainTitle: "Run" },
  ];
  const chartRequests = charts.map((c) => ({
    addChart: { chart: { spec: {
      title: c.title,
      basicChart: {
        chartType: "LINE",
        legendPosition: "NO_LEGEND",
        // Score Trend's axis runs 0 to the next multiple of 100, matching the in-app chart's 100-point gridlines.
        axis: [{ position: "BOTTOM_AXIS", title: c.domainTitle }, { position: "LEFT_AXIS", title: c.axisTitle, ...(c.yMax ? { viewWindowOptions: { viewWindowMode: "EXPLICIT", viewWindowMin: 0, viewWindowMax: c.yMax } } : {}) }],
        domains: [{ domain: { sourceRange: { sources: [{ sheetId, startRowIndex: c.dataStart, endRowIndex: c.dataEnd, startColumnIndex: 0, endColumnIndex: 1 }] } } }],
        series: [{ series: { sourceRange: { sources: [{ sheetId, startRowIndex: c.dataStart, endRowIndex: c.dataEnd, startColumnIndex: 1, endColumnIndex: 2 }] } } }],
      },
    }, position: { overlayPosition: {
      anchorCell: { sheetId, rowIndex: 0, columnIndex: c.col },
      widthPixels: CHART_WIDTH, heightPixels: CHART_HEIGHT,
    } } } },
  }));
  await sheetsBatchUpdate(spreadsheetId, chartRequests);
}

// ---- Sheet: Backup ----
// A full JSON backup of the entire app — the exact same data the Settings →
// "Export full backup (.json)" button produces — stored as text inside the
// spreadsheet itself, 50,000 characters (Sheets' max per cell) per row in
// column A. Row 1 explains how to reconstruct it: concatenate column A, in
// row order starting at row 2, into one string.
async function writeBackupSheet(spreadsheetId, sheetId) {
  const data = {
    version: 2,
    exportedAt: Date.now(),
    attachments: await dbGetAll("attachments"),
    entries: await dbGetAll("entries"),
    missions: await dbGetAll("missions"),
    runs: await dbGetAll("runs"),
    meta: await dbGetAll("meta"),
    runGroups: await dbGetAll("runGroups"),
  };
  const json = JSON.stringify(data);
  const CELL_LIMIT = 50000; // Sheets' actual max characters per cell
  const chunks = [];
  for (let i = 0; i < json.length; i += CELL_LIMIT) chunks.push(json.slice(i, i + CELL_LIMIT));
  if (!chunks.length) chunks.push("");

  // Wipe whatever was there before — a previous backup could have needed
  // more or fewer rows than this one.
  await sheetsBatchUpdate(spreadsheetId, [
    { repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: Math.max(chunks.length + 5, 500), startColumnIndex: 0, endColumnIndex: 2 },
        cell: {},
        fields: "userEnteredValue,userEnteredFormat",
    } },
  ]);
  await sheetsValuesUpdate(spreadsheetId, `'Backup'!A1`, [[
    `BARP full JSON backup — exported ${new Date().toLocaleString()}. To restore: concatenate column A, in row order starting at row 2, into one string, save it as a .json file, then use Settings → Restore from backup file.`,
  ]]);
  // Written in batches rather than one giant values.update — keeps each
  // request well under the API's practical payload size, which a large
  // photo library's worth of JSON could otherwise blow past.
  // Written as RAW (plain text): with the normal typed-in handling, any piece
  // that happened to start with "+", "=" or "-" (common in photo data) was
  // read as a formula and saved as "#ERROR!", silently corrupting the backup.
  const BATCH_ROWS = 200;
  for (let i = 0; i < chunks.length; i += BATCH_ROWS) {
    const slice = chunks.slice(i, i + BATCH_ROWS).map((c) => [c]);
    await sheetsValuesUpdate(spreadsheetId, `'Backup'!A${2 + i}`, slice, "RAW");
  }
}

// ---- Sheet 4: Attachments (iteration log, with photos) ----
// Sheets' IMAGE() formula needs a real URL it can fetch over HTTP — a data:
// URI (which is how photos are stored locally/in Firestore) is either
// rejected or blows past the formula length limit. So each photo gets
// uploaded once to Google Drive (using the same drive.file OAuth token
// already granted when connecting Sheets — no separate billing plan needed,
// unlike Firebase Storage), made link-viewable, and its Drive file id is
// cached back onto the entry — dbPut here — so
// re-running the export later doesn't re-upload anything.
async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
// Neither of these has a built-in timeout — on a flaky connection (very
// plausible at a practice space) the request can just sit there pending
// forever with no error and no progress, which is exactly what looked like
// the export being "stuck." This forces it to give up on a single photo
// after 20s instead of hanging the whole export.
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms)),
  ]);
}
// Photos go in a dedicated "BARP Photos" Drive folder rather than loose in
// the root. Checks the team's shared config first, then this device's local
// cache, so every device uploads into the same folder instead of each one
// creating its own — created only if nobody, anywhere, has one yet.
async function ensureDrivePhotosFolder() {
  const teamConfig = await readTeamSheetsConfig();
  const localCached = await dbGet("meta", "drivePhotosFolderId");
  const candidateId = teamConfig?.drivePhotosFolderId || localCached?.value;
  if (candidateId) {
    // Confirm it still exists/is accessible before trusting the cache — it
    // could have been deleted or the token could no longer see it.
    const check = await fetch(`https://www.googleapis.com/drive/v3/files/${candidateId}?fields=id,trashed`, {
      headers: { Authorization: `Bearer ${state.sheets.accessToken}` },
    });
    if (check.ok) {
      const data = await check.json();
      if (!data.trashed) {
        await dbPut("meta", { key: "drivePhotosFolderId", value: candidateId });
        await writeTeamSheetsConfig({ drivePhotosFolderId: candidateId });
        return candidateId;
      }
    }
  }
  const res = await fetch("https://www.googleapis.com/drive/v3/files?fields=id", {
    method: "POST",
    headers: { Authorization: `Bearer ${state.sheets.accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "BARP Photos", mimeType: "application/vnd.google-apps.folder" }),
  });
  if (!res.ok) throw new Error(`Couldn't create the Drive folder (${res.status})`);
  const folderId = (await res.json()).id;
  await dbPut("meta", { key: "drivePhotosFolderId", value: folderId });
  await writeTeamSheetsConfig({ drivePhotosFolderId: folderId });
  return folderId;
}
async function driveUploadPhoto(blob, filename, folderId) {
  // Manual multipart/related body — fetch has no built-in helper for this,
  // and it's what Drive's "upload metadata + media in one request" endpoint
  // requires.
  const boundary = "barp" + Math.random().toString(36).slice(2);
  const metadataPart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: filename, parents: [folderId] })}\r\n`;
  const mediaHeader = `--${boundary}\r\nContent-Type: ${blob.type || "image/jpeg"}\r\n\r\n`;
  const body = new Blob([metadataPart, mediaHeader, blob, `\r\n--${boundary}--`]);
  const res = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", {
    method: "POST",
    headers: { Authorization: `Bearer ${state.sheets.accessToken}`, "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  if (!res.ok) throw new Error(`Drive upload ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
  return (await res.json()).id;
}
async function driveMakePublic(fileId) {
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}/permissions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${state.sheets.accessToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ role: "reader", type: "anyone" }),
  });
  if (!res.ok) {
    const err = new Error(`Drive permission ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
}
// The URL IMAGE() loads a photo from, built only from its Drive file id —
// so it keeps working no matter where the file or the BARP Photos folder
// gets moved to. (The old drive.google.com/thumbnail links often came back
// as a blank white image inside Sheets; this host serves the real image.)
function drivePhotoImageUrl(fileId) {
  return `https://lh3.googleusercontent.com/d/${fileId}=w1000`;
}
// Photos exported before file ids were cached only have the old thumbnail
// URL stored — the id is still in it.
function cachedPhotoFileId(entry, hash) {
  const id = entry.uploadedPhotoIds?.[hash];
  if (id) return id;
  const oldUrl = entry.uploadedPhotoUrls?.[hash];
  const m = oldUrl && /[?&]id=([\w-]+)/.exec(oldUrl);
  return m ? m[1] : null;
}
async function ensurePhotoUploaded(entry, photoDataUrl, folderId) {
  const hash = await sha256Hex(photoDataUrl);
  entry.uploadedPhotoIds = entry.uploadedPhotoIds || {};
  if (!state.sheets.accessToken) throw new Error("Not connected to Google Sheets.");
  const cachedId = cachedPhotoFileId(entry, hash);
  const me = window.firebaseAuth?.currentUser?.uid || null;
  entry.uploadedPhotoBy = entry.uploadedPhotoBy || {};
  if (cachedId) {
    const uploadedByMe = me && entry.uploadedPhotoBy[hash] === me;
    if (!uploadedByMe) {
      // Uploaded by a teammate's account (or before uploaders were tracked):
      // this account's drive.file access can't see or change that file, so
      // just use it as-is rather than re-uploading a duplicate.
      if (entry.uploadedPhotoIds[hash] !== cachedId) {
        entry.uploadedPhotoIds[hash] = cachedId;
        await dbPut("entries", entry);
      }
      return drivePhotoImageUrl(cachedId);
    }
    // Our own upload: re-apply "anyone with the link" every export, since
    // moving a photo (or the whole folder) somewhere else in Drive can
    // change who's allowed to see it, which is what makes IMAGE() show
    // nothing. If the file is gone entirely (deleted), upload it again.
    try {
      await withTimeout(driveMakePublic(cachedId), 20000, "Setting photo sharing");
      return drivePhotoImageUrl(cachedId);
    } catch (e) {
      if (e.status !== 404) return drivePhotoImageUrl(cachedId); // network hiccup etc. — the file's probably still fine
    }
  }
  const blob = await (await fetch(photoDataUrl)).blob();
  const fileId = await withTimeout(driveUploadPhoto(blob, `${hash}.jpg`, folderId), 20000, "Photo upload");
  await withTimeout(driveMakePublic(fileId), 20000, "Setting photo sharing");
  entry.uploadedPhotoIds[hash] = fileId;
  if (me) entry.uploadedPhotoBy[hash] = me;
  if (entry.uploadedPhotoUrls) delete entry.uploadedPhotoUrls[hash];
  await dbPut("entries", entry); // cache so future exports skip re-uploading this photo
  return drivePhotoImageUrl(fileId);
}
// Runs async work over `items` with at most `limit` running at once —
// used to upload several photos in parallel instead of one dead-strict
// await-per-photo loop, which is almost certainly why the export was
// taking ~1 photo/minute: each upload's real network time was probably a
// few seconds, but doing them one at a time serializes all of that latency
// instead of overlapping it.
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
async function writeAttachmentsSheet(spreadsheetId, sheetId, onProgress) {
  const attById = Object.fromEntries(state.attachments.map((a) => [a.id, a]));
  const allEntries = (await dbGetAll("entries")).filter((e) => !e.deleted && attById[e.attachmentId]);
  allEntries.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0)); // newest first
  const sizeLabel = { small: "Small change", moderate: "Moderate change", major: "Major change" };
  const MAX_PHOTO_COLS = 3;
  const header = ["Attachment", "Date", "Size", "What Changed", "Why Changed", ...Array.from({ length: MAX_PHOTO_COLS }, (_, i) => `Photo ${i + 1}`)];

  // If a previous export had more entries than this one (e.g. some got
  // deleted since), its trailing rows were never cleared. Wipe first.
  await sheetsBatchUpdate(spreadsheetId, [
    { repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 2000, startColumnIndex: 0, endColumnIndex: 20 },
        cell: {},
        fields: "userEnteredValue,userEnteredFormat",
    } },
  ]);

  // Flatten every (entry, photo) pair across the whole export into one list
  // so uploads can run several at once — 4 concurrent is a reasonable
  // middle ground between actually speeding this up and not hammering
  // Google Drive or a slow connection with too much at once.
  const photoTasks = [];
  for (const entry of allEntries) {
    getEntryPhotos(entry).slice(0, MAX_PHOTO_COLS).forEach((dataUrl, colIdx) => photoTasks.push({ entry, colIdx, dataUrl, url: null }));
  }
  let uploadedSoFar = 0;
  const folderId = photoTasks.length ? await ensureDrivePhotosFolder() : null;
  await mapWithConcurrency(photoTasks, 4, async (task) => {
    try {
      task.url = await ensurePhotoUploaded(task.entry, task.dataUrl, folderId);
    } catch (e) {
      task.url = null; // one bad/slow photo shouldn't fail the whole export
    }
    uploadedSoFar++;
    if (onProgress) onProgress(uploadedSoFar, photoTasks.length);
  });

  const urlsByEntry = new Map();
  for (const t of photoTasks) {
    if (!urlsByEntry.has(t.entry)) urlsByEntry.set(t.entry, []);
    urlsByEntry.get(t.entry)[t.colIdx] = t.url;
  }
  const rows = allEntries.map((entry) => {
    const urls = urlsByEntry.get(entry) || [];
    const photoCells = Array.from({ length: MAX_PHOTO_COLS }, (_, i) => (urls[i] ? `=IMAGE("${urls[i]}",4,120,120)` : ""));
    return [
      attById[entry.attachmentId].name,
      new Date(entry.timestamp || 0).toLocaleDateString(),
      sizeLabel[entry.size] || "",
      entry.whatChanged || "",
      entry.whyChanged || "",
      ...photoCells,
    ];
  });
  await sheetsValuesUpdate(spreadsheetId, `'Attachments'!A1`, [header, ...rows]);
  await sheetsBatchUpdate(spreadsheetId, [
    { repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: 1 },
        cell: { userEnteredFormat: { textFormat: { bold: true } } },
        fields: "userEnteredFormat.textFormat",
    } },
    { updateDimensionProperties: {
        range: { sheetId, dimension: "ROWS", startIndex: 1, endIndex: rows.length + 1 },
        properties: { pixelSize: 130 }, fields: "pixelSize", // tall enough for the 120px images
    } },
    { updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: 5, endIndex: 5 + MAX_PHOTO_COLS },
        properties: { pixelSize: 130 }, fields: "pixelSize",
    } },
    { updateDimensionProperties: {
        range: { sheetId, dimension: "COLUMNS", startIndex: 3, endIndex: 5 }, // What Changed, Why Changed
        properties: { pixelSize: 160 }, fields: "pixelSize",
    } },
    // Auto-fit just Attachment/Date/Size — What/Why get a fixed width above
    // instead (auto-fitting them to their full text made those two columns
    // huge and crowded the photos out).
    { autoResizeDimensions: { dimensions: { sheetId, dimension: "COLUMNS", startIndex: 0, endIndex: 3 } } },
    // Wrap + top-align everything: without this, long What/Why notes either
    // got visually clipped or ran through neighboring cells, and the header
    // row's own text (e.g. "Attachment") could get cut off the same way.
    { repeatCell: {
        range: { sheetId, startRowIndex: 0, endRowIndex: rows.length + 1, startColumnIndex: 0, endColumnIndex: 5 + MAX_PHOTO_COLS },
        cell: { userEnteredFormat: { wrapStrategy: "WRAP", verticalAlignment: "TOP" } },
        fields: "userEnteredFormat(wrapStrategy,verticalAlignment)",
    } },
    // A basic filter turns the header row into sort/filter dropdowns —
    // click "Attachment" to filter down to specific attachments, click any
    // column to sort by it, all directly in Sheets.
    { setBasicFilter: {
        filter: { range: { sheetId, startRowIndex: 0, endRowIndex: rows.length + 1, startColumnIndex: 0, endColumnIndex: 5 + MAX_PHOTO_COLS } },
    } },
  ]);
}

// ---- Orchestration ----
async function ensureSheetsExist(spreadsheetId) {
  try {
    return await ensureSheetsExistOnce(spreadsheetId);
  } catch (e) {
    // Another export created one of these tabs a moment ago — re-read and use it.
    if (!/already exists/i.test(e.message)) throw e;
    return ensureSheetsExistOnce(spreadsheetId);
  }
}
async function ensureSheetsExistOnce(spreadsheetId) {
  const meta = await sheetsFetch(spreadsheetId);
  // "Score Data" isn't in this list — writeScoreDataSheet creates/manages its
  // own tab(s) directly (one per 10 scored runs, named by date range).
  const wanted = ["Time Data", "Analysis", "Attachments", "Backup"];
  // Sheets ignores upper/lower case in tab names, so match the same way.
  const byLower = {};
  meta.sheets.forEach((s) => { byLower[s.properties.title.trim().toLowerCase()] = s.properties.sheetId; });
  const existing = {};
  wanted.forEach((name) => { const id = byLower[name.toLowerCase()]; if (id != null) existing[name] = id; });
  const toCreate = wanted.filter((name) => !(name in existing));
  if (toCreate.length) {
    const resp = await sheetsBatchUpdate(spreadsheetId, toCreate.map((title) => ({ addSheet: { properties: { title } } })));
    resp.replies.forEach((r) => { existing[r.addSheet.properties.title] = r.addSheet.properties.sheetId; });
  }
  return existing;
}
// Mobile browsers heavily throttle (or fully suspend) JS once the screen
// turns off — almost certainly why uploads stopped making progress. The
// Wake Lock API keeps the screen on for the duration of the export so that
// doesn't happen. Feature-detected: on a browser without support (e.g.
// older iOS Safari) this silently does nothing rather than erroring, so the
// export still runs — just vulnerable to the screen timing out again.
let sheetsExportWakeLock = null;
async function acquireExportWakeLock() {
  try {
    if ("wakeLock" in navigator) sheetsExportWakeLock = await navigator.wakeLock.request("screen");
  } catch (e) { /* not supported/permitted — export still runs, just without this protection */ }
}
function releaseExportWakeLock() {
  if (sheetsExportWakeLock) { sheetsExportWakeLock.release().catch(() => {}); sheetsExportWakeLock = null; }
}
let sheetsExportInProgress = false;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && sheetsExportInProgress && !sheetsExportWakeLock) acquireExportWakeLock();
});
// The tab's id as the spreadsheet has it right now, creating the tab if it's
// missing. Looked up just before each tab is written (not once at the start)
// so a tab that got deleted or recreated mid-export — e.g. by an export on
// another device — is found again instead of failing with "No grid with id".
async function currentTabId(spreadsheetId, title) {
  const ids = await ensureSheetsExist(spreadsheetId);
  return ids[title];
}
document.getElementById("btn-sheets-export").addEventListener("click", async () => {
  // Block a second tap right away — before any of the slow checks below —
  // so one device can never run two exports over each other.
  if (sheetsExportInProgress) return;
  let spreadsheetId = state.sheets.spreadsheetId;
  if (!spreadsheetId) { showErrorBanner("Connect Google Sheets first."); return; }
  const statusEl = document.getElementById("sheets-export-status");
  const btn = document.getElementById("btn-sheets-export");
  const freshBox = document.getElementById("sheets-export-fresh");
  const fresh = !!freshBox?.checked;
  sheetsExportInProgress = true;
  btn.disabled = true;
  const cancelStart = () => { sheetsExportInProgress = false; btn.disabled = false; };
  if (fresh && !confirm("Start fresh: this deletes EVERY tab in the export spreadsheet (including any tabs or formatting added by hand) and rewrites it all from the app. Continue?")) { cancelStart(); return; }
  let busySince = null;
  try { busySince = await otherDeviceExportingSince(); } catch (e) { /* can't check — go ahead */ }
  if (busySince) {
    const mins = Math.max(1, Math.round((Date.now() - busySince) / 60000));
    if (!confirm(`Another device started exporting ${mins} min ago and may still be going. Exporting from two devices at once can mix up the tabs. Export anyway?`)) { cancelStart(); return; }
  }
  await acquireExportWakeLock();
  try {
    await setExportLock(true);
    statusEl.textContent = "Checking export sheet…";
    spreadsheetId = await verifyOrRecreateSpreadsheet(spreadsheetId, statusEl);
    if (fresh) {
      statusEl.textContent = "Starting fresh — clearing the export sheet…";
      await resetExportSpreadsheet(spreadsheetId);
    }
    statusEl.textContent = "Writing Time Data…";
    await writeTimeDataSheet(spreadsheetId, await currentTabId(spreadsheetId, "Time Data"));
    statusEl.textContent = "Writing Score Data…";
    await writeScoreDataSheet(spreadsheetId);
    statusEl.textContent = "Writing Analysis…";
    await writeAnalysisSheet(spreadsheetId, await currentTabId(spreadsheetId, "Analysis"));
    statusEl.textContent = "Writing Attachments (uploading photos)…";
    await writeAttachmentsSheet(spreadsheetId, await currentTabId(spreadsheetId, "Attachments"), (done, total) => {
      statusEl.textContent = `Writing Attachments — photo ${done}/${total}…`;
    });
    statusEl.textContent = "Writing Backup…";
    await writeBackupSheet(spreadsheetId, await currentTabId(spreadsheetId, "Backup"));
    statusEl.textContent = `Exported ${new Date().toLocaleTimeString()}.`;
  } catch (e) {
    statusEl.textContent = "Export failed.";
    showErrorBanner(`Sheets export failed: ${e.message}`);
  } finally {
    btn.disabled = false;
    sheetsExportInProgress = false;
    releaseExportWakeLock();
    if (freshBox) freshBox.checked = false; // a one-time thing, not a setting
    setExportLock(false).catch(() => {});
  }
});

// ---- Firestore sync ----
// Each record type is its own Firestore collection, one document per record,
// keyed by the same id already used locally (UUIDs going forward). Pushing a
// change is just "set this exact document" — safe to repeat, never
// duplicates. Pulling happens continuously via live listeners below, not on
// a schedule: a teammate's change shows up automatically, no manual refresh.
//
// Known limit worth knowing: Firestore rejects any single document over 1MB.
// Attachment/entry records carry a base64 photo, which is compressed on
// capture (900px, quality 0.72) and normally stays well under that — but an
// unusually large photo could occasionally fail to sync even though it still
// saved fine locally. (Google Drive is now used for photos too, but only
// as a byproduct of the Sheets export — see ensurePhotoUploaded/
// writeAttachmentsSheet — entries themselves still sync via Firestore as
// base64, same as before.)
let driveSyncInFlight = false;
let driveSyncQueued = false;
function setSyncStatus(text) {
  const el = document.getElementById("drive-sync-status");
  if (el) el.textContent = text;
}
// The updatedAt of each record as the cloud last had it, per collection
// (filled in by the live listeners and by our own pushes). A record only
// gets pushed when this device has a newer copy than that.
const cloudUpdatedAt = {};
// Collections whose first snapshot has arrived. Nothing is pushed until all
// of them have: before then this device doesn't know what the cloud has,
// and pushing blind is how an old copy used to overwrite a newer one.
const listenersReady = new Set();
function syncReady() { return FIRESTORE_COLLECTIONS.every((c) => listenersReady.has(c)); }
// ---- Keeping out-of-date copies of the app from overwriting team data ----
// 1. Every upload carries syncAt = the server's own clock at the moment it's
//    written (serverTimestamp). The Firestore security rules only accept a
//    write whose syncAt equals the time of that write, so an old copy of the
//    app — which doesn't add it, or just re-sends an old stored copy — gets
//    refused by the server, no matter how out of date it is.
// 2. APP_BUILD: each release's number. The team's shared "appVersion" doc
//    holds the newest build anyone has opened; a device running an older
//    build stops uploading (it still works and saves locally) and asks to
//    reload, so it can never publish changes made by outdated code.
// Bump APP_BUILD together with CACHE_NAME in sw.js on every release — they
// must be the same number ("barp-v76" ↔ 76): the out-of-date check compares
// the two (see checkLiveBuild).
const APP_BUILD = 76;
const APP_VERSION_DOC_ID = "appVersion";
state.newestBuild = APP_BUILD;
function forCloud(rec) {
  return { ...rec, syncAt: window.firebaseFns.serverTimestamp() };
}
function appIsOutdated() { return liveBuild > APP_BUILD || state.newestBuild > APP_BUILD; }
function startAppVersionWatch() {
  const { collection, doc, onSnapshot, setDoc } = window.firebaseFns;
  const ref = doc(collection(window.firebaseDb, "teamConfig"), APP_VERSION_DOC_ID);
  onSnapshot(ref, (snap) => {
    const newest = Number(snap.exists() ? snap.data().minBuild : 0) || 0;
    state.newestBuild = Math.max(APP_BUILD, newest);
    if (newest < APP_BUILD) {
      // This is the newest build anyone has opened — tell the team.
      setDoc(ref, forCloud({ minBuild: APP_BUILD, updatedAt: Date.now() }), { merge: true }).catch(() => {});
    }
    renderOutdatedBanner();
  }, () => {});
}
// An out-of-date copy covers the whole app with a Reload screen, so nobody
// can keep using it. The exception is something half-done that a reload
// would interrupt: a game run (until it's saved or cancelled), an iteration
// being logged (until it's saved), or a saved run's scores being edited.
// Those get a small bar instead, and the full screen appears the moment
// they're finished.
function unfinishedWork() {
  if (state.guidedRun) return "game run";
  if (state.iterFlow) return "iteration";
  if (state.breakdown?.editing) return "edit";
  return null;
}
let outdatedRecheckTimer = null;
function renderOutdatedBanner() {
  let el = document.getElementById("outdated-banner");
  if (!appIsOutdated()) { if (el) el.hidden = true; return; }
  if (!el) {
    el = document.createElement("div");
    el.id = "outdated-banner";
    el.setAttribute("role", "alertdialog");
    el.innerHTML = `<div class="outdated-card"><span id="outdated-text"></span><button type="button" class="btn btn-primary" id="outdated-reload">Reload</button></div>`;
    document.body.appendChild(el);
    el.querySelector("#outdated-reload").addEventListener("click", () => {
      const work = unfinishedWork();
      const warning = work === "game run" ? "A game run is in progress. Reload anyway? (Scores entered so far are saved.)"
        : work === "iteration" ? "You're in the middle of logging an iteration — reloading now loses it. Reload anyway?"
        : work === "edit" ? "You have unsaved score edits — reloading now loses them. Reload anyway?" : null;
      if (warning && !confirm(warning)) return;
      location.reload();
    });
  }
  const work = unfinishedWork();
  el.className = work ? "outdated-banner" : "outdated-banner outdated-blocking";
  el.querySelector("#outdated-text").textContent = !work
    ? "A newer version of BARP is out. Reload to keep using the app — anything you've saved is kept and syncs after reloading."
    : work === "game run" ? "A newer version of BARP is out. Save this game run, then reload."
    : work === "iteration" ? "A newer version of BARP is out. Save this iteration, then reload."
    : "A newer version of BARP is out. Save your edits, then reload.";
  el.hidden = false;
  if (work && !outdatedRecheckTimer) {
    outdatedRecheckTimer = setInterval(() => {
      if (unfinishedWork()) return;
      clearInterval(outdatedRecheckTimer);
      outdatedRecheckTimer = null;
      renderOutdatedBanner();
    }, 1000);
  }
}
function syncToTeamDrive() {
  if (!state.firebaseUser) return; // not signed in — nothing to do
  if (appIsOutdated()) { setSyncStatus("Out of date — reload to sync"); renderOutdatedBanner(); return; }
  if (!syncReady()) { driveSyncQueued = true; return; } // runs once the cloud's current data is in
  if (driveSyncInFlight) { driveSyncQueued = true; return; }
  driveSyncInFlight = true;
  setSyncStatus("Syncing…");
  performFirestoreSync()
    .then(() => setSyncStatus("Connected"))
    .catch((e) => { setSyncStatus("Sync failed — will retry on the next change."); showErrorBanner(`Sync failed: ${e.message}`); })
    .finally(() => {
      driveSyncInFlight = false;
      if (driveSyncQueued) { driveSyncQueued = false; syncToTeamDrive(); }
    });
}
async function performFirestoreSync() {
  if (appIsOutdated()) throw new Error("this copy of BARP is out of date — reload it first");
  // Dedupe locally before gathering anything to push, so we never write a
  // duplicate up to the team in the first place — see dedupeAttachmentsByName
  // and dedupeRunGroupsByName for why these happen (two teammates adding
  // "the same" thing offline, before either has synced).
  await dedupeBaseRobots();
  await dedupeAttachmentsByName();
  await dedupeRunGroupsByName();
  const { collection, doc, setDoc } = window.firebaseFns;
  const db = window.firebaseDb;
  const writes = [];
  for (const storeName of FIRESTORE_COLLECTIONS) {
    const known = cloudUpdatedAt[storeName] || (cloudUpdatedAt[storeName] = new Map());
    const records = await dbGetAll(storeName);
    for (const rec of records) {
      const key = String(rec.id);
      const mine = rec.updatedAt || 0;
      // Only push what the cloud doesn't have yet, or has an older copy of.
      if (known.has(key) && mine <= known.get(key)) continue;
      writes.push(setDoc(doc(collection(db, storeName), key), forCloud(rec)).then(() => {
        if (!known.has(key) || known.get(key) < mine) known.set(key, mine);
      }));
    }
  }
  await Promise.all(writes);
}
// Takes one record from the cloud and keeps whichever copy is newer.
// Returns "changed" (the cloud's copy was saved here), "repush" (this
// device's copy is newer — it should go back up), or null (nothing to do).
// Shared by the live listeners and pull-to-refresh, so both follow the
// exact same rules.
async function mergeRemoteRecord(storeName, remote, known) {
  if (!remote || remote.id == null) return null;
  remote = { ...remote };
  delete remote.syncAt; // upload stamp checked by the security rules — not part of the record
  const remoteAt = remote.updatedAt || 0;
  known.set(String(remote.id), remoteAt);
  const local = await dbGet(storeName, remote.id);
  if (local) {
    const localAt = local.updatedAt || 0;
    // Newest copy wins. If this device's copy is newer (edited while
    // offline, or a teammate's device pushed something stale), keep
    // it and send it back up to fix the cloud.
    if (localAt > remoteAt) return "repush";
    if (localAt === remoteAt) {
      if (recordsMatch(local, remote)) return null; // already have exactly this
      if (localAt === 0) {
        // Both copies are from before updatedAt existed — the old rule
        // still applies: don't let an older copy undo a delete/restore.
        if (local.deleted && !remote.deleted && (local.deletedAt || 0) > (remote.restoredAt || 0)) return "repush";
        if (!local.deleted && remote.deleted && (local.restoredAt || 0) > (remote.deletedAt || 0)) return "repush";
        if (remote.deleted && !local.deleted && (remote.deletedAt || 0) > (local.restoredAt || 0)) { await dbPutRaw(storeName, remote); return "changed"; }
      }
      // Same edit time but different content: there's no telling which is
      // right, so keep what this device has. (Any real edit gets a fresh
      // updatedAt and wins normally — this tie only happens with old copies,
      // and accepting them is how a stale app overwrote everyone's
      // attachment names.)
      return null;
    }
  }
  await dbPutRaw(storeName, remote); // as-is: it's the cloud's change, not a new local one
  return "changed";
}
// Pull-to-refresh: send up anything this device hasn't pushed yet, then
// read every collection straight from the server (not Firestore's local
// cache) and merge it in with the same newest-wins rules as the live
// listeners. Gives up quietly after `timeoutMs` (e.g. no signal) — the live
// listeners keep syncing on their own either way.
async function syncNowWithServer(timeoutMs = 8000) {
  if (!state.firebaseUser || !window.firebaseDb || !syncReady() || appIsOutdated()) return;
  const { collection, getDocsFromServer } = window.firebaseFns;
  const work = (async () => {
    // Push first (waiting out any push already running), so nothing made on
    // this device is lost when the page reloads straight after.
    while (driveSyncInFlight) await new Promise((r) => setTimeout(r, 100));
    driveSyncInFlight = true;
    try { await performFirestoreSync(); } finally {
      driveSyncInFlight = false;
      if (driveSyncQueued) { driveSyncQueued = false; syncToTeamDrive(); }
    }
    if (!getDocsFromServer) return;
    for (const storeName of FIRESTORE_COLLECTIONS) {
      const known = cloudUpdatedAt[storeName] || (cloudUpdatedAt[storeName] = new Map());
      const snap = await getDocsFromServer(collection(window.firebaseDb, storeName));
      for (const d of snap.docs) await mergeRemoteRecord(storeName, d.data(), known);
    }
  })();
  await Promise.race([work.catch(() => {}), new Promise((r) => setTimeout(r, timeoutMs))]);
}
// One-time repair for the Dec 2026 incident: an old copy of the app synced
// and put back August-era attachment names/numbers/Run links, undeleted a
// deleted attachment, and added 8 blank Runs holding 14 old missions. This
// puts the 12/4 values back. An attachment is only touched if nobody has
// edited it since the team's 12/18 backup (REPAIR_CUTOFF), so a real edit
// made after that is never overwritten; once repaired, its new updatedAt is
// past the cutoff, so it's left alone after that.
const DEC2026_REPAIR_CUTOFF = 1797633413301;
const DEC2026_ATTACHMENTS = {
  "3aa8b797-54ac-49e6-b386-e7c7d05f66da": { name: "Check leaves", order: 0, number: 1, runGroupIds: ["dc6b3687-3f84-4efb-b759-786153f3c382"], combined: false },
  "0a0f42ce-44bf-4d88-9b30-a750d27ef8d7": { name: "Tree", order: 1, number: 2, runGroupIds: ["bec2d045-3f5e-4905-b88f-89cde9f4c5db"], combined: false },
  "3cc4f21e-a192-447d-a3d5-d15a0bae57b6": { name: "House", order: 2, number: 3, runGroupIds: ["6d0a6588-dfc0-4fde-b9f1-e46323b4677e"], combined: false },
  "a092b160-7f6c-4eac-88a4-fab807015089": { name: "Leaves", order: 3, number: 4, runGroupIds: ["6673a208-60f1-48e0-a350-32407995bb0c"], combined: false },
  "aeb83778-3b48-4033-9144-a7cc03b74a5d": { name: "Drone", order: 4, number: 5, runGroupIds: ["52c7cbd2-6c0d-4dfb-9aff-973ec2eac13a"], combined: false },
  "191ff8a2-3235-42ce-8382-71a2774f3f4c": { name: "Ring", order: 5, number: 6, runGroupIds: ["c4995374-f665-4757-9fd9-17ec51d8e8fa"], combined: false },
  "3bc7ae1c-c35d-4f36-8f2e-a90b491159bf": { name: "Species and Fungus", order: 6, number: 7, runGroupIds: ["660836b7-1154-4a95-b620-cc40256d4865"], combined: false },
  "002452b7-10f5-45b8-8f96-d952bf9e14b8": { name: "Delivery", order: 7, number: 8, runGroupIds: ["3933f07c-d029-4d8d-b7ec-73ecfce58db3"], combined: false },
  "21d54e7c-f6ad-488d-9dca-844a545fda61": { order: 9, number: 10, runGroupIds: [], combined: true, deleted: true, deletedAt: 1794264632545 },
};
const DEC2026_BAD_RUN_GROUPS = new Set([
  "8cd04175-a5a0-4282-af04-12289d69e047", "b2536514-d9a4-44da-984a-eb1de0e2be65", "be6351c6-5d33-41af-84cf-2596692797ab", "c2b42ef0-3b8d-4ce9-9d6e-cd7291a311a9",
  "c4ef7f65-570e-4db5-9526-13721f1c0dd9", "d4ff5187-4884-4810-ac80-3c99a9107252", "dc2b07eb-f0fc-41ac-9ea4-e9aafd409635", "e68b3b7f-2414-46b2-b5ea-1097a66620e7",
]);
const DEC2026_BAD_MISSIONS = new Set([
  "010e8682-869d-48f9-94f0-add787b32d8d", "1f80aa31-632a-4ba4-8f4c-5c7878d490af", "229ef9ec-ae06-4539-af00-e95fa33dc7cf", "2592e4e1-a555-41e8-b6ee-aa6dc365fcf1",
  "2b608ecb-a97e-4c9e-97ca-80ce2f023acd", "32077e25-4807-4b32-ae79-10f621c5cf93", "3bab94cd-5439-477d-bd00-c157b43ae601", "648bad4f-6e9c-4ea3-a962-cd238fe2c649",
  "b8cd76ae-ff07-4564-901e-9e181d2a1732", "bdb9c009-f7e9-4a62-b882-a45bb6ab6ab1", "c26a156b-36f2-4e14-ae26-02ce2c0f08d9", "cb79aeab-0660-4a5e-bb18-f520860f588b",
  "d22d2b27-7647-4b2e-bbbc-59411c0c3b4c", "ea70397b-a363-4897-a8da-fa5abb8e8e5a",
]);
async function repairDec2026Incident() {
  const untouchedSince = (rec) => (rec.updatedAt || 0) <= DEC2026_REPAIR_CUTOFF;
  let changed = false;
  for (const a of await dbGetAll("attachments")) {
    const fix = DEC2026_ATTACHMENTS[a.id];
    if (!fix || !untouchedSince(a)) continue;
    const fixed = { ...a, ...fix };
    if (!fix.deleted) { delete fixed.deleted; delete fixed.deletedAt; }
    if (recordsMatch(a, fixed)) continue;
    await dbPut("attachments", fixed);
    changed = true;
  }
  // The blank Runs and old missions are junk whenever they were last saved
  // (cancelling a Runs edit re-saves them with a new time), so these don't
  // use the cutoff. They're kept only if someone named the Run, moved the
  // mission into a real Run, or restored it from trash on purpose.
  const now = Date.now();
  for (const g of await dbGetAll("runGroups")) {
    if (!DEC2026_BAD_RUN_GROUPS.has(g.id) || g.deleted || g.restoredAt || (g.name || "").trim()) continue;
    await dbPut("runGroups", { ...g, deleted: true, deletedAt: now });
    changed = true;
  }
  for (const m of await dbGetAll("missions")) {
    if (!DEC2026_BAD_MISSIONS.has(m.id) || m.deleted || m.restoredAt) continue;
    if (m.runGroupId && !DEC2026_BAD_RUN_GROUPS.has(m.runGroupId)) continue;
    await dbPut("missions", { ...m, deleted: true, deletedAt: now });
    changed = true;
  }
  if (changed) {
    await renumberAttachments();
    await loadAttachments();
    await loadRunGroups();
    await loadMissions();
    renderRunGroups();
  }
}
// Live listeners: a teammate's change lands here automatically, no polling.
// This also fires once immediately with everything already in the
// collection (Firestore's normal snapshot behavior), which is what pulls in
// a brand-new device's very first sync from the team's existing data.
function startFirestoreListeners() {
  const { collection, onSnapshot } = window.firebaseFns;
  const db = window.firebaseDb;
  setSyncStatus("Connecting…");
  FIRESTORE_COLLECTIONS.forEach((storeName) => {
    onSnapshot(collection(db, storeName), async (snapshot) => {
      let changed = false;
      let repush = false;
      const known = cloudUpdatedAt[storeName] || (cloudUpdatedAt[storeName] = new Map());
      for (const change of snapshot.docChanges()) {
        if (change.type === "removed") continue; // deletes are soft-deletes stored as normal docs, not real Firestore removals
        if (change.doc.metadata?.hasPendingWrites) continue; // just our own push echoing back
        const result = await mergeRemoteRecord(storeName, change.doc.data(), known);
        if (result === "repush") repush = true;
        else if (result === "changed") changed = true;
      }
      const firstSnapshot = !listenersReady.has(storeName);
      listenersReady.add(storeName);
      if (changed) await refreshAfterRemoteChange(storeName);
      // Once every collection's current data is in, push whatever this
      // device changed while it was offline (or before signing in).
      if (firstSnapshot && syncReady() && !appIsOutdated()) {
        try { await repairDec2026Incident(); } catch (e) { showErrorBanner(`Data repair failed: ${e.message}`); }
      }
      if (repush || (firstSnapshot && syncReady())) syncToTeamDrive();
      setSyncStatus("Connected");
    }, (e) => { setSyncStatus("Sync failed — will retry on the next change."); showErrorBanner(`Team sync listener failed: ${e.message}`); });
  });
}
async function refreshAfterRemoteChange(storeName) {
  if (storeName === "attachments") { await dedupeBaseRobots(); await dedupeAttachmentsByName(); await enforceBaseRobotName(); await renumberAttachments(); await loadAttachments(); syncToTeamDrive(); }
  else if (storeName === "entries") { renderAttachmentChips(); await renderEntryList(); await renderIterationTotal(); renderAttachmentsSetup(); }
  else if (storeName === "runGroups") { await dedupeRunGroupsByName(); await loadRunGroups(); await loadMissions(); syncToTeamDrive(); }
  else if (storeName === "missions") { await loadMissions(); renderRunGroups(); }
  else if (storeName === "runs") { await loadRuns(); }
}

// ---------- Init ----------
async function purgeOldTrash() {
  const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;
  const cutoff = Date.now() - THIRTY_DAYS;
  const isOld = (x) => x.deleted && x.deletedAt && x.deletedAt < cutoff;
  // Best-effort: also remove the record from the shared Firestore database,
  // not just locally — otherwise a live listener would just pull it right
  // back down the next time this device (or a teammate's) reconnects.
  async function purgeFromFirestore(storeName, id) {
    if (!state.firebaseUser || !window.firebaseDb) return;
    try {
      const { doc, deleteDoc, collection } = window.firebaseFns;
      await deleteDoc(doc(collection(window.firebaseDb, storeName), String(id)));
    } catch (e) { /* best-effort — local purge still happened, will retry next launch */ }
  }

  for (const e of await dbGetAll("entries")) if (isOld(e)) { await dbDelete("entries", e.id); await purgeFromFirestore("entries", e.id); }
  for (const a of await dbGetAll("attachments")) if (isOld(a)) { await dbDelete("attachments", a.id); await purgeFromFirestore("attachments", a.id); }
  for (const g of await dbGetAll("runGroups")) if (isOld(g)) { await dbDelete("runGroups", g.id); await purgeFromFirestore("runGroups", g.id); }
  for (const r of await dbGetAll("runs")) if (isOld(r)) { await dbDelete("runs", r.id); await purgeFromFirestore("runs", r.id); }
  for (const m of await dbGetAll("missions")) {
    if (isOld(m)) { await dbDelete("missions", m.id); await purgeFromFirestore("missions", m.id); continue; }
    const keptTasks = (m.tasks || []).filter((t) => !isOld(t));
    if (keptTasks.length !== (m.tasks || []).length) {
      m.tasks = keptTasks;
      await dbPut("missions", m);
      if (state.firebaseUser) { try { await window.firebaseFns.setDoc(window.firebaseFns.doc(window.firebaseFns.collection(window.firebaseDb, "missions"), String(m.id)), forCloud(m)); } catch (e) {} }
    }
  }
}
// Whether new game runs get the Equipment Inspection bonus. Asks before
// changing, since it changes how every new run is scored. Runs already
// saved keep whatever they had (and can still be fixed one at a time in
// their overview / breakdown).
const equipmentInspectionInput = document.getElementById("input-count-equipment-inspection");
equipmentInspectionInput.addEventListener("change", async () => {
  const turningOn = equipmentInspectionInput.checked;
  const msg = turningOn
    ? `Count the Equipment Inspection bonus (+${EQUIPMENT_INSPECTION_BONUS} pts) in new game runs?`
    : `Stop counting the Equipment Inspection bonus (+${EQUIPMENT_INSPECTION_BONUS} pts) in new game runs?`;
  if (!confirm(msg + " Game runs you've already saved won't change.")) {
    equipmentInspectionInput.checked = !turningOn; // put the switch back
    return;
  }
  state.countEquipmentInspection = turningOn;
  await dbPut("meta", { key: "countEquipmentInspection", value: turningOn });
});
async function loadEquipmentInspectionSetting() {
  const rec = await dbGet("meta", "countEquipmentInspection");
  state.countEquipmentInspection = rec?.value ?? true;
  equipmentInspectionInput.checked = state.countEquipmentInspection;
}
const interactiveScoringInput = document.getElementById("input-interactive-scoring");
interactiveScoringInput.addEventListener("change", async () => {
  state.interactiveScoringEnabled = interactiveScoringInput.checked;
  await dbPut("meta", { key: "interactiveScoringEnabled", value: state.interactiveScoringEnabled });
});
// Robot leave/return tracking is switched off for now: the setting is
// grayed out and every new game run is scored without the Robot returned /
// Robot leaves buttons. All the code behind it is kept — set this to true to
// bring the setting back (it then remembers its own on/off value again).
const ROBOT_TRIP_TRACKING_AVAILABLE = false;
const trackRobotTripsInput = document.getElementById("input-track-robot-trips");
trackRobotTripsInput.addEventListener("change", async () => {
  if (!ROBOT_TRIP_TRACKING_AVAILABLE) return;
  state.trackRobotTrips = trackRobotTripsInput.checked;
  await dbPut("meta", { key: "trackRobotTrips", value: state.trackRobotTrips });
});
async function loadTrackRobotTripsSetting() {
  const row = trackRobotTripsInput.closest(".checkbox-row");
  if (!ROBOT_TRIP_TRACKING_AVAILABLE) {
    state.trackRobotTrips = false;
    trackRobotTripsInput.checked = false;
    trackRobotTripsInput.disabled = true;
    row?.classList.add("is-disabled");
    return;
  }
  trackRobotTripsInput.disabled = false;
  row?.classList.remove("is-disabled");
  const rec = await dbGet("meta", "trackRobotTrips");
  state.trackRobotTrips = rec?.value ?? true;
  trackRobotTripsInput.checked = state.trackRobotTrips;
}
async function loadInteractiveScoringSetting() {
  const rec = await dbGet("meta", "interactiveScoringEnabled");
  state.interactiveScoringEnabled = rec?.value ?? true;
  interactiveScoringInput.checked = state.interactiveScoringEnabled;
}
const interactiveIterationsInput = document.getElementById("input-interactive-iterations");
interactiveIterationsInput.addEventListener("change", async () => {
  state.interactiveIterationsEnabled = interactiveIterationsInput.checked;
  await dbPut("meta", { key: "interactiveIterationsEnabled", value: state.interactiveIterationsEnabled });
});
async function loadInteractiveIterationsSetting() {
  const rec = await dbGet("meta", "interactiveIterationsEnabled");
  state.interactiveIterationsEnabled = rec?.value ?? false;
  interactiveIterationsInput.checked = state.interactiveIterationsEnabled;
}

// ---------- Pull to refresh ----------
// Drag down from the very top of a main screen and let go to reload the app.
// The browser's own pull-to-refresh is off (overscroll-behavior in the CSS)
// and doesn't exist at all in an installed app, so this provides it. Ignored
// during a game run, a saved-run breakdown, or any open popup.
(function setUpPullToRefresh() {
  const THRESHOLD = 80;
  const el = document.createElement("div");
  el.className = "ptr-indicator";
  el.innerHTML = `<span class="ptr-icon">&#8595;</span><span class="ptr-text">Pull to refresh</span>`;
  document.body.appendChild(el);
  let startY = null, startX = 0, pull = 0;
  const blocked = (target) => {
    const gfs = document.getElementById("guided-fullscreen");
    return (gfs && !gfs.hidden) || !modalBackdrop.hidden || target.closest(".trend-scroll");
  };
  const reset = () => {
    startY = null; pull = 0;
    el.classList.remove("is-visible", "is-ready");
    el.style.transform = "";
  };
  window.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1 || window.scrollY > 0 || blocked(e.target)) { startY = null; return; }
    startY = e.touches[0].clientY;
    startX = e.touches[0].clientX;
  }, { passive: true });
  window.addEventListener("touchmove", (e) => {
    if (startY == null) return;
    const dy = e.touches[0].clientY - startY;
    const dx = Math.abs(e.touches[0].clientX - startX);
    if (dy <= 0 || dx > dy || window.scrollY > 0) { if (pull) reset(); return; }
    pull = Math.min(dy * 0.5, THRESHOLD * 1.4); // resistance, like a native pull
    el.classList.add("is-visible");
    el.classList.toggle("is-ready", pull >= THRESHOLD * 0.75);
    el.querySelector(".ptr-text").textContent = pull >= THRESHOLD * 0.75 ? "Release to refresh" : "Pull to refresh";
    el.style.transform = `translate(-50%, ${pull}px)`;
  }, { passive: true });
  window.addEventListener("touchend", () => {
    if (startY == null) return;
    if (pull >= THRESHOLD * 0.75) {
      startY = null; // ignore further touches while this runs
      el.classList.add("is-refreshing");
      el.querySelector(".ptr-icon").innerHTML = "&#8635;";
      el.querySelector(".ptr-text").textContent = state.firebaseUser ? "Syncing…" : "Refreshing…";
      // Sync with the team's cloud data first (push this device's changes,
      // pull everyone else's), then reload so app updates load too.
      syncNowWithServer().finally(() => {
        el.querySelector(".ptr-text").textContent = "Refreshing…";
        setTimeout(() => location.reload(), 150);
      });
      return;
    }
    reset();
  }, { passive: true });
  window.addEventListener("touchcancel", reset, { passive: true });
})();

async function initAll() {
  preloadAllSounds(); // fire-and-forget, decoding well ahead of any run starting
  initFirebaseAuth(); // fire-and-forget, waits for the Firebase module script if needed
  await purgeOldTrash();
  await ensureBaseRobotExists();
  await loadAttachments();
  await loadMissions();
  renderMissionBank(); // hardcoded SEASON_MISSIONS — nothing to load
  await loadRunGroups();
  await loadRuns();
  await loadEquipmentInspectionSetting();
  await loadInteractiveScoringSetting();
  await loadInteractiveIterationsSetting();
  await loadTrackRobotTripsSetting();
  state.sheets.spreadsheetId = await loadStoredSheetsFileId();
  const storedToken = await loadStoredSheetsToken();
  if (storedToken && storedToken.tokenExpiresAt > Date.now()) {
    state.sheets.accessToken = storedToken.accessToken;
    state.sheets.tokenExpiresAt = storedToken.tokenExpiresAt;
  }
  renderGoogleSignInStatus();
  renderSheetsFileStatus();
  renderSheetsConnectStatus();
  document.getElementById("log-empty-state").hidden = state.attachments.length === 0 ? false : true;
}
initAll();
