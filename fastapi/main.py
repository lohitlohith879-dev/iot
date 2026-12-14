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


# ============================================================================
# Dynamic Key-Value, Telemetry, Command Queue & Ack Endpoints
# ============================================================================
class KvSetPayload(BaseModel):
    key: str = Field(..., min_length=1, max_length=64)
    value: object


class CommandQueuePayload(BaseModel):
    relay: int = Field(..., ge=1, le=4)
    state: bool
    ttl_sec: int = Field(default=30, ge=5, le=300)


class CommandAckPayload(BaseModel):
    command_id: str = Field(..., min_length=1, max_length=64)
    status: str = Field(..., pattern="^(executed|rejected|failed)$")
    reason: Optional[str] = None


@app.post("/api/v1/kv/{device_id}", dependencies=[Depends(verify_internal_key)])
async def set_kv(device_id: str, payload: KvSetPayload):
    redis = get_redis()
    kv_key = f"{REDIS_PREFIX}:device:{device_id}:kv"
    entry = {
        "key": payload.key,
        "value": payload.value,
        "type": "array" if isinstance(payload.value, list) else type(payload.value).__name__,
        "updatedAt": int(time.time() * 1000),
    }
    await redis.hset(kv_key, payload.key, json.dumps(entry))
    return {"ok": True, "deviceId": device_id, "entry": entry}


@app.get("/api/v1/kv/{device_id}", dependencies=[Depends(verify_internal_key)])
async def list_kv(device_id: str):
    redis = get_redis()
    kv_key = f"{REDIS_PREFIX}:device:{device_id}:kv"
    raw = await redis.hgetall(kv_key) or {}
    items = []
    for k, v in raw.items():
        parsed = json.loads(v) if isinstance(v, str) else v
        items.append(parsed if isinstance(parsed, dict) else {"key": k, "value": parsed, "type": type(parsed).__name__})
    return {"deviceId": device_id, "items": items}


@app.get("/api/v1/kv/{device_id}/{key}", dependencies=[Depends(verify_internal_key)])
async def get_kv_item(device_id: str, key: str):
    redis = get_redis()
    kv_key = f"{REDIS_PREFIX}:device:{device_id}:kv"
    raw = await redis.hget(kv_key, key)
    if raw is None:
        raise HTTPException(status_code=404, detail="Key not found.")
    return json.loads(raw) if isinstance(raw, str) else raw


@app.delete("/api/v1/kv/{device_id}/{key}", dependencies=[Depends(verify_internal_key)])
async def delete_kv_item(device_id: str, key: str):
    redis = get_redis()
    kv_key = f"{REDIS_PREFIX}:device:{device_id}:kv"
    deleted = await redis.hdel(kv_key, key)
    return {"ok": True, "deleted": bool(deleted)}


@app.post("/api/v1/telemetry/{device_id}", dependencies=[Depends(verify_internal_key)])
async def ingest_telemetry_for_device(device_id: str, body: dict):
    body["deviceId"] = device_id
    return await ingest_telemetry(body)


@app.post("/api/v1/commands/{device_id}", dependencies=[Depends(verify_internal_key)])
async def queue_command(device_id: str, payload: CommandQueuePayload):
    redis = get_redis()
    now_ms = int(time.time() * 1000)
    cmd_id = f"cmd_{now_ms}_{payload.relay}"
    cmd = {
        "command_id": cmd_id,
        "deviceId": device_id,
        "relay": payload.relay,
        "state": payload.state,
        "status": "queued",
        "createdAt": now_ms,
        "expiresAt": now_ms + payload.ttl_sec * 1000,
    }
    q_key = f"{REDIS_PREFIX}:device:{device_id}:cmd_queue"
    await redis.lpush(q_key, json.dumps(cmd))
    await redis.expire(q_key, payload.ttl_sec)
    return {"ok": True, "command": cmd}


@app.get("/api/v1/commands/{device_id}/next", dependencies=[Depends(verify_internal_key)])
async def next_command(device_id: str):
    redis = get_redis()
    q_key = f"{REDIS_PREFIX}:device:{device_id}:cmd_queue"
    raw = await redis.rpop(q_key)
    if not raw:
        return {"command": None}
    cmd = json.loads(raw) if isinstance(raw, str) else raw
    if int(time.time() * 1000) > int(cmd.get("expiresAt", 0)):
        return {"command": None, "expired": True}
    return {"command": cmd}


@app.post("/api/v1/commands/{device_id}/ack", dependencies=[Depends(verify_internal_key)])
async def ack_command(device_id: str, payload: CommandAckPayload):
    redis = get_redis()
    ack_key = f"{REDIS_PREFIX}:device:{device_id}:ack:{payload.command_id}"
    ack_obj = {
        "command_id": payload.command_id,
        "deviceId": device_id,
        "status": payload.status,
        "reason": payload.reason,
        "ackedAt": int(time.time() * 1000),
    }
    await redis.set(ack_key, json.dumps(ack_obj), ex=3600)
    return {"ok": True, "ack": ack_obj}


@app.get("/api/v1/commands/{device_id}/ack/{command_id}", dependencies=[Depends(verify_internal_key)])
async def get_command_ack(device_id: str, command_id: str):
    redis = get_redis()
    ack_key = f"{REDIS_PREFIX}:device:{device_id}:ack:{command_id}"
    raw = await redis.get(ack_key)
    if not raw:
        return {"found": False, "ack": None}
    return {"found": True, "ack": json.loads(raw) if isinstance(raw, str) else raw}


@app.get("/api/v1/status/{device_id}", dependencies=[Depends(verify_internal_key)])
async def get_device_status(device_id: str):
    return await sensor_status(deviceId=device_id)
