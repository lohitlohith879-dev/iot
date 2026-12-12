# ESP32 Dual Line Voltage Monitoring & Automatic Motor Protection System

Industrial SCADA-style IoT monitoring and protection dashboard for an ESP32 dual-line voltage system with 4-channel Active LOW relay control, local 12V autonomous motor protection, SSD1306 OLED status display, Express.js backend, and Upstash Redis persistence.

## Hardware Pinout (`esp32-dual-line-01`)

| Component | GPIO Pin | Notes |
|---|---|---|
| Voltage Sensor 1 (Line 1) | GPIO 34 | ADC1_CH6 |
| Voltage Sensor 2 (Line 2) | GPIO 35 | ADC1_CH7 |
| Green LED | GPIO 25 | Normal / Safe indicator |
| Red LED | GPIO 26 | Fault / Low-voltage indicator |
| Buzzer | GPIO 27 | Audible fault alert |
| Relay 1 (Line 1 Protection) | GPIO 18 | Active LOW (`LOW` = ON) |
| Relay 2 (Motor 1 Control) | GPIO 19 | Active LOW (`LOW` = ON) |
| Relay 3 (Line 2 Protection) | GPIO 32 | Active LOW (`LOW` = ON) |
| Relay 4 (Motor 2 Control) | GPIO 33 | Active LOW (`LOW` = ON) |
| OLED SDA | GPIO 21 | SSD1306 128x64 I2C |
| OLED SCL | GPIO 22 | SSD1306 128x64 I2C |

## Autonomous Local Protection
- Minimum safe voltage: **12.0 V** per line.
- Line 1 independently protects Motor 1 (Relay 2); Line 2 independently protects Motor 2 (Relay 4).
- If a motor ON command is requested from the cloud while its line voltage is below 12.0 V, the ESP32 rejects the ON command locally and keeps the motor OFF.
- If Wi-Fi or internet connectivity drops, local voltage protection continues operating autonomously.

## Environment Variables (`.env` / Render)

```env
PORT=3050
UPSTASH_REDIS_REST_URL=
UPSTASH_REDIS_REST_TOKEN=
REDIS_PREFIX=dual-line
DEVICE_API_KEY=
DASHBOARD_PASSWORD=
TOKEN_SECRET=
```

Never commit `.env` to GitHub. Configure these variables in the Render dashboard for `https://iot-yv2e.onrender.com`.

## API Endpoints

- `POST /api/auth/login` — Authenticate dashboard user, returns HMAC-SHA256 Bearer token.
- `GET /api/auth/verify` — Verify Bearer token.
- `POST /api/device/telemetry` — ESP32 telemetry ingestion (requires `X-Device-Key` header).
- `GET /api/device/command?deviceId=esp32-dual-line-01` — ESP32 polls desired motor states (requires `X-Device-Key` header).
- `GET /api/telemetry?deviceId=esp32-dual-line-01` — Dashboard polling endpoint (Bearer token).
- `POST /api/command` — Dashboard motor ON/OFF command endpoint (Bearer token, rate-limited).
- `GET /api/health` — Backend & Redis health check.

## Local Run & Deployment

```bash
npm install
npm start
```

Server binds to `0.0.0.0` on `process.env.PORT || 3050`.
