import { ZipArchive } from "archiver";
import express from "express";
import multer from "multer";
import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import unzipper from "unzipper";

const app = express();

// multer streams uploads straight to disk and no `limits` are set,
// so the upload size is only limited by free disk space (and any proxy in front).
const upload = multer({ dest: "uploads/" });

// Larger JSON limit so big Denizen scripts can be saved (default is only 100kb)
app.use(express.json({ limit: "5mb" }));

// --- PASSWORD PROTECTION MIDDLEWARE ---
const MC_ADMIN_USER = process.env.MC_ADMIN_USER;
const MC_ADMIN_PASSWORD = process.env.MC_ADMIN_PASSWORD;

const safeEqual = (a, b) => {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};

const authMiddleware = (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    res.setHeader("WWW-Authenticate", 'Basic realm="Minecraft World Manager"');
    return res.status(401).send("Authentication required.");
  }

  try {
    const decoded = Buffer.from(authHeader.split(" ")[1], "base64").toString();
    const idx = decoded.indexOf(":");
    const user = decoded.slice(0, idx);
    const pass = decoded.slice(idx + 1);

    if (
      MC_ADMIN_USER &&
      MC_ADMIN_PASSWORD &&
      safeEqual(user, MC_ADMIN_USER) &&
      safeEqual(pass, MC_ADMIN_PASSWORD)
    ) {
      return next();
    }
  } catch (err) {
    // malformed header fallback
  }

  res.setHeader("WWW-Authenticate", 'Basic realm="Minecraft World Manager"');
  res.status(401).send("Invalid username or password.");
};

// Protect ALL routes with the password
app.use(authMiddleware);

// --- STATIC FRONTEND & API ROUTES ---
app.use(express.static("public"));

const BASE_DATA_DIR = "/data";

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

const docker = (action, containerName) =>
  new Promise((resolve, reject) => {
    execFile("docker", [action, containerName], (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      resolve(stdout);
    });
  });

// --- PROGRESS TRACKING (polled by the web page) ---
// The browser generates a random id, passes it as ?id=... when it starts a
// download/upload, then polls /api/progress/:id to draw the progress bar.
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

// Sum of file sizes in a folder (sequential on purpose, to stay gentle on big worlds)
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
          // file vanished while the server is running, ignore
        }
      }
    }
  };
  await walk(dir);
  return { bytes, files };
};

// Passes data through unchanged while reporting how many bytes went by
const byteCounter = (onBytes) =>
  new Transform({
    transform(chunk, _enc, cb) {
      onBytes(chunk.length);
      cb(null, chunk);
    },
  });

// 1. List available servers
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

