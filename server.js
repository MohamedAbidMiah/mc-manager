import { ZipArchive } from "archiver";
import express from "express";
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import unzipper from "unzipper";

// =====================================================================
// CONFIG
// =====================================================================
const PORT = process.env.PORT || 3000;
const BASE_DATA_DIR = "/data";
const UPLOAD_DIR = path.resolve("uploads");
const AUDIT_LOG = path.resolve(process.env.AUDIT_LOG || "audit.log");

const MC_ADMIN_USER = process.env.MC_ADMIN_USER;
const MC_ADMIN_PASSWORD = process.env.MC_ADMIN_PASSWORD;

const CHUNK_SIZE = 8 * 1024 * 1024; // browser uploads the world in 8 MB pieces
const SESSION_IDLE_MS = 4 * 60 * 60 * 1000; // sign out after 4h of inactivity
const SESSION_MAX_MS = 24 * 60 * 60 * 1000; // ...and always after 24h
const LOGIN_MAX_FAILS = 5; // failed logins allowed per IP...
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // ...within this window
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000; // then locked out for this long

if (!MC_ADMIN_USER || !MC_ADMIN_PASSWORD) {
  console.error(
    "MC_ADMIN_USER and MC_ADMIN_PASSWORD must both be set. Refusing to start without a login.",
  );
  process.exit(1);
}
if (MC_ADMIN_PASSWORD.length < 10) {
  console.warn(
    "WARNING: MC_ADMIN_PASSWORD is shorter than 10 characters. Use a longer one.",
  );
}

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
// leftovers from an interrupted run can never be resumed (the registry is in memory)
for (const f of fs.readdirSync(UPLOAD_DIR)) {
  if (f.endsWith(".part")) fs.rmSync(path.join(UPLOAD_DIR, f), { force: true });
}

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const app = express();
app.disable("x-powered-by");
// Behind a reverse proxy / tunnel set TRUST_PROXY=1 so login rate limiting sees real client IPs
if (process.env.TRUST_PROXY) {
  const tp = process.env.TRUST_PROXY;
  app.set("trust proxy", /^\d+$/.test(tp) ? Number(tp) : tp);
}

// =====================================================================
// SECURITY HEADERS
// =====================================================================
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
      "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  if (req.path.startsWith("/api/")) res.setHeader("Cache-Control", "no-store");
  next();
});

app.use(express.json({ limit: "5mb" }));

// =====================================================================
// AUDIT LOG (one JSON object per line)
// =====================================================================
const audit = (req, action, detail = {}) => {
  const entry = {
    t: new Date().toISOString(),
    ip: req?.ip,
    user: req?.session?.user,
    action,
    ...detail,
  };
  fs.appendFile(AUDIT_LOG, JSON.stringify(entry) + "\n", () => {});
};

// =====================================================================
// AUTH: login page + session cookie, rate limiting, CSRF header
// =====================================================================
const safeEqual = (a, b) => {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};

const COOKIE_NAME = "mc_session";
const sessions = new Map(); // id -> { user, created, lastSeen }

const parseCookies = (header = "") => {
  const out = {};
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(
        part.slice(i + 1).trim(),
      );
    } catch {
      // ignore malformed cookie
    }
  }
  return out;
};

