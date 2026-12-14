import "dotenv/config";
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Redis } from "@upstash/redis";
import cors from "cors";
import express from "express";
import { Server as SocketIOServer } from "socket.io";
import { WebSocketServer } from "ws";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number.parseInt(process.env.PORT || "3050", 10);
const HOST = "0.0.0.0";
const DEFAULT_DEVICE_ID = "esp32-dual-line-01";
const REDIS_PREFIX = (process.env.REDIS_PREFIX || "dual-line").trim().replace(/:+$/, "");
const TELEMETRY_TTL_SEC = 86400; // 24 hours
const STALE_AFTER_MS = 15000;    // 15 seconds offline threshold
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

// ============================================================================
// Redis Client (Server-side only)
// ============================================================================
let cachedRedis = null;
function getRedis() {
  const url = (process.env.UPSTASH_REDIS_REST_URL || "").trim();
  const token = (process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  if (!url || !token) {
    throw new Error("Upstash Redis environment variables are not configured.");
  }
  if (!cachedRedis) {
    cachedRedis = new Redis({ url, token });
  }
  return cachedRedis;
}

function keysFor(deviceId) {
  const safeId = deviceId.replace(/[^a-zA-Z0-9_-]/g, "");
  return {
    telemetry: `${REDIS_PREFIX}:device:${safeId}:telemetry`,
    history: `${REDIS_PREFIX}:device:${safeId}:history`,
    commands: `${REDIS_PREFIX}:device:${safeId}:commands`,
  };
}

function resolveDeviceId(rawId) {
  const trimmed = typeof rawId === "string" ? rawId.trim() : "";
  if (!trimmed) return DEFAULT_DEVICE_ID;
  if (!/^[a-zA-Z0-9_-]{2,48}$/.test(trimmed)) return null;
  return trimmed;
}

// ============================================================================
// Security: HMAC Token Auth & In-Memory Rate Limiter
// ============================================================================
function getTokenSecret() {
  return (process.env.TOKEN_SECRET || "").trim();
}

function signAuthToken(subject) {
  const secret = getTokenSecret();
  if (!secret) throw new Error("TOKEN_SECRET is not configured.");
  const payload = {
    sub: subject,
    iat: Date.now(),
    exp: Date.now() + TOKEN_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

function verifyAuthToken(token) {
  const secret = getTokenSecret();
  if (!secret || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expectedSig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!payload || typeof payload.exp !== "number" || Date.now() > payload.exp) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function safeCompareSecret(a, b) {
  const hashA = crypto.createHash("sha256").update(String(a)).digest();
  const hashB = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function createRateLimiter({ windowMs, maxRequests, message }) {
  const hits = new Map();
  return (req, res, next) => {
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    const now = Date.now();
    const record = hits.get(ip);
    if (!record || now > record.resetAt) {
      hits.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }
    record.count += 1;
    if (record.count > maxRequests) {
      return res.status(429).json({ error: message });
    }
    return next();
  };
}

const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  maxRequests: 15,
  message: "Too many login attempts. Please try again later.",
});

const commandRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  maxRequests: 30,
  message: "Too many motor commands. Please slow down.",
});

function requireDashboardAuth(req, res, next) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const payload = verifyAuthToken(token);
  if (!payload) {
    return res.status(401).json({ error: "Authentication required." });
  }
  req.user = payload;
  return next();
}

function requireDeviceKey(req, res, next) {
  const expected = (process.env.DEVICE_API_KEY || "").trim();
  if (!expected) {
    return res.status(503).json({ error: "DEVICE_API_KEY is not configured on server." });
  }
  const provided = (req.headers["x-device-key"] || "").toString().trim();
  if (!provided || !safeCompareSecret(provided, expected)) {
    return res.status(401).json({ error: "Invalid or missing X-Device-Key." });
  }
  return next();
}

// ============================================================================
// Express App
// ============================================================================
const app = express();
app.set("trust proxy", 1);
app.use(cors());
app.use(express.json({ limit: "32kb" }));

// Explicit static frontend routes (never expose .env or server.js)
app.get(["/", "/index.html"], (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "index.html"));
});
app.get("/styles.css", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "styles.css"));
});
app.get("/app.js", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "app.js"));
});

// ============================================================================
// Public Health & Auth Routes
// ============================================================================
app.get("/health", (_req, res) => {
  res.json({ status: "online", timestamp: Date.now() });
});

