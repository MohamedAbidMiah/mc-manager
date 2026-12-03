"use strict";

/* =====================================================================
   Helpers
   ===================================================================== */
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = encodeURIComponent;
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// The command that reloads Denizen scripts (change here if yours differs)
const RELOAD_COMMAND = "ex reload";

const ls = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* storage unavailable */
    }
  },
  del(k) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* storage unavailable */
    }
  },
};

class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

async function api(url, opts = {}) {
  const headers = { "X-Requested-With": "mc-manager", ...(opts.headers || {}) };
  const res = await fetch(url, { ...opts, headers });
  if (res.status === 401) {
    location.replace("/login.html");
    throw new ApiError("Signed out.", 401);
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = text;
    let data = null;
    try {
      data = JSON.parse(text);
      msg = data.error || text;
    } catch {
      /* plain text error */
    }
    throw new ApiError(msg || res.statusText, res.status, data);
  }
  return text;
}
const apiJson = async (url, opts) => JSON.parse(await api(url, opts));
const postJson = (url, body, method = "POST") =>
  api(url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

function makeId() {
  return (
    Math.random().toString(36).slice(2) +
    Date.now().toString(36) +
    Math.random().toString(36).slice(2)
  );
}

function fmtBytes(n) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtDuration(ms) {
  let s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  s %= 86400;
  const h = Math.floor(s / 3600);
  s %= 3600;
  const m = Math.floor(s / 60);
  s %= 60;
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${m}m ${s}s`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

/* =====================================================================
   Toasts and dialogs
   ===================================================================== */
function toast(message, type = "info") {
  const el = document.createElement("div");
  el.className = "toast" + (type === "info" ? "" : " " + type);
  el.textContent = message;
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), type === "error" ? 8000 : 4500);
}

const dlg = $("dlg");
function openDialog({
  title,
  message = "",
  input = false,
  required = true,
  placeholder = "",
  okText = "OK",
  danger = false,
}) {
  return new Promise((resolve) => {
    $("dlgTitle").textContent = title;
    $("dlgMsg").textContent = message;
    $("dlgMsg").hidden = !message;
    const inp = $("dlgInput");
    inp.hidden = !input;
    inp.required = input && required;
    inp.value = "";
    inp.placeholder = placeholder;
    const ok = $("dlgOk");
    ok.textContent = okText;
    ok.className = "btn " + (danger ? "btn-red" : "btn-primary");
    const onClose = () => {
      dlg.removeEventListener("close", onClose);
      const accepted = dlg.returnValue === "ok";
      resolve(input ? (accepted ? inp.value : null) : accepted);
    };
    dlg.addEventListener("close", onClose);
    dlg.returnValue = "";
    dlg.showModal();
    if (input) inp.focus();
  });
}
$("dlgCancel").addEventListener("click", () => dlg.close("cancel"));
const askConfirm = (title, message, okText = "OK", danger = false) =>
  openDialog({ title, message, okText, danger });
const askInput = (title, message, placeholder) =>
  openDialog({ title, message, input: true, placeholder, okText: "Create" });
// optional free-text reason; resolves to "" (no reason) or text, or null if cancelled
const askReason = (title, message, okText) =>
  openDialog({
    title,
    message,
    input: true,
    required: false,
    placeholder: "Reason (optional)",
    okText,
    danger: true,
  });

/* =====================================================================
   State, server selection, tabs
   ===================================================================== */
const state = {
  tab: "world",
  status: null, // last /api/status result
  uptimeBase: 0,
  uptimeRecv: 0,
  pending: null, // "start" | "stop" | "restart" while a request is running
  uploading: false,
  installing: false, // server is installing an uploaded world
  upload: null, // controller of the running upload
};

const currentServer = () => $("serverSelect").value;
let lastServer = "";

async function loadServers() {
  const servers = await apiJson("/api/servers");
  const sel = $("serverSelect");
  sel.textContent = "";
  if (servers.length === 0) {
    const o = document.createElement("option");
    o.value = "";
    o.textContent = "No servers found";
    sel.appendChild(o);
  }
  for (const s of servers) {
    const o = document.createElement("option");
    o.value = o.textContent = s;
    sel.appendChild(o);
  }
  const saved = ls.get("mc.server");
  if (saved && servers.includes(saved)) sel.value = saved;
  lastServer = sel.value;
  onServerChanged();
}

function onServerChanged() {
  ls.set("mc.server", currentServer());
  state.status = null;
  renderStatus();
  resetEditor();
  refreshStatus();
  if (state.tab === "console") connectLogs();
  if (state.tab === "scripts") loadScripts();
  if (state.tab === "players") loadPlayers();
}

$("serverSelect").addEventListener("change", async () => {
  if (!(await confirmDiscard())) {
    $("serverSelect").value = lastServer;
    return;
  }
  dirty = false;
  lastServer = currentServer();
  onServerChanged();
});

function showTab(name) {
  state.tab = name;
  ls.set("mc.tab", name);
  for (const t of ["world", "console", "players", "scripts"])
    $("tab-" + t).hidden = t !== name;
  document
    .querySelectorAll(".tab")
    .forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
  if (name === "console") connectLogs();
  else disconnectLogs();
  if (name === "scripts") loadScripts();
  if (name === "players") loadPlayers();
}
document
  .querySelectorAll(".tab")
  .forEach((b) => b.addEventListener("click", () => showTab(b.dataset.tab)));

$("logoutBtn").addEventListener("click", async () => {
  try {
    await api("/api/logout", { method: "POST" });
  } catch {
    /* ignore */
  }
  location.replace("/login.html");
});

/* =====================================================================
   Server status
   ===================================================================== */
const STATE_LABEL = {
  running: "Running",
  starting: "Starting…",
  stopped: "Stopped",
  unhealthy: "Unhealthy",
  missing: "Not found",
  error: "Unknown",
  unknown: "Unknown",
};

const isUp = () =>
  ["running", "starting", "unhealthy"].includes(state.status?.state);
const isRunning = () => ["running", "unhealthy"].includes(state.status?.state);

function renderStatus() {
  const s = state.status || { state: "unknown" };
  let label = STATE_LABEL[s.state] || "Unknown";
  let cls = s.state;
  if (state.pending) {
    label = { start: "Starting…", stop: "Stopping…", restart: "Restarting…" }[
      state.pending
    ];
    cls = "busy";
  }
  const pill = $("statusPill");
  pill.textContent = label;
  pill.className = "pill pill-" + cls;

  const locked = !!state.pending || state.installing;
  $("startBtn").disabled = locked || s.state !== "stopped";
  $("stopBtn").disabled = locked || !isUp();
  $("restartBtn").disabled = locked || !isUp();

  if (s.players) {
    $("players").textContent = `${s.players.online} / ${s.players.max}`;
    const names = $("playerNames");
    names.hidden = s.players.names.length === 0;
    names.textContent = "Online: " + s.players.names.join(", ");
  } else {
    $("players").textContent = "—";
    $("playerNames").hidden = true;
  }

  const running = isRunning();
  $("cmdInput").disabled = !running;
  $("cmdSend").disabled = !running;
  document
    .querySelectorAll(".quick .btn")
    .forEach((b) => (b.disabled = !running));
  $("cmdInput").placeholder = running
    ? "Type a command, e.g. say hello  (no leading /)"
    : "Start the server to send commands";
  updateEditorUI();
  renderUptime();
}

function renderUptime() {
  const up = isUp() && state.status?.uptimeMs != null;
  $("uptime").textContent = up
    ? fmtDuration(state.uptimeBase + (Date.now() - state.uptimeRecv))
    : "—";
}
setInterval(renderUptime, 1000);

async function refreshStatus() {
  const server = currentServer();
  if (!server) return;
  try {
    const s = await apiJson(`/api/status/${enc(server)}`);
    if (server !== currentServer()) return; // user switched meanwhile
    state.status = s;
    state.uptimeBase = s.uptimeMs || 0;
    state.uptimeRecv = Date.now();
  } catch (e) {
    if (e.status === 401) return;
    state.status = { state: "error" };
  }
  renderStatus();
}

let fastUntil = 0;
(async function statusLoop() {
  for (;;) {
    await sleep(Date.now() < fastUntil ? 1500 : 5000);
    if (!document.hidden) await refreshStatus();
  }
})();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshStatus();
});

async function controlContainer(action) {
  const server = currentServer();
  if (!server) return toast("Select a server first.", "error");
  if (action === "stop" || action === "restart") {
    const ok = await askConfirm(
      `${cap(action)} ${server}?`,
      "Players will be disconnected. The server gets up to 60 seconds to save the world.",
      cap(action),
      true,
    );
    if (!ok) return;
  }
  state.pending = action;
  fastUntil = Date.now() + 90000;
  renderStatus();
  try {
    toast(
      await api(`/api/container/${enc(server)}/${action}`, { method: "POST" }),
      "ok",
    );
    if (action !== "stop" && state.tab === "console")
      setTimeout(connectLogs, 1500);
  } catch (e) {
    toast(e.message, "error");
  } finally {
    state.pending = null;
    await refreshStatus();
    if (state.tab === "players") loadPlayers();
  }
}
$("startBtn").addEventListener("click", () => controlContainer("start"));
$("stopBtn").addEventListener("click", () => controlContainer("stop"));
$("restartBtn").addEventListener("click", () => controlContainer("restart"));

/* =====================================================================
   Progress bars
   ===================================================================== */
const BAR_COLOR = { dl: "", up: "blue" };

function setBar(prefix, { label = "", pct = null, error = false } = {}) {
  $(prefix + "Progress").hidden = false;
  $(prefix + "Label").textContent = label;
  $(prefix + "Pct").textContent = pct == null ? "" : `${Math.floor(pct)}%`;
  const bar = $(prefix + "Bar");
  bar.className =
    "bar-fill " +
    BAR_COLOR[prefix] +
    (error ? " error" : "") +
    (pct == null && !error ? " indeterminate" : "");
  bar.style.width = `${pct == null ? 100 : Math.min(100, pct)}%`;
}
const hideBar = (prefix) => {
  $(prefix + "Progress").hidden = true;
};

// Follows a server-side job (/api/progress/:id) until it finishes. Returns the final job.
async function followJob(
  id,
  prefix,
  { showTotal = true, maxUnknown = Infinity } = {},
) {
  let unknown = 0;
  let last = { t: Date.now(), bytes: 0 };
  let speed = 0;
  for (;;) {
    let job;
    try {
      job = await apiJson(`/api/progress/${id}`);
    } catch (e) {
      if (e.status === 401) return { done: true, error: "Signed out." };
      await sleep(1000);
      continue;
    }

    if (job.stage === "unknown") {
      unknown++;
      if (unknown > maxUnknown)
        return { done: true, error: "The transfer didn't start." };
      setBar(prefix, {
        label:
          prefix === "dl"
            ? "Waiting for the download to start…"
            : "Server is working…",
      });
      await sleep(500);
      continue;
    }
    if (job.done) return job;

    const now = Date.now();
    const dt = (now - last.t) / 1000;
    if (dt > 0 && job.current >= last.bytes) {
      const inst = (job.current - last.bytes) / dt;
      speed = speed ? speed * 0.6 + inst * 0.4 : inst;
    }
    last = { t: now, bytes: job.current };

    let label = job.label;
    let pct = null;
    if (job.total > 0) {
      pct = Math.min(99, (job.current / job.total) * 100);
      label += showTotal
        ? ` ${fmtBytes(job.current)} / ${fmtBytes(job.total)}`
        : ` ${fmtBytes(job.current)}`;
      if (speed > 0) label += ` (${fmtBytes(speed)}/s)`;
    } else if (job.current > 0) {
      label += ` ${fmtBytes(job.current)}`;
    }
    setBar(prefix, { label, pct });
    await sleep(500);
  }
}

/* =====================================================================
   World download
   ===================================================================== */
async function downloadWorld() {
  const server = currentServer();
  if (!server) return toast("Select a server first.", "error");
  const id = makeId();

  // flush the world to disk first, so the zip isn't taken mid-write
  if ($("saveFirst").checked && isRunning()) {
    setBar("dl", { label: "Saving the world first…" });
    try {
      await postJson(`/api/console/${enc(server)}`, {
        command: "save-all flush",
      });
    } catch (e) {
      toast(`Couldn't save first (${e.message}). Downloading anyway.`);
    }
  }
  setBar("dl", { label: "Preparing download…" });

  // Native browser download (any size, no memory use); the server reports progress.
  const a = document.createElement("a");
  a.href = `/api/download/${enc(server)}?id=${id}`;
  a.download = "";
  document.body.appendChild(a);
  a.click();
  a.remove();

  followJob(id, "dl", { showTotal: false, maxUnknown: 120 }).then((job) => {
    if (job.error) {
      setBar("dl", { label: job.error, pct: 100, error: true });
      toast(job.error, "error");
    } else {
      setBar("dl", { label: "Download complete", pct: 100 });
      toast("Download complete.", "ok");
    }
  });
}
$("downloadBtn").addEventListener("click", downloadWorld);