const setSessionCookie = (req, res, value, maxAgeSec) => {
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${req.secure ? "; Secure" : ""}`,
  );
};

const getSession = (req) => {
  const id = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!id) return null;
  const s = sessions.get(id);
  if (!s) return null;
  const now = Date.now();
  if (now - s.created > SESSION_MAX_MS || now - s.lastSeen > SESSION_IDLE_MS) {
    sessions.delete(id);
    return null;
  }
  s.lastSeen = now;
  return { id, user: s.user };
};

// failed login tracking per IP
const loginAttempts = new Map(); // ip -> { fails, first, lockedUntil }
const lockRemaining = (ip) => {
  const a = loginAttempts.get(ip);
  return a && a.lockedUntil > Date.now() ? a.lockedUntil - Date.now() : 0;
};
const recordFailure = (ip) => {
  const now = Date.now();
  let a = loginAttempts.get(ip);
  if (!a || now - a.first > LOGIN_WINDOW_MS)
    a = { fails: 0, first: now, lockedUntil: 0 };
  a.fails++;
  if (a.fails >= LOGIN_MAX_FAILS) a.lockedUntil = now + LOGIN_LOCKOUT_MS;
  loginAttempts.set(ip, a);
};

setInterval(
  () => {
    const now = Date.now();
    for (const [id, s] of sessions) {
      if (
        now - s.created > SESSION_MAX_MS ||
        now - s.lastSeen > SESSION_IDLE_MS
      )
        sessions.delete(id);
    }
    for (const [ip, a] of loginAttempts) {
      if (a.lockedUntil < now && now - a.first > LOGIN_WINDOW_MS)
        loginAttempts.delete(ip);
    }
  },
  10 * 60 * 1000,
).unref();

const PUBLIC_PATHS = new Set([
  "/login.html",
  "/login.js",
  "/style.css",
  "/api/login",
]);

app.use((req, res, next) => {
  if (req.path === "/favicon.ico") return res.status(204).end();

  // CSRF: browsers can't add custom headers cross-site without a CORS preflight,
  // and we send no CORS headers, so requiring one blocks forged requests.
  if (
    !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
    req.headers["x-requested-with"] !== "mc-manager"
  ) {
    return res.status(403).json({ error: "Missing request header." });
  }

  if (PUBLIC_PATHS.has(req.path)) return next();

  const session = getSession(req);
  if (session) {
    req.session = session;
    return next();
  }
  if (req.path.startsWith("/api/")) {
    return res.status(401).json({ error: "Not signed in." });
  }
  res.redirect("/login.html");
});

app.post("/api/login", async (req, res) => {
  const ip = req.ip;
  const remaining = lockRemaining(ip);
  if (remaining > 0) {
    audit(req, "login_blocked", {
      attempted: String(req.body?.username ?? "").slice(0, 64),
    });
    return res.status(429).json({
      error: `Too many failed attempts. Try again in ${Math.ceil(remaining / 60000)} minute(s).`,
    });
  }

  const username =
    typeof req.body?.username === "string" ? req.body.username : "";
  const password =
    typeof req.body?.password === "string" ? req.body.password : "";
  // evaluate both so timing doesn't reveal which one was wrong
  const userOk = safeEqual(username, MC_ADMIN_USER);
  const passOk = safeEqual(password, MC_ADMIN_PASSWORD);

  if (userOk && passOk) {
    loginAttempts.delete(ip);
    const id = crypto.randomBytes(32).toString("hex");
    const now = Date.now();
    sessions.set(id, { user: username, created: now, lastSeen: now });
    setSessionCookie(req, res, id, SESSION_MAX_MS / 1000);
    audit(req, "login_ok", { user: username });
    return res.json({ ok: true });
  }

  recordFailure(ip);
  audit(req, "login_failed", { attempted: username.slice(0, 64) });
  await sleep(400); // slows down guessing
  res.status(401).json({ error: "Invalid username or password." });
});

app.post("/api/logout", (req, res) => {
  if (req.session) sessions.delete(req.session.id);
  setSessionCookie(req, res, "", 0);
  audit(req, "logout");
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => res.json({ user: req.session.user }));

// =====================================================================
// STATIC FRONTEND (only reachable when signed in, except the login page)
// =====================================================================
app.use(express.static("public"));

// =====================================================================
// HELPERS
// =====================================================================
// Only allow simple names, so nothing can escape /data or inject into commands
const SERVER_NAME_RE = /^[a-zA-Z0-9_-]+$/;

const validateServer = (req, res, next) => {
  const name = req.params.server;
  if (!SERVER_NAME_RE.test(name)) {
    return res.status(400).send("Invalid server name.");
  }
  if (!fs.existsSync(path.join(BASE_DATA_DIR, name))) {
    return res.status(404).send("Server not found.");
  }
  next();
};

const getServerConfig = (serverName) => ({
  worldDir: path.join(BASE_DATA_DIR, serverName, "world"),
  backupDir: path.join(BASE_DATA_DIR, serverName, "world.bak"),
  containerName: `mc-${serverName}`,
});

const dockerCmd = (args, { timeout = 0 } = {}) =>
  new Promise((resolve, reject) => {
    execFile(
      "docker",
      args,
      { timeout, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || err.message).trim()));
        resolve(stdout);
      },
    );
  });

// stop/restart get a 60s grace period so Minecraft can finish saving big worlds
const docker = (action, containerName) =>
  dockerCmd(
    action === "stop" || action === "restart"
      ? [action, "-t", "60", containerName]
      : [action, containerName],
  );

// runs a console command inside the container (itzg images ship with rcon-cli)
const rcon = (containerName, command, timeout = 15000) =>
  dockerCmd(["exec", containerName, "rcon-cli", command], { timeout });

const stripMc = (s) => s.replace(/§[0-9a-fk-or]/gi, "").replace(ANSI_RE, "");

// servers currently busy with a world upload (blocks start/stop meanwhile)
const busy = new Set();

// ---- progress tracking (polled by the web page) ----
const jobs = new Map();
const JOB_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

const createJob = (id) => {
  const job = {
    stage: "starting",
    label: "Starting…",
    current: 0,
    total: 0,
    done: false,
    error: null,
    result: null,
  };
  if (typeof id === "string" && JOB_ID_RE.test(id)) {
    job.id = id;
    jobs.set(id, job);
  }
  return job;
};

const retireJob = (job) => {
  if (job.id) setTimeout(() => jobs.delete(job.id), 120000).unref();
};

const failJob = (job, message) => {
  if (job.done) return;
  job.error = message;
  job.done = true;
  retireJob(job);
};

app.get("/api/progress/:id", (req, res) => {
  if (!JOB_ID_RE.test(req.params.id)) {
    return res.status(400).json({ error: "Invalid id" });
  }
  res.json(jobs.get(req.params.id) || { stage: "unknown" });
});

const dirSize = async (dir) => {
  let bytes = 0;
  let files = 0;
  const walk = async (d) => {
    const entries = await fs.promises.readdir(d, { withFileTypes: true });
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        await walk(p);
      } else if (e.isFile()) {
        try {
          bytes += (await fs.promises.stat(p)).size;
          files++;
        } catch {
          // file vanished while the server is running
        }
      }
    }
  };
  await walk(dir);
  return { bytes, files };
};

const freeBytes = async (dir) => {
  try {
    const s = await fs.promises.statfs(dir);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null; // unknown, skip the check
  }
};

const byteCounter = (onBytes) =>
  new Transform({
    transform(chunk, _enc, cb) {
      onBytes(chunk.length);
      cb(null, chunk);
    },
  });

// =====================================================================
// SERVERS, STATUS, START / STOP / RESTART
// =====================================================================
app.get("/api/servers", (req, res) => {
  try {
    if (!fs.existsSync(BASE_DATA_DIR)) return res.json([]);
    const servers = fs
      .readdirSync(BASE_DATA_DIR, { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => dirent.name);
    res.json(servers);
  } catch (err) {
    res.status(500).json({ error: "Failed to list servers" });
  }
});

const PLAYER_TTL_MS = 20000;
const playerCache = new Map(); // server -> { t, value, error }
const listCommand = new Map(); // server -> which list command worked last

// Understands the vanilla reply ("There are 1 of a max of 20 players online: Steve")
// and plugin variants (EssentialsX: "There are 1 out of a maximum of 20 players
// online." then one "Group: name, name" line per group; rank tags like "[VIP] Steve").
const parseList = (out) => {
  const m = out.match(/(\d+)\D{1,40}?(\d+)\s+players?\s+online/i);
  if (!m) return null;
  const rest = out.slice(m.index + m[0].length);
  const names = rest
    .split(/[\n,]/)
    .map((s) =>
      s
        .replace(/^[\s:.]+/, "")
        .replace(/^[^:,\n]{1,32}:\s*/, "") // "Default: Steve" -> "Steve"
        .replace(/^\[[^\]]*\]\s*/, "") // "[VIP] Steve" / "[AFK] Steve" -> "Steve"
        .replace(/^~/, "") // EssentialsX nickname marker
        .trim(),
    )
    .filter((s) => /^[A-Za-z0-9_.]{1,20}$/.test(s));
  return { online: Number(m[1]), max: Number(m[2]), names };
};

const readPlayers = async (serverName, containerName) => {
  const cached = playerCache.get(serverName);
  if (cached && Date.now() - cached.t < PLAYER_TTL_MS) return cached.value;
  let value = null;
  let error = null;

  // Plugins like EssentialsX replace "list" with their own format. Paper still offers the
  // plain vanilla command as "minecraft:list", so try that first, then plain "list"
  // (which is what non-Paper servers have). The one that worked last time goes first.
  const first = listCommand.get(serverName) || "minecraft:list";
  const order =
    first === "list" ? ["list", "minecraft:list"] : ["minecraft:list", "list"];
  const replies = [];
  let rconErr = null;
  for (const cmd of order) {
    try {
      const out = stripMc(await rcon(containerName, cmd, 5000)).trim();
      value = parseList(out);
      if (value) {
        listCommand.set(serverName, cmd);
        break;
      }
      replies.push(out);
    } catch (err) {
      rconErr = err; // RCON not reachable (starting, or not an itzg image)
      break; // the other command would fail the same way
    }
  }
  if (!value) {
    error = rconErr
      ? rconProblem(rconErr).error
      : `Unexpected reply to the list command: ${replies.join(" | ").replace(/\s+/g, " ").slice(0, 200) || "(empty)"}`;
  }
  playerCache.set(serverName, { t: Date.now(), value, error });
  return value;
};

app.get("/api/status/:server", validateServer, async (req, res) => {
  const { containerName } = getServerConfig(req.params.server);

  let st;
  try {
    st = JSON.parse(
      await dockerCmd(["inspect", "-f", "{{json .State}}", containerName], {
        timeout: 8000,
      }),
    );
  } catch (err) {
    return res.json({
      state: "missing",
      message: `Container ${containerName} not found.`,
    });
  }

  const health = st.Health?.Status || null;
  let state;
  if (!st.Running) state = st.Status === "restarting" ? "starting" : "stopped";
  else if (health === "starting") state = "starting";
  else if (health === "unhealthy") state = "unhealthy";
  else state = "running";

  const out = { state, health };
  if (st.Running) {
    const started = Date.parse(st.StartedAt);
    // send a duration, not a timestamp, so the browser's clock doesn't matter
    out.uptimeMs = Number.isFinite(started)
      ? Math.max(0, Date.now() - started)
      : null;
    if (state === "running" || state === "unhealthy") {
      out.players = await readPlayers(req.params.server, containerName);
    }
  }
  res.json(out);
});

app.post("/api/container/:server/:action", validateServer, async (req, res) => {
  const { server, action } = req.params;
  if (!["start", "stop", "restart"].includes(action)) {
    return res.status(400).send("Invalid action.");
  }
  if (busy.has(server)) {
    return res
      .status(409)
      .send(
        "This server is busy with a world upload. Try again when it finishes.",
      );
  }

  const { containerName } = getServerConfig(server);
  audit(req, `container_${action}`, { server });

  try {
    await docker(action, containerName);
    playerCache.delete(server);
    const past = { start: "started", stop: "stopped", restart: "restarted" }[
      action
    ];
    res.send(`Server ${server} ${past}.`);
  } catch (err) {
    res.status(500).send(`Failed to ${action} server: ${err.message}`);
  }
});

// =====================================================================
// CONSOLE: run a command (via rcon-cli) and stream the log (docker logs)
// =====================================================================
app.post("/api/console/:server", validateServer, async (req, res) => {
  const { containerName } = getServerConfig(req.params.server);
  let command = typeof req.body?.command === "string" ? req.body.command : "";
  command = command
    .replace(/[\r\n]+/g, " ")
    .trim()
    .replace(/^\//, "");
  if (!command) return res.status(400).json({ error: "Type a command first." });
  if (command.length > 500)
    return res.status(400).json({ error: "Command is too long." });

  audit(req, "console_command", { server: req.params.server, command });

  try {
    // saving a big world can take a while, so save-all gets a longer limit
    const output = stripMc(
      await rcon(
        containerName,
        command,
        /^save-all/i.test(command) ? 90000 : 15000,
      ),
    ).trim();
    res.json({ output });
  } catch (err) {
    const msg = err.message || "";
    if (/is not running/i.test(msg)) {
      return res.status(409).json({ error: "The server isn't running." });
    }
    if (/executable file not found|not found in \$PATH/i.test(msg)) {
      return res.status(501).json({
        error:
          "rcon-cli isn't available in this container (the console needs an itzg/minecraft-server image).",
      });
    }
    if (/refused|connect|timed out|EOF/i.test(msg)) {
      return res.status(503).json({
        error:
          "The server isn't accepting console commands yet. If it just started, wait a moment.",
      });
    }
    res.status(500).json({ error: msg || "Command failed." });
  }
});

app.get("/api/logs/:server", validateServer, (req, res) => {
  const { containerName } = getServerConfig(req.params.server);
  const tail = Math.min(Math.max(parseInt(req.query.tail, 10) || 200, 0), 5000);

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  let closed = false;
  const send = (data, event) => {
    if (closed) return;
    res.write(
      `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`,
    );
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    res.end();
  };

  const heartbeat = setInterval(() => {
    if (!closed) res.write(": ping\n\n");
  }, 20000);

  const child = spawn("docker", [
    "logs",
    "--tail",
    String(tail),
    "--follow",
    containerName,
  ]);

  const buffers = { out: "", err: "" };
  const feed = (key) => (chunk) => {
    buffers[key] += chunk;
    const lines = buffers[key].split(/\r?\n/);
    buffers[key] = lines.pop();
    for (const line of lines) send(line.replace(ANSI_RE, ""));
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", feed("out"));
  child.stderr.on("data", feed("err"));

  child.on("error", (err) => {
    send(err.message, "failed");
    finish();
  });

  child.on("close", (code) => {
    for (const key of ["out", "err"]) {
      if (buffers[key]) send(buffers[key].replace(ANSI_RE, ""));
    }
    send({ code }, "ended");
    finish();
  });

  res.on("close", () => {
    closed = true;
    clearInterval(heartbeat);
    child.kill();
  });
});

// =====================================================================
// WORLD DOWNLOAD (streamed, with progress)
// =====================================================================
// STORE (no compression): .mca files are already compressed internally, and it
// makes the final size predictable so the progress bar is accurate.
app.get("/api/download/:server", validateServer, async (req, res) => {
  const { worldDir } = getServerConfig(req.params.server);
  if (!fs.existsSync(worldDir))
    return res.status(404).send("World directory not found.");

  audit(req, "world_download", { server: req.params.server });

  const job = createJob(req.query.id);
  job.stage = "preparing";
  job.label = "Preparing download…";

  try {
    const { bytes, files } = await dirSize(worldDir);
    job.total = bytes + files * 170; // ~170 bytes of zip headers per file
  } catch {
    job.total = 0;
  }

  if (res.destroyed) return failJob(job, "Download was cancelled.");

  res.setHeader("Content-Type", "application/zip");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${req.params.server}-world.zip"`,
  );

  const archive = new ZipArchive({ store: true });
  job.stage = "sending";
  job.label = "Downloading…";
  const ticker = setInterval(() => {
    job.current = archive.pointer();
  }, 250);

  archive.on("error", (err) => {
    console.error("Zip error:", err);
    failJob(job, `Zip error: ${err.message}`);
    res.destroy(err);
  });

  res.on("finish", () => {
    clearInterval(ticker);
    job.current = job.total;
    job.stage = "done";
    job.label = "Download complete";
    job.done = true;
    retireJob(job);
  });

  res.on("close", () => {
    clearInterval(ticker);
    if (!job.done) {
      archive.abort();
      failJob(job, "Download was cancelled or interrupted.");
    }
  });

  archive.pipe(res);
  archive.directory(worldDir, false);
  archive.finalize();
});