app.get("/api/diagnostic", async (req, res) => {
  const deviceId = resolveDeviceId(req.query.deviceId) || DEFAULT_DEVICE_ID;
  let redisConnected = false;
  let lastSeenAt = null;
  let online = false;
  try {
    const redis = getRedis();
    const raw = await redis.get(keysFor(deviceId).telemetry);
    redisConnected = true;
    const t = raw ? (typeof raw === "string" ? JSON.parse(raw) : raw) : null;
    lastSeenAt = t?.updatedAt || null;
    online = lastSeenAt !== null && Date.now() - lastSeenAt <= STALE_AFTER_MS;
  } catch {
    redisConnected = false;
  }
  return res.json({
    backend: "online",
    redisConnected,
    deviceId,
    deviceRegistered: true,
    lastSeenAt,
    online,
    timestamp: Date.now(),
  });
});

app.get("/api/health", async (_req, res) => {
  let redisConnected = false;
  let redisError = null;
  try {
    await getRedis().ping();
    redisConnected = true;
  } catch (err) {
    redisError = err.message;
  }

  res.json({
    backend: "online",
    redisConnected,
    redisError,
    redisPrefix: REDIS_PREFIX,
    timestamp: Date.now(),
  });
});

app.post("/api/auth/login", loginRateLimiter, (req, res) => {
  const expectedPassword = (process.env.DASHBOARD_PASSWORD || "").trim();
  if (!expectedPassword || !getTokenSecret()) {
    return res.status(503).json({
      error: "DASHBOARD_PASSWORD or TOKEN_SECRET is not configured on server.",
    });
  }

  const password = typeof req.body?.password === "string" ? req.body.password : "";
  if (!password || !safeCompareSecret(password, expectedPassword)) {
    return res.status(401).json({ error: "Invalid dashboard password." });
  }

  const token = signAuthToken("operator");
  return res.json({ ok: true, token });
});

app.get("/api/auth/verify", requireDashboardAuth, (_req, res) => {
  res.json({ ok: true });
});