/* =====================================================================
   World upload (chunked, resumable, cancellable)
   ===================================================================== */
function updateUploadUI() {
  const f = $("worldFile").files[0];
  $("uploadBtn").disabled = !f || state.uploading;
  $("worldFile").disabled = state.uploading;
  $("keepBackup").disabled = state.uploading;
  $("cancelUploadBtn").hidden = !state.uploading || state.installing;
}

$("worldFile").addEventListener("change", () => {
  const f = $("worldFile").files[0];
  const info = $("fileInfo");
  if (f) {
    info.hidden = false;
    info.textContent = `${f.name} · ${fmtBytes(f.size)}`;
    hideBar("up");
  } else {
    info.hidden = true;
  }
  updateUploadUI();
});

function sendChunk(url, blob, onProgress, ctl) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    ctl.xhr = xhr;
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.setRequestHeader("X-Requested-With", "mc-manager");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded);
    };
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        /* not json */
      }
      if (xhr.status === 401) {
        location.replace("/login.html");
        return reject(new ApiError("Signed out.", 401));
      }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data);
      reject(
        new ApiError(data.error || `HTTP ${xhr.status}`, xhr.status, data),
      );
    };
    xhr.onerror = () => reject(new ApiError("Network error", 0));
    xhr.onabort = () => reject(new ApiError("Cancelled", -1));
    xhr.send(blob);
  });
}