// =====================================================================
// WORLD UPLOAD: chunked + resumable, validated, processed in the background
//   POST   /api/upload/:server/init              -> { uploadId, chunkSize }
//   PUT    /api/upload/:server/:id?offset=N      -> one chunk (raw bytes)
//   GET    /api/upload/:server/:id               -> { received, size } (for resuming)
//   POST   /api/upload/:server/:id/finish        -> 202, then poll /api/progress/:id
//   DELETE /api/upload/:server/:id               -> cancel
// =====================================================================
const uploads = new Map(); // id -> { id, server, name, size, received, file, touched, writing, processing }

const UPLOAD_ID_RE = /^[a-f0-9]{32}$/;

const getUpload = (req, res) => {
  const { server, uploadId } = req.params;
  const up = UPLOAD_ID_RE.test(uploadId) ? uploads.get(uploadId) : null;
  if (!up || up.server !== server) {
    res.status(404).json({ error: "Upload not found (it may have expired)." });
    return null;
  }
  up.touched = Date.now();
  return up;
};

const dropUpload = (up) => {
  uploads.delete(up.id);
  fs.rm(up.file, { force: true }, () => {});
};

// abandoned uploads are removed after 6 hours without activity
setInterval(
  () => {
    const now = Date.now();
    for (const up of uploads.values()) {
      if (!up.processing && now - up.touched > 6 * 60 * 60 * 1000)
        dropUpload(up);
    }
  },
  10 * 60 * 1000,
).unref();

