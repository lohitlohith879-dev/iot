import "dotenv/config";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Redis } from "@upstash/redis";
import cors from "cors";
import express from "express";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number.parseInt(process.env.PORT || "3050", 10);
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "*";
const DEFAULT_DEVICE_ID = (process.env.DEFAULT_DEVICE_ID || "HELIOPULSE_ESP32_01").trim();
const STALE_AFTER_MS = 15000;
const RELAY_ACK_TIMEOUT_MS = 5000;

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
  const base = `heliopulse:device:${safeId}`;
  return {
    telemetry: `${base}:telemetry`,
    voltage: `${base}:voltage`,
    relay: `${base}:relay`,
    status: `${base}:status`,
    lastSeen: `${base}:last_seen`,
    rssi: `${base}:rssi`,
    desiredRelay: `${base}:desired_relay`,
    history: `${base}:history`,
  };
}

function resolveDeviceId(rawId) {
  const trimmed = typeof rawId === "string" ? rawId.trim() : "";
  if (!trimmed) return DEFAULT_DEVICE_ID;
  if (!/^[a-zA-Z0-9_-]{2,48}$/.test(trimmed)) return null;
  return trimmed;
}

function normalizeRelay(raw) {
  if (typeof raw !== "string") return null;
  const val = raw.trim().toUpperCase();
  return val === "ON" || val === "OFF" ? val : null;
}

function requireDeviceKey(req, res) {
  const expected = (process.env.DEVICE_API_KEY || "").trim();
  if (!expected) {
    res.status(503).json({ error: "DEVICE_API_KEY is not configured on backend." });
    return false;
  }
  const provided = (req.headers["x-device-key"] || "").toString().trim();
  if (!provided || provided !== expected) {
    res.status(401).json({ error: "Unauthorized ESP32 device key." });
    return false;
  }
  return true;
}

function requireRelaySecret(req, res) {
  const expected = (process.env.RELAY_CONTROL_SECRET || "").trim();
  if (!expected) return true;
  const provided = (req.headers["x-relay-key"] || "").toString().trim();
  if (!provided || provided !== expected) {
    res.status(401).json({ error: "Unauthorized relay control request." });
    return false;
  }
  return true;
}

const app = express();
app.use(
  cors({
    origin: ALLOWED_ORIGIN === "*" ? true : ALLOWED_ORIGIN,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "X-Device-Key", "x-relay-key"],
  })
);
app.use(express.json({ limit: "32kb" }));

// Serve explicit frontend files for local dev (never expose .env or server.js)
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

// Health & Diagnostics (zero credentials returned)
app.get("/api/health", async (req, res) => {
  const deviceId = resolveDeviceId(req.query.deviceId) || DEFAULT_DEVICE_ID;
  let redisConnected = false;
  let redisError = null;

  try {
    const redis = getRedis();
    await redis.ping();
    redisConnected = true;
  } catch (err) {
    redisError = err.message;
  }

  res.json({
    backend: "online",
    redisConnected,
    redisRegion: "Mumbai, India (ap-south-1)",
    redisError,
    deviceId,
    timestamp: Date.now(),
  });
});

