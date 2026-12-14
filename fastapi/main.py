import asyncio
import hmac
import json
import os
import time
from typing import Optional, Set

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException, Query, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field
from upstash_redis.asyncio import Redis

load_dotenv()

MIN_SAFE_VOLTAGE = float(os.getenv("MIN_SAFE_VOLTAGE", "12.0"))
MAX_SAFE_VOLTAGE = float(os.getenv("MAX_SAFE_VOLTAGE", "50.0"))
REDIS_PREFIX = os.getenv("REDIS_PREFIX", "dual-line").strip() or "dual-line"
TELEMETRY_TTL_SEC = 86400

app = FastAPI(
    title="Five-Line Voltage & Motor Protection FastAPI Service",
    version="2.0.0",
)

# Reusable async Upstash Redis client (connection-pooled via httpx)
_redis_client: Optional[Redis] = None


def get_redis() -> Redis:
    global _redis_client
    if _redis_client is None:
        url = os.getenv("UPSTASH_REDIS_REST_URL", "").strip()
        token = os.getenv("UPSTASH_REDIS_REST_TOKEN", "").strip()
        if not url or not token:
            raise HTTPException(
                status_code=503,
                detail="Upstash Redis environment variables are not configured.",
            )
        _redis_client = Redis(url=url, token=token)
    return _redis_client


def verify_internal_key(x_fastapi_key: Optional[str] = Header(default=None)) -> None:
    expected = os.getenv("FASTAPI_API_KEY", "").strip()
    if not expected:
        raise HTTPException(status_code=503, detail="FASTAPI_API_KEY is not configured.")
    if not x_fastapi_key or not hmac.compare_digest(x_fastapi_key, expected):
        raise HTTPException(status_code=401, detail="Invalid FastAPI API key.")


class VoltagesObj(BaseModel):
    line1: float = Field(..., ge=0.0, le=MAX_SAFE_VOLTAGE)
    line2: float = Field(..., ge=0.0, le=MAX_SAFE_VOLTAGE)
    line3: float = Field(..., ge=0.0, le=MAX_SAFE_VOLTAGE)
    line4: float = Field(..., ge=0.0, le=MAX_SAFE_VOLTAGE)
    line5: float = Field(..., ge=0.0, le=MAX_SAFE_VOLTAGE)


class MotorsObj(BaseModel):
    motor1: bool
    motor2: bool


class RelaysObj(BaseModel):
    relay1: bool
    relay2: bool
    relay3: bool
    relay4: bool


class NestedTelemetryPayload(BaseModel):
    device_id: str = Field(..., min_length=3, max_length=64)
    timestamp: Optional[int] = 0
    voltages: VoltagesObj
    motors: MotorsObj
    relays: RelaysObj
    wifiConnected: bool = True
    uptime: Optional[int] = None


class ConnectionManager:
    def __init__(self) -> None:
        self.active: Set[WebSocket] = set()

    async def connect(self, ws: WebSocket) -> None:
        await ws.accept()
        self.active.add(ws)

    def disconnect(self, ws: WebSocket) -> None:
        self.active.discard(ws)

    async def broadcast(self, message: dict) -> None:
        if not self.active:
            return
        payload = json.dumps(message)
        stale = []
        for ws in list(self.active):
            try:
                await ws.send_text(payload)
            except Exception:
                stale.append(ws)
        for ws in stale:
            self.active.discard(ws)


ws_manager = ConnectionManager()