app.post("/api/upload/:server/init", validateServer, async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name : "";
  const size = Number(req.body?.size);
  if (!/\.zip$/i.test(name))
    return res.status(400).json({ error: "Please choose a .zip file." });
  if (!Number.isSafeInteger(size) || size <= 0) {
    return res.status(400).json({ error: "Invalid file size." });
  }

  const [freeUploads, freeData] = await Promise.all([
    freeBytes(UPLOAD_DIR),
    freeBytes(BASE_DATA_DIR),
  ]);
  const need = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (freeUploads !== null && freeUploads < size * 1.05) {
    return res.status(507).json({
      error: `Not enough disk space for the upload (needs ${need(size)}, ${need(freeUploads)} free).`,
    });
  }
  if (freeData !== null && freeData < size) {
    return res.status(507).json({
      error: `Not enough disk space in the data folder (${need(freeData)} free, the world needs at least ${need(size)}).`,
    });
  }

  const id = crypto.randomBytes(16).toString("hex");
  const file = path.join(UPLOAD_DIR, `${id}.part`);
  await fs.promises.writeFile(file, "");
  uploads.set(id, {
    id,
    server: req.params.server,
    name,
    size,
    received: 0,
    file,
    touched: Date.now(),
    writing: false,
    processing: false,
  });
  audit(req, "upload_init", { server: req.params.server, name, size });
  res.json({ uploadId: id, chunkSize: CHUNK_SIZE });
});