// 2. Download World (streamed, no size limit)
// The zip is created with STORE (no compression): .mca files are already
// compressed internally, and it makes the final size predictable so the
// progress bar is accurate.
app.get("/api/download/:server", validateServer, async (req, res) => {
  const { worldDir } = getServerConfig(req.params.server);
  if (!fs.existsSync(worldDir))
    return res.status(404).send("World directory not found.");

  const job = createJob(req.query.id);
  job.stage = "preparing";
  job.label = "Preparing download…";

  try {
    const { bytes, files } = await dirSize(worldDir);
    job.total = bytes + files * 170; // ~170 bytes of zip headers per file
  } catch {
    job.total = 0; // progress bar falls back to "indeterminate"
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

// 3. Upload World (streamed to disk, streamed extraction, no size limit)
app.post(
  "/api/upload/:server",
  validateServer,
  upload.single("world"),
  async (req, res) => {
    const serverName = req.params.server;
    const { worldDir, backupDir, containerName } = getServerConfig(serverName);
    const job = createJob(req.query.id);

    if (!req.file) {
      failJob(job, "No file uploaded.");
      return res.status(400).send("No file uploaded.");
    }
    const zipPath = req.file.path;

    let hadBackup = false;

    try {
      job.stage = "stopping";
      job.label = "Stopping server…";
      // Stop the server (ignore error if it's already stopped)
      await docker("stop", containerName).catch(() => {});

      // Keep the old world as a backup until extraction succeeds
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
      job.current = 0;
      job.total = req.file.size;

      await pipeline(
        fs.createReadStream(zipPath),
        byteCounter((n) => {
          job.current += n;
        }),
        unzipper.Extract({ path: worldDir }),
      );

      // Success: remove temp upload and old backup
      fs.unlinkSync(zipPath);
      if (hadBackup) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    } catch (err) {
      console.error("Upload failed:", err);

      // Roll back to the old world
      try {
        if (fs.existsSync(worldDir)) {
          fs.rmSync(worldDir, { recursive: true, force: true });
        }
        if (hadBackup && fs.existsSync(backupDir)) {
          fs.renameSync(backupDir, worldDir);
        }
        await docker("start", containerName).catch(() => {});
      } catch (rollbackErr) {
        console.error("Rollback failed:", rollbackErr);
      }

      if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
      const msg =
        "Failed to process the uploaded world zip. Old world restored.";
      failJob(job, msg);
      return res.status(500).send(msg);
    }

    // The new world is in place and the backup is gone, so a failure to start
    // must NOT roll back (that would delete the freshly uploaded world).
    try {
      job.stage = "starting";
      job.label = "Starting server…";
      job.total = 0;
      await docker("start", containerName);
    } catch (err) {
      console.error("Start after upload failed:", err);
      const msg = `World uploaded, but the server failed to start: ${err.message}`;
      failJob(job, msg);
      return res.status(500).send(msg);
    }

    job.stage = "done";
    job.label = "Done";
    job.done = true;
    retireJob(job);
    res.send(`World uploaded and server ${serverName} restarted successfully!`);
  },
);

// 4. Start / Stop Container
app.post("/api/container/:server/:action", validateServer, async (req, res) => {
  const { server, action } = req.params;
  if (action !== "start" && action !== "stop") {
    return res.status(400).send("Invalid action.");
  }

  const { containerName } = getServerConfig(server);

  try {
    await docker(action, containerName);
    res.send(`Container ${containerName} successfully ${action}ped.`);
  } catch (err) {
    res.status(500).send(`Failed to ${action} container: ${err.message}`);
  }
});

// 5. Live console logs (Server-Sent Events, backed by `docker logs --follow`)
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g;

app.get("/api/logs/:server", validateServer, (req, res) => {
  const { containerName } = getServerConfig(req.params.server);
  const tail = Math.min(Math.max(parseInt(req.query.tail, 10) || 200, 0), 5000);

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // stop nginx from buffering the stream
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

  // keeps proxies from closing an idle connection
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

  // docker writes the container's stdout and stderr to our stdout and stderr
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

  // docker logs --follow exits when the container stops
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

// 6. Denizen scripts: list / read / create / save / delete
// Everything is confined to <server>/plugins/Denizen/scripts and to *.dsc files.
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

// Turns a user supplied relative path like "npcs/guard.dsc" into a safe absolute path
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
        return; // scripts folder doesn't exist yet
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
      const text = await fs.promises.readFile(target.full, "utf8");
      res.type("text/plain").send(text);
    } catch (err) {
      if (err.code === "ENOENT")
        return res.status(404).send("Script not found.");
      res.status(500).send(`Failed to read script: ${err.message}`);
    }
  },
);

// Create a new script (fails if it already exists)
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
      res.send("Script created.");
    } catch (err) {
      if (err.code === "EEXIST")
        return res.status(409).send("A script with that name already exists.");
      res.status(500).send(`Failed to create script: ${err.message}`);
    }
  },
);

// Save changes to an existing script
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
      // writes in place, so file ownership/permissions stay as they are
      await fs.promises.writeFile(target.full, content, "utf8");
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

      // tidy up now-empty sub folders (never removes the scripts folder itself)
      let dir = path.dirname(target.full);
      while (dir !== target.root && dir.startsWith(target.root + path.sep)) {
        try {
          await fs.promises.rmdir(dir);
        } catch {
          break; // not empty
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

const PORT = process.env.PORT || 3000;
const httpServer = app.listen(PORT, () => {
  console.log(`MC World Manager running on port ${PORT}`);
});

// Don't time out large uploads/downloads
httpServer.requestTimeout = 0;
httpServer.headersTimeout = 60000;
httpServer.timeout = 0;