const RETRYABLE = (status) =>
  status === 0 ||
  status === 408 ||
  status === 409 ||
  status === 429 ||
  status >= 500;

async function startUpload() {
  const server = currentServer();
  const file = $("worldFile").files[0];
  if (!server) return toast("Select a server first.", "error");
  if (!file) return toast("Choose a zip file first.", "error");
  if (!/\.zip$/i.test(file.name))
    return toast("Please choose a .zip file.", "error");

  const fpFile = `${file.name}|${file.size}|${file.lastModified}`;
  const lastKey = "mc.lastUpload." + server;
  let lastInfo = null;
  try {
    lastInfo = JSON.parse(ls.get(lastKey) || "null");
  } catch {
    /* ignore */
  }
  if (lastInfo && lastInfo.fp === fpFile) {
    const again = await askConfirm(
      "Upload this file again?",
      `You already uploaded this exact file to ${server} on ${new Date(lastInfo.at).toLocaleString()}.`,
      "Upload again",
    );
    if (!again) return;
  }

  const keepBackup = $("keepBackup").checked;
  const go = await askConfirm(
    `Replace the world on ${server}?`,
    `This stops the server, installs ${file.name} (${fmtBytes(file.size)}) as its world and starts it again.\n` +
      (keepBackup
        ? "The old world is kept as world.bak."
        : "The old world will be deleted."),
    "Upload & replace",
    true,
  );
  if (!go) return;

  const resumeKey = `mc.resume.${server}.${fpFile}`;
  const ctl = {
    cancelled: false,
    xhr: null,
    uploadId: null,
    server,
    resumeKey,
    finishing: false,
  };
  state.upload = ctl;
  state.uploading = true;
  updateUploadUI();
  setBar("up", { label: "Starting upload…", pct: 0 });

  try {
    // resume an earlier, interrupted upload of the same file if the server still has it
    let received = 0;
    let chunkSize = 8 * 1024 * 1024;
    const saved = ls.get(resumeKey);
    if (saved) {
      try {
        const st = await apiJson(`/api/upload/${enc(server)}/${saved}`);
        ctl.uploadId = saved;
        received = st.received;
        chunkSize = st.chunkSize || chunkSize;
        if (received > 0) toast(`Resuming upload from ${fmtBytes(received)}.`);
      } catch {
        ls.del(resumeKey);
      }
    }
    if (!ctl.uploadId) {
      const init = await apiJson(`/api/upload/${enc(server)}/init`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: file.name, size: file.size }),
      });
      ctl.uploadId = init.uploadId;
      chunkSize = init.chunkSize || chunkSize;
      ls.set(resumeKey, ctl.uploadId);
    }

    const base = `/api/upload/${enc(server)}/${ctl.uploadId}`;
    let speed = 0;
    let lastT = Date.now();
    let lastB = received;

    const showProgress = (sent) => {
      const now = Date.now();
      const dt = (now - lastT) / 1000;
      if (dt >= 0.7) {
        const inst = (sent - lastB) / dt;
        speed = speed ? speed * 0.6 + inst * 0.4 : inst;
        lastT = now;
        lastB = sent;
      }
      const eta =
        speed > 0
          ? ` · ${fmtDuration(((file.size - sent) / speed) * 1000)} left`
          : "";
      setBar("up", {
        label: `Uploading… ${fmtBytes(sent)} / ${fmtBytes(file.size)}${speed ? ` (${fmtBytes(speed)}/s${eta})` : ""}`,
        pct: Math.min(99, (sent / file.size) * 100),
      });
    };
    showProgress(received);

    while (received < file.size) {
      if (ctl.cancelled) throw new ApiError("Cancelled", -1);
      const end = Math.min(received + chunkSize, file.size);
      const blob = file.slice(received, end);
      const startOffset = received;

      for (let attempt = 0; ; attempt++) {
        try {
          const r = await sendChunk(
            `${base}?offset=${startOffset}`,
            blob,
            (loaded) => showProgress(startOffset + loaded),
            ctl,
          );
          received = r.received;
          break;
        } catch (e) {
          if (ctl.cancelled || e.status === -1)
            throw new ApiError("Cancelled", -1);
          if (!RETRYABLE(e.status) || attempt >= 6) throw e;
          setBar("up", {
            label: `Connection problem, retrying (${attempt + 1}/6)…`,
          });
          await sleep(Math.min(1000 * (attempt + 1), 5000));
          try {
            const st = await apiJson(base);
            received = st.received;
            if (received >= end) break; // the chunk actually made it
          } catch (e2) {
            if (!RETRYABLE(e2.status)) throw e2;
          }
        }
      }
    }

    ctl.finishing = true;
    updateUploadUI();
    setBar("up", { label: "Upload finished. Installing…", pct: null });
    await postJson(`${base}/finish`, { keepBackup });
    state.installing = true;
    updateUploadUI();
    renderStatus();

    const job = await followJob(ctl.uploadId, "up", { showTotal: true });
    if (job.error) throw new Error(job.error);

    // success: forget everything about this file so it can't be uploaded twice by accident
    ls.del(resumeKey);
    ls.set(lastKey, JSON.stringify({ fp: fpFile, at: Date.now() }));
    $("worldFile").value = "";
    $("fileInfo").hidden = true;
    setBar("up", { label: job.result || "Done", pct: 100 });
    toast(job.result || "World installed.", "ok");
    if (state.tab === "console") setTimeout(connectLogs, 2000);
  } catch (e) {
    if (e.status === -1) {
      hideBar("up");
      toast("Upload cancelled.");
    } else {
      if (e.status === 404 || ctl.finishing) ls.del(resumeKey); // server no longer has the file
      setBar("up", { label: e.message, pct: 100, error: true });
      toast(e.message, "error");
    }
  } finally {
    state.uploading = false;
    state.installing = false;
    state.upload = null;
    updateUploadUI();
    renderStatus();
    refreshStatus();
  }
}
$("uploadBtn").addEventListener("click", startUpload);