app.get("/api/upload/:server/:uploadId", validateServer, (req, res) => {
  const up = getUpload(req, res);
  if (!up) return;
  res.json({ received: up.received, size: up.size, chunkSize: CHUNK_SIZE });
});

app.put(
  "/api/upload/:server/:uploadId",
  validateServer,
  express.raw({ type: "application/octet-stream", limit: "32mb" }),
  async (req, res) => {
    const up = getUpload(req, res);
    if (!up) return;
    if (up.processing)
      return res
        .status(409)
        .json({ error: "Upload already finished.", received: up.received });

    const offset = Number(req.query.offset);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return res.status(400).json({ error: "Invalid offset." });
    }
    // a retried chunk we already have: just report where we are
    if (offset < up.received) return res.json({ received: up.received });
    // a gap: tell the browser where to continue from
    if (offset > up.received || up.writing) {
      return res
        .status(409)
        .json({ error: "Out of order chunk.", received: up.received });
    }

    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return res.status(400).json({ error: "Empty chunk." });
    }
    if (up.received + buf.length > up.size) {
      return res
        .status(400)
        .json({ error: "Chunk is larger than the announced file size." });
    }

    up.writing = true;
    try {
      await fs.promises.appendFile(up.file, buf);
      up.received += buf.length;
      res.json({ received: up.received });
    } catch (err) {
      console.error("Chunk write failed:", err);
      res
        .status(500)
        .json({ error: `Could not write to disk: ${err.message}` });
    } finally {
      up.writing = false;
    }
  },
);

app.delete("/api/upload/:server/:uploadId", validateServer, (req, res) => {
  const up = getUpload(req, res);
  if (!up) return;
  if (up.processing)
    return res
      .status(409)
      .json({ error: "Too late, the world is already being installed." });
  dropUpload(up);
  audit(req, "upload_cancelled", { server: req.params.server });
  res.json({ ok: true });
});

class UserError extends Error {}

// Looks inside the zip (without extracting) and works out where the world lives.
// Accepts level.dat at the root, or inside a single folder (stripped on extraction).
const planExtraction = async (zipPath) => {
  const directory = await unzipper.Open.file(zipPath);
  const entries = directory.files
    .map((file) => ({ file, rel: file.path.replace(/\\/g, "/") }))
    .filter(
      (e) => !e.rel.startsWith("__MACOSX/") && !e.rel.endsWith(".DS_Store"),
    );

  // Find level.dat at any depth up to 4 folders (e.g. world/, name/world/,
  // backup/name/world/). The shallowest one wins; on a tie, a folder named "world" wins.
  const candidates = entries
    .filter(
      (e) => e.file.type !== "Directory" && /(^|\/)level\.dat$/.test(e.rel),
    )
    .map((e) => ({ prefix: e.rel.slice(0, e.rel.length - "level.dat".length) }))
    .map((c) => ({
      ...c,
      depth: c.prefix ? c.prefix.split("/").length - 1 : 0,
    }))
    .filter((c) => c.depth <= 4);

  if (candidates.length === 0) {
    throw new UserError(
      "This zip doesn't look like a Minecraft world (no level.dat found). Nothing was changed.",
    );
  }
  const shallowest = Math.min(...candidates.map((c) => c.depth));
  const best = candidates.filter((c) => c.depth === shallowest);
  let prefix;
  if (best.length === 1) {
    prefix = best[0].prefix;
  } else {
    const named = best.filter((c) => /(^|\/)world\/$/.test(c.prefix));
    if (named.length !== 1) {
      throw new UserError(
        `This zip contains ${best.length} worlds (${best.map((c) => c.prefix || "/").join(", ")}). ` +
          "Zip just the one you want and try again. Nothing was changed.",
      );
    }
    prefix = named[0].prefix;
  }

  const items = [];
  let totalBytes = 0;
  for (const { file, rel } of entries) {
    if (!rel.startsWith(prefix)) continue;
    const sub = rel.slice(prefix.length);
    if (!sub) continue;
    items.push({ file, sub });
    if (file.type !== "Directory") totalBytes += file.uncompressedSize || 0;
  }
  return { items, totalBytes, strippedFolder: prefix };
};

const extractWorld = async (plan, worldDir, job) => {
  const root = path.resolve(worldDir);
  job.total = plan.totalBytes;
  job.current = 0;
  for (const { file, sub } of plan.items) {
    const dest = path.resolve(root, sub);
    // never write outside the world folder ("zip slip")
    if (dest !== root && !dest.startsWith(root + path.sep)) continue;
    if (file.type === "Directory") {
      await fs.promises.mkdir(dest, { recursive: true });
      continue;
    }
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await pipeline(
      file.stream(),
      byteCounter((n) => {
        job.current += n;
      }),
      fs.createWriteStream(dest),
    );
  }
};