def normalize_telemetry(body: dict) -> dict:
    # Support both nested {device_id, voltages, motors, relays} and flat {deviceId, voltage1..5, ...}
    if "voltages" in body and isinstance(body["voltages"], dict):
        v = body["voltages"]
        m = body.get("motors") or {}
        r = body.get("relays") or {}
        device_id = str(body.get("device_id") or body.get("deviceId") or "esp32-dual-line-01")
        v_list = [round(float(v.get(f"line{i}", 0.0)), 2) for i in range(1, 6)]
        safes = [MIN_SAFE_VOLTAGE <= val <= MAX_SAFE_VOLTAGE for val in v_list]
        return {
            "deviceId": device_id,
            "voltage1": v_list[0],
            "voltage2": v_list[1],
            "voltage3": v_list[2],
            "voltage4": v_list[3],
            "voltage5": v_list[4],
            "safe1": safes[0],
            "safe2": safes[1],
            "safe3": safes[2],
            "safe4": safes[3],
            "safe5": safes[4],
            "r1": bool(r.get("relay1", False)),
            "r2": bool(r.get("relay2", False)),
            "r3": bool(r.get("relay3", False)),
            "r4": bool(r.get("relay4", False)),
            "motor1": bool(m.get("motor1", False)),
            "motor2": bool(m.get("motor2", False)),
            "wifiConnected": bool(body.get("wifiConnected", True)),
            "uptime": body.get("uptime"),
        }

    device_id = str(body.get("deviceId") or body.get("device_id") or "esp32-dual-line-01")
    v_list = [round(float(body.get(f"voltage{i}", 0.0)), 2) for i in range(1, 6)]
    safes = [bool(body.get(f"safe{i}", MIN_SAFE_VOLTAGE <= v_list[i - 1] <= MAX_SAFE_VOLTAGE)) for i in range(1, 6)]
    return {
        "deviceId": device_id,
        "voltage1": v_list[0],
        "voltage2": v_list[1],
        "voltage3": v_list[2],
        "voltage4": v_list[3],
        "voltage5": v_list[4],
        "safe1": safes[0],
        "safe2": safes[1],
        "safe3": safes[2],
        "safe4": safes[3],
        "safe5": safes[4],
        "r1": bool(body.get("r1", False)),
        "r2": bool(body.get("r2", False)),
        "r3": bool(body.get("r3", False)),
        "r4": bool(body.get("r4", False)),
        "motor1": bool(body.get("motor1", False)),
        "motor2": bool(body.get("motor2", False)),
        "wifiConnected": bool(body.get("wifiConnected", True)),
        "uptime": body.get("uptime"),
    }


@app.get("/health")
async def health():
    return {"service": "fastapi", "status": "online", "timestamp": int(time.time() * 1000)}


@app.post("/api/v1/telemetry", dependencies=[Depends(verify_internal_key)])
async def ingest_telemetry(body: dict):
    t_start = time.perf_counter()
    redis = get_redis()
    now_ms = int(time.time() * 1000)
    data = normalize_telemetry(body)
    data["updatedAt"] = now_ms
    device_id = data["deviceId"]

    t_key = f"{REDIS_PREFIX}:device:{device_id}:telemetry"
    h_key = f"{REDIS_PREFIX}:device:{device_id}:history"
    history_entry = {
        "ts": now_ms,
        "voltage1": data["voltage1"],
        "voltage2": data["voltage2"],
        "voltage3": data["voltage3"],
        "voltage4": data["voltage4"],
        "voltage5": data["voltage5"],
    }

    r_start = time.perf_counter()
    pipe = redis.pipeline()
    pipe.set(t_key, json.dumps(data), ex=TELEMETRY_TTL_SEC)
    pipe.lpush(h_key, json.dumps(history_entry))
    pipe.ltrim(h_key, 0, 1799)
    pipe.expire(h_key, TELEMETRY_TTL_SEC)
    await pipe.exec()
    redis_ms = round((time.perf_counter() - r_start) * 1000, 2)
    proc_ms = round((time.perf_counter() - t_start) * 1000, 2)

    await ws_manager.broadcast({
        "type": "telemetry",
        "deviceId": device_id,
        "telemetry": data,
        "metrics": {"processingMs": proc_ms, "redisMs": redis_ms},
    })

    return {
        "ok": True,
        "deviceId": device_id,
        "updatedAt": now_ms,
        "processingMs": proc_ms,
        "redisMs": redis_ms,
    }


@app.get("/api/v1/sensor-status", dependencies=[Depends(verify_internal_key)])
async def sensor_status(deviceId: str = Query(..., min_length=3, max_length=64)):
    t_start = time.perf_counter()
    redis = get_redis()
    t_key = f"{REDIS_PREFIX}:device:{deviceId}:telemetry"
    r_start = time.perf_counter()
    raw = await redis.get(t_key)
    redis_ms = round((time.perf_counter() - r_start) * 1000, 2)
    proc_ms = round((time.perf_counter() - t_start) * 1000, 2)

    if not raw:
        return {
            "deviceId": deviceId,
            "online": False,
            "telemetry": None,
            "telemetryAgeMs": None,
            "processingMs": proc_ms,
            "redisMs": redis_ms,
        }

    telemetry = json.loads(raw) if isinstance(raw, str) else raw
    age_ms = int(time.time() * 1000) - int(telemetry.get("updatedAt", 0))
    return {
        "deviceId": deviceId,
        "online": age_ms <= 15000,
        "telemetry": telemetry,
        "telemetryAgeMs": age_ms,
        "processingMs": proc_ms,
        "redisMs": redis_ms,
    }


@app.websocket("/ws/telemetry")
async def websocket_telemetry(ws: WebSocket):
    await ws_manager.connect(ws)
    try:
        while True:
            await asyncio.wait_for(ws.receive_text(), timeout=60.0)
    except (WebSocketDisconnect, asyncio.TimeoutError, Exception):
        ws_manager.disconnect(ws)