$("cancelUploadBtn").addEventListener("click", async () => {
  const ctl = state.upload;
  if (!ctl || ctl.finishing) return;
  ctl.cancelled = true;
  if (ctl.xhr) ctl.xhr.abort();
  if (ctl.uploadId) {
    try {
      await api(`/api/upload/${enc(ctl.server)}/${ctl.uploadId}`, {
        method: "DELETE",
      });
    } catch {
      /* already gone */
    }
  }
  ls.del(ctl.resumeKey);
});

window.addEventListener("beforeunload", (e) => {
  if ((state.uploading && !state.installing) || dirty) {
    e.preventDefault();
    e.returnValue = "";
  }
});

/* =====================================================================
   Console: live log + commands
   ===================================================================== */
const MAX_LOG = 3000;
let logSource = null;
let logLines = [];
let prevBase = null; // last warn/error kind, so stack-trace lines stay attached
let logMode = "simple";
let stick = true; // follow new lines while scrolled to the bottom

const LEVEL_RES = [
  /^\[(\d{2}:\d{2}:\d{2}) (INFO|WARN|ERROR|FATAL|DEBUG)\]: ?(.*)$/,
  /^\[(\d{2}:\d{2}:\d{2})\] \[[^\]]*?\/(INFO|WARN|ERROR|FATAL|DEBUG)\](?: \[[^\]]*\])?: ?(.*)$/,
];
const KIND_ICON = {
  join: "+ ",
  leave: "- ",
  chat: "> ",
  ready: "OK ",
  info: "… ",
  warn: "! ",
  error: "X ",
};
const RCON_NOISE = /RCON (Client|Listener)|Rcon connection|Thread RCON/i;

function classify(raw) {
  let time = null;
  let level = null;
  let msg = raw;
  for (const re of LEVEL_RES) {
    const m = raw.match(re);
    if (m) {
      time = m[1];
      level = m[2];
      msg = m[3];
      break;
    }
  }
  msg = msg.replace(/^\[Not Secure\] /, "");

  let kind = null;
  let text = msg;
  let cont = false;
  let m;
  if (level === null) {
    if (prevBase) {
      kind = prevBase;
      text = raw;
      cont = true;
    }
  } else {
    if ((m = msg.match(/^(\S{1,32}) joined the game$/))) {
      kind = "join";
      text = `${m[1]} joined the game`;
    } else if ((m = msg.match(/^(\S{1,32}) left the game$/))) {
      kind = "leave";
      text = `${m[1]} left the game`;
    } else if ((m = msg.match(/^<([^>]{1,32})> (.*)$/))) {
      kind = "chat";
      text = `${m[1]}: ${m[2]}`;
    } else if ((m = msg.match(/^Done \(([\d.,]+)s\)!/))) {
      kind = "ready";
      text = `Server is ready (started in ${m[1]}s)`;
    } else if (/^Starting minecraft server version/i.test(msg)) {
      kind = "info";
      text = "Server is starting…";
    } else if (/^Stopping (the )?server/i.test(msg)) {
      kind = "info";
      text = "Server is stopping…";
    } else if (level === "ERROR" || level === "FATAL") kind = "error";
    else if (level === "WARN") kind = "warn";
    prevBase = kind === "warn" || kind === "error" ? kind : null;
  }
  return { raw, time, level, kind, text, cont, local: false };
}

function passes(entry) {
  if (!entry.local) {
    if (logMode === "simple" && !entry.kind) return false;
    if ($("hideRcon").checked && RCON_NOISE.test(entry.raw)) return false;
  }
  const q = $("logSearch").value.trim().toLowerCase();
  return !q || entry.raw.toLowerCase().includes(q);
}

function buildLine(entry) {
  const div = document.createElement("div");
  if (logMode === "simple" || entry.local) {
    div.className = "k-" + entry.kind + (entry.cont ? " cont" : "");
    const prefix =
      entry.cont || entry.local
        ? ""
        : (entry.time ? `${entry.time}  ` : "") + KIND_ICON[entry.kind];
    div.textContent = prefix + entry.text; // textContent: chat messages can't inject HTML
  } else {
    const l = entry.level;
    div.className =
      l === "ERROR" || l === "FATAL"
        ? "lvl-error"
        : l === "WARN"
          ? "lvl-warn"
          : "";
    div.textContent = entry.raw;
  }
  return div;
}

const logBox = $("logBox");
const scrollToEnd = () => {
  logBox.scrollTop = logBox.scrollHeight;
};

function appendEntry(entry) {
  if (!passes(entry)) return;
  logBox.appendChild(buildLine(entry));
  while (logBox.childElementCount > MAX_LOG)
    logBox.removeChild(logBox.firstChild);
  if (stick) scrollToEnd();
}