const processUpload = async (serverName, up, job, keepBackup) => {
  const { worldDir, backupDir, containerName } = getServerConfig(serverName);
  let hadBackup = false;

  // 1. validate BEFORE touching the running server
  job.stage = "validating";
  job.label = "Checking the zip…";
  let plan;
  try {
    plan = await planExtraction(up.file);
  } catch (err) {
    dropUpload(up);
    return failJob(
      job,
      err instanceof UserError
        ? err.message
        : "Could not read the zip file. It may be corrupted.",
    );
  }

  // 2. stop, back up, extract
  try {
    job.stage = "stopping";
    job.label = "Stopping server…";
    await docker("stop", containerName).catch(() => {});

    if (fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
    if (fs.existsSync(worldDir)) {
      fs.renameSync(worldDir, backupDir);
      hadBackup = true;
    }
    fs.mkdirSync(worldDir, { recursive: true });

    job.stage = "extracting";
    job.label = "Extracting world…";
    await extractWorld(plan, worldDir, job);

    dropUpload(up); // the temporary zip is no longer needed
    if (hadBackup && !keepBackup) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (err) {
    console.error("Upload failed:", err);
    try {
      if (fs.existsSync(worldDir))
        fs.rmSync(worldDir, { recursive: true, force: true });
      if (hadBackup && fs.existsSync(backupDir))
        fs.renameSync(backupDir, worldDir);
      await docker("start", containerName).catch(() => {});
    } catch (rollbackErr) {
      console.error("Rollback failed:", rollbackErr);
    }
    dropUpload(up);
    return failJob(
      job,
      "Failed to install the uploaded world. The old world was restored.",
    );
  }

  // 3. start (a failure here must NOT roll back the freshly installed world)
  try {
    job.stage = "starting";
    job.label = "Starting server…";
    job.total = 0;
    await docker("start", containerName);
  } catch (err) {
    console.error("Start after upload failed:", err);
    return failJob(
      job,
      `World installed, but the server failed to start: ${err.message}`,
    );
  }

  playerCache.delete(serverName);
  job.stage = "done";
  job.label = "Done";
  job.result = `World installed and server ${serverName} restarted${keepBackup && hadBackup ? " (old world kept as world.bak)" : ""}.`;
  job.done = true;
  retireJob(job);
};

app.post("/api/upload/:server/:uploadId/finish", validateServer, (req, res) => {
  const up = getUpload(req, res);
  if (!up) return;
  if (up.processing)
    return res.status(409).json({ error: "Already being processed." });
  if (up.received !== up.size) {
    return res.status(400).json({
      error: `Upload incomplete (${up.received} of ${up.size} bytes).`,
    });
  }
  if (busy.has(up.server)) {
    return res.status(409).json({ error: "This server is already busy." });
  }

  up.processing = true;
  busy.add(up.server);
  const job = createJob(up.id);
  const keepBackup = req.body?.keepBackup === true;
  audit(req, "upload_finish", { server: up.server, name: up.name, keepBackup });

  processUpload(up.server, up, job, keepBackup)
    .catch((err) => {
      console.error("Unexpected upload error:", err);
      failJob(job, "Unexpected error while installing the world.");
    })
    .finally(() => busy.delete(up.server));

  res.status(202).json({ jobId: up.id });
});

// =====================================================================
// PLAYERS: online list, whitelist, ops, bans, kick and a few shortcuts.
// Uses console commands while the server runs. Removals (un-whitelist, deop,
// pardon) fall back to editing the JSON files when the server is stopped.
// =====================================================================
const PLAYER_NAME_RE = /^[A-Za-z0-9_.]{1,20}$/;
const GAMEMODES = new Set(["survival", "creative", "adventure", "spectator"]);

const cleanText = (s, max = 200) =>
  typeof s === "string"
    ? s
        .replace(/[\r\n\t]+/g, " ")
        .trim()
        .slice(0, max)
    : "";
const str = (v) => (typeof v === "string" ? v : "");

const dataFile = (server, file) => path.join(BASE_DATA_DIR, server, file);

const readJsonList = async (server, file) => {
  try {
    const data = JSON.parse(
      await fs.promises.readFile(dataFile(server, file), "utf8"),
    );
    return Array.isArray(data) ? data : [];
  } catch {
    return []; // missing or unreadable file = empty list
  }
};

const isContainerRunning = async (containerName) => {
  try {
    const out = await dockerCmd(
      ["inspect", "-f", "{{.State.Running}}", containerName],
      {
        timeout: 8000,
      },
    );
    return out.trim() === "true";
  } catch (err) {
    if (/no such/i.test(err.message)) return false; // container doesn't exist
    throw err; // docker itself is unavailable: don't guess
  }
};

const rconProblem = (err) => {
  const msg = err.message || "";
  if (/is not running/i.test(msg))
    return { status: 409, error: "The server isn't running." };
  if (/executable file not found|not found in \$PATH/i.test(msg)) {
    return {
      status: 501,
      error:
        "rcon-cli isn't available in this container (needs an itzg/minecraft-server image).",
    };
  }
  if (/refused|connect|timed out|EOF/i.test(msg)) {
    return {
      status: 503,
      error:
        "The server isn't accepting console commands yet. If it just started, wait a moment.",
    };
  }
  return { status: 500, error: msg || "Command failed." };
};

app.get("/api/players/:server", validateServer, async (req, res) => {
  const server = req.params.server;
  const { containerName } = getServerConfig(server);

  let running;
  try {
    running = await isContainerRunning(containerName);
  } catch (err) {
    return res
      .status(500)
      .json({ error: `Could not check the server: ${err.message}` });
  }

  let online = null;
  let onlineError = null;
  if (running) {
    playerCache.delete(server); // always fresh for this page
    const p = await readPlayers(server, containerName);
    online = p ? p.names : null;
    if (!p) onlineError = playerCache.get(server)?.error || null;
  }

  const [wl, ops, bans, ipBans] = await Promise.all([
    readJsonList(server, "whitelist.json"),
    readJsonList(server, "ops.json"),
    readJsonList(server, "banned-players.json"),
    readJsonList(server, "banned-ips.json"),
  ]);

  res.json({
    running,
    online,
    onlineError,
    whitelist: wl
      .filter((e) => str(e?.name))
      .map((e) => ({ name: e.name, uuid: str(e.uuid) })),
    ops: ops
      .filter((e) => str(e?.name))
      .map((e) => ({
        name: e.name,
        uuid: str(e.uuid),
        level: Number(e.level) || null,
      })),
    bans: bans
      .filter((e) => str(e?.name))
      .map((e) => ({
        name: e.name,
        reason: str(e.reason),
        source: str(e.source),
        created: str(e.created),
        expires: str(e.expires),
      })),
    ipBans: ipBans
      .filter((e) => str(e?.ip))
      .map((e) => ({
        ip: e.ip,
        reason: str(e.reason),
        source: str(e.source),
        created: str(e.created),
        expires: str(e.expires),
      })),
  });
});

// arg: which request field is required. online: needs the server running.
// file: [json file, key] used to do the removal when the server is stopped.
const withReason = (cmd, a) => (a.reason ? `${cmd} ${a.reason}` : cmd);
const PLAYER_ACTIONS = {
  whitelist_add: {
    arg: "name",
    online: true,
    cmd: (a) => `whitelist add ${a.name}`,
  },
  whitelist_remove: {
    arg: "name",
    file: ["whitelist.json", "name"],
    cmd: (a) => `whitelist remove ${a.name}`,
  },
  whitelist_on: { online: true, cmd: () => "whitelist on" },
  whitelist_off: { online: true, cmd: () => "whitelist off" },
  whitelist_reload: { online: true, cmd: () => "whitelist reload" },
  op: { arg: "name", online: true, cmd: (a) => `op ${a.name}` },
  deop: {
    arg: "name",
    file: ["ops.json", "name"],
    cmd: (a) => `deop ${a.name}`,
  },
  kick: {
    arg: "name",
    online: true,
    cmd: (a) => withReason(`kick ${a.name}`, a),
  },
  ban: {
    arg: "name",
    online: true,
    cmd: (a) => withReason(`ban ${a.name}`, a),
  },
  pardon: {
    arg: "name",
    file: ["banned-players.json", "name"],
    cmd: (a) => `pardon ${a.name}`,
  },
  ban_ip: {
    arg: "ip",
    online: true,
    cmd: (a) => withReason(`ban-ip ${a.ip}`, a),
  },
  pardon_ip: {
    arg: "ip",
    file: ["banned-ips.json", "ip"],
    cmd: (a) => `pardon-ip ${a.ip}`,
  },
  gamemode: {
    arg: "name",
    online: true,
    cmd: (a) => `gamemode ${a.mode} ${a.name}`,
  },
  broadcast: { arg: "message", online: true, cmd: (a) => `say ${a.message}` },
};

app.post("/api/players/:server/action", validateServer, async (req, res) => {
  const server = req.params.server;
  const { containerName } = getServerConfig(server);
  const body = req.body || {};

  if (!Object.prototype.hasOwnProperty.call(PLAYER_ACTIONS, body.action)) {
    return res.status(400).json({ error: "Unknown action." });
  }
  const spec = PLAYER_ACTIONS[body.action];
  const fail = (status, error) => res.status(status).json({ error });

  const a = { reason: cleanText(body.reason) };
  if (spec.arg === "name") {
    a.name = cleanText(body.name, 40);
    if (!PLAYER_NAME_RE.test(a.name)) {
      return fail(
        400,
        "Enter a valid player name (letters, numbers, _ and . only, up to 20 characters).",
      );
    }
  } else if (spec.arg === "ip") {
    a.ip = cleanText(body.ip, 45);
    if (!net.isIP(a.ip)) return fail(400, "Enter a valid IP address.");
  } else if (spec.arg === "message") {
    a.message = cleanText(body.message);
    if (!a.message) return fail(400, "Type a message first.");
  }
  if (body.action === "gamemode") {
    a.mode = body.mode;
    if (!GAMEMODES.has(a.mode)) return fail(400, "Invalid game mode.");
  }

  if (busy.has(server)) {
    return fail(
      409,
      "This server is busy with a world upload. Try again when it finishes.",
    );
  }

  let running;
  try {
    running = await isContainerRunning(containerName);
  } catch (err) {
    return fail(500, `Could not check the server: ${err.message}`);
  }

  audit(req, `player_${body.action}`, {
    server,
    name: a.name,
    ip: a.ip,
    reason: a.reason || undefined,
    message: a.message,
  });

  if (running) {
    try {
      const output = stripMc(await rcon(containerName, spec.cmd(a))).trim();
      await sleep(250); // let Minecraft write its JSON file before the page re-reads it
      return res.json({ output: output || "Done.", via: "console" });
    } catch (err) {
      const p = rconProblem(err);
      return fail(p.status, p.error);
    }
  }

  if (!spec.file) {
    return fail(
      409,
      "The server is stopped. Start it first: this action needs it running.",
    );
  }

  // server stopped: edit the JSON file directly
  const [file, key] = spec.file;
  const list = await readJsonList(server, file);
  const target = String(a[spec.arg]).toLowerCase();
  const next = list.filter(
    (e) => String(e?.[key] ?? "").toLowerCase() !== target,
  );
  if (next.length === list.length)
    return fail(404, "That entry isn't on the list.");
  try {
    await fs.promises.writeFile(
      dataFile(server, file),
      JSON.stringify(next, null, 2) + "\n",
      "utf8",
    );
  } catch (err) {
    return fail(500, `Could not write ${file}: ${err.message}`);
  }
  res.json({
    output:
      "Removed (the server was stopped, so the file was edited directly).",
    via: "file",
  });
});

// =====================================================================
// DENIZEN SCRIPTS: list / read / create / save / delete
// Confined to <server>/plugins/Denizen/scripts and to *.dsc files.
// =====================================================================
const SCRIPT_SEGMENT_RE = /^[a-zA-Z0-9 _.-]+$/;
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;

const getScriptsRoot = (serverName) =>
  path.join(BASE_DATA_DIR, serverName, "plugins", "Denizen", "scripts");

const requireDenizen = (req, res, next) => {
  const denizenDir = path.join(
    BASE_DATA_DIR,
    req.params.server,
    "plugins",
    "Denizen",
  );
  if (!fs.existsSync(denizenDir)) {
    return res
      .status(404)
      .send(
        "Denizen isn't installed on this server (plugins/Denizen not found).",
      );
  }
  next();
};

const resolveScript = (serverName, rel) => {
  if (typeof rel !== "string" || rel.length === 0 || rel.length > 200)
    return null;
  if (rel.includes("\0")) return null;
  const parts = rel.split("/");
  for (const part of parts) {
    if (!SCRIPT_SEGMENT_RE.test(part) || part.startsWith(".")) return null;
  }
  if (!parts[parts.length - 1].endsWith(".dsc")) return null;

  const root = getScriptsRoot(serverName);
  const full = path.join(root, ...parts);
  if (!full.startsWith(root + path.sep)) return null;
  return { root, full };
};

app.get(
  "/api/scripts/:server",
  validateServer,
  requireDenizen,
  async (req, res) => {
    const root = getScriptsRoot(req.params.server);
    const out = [];

    const walk = async (dir, prefix) => {
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.isDirectory()) {
          await walk(path.join(dir, e.name), `${prefix}${e.name}/`);
        } else if (e.isFile() && e.name.endsWith(".dsc")) {
          const st = await fs.promises.stat(path.join(dir, e.name));
          out.push({
            path: `${prefix}${e.name}`,
            size: st.size,
            modified: st.mtimeMs,
          });
        }
      }
    };

    await walk(root, "");
    out.sort((a, b) => a.path.localeCompare(b.path));
    res.json(out);
  },
);

