import hmac
import json
import os
import time
from typing import Optional

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, Header, HTTPException, Query
from pydantic import BaseModel, Field
from upstash_redis import Redis

load_dotenv()

MIN_SAFE_VOLTAGE = float(os.getenv("MIN_SAFE_VOLTAGE", "12.0"))
MAX_SAFE_VOLTAGE = float(os.getenv("MAX_SAFE_VOLTAGE", "50.0"))
REDIS_PREFIX = os.getenv("REDIS_PREFIX", "dual-line").strip() or "dual-line"
TELEMETRY_TTL_SEC = 86400

app = FastAPI(
    title="Five-Line Voltage & Motor Protection FastAPI Service",
    version="1.0.0",
)


def get_redis() -> Redis:
    url = os.getenv("UPSTASH_REDIS_REST_URL", "").strip()
    token = os.getenv("UPSTASH_REDIS_REST_TOKEN", "").strip()
    if not url or not token:
        raise HTTPException(
            status_code=503,
            detail="Upstash Redis environment variables are not configured.",
        )
    return Redis(url=url, token=token)


def verify_internal_key(x_fastapi_key: Optional[str] = Header(default=None)) -> None:
    expected = os.getenv("FASTAPI_API_KEY", "").strip()
    if not expected:
        raise HTTPException(status_code=503, detail="FASTAPI_API_KEY is not configured.")
    if not x_fastapi_key or not hmac.compare_digest(x_fastapi_key, expected):
        raise HTTPException(status_code=401, detail="Invalid FastAPI API key.")


class TelemetryPayload(BaseModel):
    deviceId: str = Field(..., min_length=3, max_length=64)
    voltage1: float = Field(..., ge=0.0, le=MAX_SAFE_VOLTAGE)
    voltage2: float = Field(..., ge=0.0, le=MAX_SAFE_VOLTAGE)
    voltage3: float = Field(..., ge=0.0, le=MAX_SAFE_VOLTAGE)
    voltage4: float = Field(..., ge=0.0, le=MAX_SAFE_VOLTAGE)
    voltage5: float = Field(..., ge=0.0, le=MAX_SAFE_VOLTAGE)
    safe1: bool
    safe2: bool
    safe3: bool
    safe4: bool
    safe5: bool
    r1: bool
    r2: bool
    r3: bool
    r4: bool
    motor1: bool
    motor2: bool
    wifiConnected: bool
    uptime: Optional[int] = None


def analyze_telemetry(payload: dict) -> dict:
    lines = []
    abnormal_lines = []
    for i in range(1, 6):
        v = float(payload.get(f"voltage{i}", 0.0))
        reported_safe = bool(payload.get(f"safe{i}", False))
        threshold_safe = MIN_SAFE_VOLTAGE <= v <= MAX_SAFE_VOLTAGE
        is_abnormal = not (reported_safe and threshold_safe)
        if is_abnormal:
            abnormal_lines.append(f"Line {i}")
        lines.append({
            "line": i,
            "voltage": round(v, 2),
            "safe": not is_abnormal,
            "status": "SAFE" if not is_abnormal else "FAULT",
        })

    m1_actual = bool(payload.get("motor1", False))
    m2_actual = bool(payload.get("motor2", False))
    l1_safe = lines[0]["safe"]
    l2_safe = lines[1]["safe"]

    return {
        "minSafeVoltage": MIN_SAFE_VOLTAGE,
        "healthyLines": sum(1 for item in lines if item["safe"]),
        "abnormalLines": abnormal_lines,
        "lines": lines,
        "motors": {
            "motor1": {
                "active": m1_actual,
                "protectionTripped": not l1_safe,
                "status": "PROTECTION_ACTIVE" if not l1_safe else ("RUNNING" if m1_actual else "STOPPED"),
            },
            "motor2": {
                "active": m2_actual,
                "protectionTripped": not l2_safe,
                "status": "PROTECTION_ACTIVE" if not l2_safe else ("RUNNING" if m2_actual else "STOPPED"),
            },
        },
        "relays": {
            "r1": bool(payload.get("r1", False)),
            "r2": bool(payload.get("r2", False)),
            "r3": bool(payload.get("r3", False)),
            "r4": bool(payload.get("r4", False)),
        },
    }


@app.get("/health")
def health():
    redis_connected = False
    redis_error = None
    try:
        get_redis().ping()
        redis_connected = True
    except Exception as exc:
        redis_error = str(exc)

    return {
        "service": "fastapi",
        "status": "online",
        "redisConnected": redis_connected,
        "redisError": redis_error,
        "minSafeVoltage": MIN_SAFE_VOLTAGE,
        "timestamp": int(time.time() * 1000),
    }


@app.post("/api/v1/telemetry", dependencies=[Depends(verify_internal_key)])
def ingest_telemetry(payload: TelemetryPayload):
    redis = get_redis()
    now_ms = int(time.time() * 1000)
    data = payload.model_dump()
    data["updatedAt"] = now_ms
    analysis = analyze_telemetry(data)

    t_key = f"{REDIS_PREFIX}:device:{payload.deviceId}:telemetry"
    h_key = f"{REDIS_PREFIX}:device:{payload.deviceId}:history"
    a_key = f"{REDIS_PREFIX}:device:{payload.deviceId}:analysis"

    history_entry = {
        "ts": now_ms,
        "voltage1": data["voltage1"],
        "voltage2": data["voltage2"],
        "voltage3": data["voltage3"],
        "voltage4": data["voltage4"],
        "voltage5": data["voltage5"],
    }

    redis.set(t_key, json.dumps(data), ex=TELEMETRY_TTL_SEC)
    redis.set(a_key, json.dumps(analysis), ex=TELEMETRY_TTL_SEC)
    redis.lpush(h_key, json.dumps(history_entry))
    redis.ltrim(h_key, 0, 1799)
    redis.expire(h_key, TELEMETRY_TTL_SEC)

    return {"ok": True, "deviceId": payload.deviceId, "updatedAt": now_ms, "analysis": analysis}


@app.get("/api/v1/analysis", dependencies=[Depends(verify_internal_key)])
def get_analysis(deviceId: str = Query(..., min_length=3, max_length=64)):
    redis = get_redis()
    t_key = f"{REDIS_PREFIX}:device:{deviceId}:telemetry"
    h_key = f"{REDIS_PREFIX}:device:{deviceId}:history"

    raw_t = redis.get(t_key)
    if not raw_t:
        return {"deviceId": deviceId, "available": False, "analysis": None, "historyCount": 0}

    telemetry = json.loads(raw_t) if isinstance(raw_t, str) else raw_t
    analysis = analyze_telemetry(telemetry)
    raw_hist = redis.lrange(h_key, 0, 59) or []

    return {
        "deviceId": deviceId,
        "available": True,
        "analysis": analysis,
        "historyCount": len(raw_hist),
        "updatedAt": telemetry.get("updatedAt"),
    }