function renderLogs() {
  logBox.textContent = "";
  const frag = document.createDocumentFragment();
  for (const entry of logLines)
    if (passes(entry)) frag.appendChild(buildLine(entry));
  logBox.appendChild(frag);
  if (stick) scrollToEnd();
}

function pushEntry(entry) {
  logLines.push(entry);
  if (logLines.length > MAX_LOG) logLines.shift();
  appendEntry(entry);
}
const addLogLine = (raw) => pushEntry(classify(raw));
const addLocal = (kind, text) =>
  pushEntry({
    raw: text,
    time: null,
    level: null,
    kind,
    text,
    cont: false,
    local: true,
  });

logBox.addEventListener("scroll", () => {
  stick = logBox.scrollTop + logBox.clientHeight >= logBox.scrollHeight - 30;
  $("jumpBtn").hidden = stick;
});
$("jumpBtn").addEventListener("click", () => {
  stick = true;
  scrollToEnd();
  $("jumpBtn").hidden = true;
});

const setLogStatus = (t) => {
  $("logStatus").textContent = t;
};

function disconnectLogs() {
  if (logSource) {
    logSource.close();
    logSource = null;
  }
}

function connectLogs() {
  disconnectLogs();
  const server = currentServer();
  if (!server) return;
  setLogStatus("Connecting…");
  const es = new EventSource(`/api/logs/${enc(server)}`);
  logSource = es;

  es.onopen = () => {
    // the server re-sends recent history on every (re)connect
    logLines = [];
    prevBase = null;
    stick = true;
    renderLogs();
    setLogStatus("Live");
  };
  es.onmessage = (e) => addLogLine(JSON.parse(e.data));
  es.addEventListener("ended", () => {
    es.close();
    if (logSource === es) logSource = null;
    setLogStatus(
      "The server is stopped, so the live feed is paused. It reconnects when you start it from here, or press Reconnect.",
    );
  });
  es.addEventListener("failed", (e) => {
    es.close();
    if (logSource === es) logSource = null;
    setLogStatus(`Could not read logs: ${JSON.parse(e.data)}`);
  });
  es.onerror = () => {
    if (es.readyState === EventSource.CONNECTING) setLogStatus("Reconnecting…");
  };
}

function setLogMode(mode) {
  logMode = mode;
  ls.set("mc.logMode", mode);
  $("viewSimple").classList.toggle("on", mode === "simple");
  $("viewRaw").classList.toggle("on", mode === "raw");
  renderLogs();
}
$("viewSimple").addEventListener("click", () => setLogMode("simple"));
$("viewRaw").addEventListener("click", () => setLogMode("raw"));
$("logSearch").addEventListener("input", renderLogs);
$("hideRcon").addEventListener("change", renderLogs);
$("logClear").addEventListener("click", () => {
  logLines = [];
  renderLogs();
});
$("logReconnect").addEventListener("click", connectLogs);
$("logDownload").addEventListener("click", () => {
  if (logLines.length === 0) return toast("There's no log to save yet.");
  const text = logLines.map((l) => l.raw).join("\n") + "\n";
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `${currentServer() || "server"}-log-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
});

// ---- commands ----
let history = [];
try {
  history = JSON.parse(ls.get("mc.history") || "[]");
} catch {
  history = [];
}
let histIdx = -1;

async function runCommand(command) {
  const server = currentServer();
  if (!server) {
    toast("Select a server first.", "error");
    return null;
  }
  addLocal("cmd", "> " + command);
  try {
    const data = await apiJson(`/api/console/${enc(server)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command }),
    });
    if (data.output)
      for (const line of data.output.split("\n")) addLocal("out", line);
    else addLocal("out", "(done)");
    return data.output || "";
  } catch (e) {
    addLocal("error", e.message);
    toast(e.message, "error");
    return null;
  }
}

$("cmdForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const cmd = $("cmdInput").value.trim();
  if (!cmd) return;
  history = history.filter((h) => h !== cmd);
  history.push(cmd);
  history = history.slice(-100);
  ls.set("mc.history", JSON.stringify(history));
  histIdx = -1;
  $("cmdInput").value = "";
  await runCommand(cmd);
});

$("cmdInput").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
  if (history.length === 0) return;
  e.preventDefault();
  if (e.key === "ArrowUp") histIdx = Math.min(histIdx + 1, history.length - 1);
  else histIdx = Math.max(histIdx - 1, -1);
  $("cmdInput").value =
    histIdx === -1 ? "" : history[history.length - 1 - histIdx];
});

document
  .querySelectorAll(".quick .btn[data-cmd]")
  .forEach((b) => b.addEventListener("click", () => runCommand(b.dataset.cmd)));

async function reloadScripts() {
  const out = await runCommand(RELOAD_COMMAND);
  if (out !== null) {
    toast(
      out
        ? `Reload: ${out.slice(0, 200)}`
        : "Reload command sent. Check the Console tab for any script errors.",
      "ok",
    );
  }
}
$("reloadQuick").addEventListener("click", reloadScripts);
$("reloadBtn").addEventListener("click", reloadScripts);

/* =====================================================================
   Players: online list, whitelist, operators, bans
   ===================================================================== */
let playersData = null;