app.get(
  "/api/scripts/:server/file",
  validateServer,
  requireDenizen,
  async (req, res) => {
    const target = resolveScript(req.params.server, req.query.path);
    if (!target) return res.status(400).send("Invalid script path.");

    try {
      const st = await fs.promises.lstat(target.full);
      if (!st.isFile()) return res.status(404).send("Script not found.");
      if (st.size > MAX_SCRIPT_BYTES)
        return res.status(413).send("Script is too large to edit here.");
      res
        .type("text/plain")
        .send(await fs.promises.readFile(target.full, "utf8"));
    } catch (err) {
      if (err.code === "ENOENT")
        return res.status(404).send("Script not found.");
      res.status(500).send(`Failed to read script: ${err.message}`);
    }
  },
);

app.post(
  "/api/scripts/:server",
  validateServer,
  requireDenizen,
  async (req, res) => {
    const target = resolveScript(req.params.server, req.body?.path);
    if (!target) return res.status(400).send("Invalid script path.");
    const content = req.body?.content ?? "";
    if (
      typeof content !== "string" ||
      Buffer.byteLength(content) > MAX_SCRIPT_BYTES
    )
      return res.status(400).send("Invalid or too large script content.");

    try {
      await fs.promises.mkdir(path.dirname(target.full), { recursive: true });
      await fs.promises.writeFile(target.full, content, {
        encoding: "utf8",
        flag: "wx",
      });
      audit(req, "script_create", {
        server: req.params.server,
        path: req.body.path,
      });
      res.send("Script created.");
    } catch (err) {
      if (err.code === "EEXIST")
        return res.status(409).send("A script with that name already exists.");
      res.status(500).send(`Failed to create script: ${err.message}`);
    }
  },
);