// ============================================================================
// ESP32 Device Endpoints
// ============================================================================
app.post("/api/device/telemetry", async (req, res) => {
  if (!requireDeviceKey(req, res)) return;

  const deviceId = resolveDeviceId(req.body?.deviceId);
  if (!deviceId) {
    return res.status(400).json({ error: "Invalid deviceId format." });
  }

  const voltage =
    req.body?.voltage !== null && req.body?.voltage !== undefined && req.body?.voltage !== ""
      ? Number(req.body.voltage)
      : NaN;
  const relay = normalizeRelay(req.body?.relay);

  if (!Number.isFinite(voltage) || voltage < 0 || voltage > 35) {
    return res.status(400).json({ error: "Invalid voltage reading (expected 0–35 V)." });
  }
  if (!relay) {
    return res.status(400).json({ error: "Invalid relay state (expected ON or OFF)." });
  }

  const nowMs = Date.now();
  const rssi =
    req.body?.rssi !== undefined && req.body?.rssi !== null && Number.isFinite(Number(req.body.rssi))
      ? Number(req.body.rssi)
      : null;
  const uptime =
    req.body?.uptime !== undefined &&
    req.body?.uptime !== null &&
    Number.isFinite(Number(req.body.uptime)) &&
    Number(req.body.uptime) >= 0
      ? Math.floor(Number(req.body.uptime))
      : null;

  const telemetry = {
    deviceId,
    voltage: Number(voltage.toFixed(2)),
    relay,
    wifi: typeof req.body?.wifi === "string" && req.body.wifi.trim() ? req.body.wifi.trim() : "Connected",
    ip: typeof req.body?.ip === "string" && req.body.ip.trim() ? req.body.ip.trim() : "N/A",
    rssi,
    uptime,
    updatedAt: nowMs,
  };

  try {
    const redis = getRedis();
    const k = keysFor(deviceId);
    const pipeline = redis.pipeline();

    pipeline.set(k.telemetry, telemetry, { ex: 120 });
    pipeline.set(k.voltage, telemetry.voltage, { ex: 120 });
    pipeline.set(k.relay, telemetry.relay, { ex: 120 });
    pipeline.set(k.status, "online", { ex: 120 });
    pipeline.set(k.lastSeen, new Date(nowMs).toISOString(), { ex: 3600 });
    if (rssi !== null) {
      pipeline.set(k.rssi, rssi, { ex: 120 });
    }
    pipeline.lpush(k.history, { ts: nowMs, voltage: telemetry.voltage, relay: telemetry.relay });
    pipeline.ltrim(k.history, 0, 59);
    pipeline.get(k.desiredRelay);

    const results = await pipeline.exec();
    const desired = normalizeRelay(results[results.length - 1]);

    return res.status(200).json({
      ok: true,
      deviceId,
      voltage: telemetry.voltage,
      relay: telemetry.relay,
      desiredRelay: desired || "NONE",
      updatedAt: nowMs,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/device/command", async (req, res) => {
  if (!requireDeviceKey(req, res)) return;

  const deviceId = resolveDeviceId(req.query.deviceId);
  if (!deviceId) {
    return res.status(400).json({ error: "Invalid deviceId format." });
  }

  try {
    const redis = getRedis();
    const k = keysFor(deviceId);
    const desired = normalizeRelay(await redis.get(k.desiredRelay));

    return res.status(200).json({
      ok: true,
      deviceId,
      state: desired || "NONE",
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// Dashboard Frontend Endpoints
// ============================================================================
app.get("/api/data", async (req, res) => {
  const deviceId = resolveDeviceId(req.query.deviceId);
  if (!deviceId) {
    return res.status(400).json({ error: "Invalid deviceId format." });
  }

  try {
    const redis = getRedis();
    const k = keysFor(deviceId);
    const [rawTelemetry, rawHistory] = await Promise.all([
      redis.get(k.telemetry),
      redis.lrange(k.history, 0, 59),
    ]);

    if (!rawTelemetry) {
      return res.status(503).json({
        online: false,
        deviceId,
        error: `No telemetry found in Redis for '${deviceId}'.`,
      });
    }

    const parsed = typeof rawTelemetry === "string" ? JSON.parse(rawTelemetry) : rawTelemetry;
    if (!parsed.updatedAt || Date.now() - parsed.updatedAt > STALE_AFTER_MS) {
      return res.status(503).json({
        online: false,
        deviceId,
        lastSeenAt: parsed.updatedAt || null,
        error: `ESP32 '${deviceId}' is offline (last update > 15s ago).`,
      });
    }

    const history = Array.isArray(rawHistory)
      ? rawHistory
          .map((item) => (typeof item === "string" ? JSON.parse(item) : item))
          .reverse()
      : [];

    return res.status(200).json({
      online: true,
      deviceId: parsed.deviceId,
      voltage: parsed.voltage,
      relay: parsed.relay,
      wifi: parsed.wifi,
      ip: parsed.ip,
      rssi: parsed.rssi,
      uptime: parsed.uptime,
      updatedAt: parsed.updatedAt,
      history,
    });
  } catch (err) {
    return res.status(500).json({ online: false, error: err.message });
  }
});

async function handleDashboardRelay(req, res) {
  if (!requireRelaySecret(req, res)) return;

  const rawState = req.method === "POST" ? req.body?.state : req.query.state;
  const rawDevice = req.method === "POST" ? req.body?.deviceId : req.query.deviceId;

  const state = normalizeRelay(rawState);
  const deviceId = resolveDeviceId(rawDevice);

  if (!deviceId) {
    return res.status(400).json({ error: "Invalid deviceId format." });
  }
  if (!state) {
    return res.status(400).json({ error: "Invalid relay state. Use 'ON' or 'OFF'." });
  }

  try {
    const redis = getRedis();
    const k = keysFor(deviceId);

    const existing = await redis.get(k.telemetry);
    const parsedExisting = typeof existing === "string" ? JSON.parse(existing) : existing;
    if (!parsedExisting || !parsedExisting.updatedAt || Date.now() - parsedExisting.updatedAt > STALE_AFTER_MS) {
      return res.status(503).json({ error: `ESP32 '${deviceId}' is currently offline.` });
    }

    await redis.set(k.desiredRelay, state, { ex: 60 });

    const deadline = Date.now() + RELAY_ACK_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const latestRaw = await redis.get(k.telemetry);
      if (latestRaw) {
        const latest = typeof latestRaw === "string" ? JSON.parse(latestRaw) : latestRaw;
        if (latest.relay === state && Date.now() - latest.updatedAt < 10000) {
          return res.status(200).json({
            confirmed: true,
            deviceId: latest.deviceId,
            voltage: latest.voltage,
            relay: latest.relay,
            updatedAt: latest.updatedAt,
          });
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }

    return res.status(504).json({
      error: "Relay command queued in Redis, waiting for ESP32 confirmation.",
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

app.post("/api/relay", handleDashboardRelay);
app.get("/api/relay", handleDashboardRelay);

app.listen(PORT, () => {
  console.log(`[HelioPulse Backend] Running on port ${PORT} (Device: ${DEFAULT_DEVICE_ID})`);
});