function h(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function pbtn(label, cls, onClick) {
  const b = h("button", "btn btn-sm " + cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function fmtMcDate(s) {
  if (!s || s === "forever") return "";
  const d = new Date(String(s).replace(" ", "T").replace(" ", ""));
  return isNaN(d) ? s : d.toLocaleString();
}

async function playerAction(action, args = {}) {
  const server = currentServer();
  if (!server) {
    toast("Select a server first.", "error");
    return false;
  }
  try {
    const r = await apiJson(`/api/players/${enc(server)}/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...args }),
    });
    toast(r.output || "Done.", "ok");
    await loadPlayers();
    return true;
  } catch (e) {
    toast(e.message, "error");
    return false;
  }
}

async function kickPlayer(name) {
  const reason = await askReason(
    `Kick ${name}?`,
    "They can rejoin straight away. You can add a reason they will see.",
    "Kick",
  );
  if (reason === null) return;
  playerAction("kick", { name, reason: reason.trim() });
}

async function banPlayer(name) {
  const reason = await askReason(
    `Ban ${name}?`,
    "They are kicked and can't rejoin until you pardon them. You can add a reason they will see.",
    "Ban",
  );
  if (reason === null) return;
  playerAction("ban", { name, reason: reason.trim() });
}

function fillList(el, items, emptyText, buildRow) {
  el.textContent = "";
  if (items.length === 0) el.appendChild(h("div", "pempty", emptyText));
  for (const it of items) el.appendChild(buildRow(it));
}

function simpleRow(name, meta, actions) {
  const row = h("div", "prow");
  row.appendChild(h("span", "pname", name));
  row.appendChild(h("span", "pmeta", meta));
  const act = h("div", "pactions");
  for (const a of actions) act.appendChild(a);
  row.appendChild(act);
  return row;
}

function banMeta(b) {
  const parts = [];
  parts.push(b.reason ? `Reason: ${b.reason}` : "No reason given");
  const when = fmtMcDate(b.created);
  if (when) parts.push(when);
  if (b.source) parts.push(`by ${b.source}`);
  return parts.join(" · ");
}

function renderPlayers() {
  const d = playersData;
  if (!d) return;
  const running = d.running;
  const opSet = new Set(d.ops.map((o) => o.name.toLowerCase()));
  const wlSet = new Set(d.whitelist.map((w) => w.name.toLowerCase()));

  document
    .querySelectorAll("#tab-players .needs-run")
    .forEach((el) => (el.disabled = !running));
  $("playersHint").hidden = running;

  const count = (id, n) => {
    $(id).textContent = n ? String(n) : "";
  };
  count("wlCount", d.whitelist.length);
  count("opCount", d.ops.length);
  count("banCount", d.bans.length);
  count("ipCount", d.ipBans.length);

  // ---- online players ----
  const on = $("onlineList");
  on.textContent = "";
  if (!running) {
    on.appendChild(h("div", "pempty", "The server is stopped."));
  } else if (d.online === null) {
    on.appendChild(
      h(
        "div",
        "pempty",
        d.onlineError
          ? `Couldn't read the player list. ${d.onlineError}`
          : "Couldn't read the player list yet (the console may still be starting). Try Refresh in a moment.",
      ),
    );
  } else if (d.online.length === 0) {
    on.appendChild(h("div", "pempty", "Nobody is online."));
  } else {
    for (const name of d.online) {
      const key = name.toLowerCase();
      const isOp = opSet.has(key);
      const isWl = wlSet.has(key);

      const row = h("div", "prow");
      row.appendChild(h("span", "pname", name));
      const meta = h("span", "pmeta");
      if (isOp) meta.appendChild(h("span", "badge op", "OP"));
      if (isOp && isWl) meta.appendChild(document.createTextNode(" "));
      if (isWl) meta.appendChild(h("span", "badge wl", "Whitelisted"));
      row.appendChild(meta);

      const act = h("div", "pactions");
      const gm = h("select", "sm");
      gm.title = "Change game mode";
      for (const [v, t] of [
        ["", "Game mode…"],
        ["survival", "Survival"],
        ["creative", "Creative"],
        ["adventure", "Adventure"],
        ["spectator", "Spectator"],
      ]) {
        const o = h("option", "", t);
        o.value = v;
        gm.appendChild(o);
      }
      gm.addEventListener("change", () => {
        const mode = gm.value;
        gm.value = "";
        if (mode) playerAction("gamemode", { name, mode });
      });
      act.appendChild(gm);
      act.appendChild(
        isOp
          ? pbtn("Deop", "", () => playerAction("deop", { name }))
          : pbtn("Op", "", () => playerAction("op", { name })),
      );
      if (!isWl)
        act.appendChild(
          pbtn("Whitelist", "", () => playerAction("whitelist_add", { name })),
        );
      act.appendChild(pbtn("Kick", "", () => kickPlayer(name)));
      act.appendChild(pbtn("Ban", "btn-red", () => banPlayer(name)));
      row.appendChild(act);
      on.appendChild(row);
    }
  }

  // ---- lists (removing works even while the server is stopped) ----
  fillList($("wlList"), d.whitelist, "Nobody is whitelisted.", (w) =>
    simpleRow(w.name, w.uuid, [
      pbtn("Remove", "", () =>
        playerAction("whitelist_remove", { name: w.name }),
      ),
    ]),
  );
  fillList($("opList"), d.ops, "No operators.", (o) =>
    simpleRow(o.name, o.level ? `Permission level ${o.level}` : "", [
      pbtn("Remove operator", "", () => playerAction("deop", { name: o.name })),
    ]),
  );
  fillList($("banList"), d.bans, "Nobody is banned.", (b) =>
    simpleRow(b.name, banMeta(b), [
      pbtn("Pardon", "", () => playerAction("pardon", { name: b.name })),
    ]),
  );
  fillList($("ipList"), d.ipBans, "No banned IPs.", (b) =>
    simpleRow(b.ip, banMeta(b), [
      pbtn("Pardon", "", () => playerAction("pardon_ip", { ip: b.ip })),
    ]),
  );
}

async function loadPlayers({ auto = false } = {}) {
  const server = currentServer();
  const notice = $("playersNotice");
  if (!server) return;
  // don't redraw under the user's cursor while they pick a game mode or answer a dialog
  if (auto && (document.activeElement?.tagName === "SELECT" || dlg.open))
    return;
  try {
    const data = await apiJson(`/api/players/${enc(server)}`);
    if (server !== currentServer()) return;
    playersData = data;
    notice.hidden = true;
    renderPlayers();
  } catch (e) {
    if (e.status === 401) return;
    notice.textContent = e.message;
    notice.hidden = false;
  }
}

$("refreshPlayersBtn").addEventListener("click", () => loadPlayers());
setInterval(() => {
  if (state.tab === "players" && !document.hidden) loadPlayers({ auto: true });
}, 10000);

function bindForm(formId, build, afterOk) {
  $(formId).addEventListener("submit", async (e) => {
    e.preventDefault();
    const req = build();
    if (!req) return;
    if (await playerAction(req.action, req.args)) afterOk();
  });
}
bindForm(
  "broadcastForm",
  () => {
    const message = $("broadcastInput").value.trim();
    return message ? { action: "broadcast", args: { message } } : null;
  },
  () => {
    $("broadcastInput").value = "";
  },
);
bindForm(
  "wlForm",
  () => {
    const name = $("wlName").value.trim();
    return name ? { action: "whitelist_add", args: { name } } : null;
  },
  () => {
    $("wlName").value = "";
  },
);
bindForm(
  "opForm",
  () => {
    const name = $("opName").value.trim();
    return name ? { action: "op", args: { name } } : null;
  },
  () => {
    $("opName").value = "";
  },
);
bindForm(
  "banForm",
  () => {
    const name = $("banName").value.trim();
    return name
      ? { action: "ban", args: { name, reason: $("banReason").value.trim() } }
      : null;
  },
  () => {
    $("banName").value = "";
    $("banReason").value = "";
  },
);
bindForm(
  "ipForm",
  () => {
    const ip = $("ipAddr").value.trim();
    return ip
      ? { action: "ban_ip", args: { ip, reason: $("ipReason").value.trim() } }
      : null;
  },
  () => {
    $("ipAddr").value = "";
    $("ipReason").value = "";
  },
);
document
  .querySelectorAll("[data-pact]")
  .forEach((b) =>
    b.addEventListener("click", () => playerAction(b.dataset.pact)),
  );

/* =====================================================================
   Denizen scripts: list + editor with line numbers and highlighting
   ===================================================================== */
// <highlight>
function escHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// plain text with <tags> highlighted
function hlTags(s) {
  let out = "";
  let i = 0;
  const re = /<[^<>\s][^<>\n]*>/g;
  let m;
  while ((m = re.exec(s))) {
    out +=
      escHtml(s.slice(i, m.index)) +
      `<span class="t-tag">${escHtml(m[0])}</span>`;
    i = m.index + m[0].length;
  }
  return out + escHtml(s.slice(i));
}

// strings, <tags> and numbers inside a piece of a line
function hlInline(s) {
  let out = "";
  let i = 0;
  const re =
    /("(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*')|(<[^<>\s][^<>\n]*>)|(\b\d+(?:\.\d+)?\b)/g;
  let m;
  while ((m = re.exec(s))) {
    out += escHtml(s.slice(i, m.index));
    if (m[1]) out += `<span class="t-str">${hlTags(m[1])}</span>`;
    else if (m[2]) out += `<span class="t-tag">${escHtml(m[2])}</span>`;
    else out += `<span class="t-num">${m[3]}</span>`;
    i = m.index + m[0].length;
  }
  return out + escHtml(s.slice(i));
}

function hlLine(line) {
  const m = line.match(/^(\s*)(.*)$/);
  const ind = escHtml(m[1]);
  const rest = m[2];
  if (rest === "") return ind;
  if (rest.startsWith("#"))
    return `${ind}<span class="t-comment">${escHtml(rest)}</span>`;
  if (rest === "-" || rest.startsWith("- ")) {
    const cm = rest.slice(1).match(/^(\s*)(\S*)(.*)$/);
    return `${ind}<span class="t-dash">-</span>${cm[1]}<span class="t-cmd">${escHtml(cm[2])}</span>${hlInline(cm[3])}`;
  }
  const km = rest.match(/^([^\s:"'<>#][^:"'<>]*?):(\s.*|)$/);
  if (km) {
    const cls = m[1].length === 0 ? "t-script" : "t-key";
    return `${ind}<span class="${cls}">${escHtml(km[1])}</span>:${hlInline(km[2])}`;
  }
  return ind + hlInline(rest);
}

function highlightDenizen(text) {
  return text.split("\n").map(hlLine).join("\n");
}
// </highlight>

const editor = $("scriptEditor");
let currentFile = null;
let dirty = false;
let scriptFiles = [];

async function confirmDiscard() {
  if (!dirty) return true;
  return askConfirm(
    "Discard unsaved changes?",
    "You have unsaved changes to the open script.",
    "Discard",
    true,
  );
}

function renderLint(text) {
  const box = $("lint");
  const issues = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length && issues.length < 50; i++) {
    const l = lines[i];
    if (/^ *\t/.test(l))
      issues.push(`Line ${i + 1}: indented with a tab. Denizen needs spaces.`);
    else if (/^\s*-[^\s-]/.test(l))
      issues.push(`Line ${i + 1}: put a space after the “-”.`);
  }
  box.textContent = "";
  for (const msg of issues.slice(0, 6)) {
    const d = document.createElement("div");
    d.textContent = "⚠ " + msg;
    box.appendChild(d);
  }
  if (issues.length > 6) {
    const d = document.createElement("div");
    d.textContent = `…and ${issues.length - 6} more`;
    box.appendChild(d);
  }
}

function syncScroll() {
  const x = -editor.scrollLeft;
  const y = -editor.scrollTop;
  $("hlCode").style.transform = `translate(${x}px, ${y}px)`;
  $("gutterInner").style.transform = `translateY(${y}px)`;
}

function renderEditor() {
  const v = editor.value;
  $("hlCode").innerHTML = highlightDenizen(v) + "\n"; // every piece of text is escaped by escHtml
  const n = v.split("\n").length;
  $("gutterInner").textContent = Array.from(
    { length: n },
    (_, i) => i + 1,
  ).join("\n");
  syncScroll();
  renderLint(v);
}

function updateEditorUI() {
  const open = currentFile !== null;
  const running = isRunning();
  editor.disabled = !open;
  $("saveScriptBtn").disabled = !open || !dirty;
  $("saveReloadBtn").disabled = !open || !running;
  $("reloadBtn").disabled = !running;
  $("deleteScriptBtn").disabled = !open;
  const hint = running ? "" : "Start the server first";
  $("saveReloadBtn").title = hint;
  $("reloadBtn").title = hint;
  $("editorName").textContent = open
    ? currentFile + (dirty ? "   ● unsaved" : "")
    : "No script open";
}

function resetEditor() {
  currentFile = null;
  dirty = false;
  editor.value = "";
  renderEditor();
  updateEditorUI();
}

const scriptUrl = (server, file) =>
  `/api/scripts/${enc(server)}/file?path=${enc(file)}`;

function renderScriptList() {
  const list = $("scriptList");
  const q = $("scriptFilter").value.trim().toLowerCase();
  list.textContent = "";
  const files = scriptFiles.filter(
    (f) => !q || f.path.toLowerCase().includes(q),
  );
  if (files.length === 0) {
    const p = document.createElement("div");
    p.className = "muted small";
    p.style.padding = "10px";
    p.textContent = scriptFiles.length
      ? "No matches."
      : "No scripts yet. Press “New script”.";
    list.appendChild(p);
    return;
  }
  for (const f of files) {
    const b = document.createElement("button");
    b.className = "script-item" + (f.path === currentFile ? " active" : "");
    b.textContent = f.path;
    b.title = `${f.path} (${fmtBytes(f.size)})`;
    b.addEventListener("click", () => openScript(f.path));
    list.appendChild(b);
  }
}

async function loadScripts() {
  const server = currentServer();
  const notice = $("scriptsNotice");
  notice.hidden = true;
  scriptFiles = [];
  renderScriptList();
  if (!server) return;
  try {
    scriptFiles = await apiJson(`/api/scripts/${enc(server)}`);
    renderScriptList();
  } catch (e) {
    notice.textContent = e.message;
    notice.hidden = false;
  }
}

async function openScript(file) {
  if (file === currentFile) return;
  if (!(await confirmDiscard())) return;
  try {
    editor.value = await api(scriptUrl(currentServer(), file));
    currentFile = file;
    dirty = false;
    editor.scrollTop = 0;
    editor.scrollLeft = 0;
    renderEditor();
    updateEditorUI();
    renderScriptList();
  } catch (e) {
    toast(e.message, "error");
  }
}

async function saveScript(thenReload = false) {
  if (!currentFile) return;
  try {
    if (dirty || !thenReload) {
      await postJson(
        scriptUrl(currentServer(), currentFile),
        { content: editor.value },
        "PUT",
      );
      dirty = false;
      updateEditorUI();
      toast("Script saved.", "ok");
    }
    if (thenReload) await reloadScripts();
  } catch (e) {
    toast(e.message, "error");
  }
}

async function newScript() {
  const server = currentServer();
  if (!server) return toast("Select a server first.", "error");
  if (!(await confirmDiscard())) return;

  let name = await askInput(
    "New script",
    "File name, for example welcome or npcs/guard (folders are fine).",
    "welcome",
  );
  if (!name) return;
  name =
    name
      .trim()
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .replace(/\.dsc$/i, "") + ".dsc";
  const parts = name.split("/");
  if (
    !/^[a-zA-Z0-9 _.\-/]+$/.test(name) ||
    parts.some((p) => p === "" || p.startsWith("."))
  ) {
    return toast(
      "Use only letters, numbers, spaces and _ - . (and / for folders).",
      "error",
    );
  }

  const base =
    parts[parts.length - 1]
      .replace(/\.dsc$/, "")
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_") || "my_script";
  const template =
    `${base}:\n    type: world\n    events:\n        after player joins:\n` +
    `        - narrate "Hello, <player.name>!"\n`;

  try {
    await postJson(`/api/scripts/${enc(server)}`, {
      path: name,
      content: template,
    });
    dirty = false;
    currentFile = null;
    await loadScripts();
    await openScript(name);
  } catch (e) {
    toast(e.message, "error");
  }
}

async function deleteScript() {
  if (!currentFile) return;
  const ok = await askConfirm(
    `Delete ${currentFile}?`,
    "This cannot be undone.",
    "Delete",
    true,
  );
  if (!ok) return;
  try {
    await api(scriptUrl(currentServer(), currentFile), { method: "DELETE" });
    toast("Script deleted.", "ok");
    resetEditor();
    loadScripts();
  } catch (e) {
    toast(e.message, "error");
  }
}

$("newScriptBtn").addEventListener("click", newScript);
$("refreshScriptsBtn").addEventListener("click", loadScripts);
$("scriptFilter").addEventListener("input", renderScriptList);
$("saveScriptBtn").addEventListener("click", () => saveScript(false));
$("saveReloadBtn").addEventListener("click", () => saveScript(true));
$("deleteScriptBtn").addEventListener("click", deleteScript);

// ---- editor behaviour ----
function insertText(text) {
  editor.focus();
  if (!document.execCommand("insertText", false, text)) {
    editor.setRangeText(
      text,
      editor.selectionStart,
      editor.selectionEnd,
      "end",
    );
    editor.dispatchEvent(new Event("input"));
  }
}

function indentSelection(shift) {
  const v = editor.value;
  const s = editor.selectionStart;
  const e = editor.selectionEnd;
  if (!shift && !v.slice(s, e).includes("\n")) return insertText("    ");

  const blockStart = v.lastIndexOf("\n", s - 1) + 1;
  const endPos = e > s && v[e - 1] === "\n" ? e - 1 : e;
  let blockEnd = v.indexOf("\n", endPos);
  if (blockEnd === -1) blockEnd = v.length;

  const out = v
    .slice(blockStart, blockEnd)
    .split("\n")
    .map((l) => (shift ? l.replace(/^( {1,4}|\t)/, "") : "    " + l))
    .join("\n");
  editor.setSelectionRange(blockStart, blockEnd);
  insertText(out);
  editor.setSelectionRange(blockStart, blockStart + out.length);
}

editor.addEventListener("input", () => {
  dirty = true;
  renderEditor();
  updateEditorUI();
});
editor.addEventListener("scroll", syncScroll);
editor.addEventListener("keydown", (e) => {
  if (e.key === "Tab") {
    e.preventDefault();
    indentSelection(e.shiftKey);
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    saveScript(false);
  } else if (
    e.key === "Enter" &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.shiftKey &&
    !e.altKey
  ) {
    const v = editor.value;
    const s = editor.selectionStart;
    const lineBefore = v.slice(v.lastIndexOf("\n", s - 1) + 1, s);
    const indent = lineBefore.match(/^ */)[0];
    const extra =
      /:\s*$/.test(lineBefore) && !/^\s*#/.test(lineBefore) ? "    " : "";
    e.preventDefault();
    insertText("\n" + indent + extra);
  }
});

/* =====================================================================
   Start
   ===================================================================== */
(async function init() {
  try {
    $("whoami").textContent = (await apiJson("/api/me")).user;
  } catch {
    /* redirected to login */
  }
  setLogMode(ls.get("mc.logMode") === "raw" ? "raw" : "simple");
  renderEditor();
  updateUploadUI();
  try {
    await loadServers();
  } catch (e) {
    toast(e.message, "error");
  }
  showTab(
    ["world", "console", "players", "scripts"].includes(ls.get("mc.tab"))
      ? ls.get("mc.tab")
      : "world",
  );
})();