app.put(
  "/api/scripts/:server/file",
  validateServer,
  requireDenizen,
  async (req, res) => {
    const target = resolveScript(req.params.server, req.query.path);
    if (!target) return res.status(400).send("Invalid script path.");
    const content = req.body?.content;
    if (
      typeof content !== "string" ||
      Buffer.byteLength(content) > MAX_SCRIPT_BYTES
    )
      return res.status(400).send("Invalid or too large script content.");

    try {
      const st = await fs.promises.lstat(target.full);
      if (!st.isFile()) return res.status(404).send("Script not found.");
      // written in place, so file ownership/permissions stay as they are
      await fs.promises.writeFile(target.full, content, "utf8");
      audit(req, "script_save", {
        server: req.params.server,
        path: req.query.path,
      });
      res.send("Script saved.");
    } catch (err) {
      if (err.code === "ENOENT")
        return res.status(404).send("Script not found.");
      res.status(500).send(`Failed to save script: ${err.message}`);
    }
  },
);

app.delete(
  "/api/scripts/:server/file",
  validateServer,
  requireDenizen,
  async (req, res) => {
    const target = resolveScript(req.params.server, req.query.path);
    if (!target) return res.status(400).send("Invalid script path.");

    try {
      const st = await fs.promises.lstat(target.full);
      if (!st.isFile()) return res.status(404).send("Script not found.");
      await fs.promises.unlink(target.full);
      audit(req, "script_delete", {
        server: req.params.server,
        path: req.query.path,
      });

      let dir = path.dirname(target.full);
      while (dir !== target.root && dir.startsWith(target.root + path.sep)) {
        try {
          await fs.promises.rmdir(dir);
        } catch {
          break;
        }
        dir = path.dirname(dir);
      }
      res.send("Script deleted.");
    } catch (err) {
      if (err.code === "ENOENT")
        return res.status(404).send("Script not found.");
      res.status(500).send(`Failed to delete script: ${err.message}`);
    }
  },
);

// JSON error responses (bad JSON, oversized bodies, ...)
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || err.statusCode || 500;
  res
    .status(status)
    .json({ error: status === 500 ? "Server error." : err.message });
});

const httpServer = app.listen(PORT, () => {
  console.log(`MC World Manager running on port ${PORT}`);
});

// Don't time out large downloads / slow uploads
httpServer.requestTimeout = 0;
httpServer.headersTimeout = 60000;
httpServer.timeout = 0;