// ============================================================================
// ESP32 Device Endpoints (Authenticated via X-Device-Key)
// ============================================================================
app.post("/api/device/telemetry", requireDeviceKey, async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== "object") {
    return res.status(400).json({ error: "Invalid JSON payload." });
  }

  const deviceId = resolveDeviceId(body.deviceId);
  if (!deviceId) {
    return res.status(400).json({ error: "Invalid deviceId." });
  }

  const voltages = {};
  for (let i = 1; i <= 7; i += 1) {
    const key = `voltage${i}`;
    const rawVal =
      body[key] !== undefined && body[key] !== null
        ? body[key]
        : i === 6
          ? body.voltageR1
          : i === 7
            ? body.voltageR2
            : undefined;
    if (rawVal === null || rawVal === undefined) {
      voltages[key] = null;
      continue;
    }
    const val = Number(rawVal);
    if (!Number.isFinite(val) || val < 0 || val > 50) {
      return res.status(400).json({ error: `Invalid ${key} reading.` });
    }
    voltages[key] = Number(val.toFixed(2));
  }

  const voltageR1 = body.voltageR1 !== undefined ? Number(Number(body.voltageR1).toFixed(2)) : voltages.voltage6;
  const voltageR2 = body.voltageR2 !== undefined ? Number(Number(body.voltageR2).toFixed(2)) : voltages.voltage7;

  const requiredBoolFields = ["r1", "r2", "r3", "r4", "wifiConnected"];
  for (const field of requiredBoolFields) {
    if (typeof body[field] !== "boolean") {
      return res.status(400).json({ error: `Field '${field}' must be a boolean.` });
    }
  }

  const nowMs = Date.now();
  const telemetry = {
    deviceId,
    ...voltages,
    voltageR1,
    voltageR2,
    safe1: typeof body.safe1 === "boolean" ? body.safe1 : null,
    safe2: typeof body.safe2 === "boolean" ? body.safe2 : null,
    safe3: typeof body.safe3 === "boolean" ? body.safe3 : null,
    safe4: typeof body.safe4 === "boolean" ? body.safe4 : null,
    safe5: typeof body.safe5 === "boolean" ? body.safe5 : null,
    safe6: typeof body.safe6 === "boolean" ? body.safe6 : (typeof body.safeR1 === "boolean" ? body.safeR1 : null),
    safe7: typeof body.safe7 === "boolean" ? body.safe7 : (typeof body.safeR2 === "boolean" ? body.safeR2 : null),
    safeR1: typeof body.safeR1 === "boolean" ? body.safeR1 : (typeof body.safe6 === "boolean" ? body.safe6 : null),
    safeR2: typeof body.safeR2 === "boolean" ? body.safeR2 : (typeof body.safe7 === "boolean" ? body.safe7 : null),
    r1: body.r1,
    r2: body.r2,
    r3: body.r3,
    r4: body.r4,
    relay2Auto: Boolean(body.relay2Auto ?? false),
    relay4Auto: Boolean(body.relay4Auto ?? false),
    manualRelay1Request: Boolean(body.manualRelay1Request ?? false),
    manualRelay3Request: Boolean(body.manualRelay3Request ?? false),
    ads1115Connected: Boolean(body.ads1115Connected ?? false),
    wifiConnected: body.wifiConnected,
    ackSeq: Number.isFinite(Number(body.ackSeq)) ? Number(body.ackSeq) : null,
    hardware: {
      line1Pin: Number(body.line1Pin ?? 34),
      line2Pin: Number(body.line2Pin ?? 32),
      line3Pin: Number(body.line3Pin ?? 33),
      line4Pin: Number(body.line4Pin ?? 36),
      line5Pin: Number(body.line5Pin ?? 39),
      r1Source: String(body.r1Source || "ADS1115_A0"),
      r2Pin: Number(body.r2Pin ?? 35),
    },
    uptime: Number.isFinite(Number(body.uptime)) ? Math.floor(Number(body.uptime)) : null,
    updatedAt: nowMs,
  };

  const tStart = performance.now();
  try {
    const fastApiUrl = (process.env.FASTAPI_URL || "").trim().replace(/\/+$/, "");
    const fastApiKey = (process.env.FASTAPI_API_KEY || "").trim();
    if (fastApiUrl && fastApiKey) {
      try {
        const faRes = await fetch(`${fastApiUrl}/api/v1/telemetry`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-FastAPI-Key": fastApiKey,
          },
          body: JSON.stringify(telemetry),
          signal: AbortSignal.timeout(1200),
        });
        if (faRes.ok) {
          const faData = await faRes.json();
          broadcastTelemetry({
            type: "telemetry",
            deviceId,
            telemetry,
            metrics: { processingMs: faData.processingMs ?? null, redisMs: faData.redisMs ?? null },
          });
          return res.status(200).json({ ok: true, deviceId, updatedAt: faData.updatedAt || nowMs, via: "fastapi" });
        }
      } catch {
        // Fall through to direct Redis
      }
    }

    const rStart = performance.now();
    const redis = getRedis();
    const k = keysFor(deviceId);
    const pipeline = redis.pipeline();
    pipeline.set(k.telemetry, telemetry, { ex: TELEMETRY_TTL_SEC });
    pipeline.lpush(k.history, {
      ts: nowMs,
      voltage1: telemetry.voltage1,
      voltage2: telemetry.voltage2,
      voltage3: telemetry.voltage3,
      voltage4: telemetry.voltage4,
      voltage5: telemetry.voltage5,
      voltage6: telemetry.voltage6,
      voltage7: telemetry.voltage7,
    });
    pipeline.ltrim(k.history, 0, 1799);
    pipeline.expire(k.history, TELEMETRY_TTL_SEC);
    await pipeline.exec();
    const redisMs = Number((performance.now() - rStart).toFixed(2));
    const processingMs = Number((performance.now() - tStart).toFixed(2));

    broadcastTelemetry({
      type: "telemetry",
      deviceId,
      telemetry,
      metrics: { processingMs, redisMs },
    });

    return res.status(200).json({ ok: true, deviceId, updatedAt: nowMs, processingMs, redisMs });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/device/command", requireDeviceKey, async (req, res) => {
  const deviceId = resolveDeviceId(req.query.deviceId);
  if (!deviceId) {
    return res.status(400).json({ error: "Invalid deviceId." });
  }

  try {
    const redis = getRedis();
    const k = keysFor(deviceId);
    const raw = await redis.get(k.commands);
    const parsed = raw && typeof raw === "string" ? JSON.parse(raw) : raw;

    return res.status(200).json({
      relay1: Boolean(parsed?.relay1),
      relay3: Boolean(parsed?.relay3),
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// Dashboard Protected Endpoints (Authenticated via Bearer Token)
// ============================================================================
app.get("/api/analysis", requireDashboardAuth, async (req, res) => {
  const deviceId = resolveDeviceId(req.query.deviceId);
  if (!deviceId) {
    return res.status(400).json({ error: "Invalid deviceId." });
  }
  const fastApiUrl = (process.env.FASTAPI_URL || "").trim().replace(/\/+$/, "");
  const fastApiKey = (process.env.FASTAPI_API_KEY || "").trim();
  if (!fastApiUrl || !fastApiKey) {
    return res.status(503).json({ error: "FastAPI service is not configured." });
  }
  try {
    const faRes = await fetch(`${fastApiUrl}/api/v1/analysis?deviceId=${encodeURIComponent(deviceId)}`, {
      headers: { "X-FastAPI-Key": fastApiKey },
      signal: AbortSignal.timeout(4000),
    });
    const faData = await faRes.json();
    return res.status(faRes.status).json(faData);
  } catch (err) {
    return res.status(502).json({ error: `FastAPI analysis error: ${err.message}` });
  }
});

app.get("/api/sensor-status", requireDashboardAuth, async (req, res) => {
  const tStart = performance.now();
  const deviceId = resolveDeviceId(req.query.deviceId);
  if (!deviceId) {
    return res.status(400).json({ error: "Invalid deviceId." });
  }
  try {
    const rStart = performance.now();
    const redis = getRedis();
    const k = keysFor(deviceId);
    const [rawTelemetry, rawCommands] = await redis.mget(k.telemetry, k.commands);
    const redisMs = Number((performance.now() - rStart).toFixed(2));
    const telemetry = rawTelemetry ? (typeof rawTelemetry === "string" ? JSON.parse(rawTelemetry) : rawTelemetry) : null;
    const commands = rawCommands ? (typeof rawCommands === "string" ? JSON.parse(rawCommands) : rawCommands) : { motor1: false, motor2: false };
    const ageMs = telemetry?.updatedAt ? Date.now() - telemetry.updatedAt : null;
    const online = ageMs !== null && ageMs <= STALE_AFTER_MS;
    const processingMs = Number((performance.now() - tStart).toFixed(2));
    return res.status(200).json({
      deviceId,
      online,
      telemetryAgeMs: ageMs,
      telemetry: online ? telemetry : null,
      lastSeenAt: telemetry?.updatedAt || null,
      commands: { relay1: Boolean(commands.relay1), relay3: Boolean(commands.relay3), requestedAt: commands.requestedAt || null },
      processingMs,
      redisMs,
      serverTime: Date.now(),
    });
  } catch (err) {
    return res.status(500).json({ deviceId, online: false, error: err.message });
  }
});

app.get("/api/telemetry", requireDashboardAuth, async (req, res) => {
  const deviceId = resolveDeviceId(req.query.deviceId);
  if (!deviceId) {
    return res.status(400).json({ error: "Invalid deviceId." });
  }

  const rangeParam = String(req.query.range || "1m").toLowerCase();
  const rangeMap = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000 };
  const rangeMs = rangeMap[rangeParam] || 60_000;
  const maxPoints = Math.min(1800, Math.ceil(rangeMs / 2000) + 10);

  try {
    const redis = getRedis();
    const k = keysFor(deviceId);
    const [rawTelemetry, rawCommands, rawHistory] = await Promise.all([
      redis.get(k.telemetry),
      redis.get(k.commands),
      redis.lrange(k.history, 0, maxPoints - 1),
    ]);

    const telemetry = rawTelemetry
      ? typeof rawTelemetry === "string"
        ? JSON.parse(rawTelemetry)
        : rawTelemetry
      : null;

    const commands = rawCommands
      ? typeof rawCommands === "string"
        ? JSON.parse(rawCommands)
        : rawCommands
      : { motor1: false, motor2: false, requestedAt: null };

    const cutoff = Date.now() - rangeMs;
    const history = Array.isArray(rawHistory)
      ? rawHistory
          .map((item) => (typeof item === "string" ? JSON.parse(item) : item))
          .filter((item) => item && typeof item.ts === "number" && item.ts >= cutoff)
          .reverse()
      : [];

    const ageMs = telemetry?.updatedAt ? Date.now() - telemetry.updatedAt : null;
    const online = ageMs !== null && ageMs <= STALE_AFTER_MS;

    return res.status(200).json({
      deviceId,
      online,
      telemetryAgeMs: ageMs,
      telemetry: online ? telemetry : null,
      lastSeenAt: telemetry?.updatedAt || null,
      commands: {
        relay1: Boolean(commands.relay1),
        relay3: Boolean(commands.relay3),
        requestedAt: commands.requestedAt || null,
      },
      history,
      redisConnected: true,
      serverTime: Date.now(),
    });
  } catch (err) {
    return res.status(500).json({
      deviceId,
      online: false,
      redisConnected: false,
      error: err.message,
    });
  }
});

app.post("/api/command", requireDashboardAuth, commandRateLimiter, async (req, res) => {
  const deviceId = resolveDeviceId(req.body?.deviceId);
  const relay = Number(req.body?.relay);
  const state = req.body?.state;

  if (!deviceId) {
    return res.status(400).json({ error: "Invalid deviceId." });
  }
  if (relay === 2 || relay === 4) {
    return res.status(403).json({ error: "Relay 2 and Relay 4 are controlled automatically by ESP32 voltage protection." });
  }
  if (relay !== 1 && relay !== 3) {
    return res.status(400).json({ error: "Relay must be 1 or 3." });
  }
  if (typeof state !== "boolean") {
    return res.status(400).json({ error: "State must be a boolean." });
  }

  try {
    const redis = getRedis();
    const k = keysFor(deviceId);
    const rawCmd = await redis.get(k.commands);
    const current = rawCmd
      ? typeof rawCmd === "string"
        ? JSON.parse(rawCmd)
        : rawCmd
      : { relay1: false, relay3: false };

    const updated = {
      relay1: relay === 1 ? state : Boolean(current.relay1),
      relay3: relay === 3 ? state : Boolean(current.relay3),
      cmdSeq: Number(current.cmdSeq || 0) + 1,
      requestedAt: Date.now(),
    };

    await redis.set(k.commands, updated, { ex: TELEMETRY_TTL_SEC });
    return res.status(200).json({ ok: true, deviceId, commands: updated });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Dynamic Key-Value Management (Express Gateway -> Redis)
app.get("/api/kv/:deviceId", requireDashboardAuth, async (req, res) => {
  const deviceId = resolveDeviceId(req.params.deviceId);
  if (!deviceId) return res.status(400).json({ error: "Invalid deviceId." });
  try {
    const raw = (await getRedis().hgetall(`${REDIS_PREFIX}:device:${deviceId}:kv`)) || {};
    const items = Object.entries(raw).map(([key, val]) => {
      const parsed = typeof val === "string" ? JSON.parse(val) : val;
      return parsed && typeof parsed === "object" && "value" in parsed
        ? parsed
        : { key, value: parsed, type: Array.isArray(parsed) ? "array" : typeof parsed, updatedAt: null };
    });
    return res.json({ deviceId, items });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/kv/:deviceId", requireDashboardAuth, async (req, res) => {
  const deviceId = resolveDeviceId(req.params.deviceId);
  const key = String(req.body?.key || "").trim();
  if (!deviceId || !key || key.length > 64) return res.status(400).json({ error: "Invalid deviceId or key." });
  const value = req.body?.value;
  const entry = {
    key,
    value,
    type: Array.isArray(value) ? "array" : value === null ? "null" : typeof value,
    updatedAt: Date.now(),
  };
  try {
    await getRedis().hset(`${REDIS_PREFIX}:device:${deviceId}:kv`, { [key]: JSON.stringify(entry) });
    io.emit("iot:update", { type: "kv_update", deviceId, entry });
    return res.json({ ok: true, deviceId, entry });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.delete("/api/kv/:deviceId/:key", requireDashboardAuth, async (req, res) => {
  const deviceId = resolveDeviceId(req.params.deviceId);
  const key = String(req.params.key || "").trim();
  if (!deviceId || !key) return res.status(400).json({ error: "Invalid deviceId or key." });
  try {
    const deleted = await getRedis().hdel(`${REDIS_PREFIX}:device:${deviceId}:kv`, key);
    io.emit("iot:update", { type: "kv_delete", deviceId, key });
    return res.json({ ok: true, deleted: Boolean(deleted) });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

const server = http.createServer(app);
const io = new SocketIOServer(server, { cors: { origin: "*" } });
io.use((socket, next) => {
  const token = socket.handshake.auth?.token || "";
  if (!token || !verifyAuthToken(token)) {
    return next(new Error("Unauthorized"));
  }
  return next();
});

const wss = new WebSocketServer({ server, path: "/ws/telemetry" });

function broadcastTelemetry(payload) {
  const msg = JSON.stringify(payload);
  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(msg);
    }
  }
  io.emit("telemetry", payload);
  io.emit("iot:update", payload);
}

server.listen(PORT, HOST, () => {
  console.log(`[Five Line Monitoring] Server listening on http://${HOST}:${PORT}`);
});
