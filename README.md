# HelioPulse — Solar IoT Monitoring & Relay Control System

Production full-stack Solar Panel IoT Monitoring and Relay Control project built with **ESP32 Dev Module (Core 3.3.11)**, **Render (Node.js/Express)**, **Upstash Redis (Mumbai `ap-south-1`)**, and **Vercel (Frontend Dashboard)**.

---

## 1. Root Cause & Fix for ESP32 Compilation Error

### What Caused the Error
1. **`NetworkClient.cpp.o: file not recognized: file format not recognized`**
   - Inspected `C:\Users\Lohith R\AppData\Local\arduino\sketches\110720F62336F2F9C488C1FCB37D31E7\libraries\Network\NetworkClient.cpp.o` (`265,892` bytes) and confirmed its ELF header was all zero bytes (`00 00 00 00 ...`), caused by an interrupted/corrupted Arduino IDE build cache.
   - Clearing `%LOCALAPPDATA%\arduino\sketches` and `%LOCALAPPDATA%\arduino\cores` forces a clean rebuild of `NetworkClient.cpp.o`.
2. **`Multiple libraries were found for "WiFi.h"` (`WiFiNINA` warning)**
   - Both Espressif's ESP32 `WiFi` library (`Arduino15\packages\esp32\hardware\esp32\3.3.11\libraries\WiFi`) and `OneDrive\Documents\Arduino\libraries\WiFiNINA` provide `WiFi.h`. Arduino selects ESP32 `WiFi`, and `heliopulse_esp32.ino` uses ESP32 Core 3.3.11's native `<WiFi.h>` + `<NetworkClientSecure.h>` + `<HTTPClient.h>`. (If you do not use Arduino MKR/Nano 33 IoT boards, removing `WiFiNINA` silences the warning.)

---

## 2. Arduino IDE Configuration & Required Libraries

### Exact Arduino IDE Board Settings
- **Board**: `ESP32 Dev Module` (`esp32` by Espressif Systems **v3.3.11**)
- **Upload Speed**: `921600` (or `115200` if unstable)
- **CPU Frequency**: `240MHz (WiFi/BT)`
- **Flash Frequency**: `80MHz`
- **Flash Mode**: `QIO`
- **Flash Size**: `4MB (32Mb)`
- **Partition Scheme**: `Default 4MB with spiffs (1.2MB APP/1.5MB SPIFFS)`
- **PSRAM**: `Disabled`
- **Core Debug Level**: `None`

### Required Libraries
- **Built-in ESP32 Core 3.3.11**: `WiFi`, `NetworkClientSecure`, `HTTPClient`, `Network`
- **Library Manager**: `ArduinoJson` (v7.x, verified with `7.4.3`)

---

## 3. Hardware Wiring Instructions

| Component | ESP32 Pin | Wiring & Safety Notes |
| --- | --- | --- |
| **Solar Panel (+)** → `68 kΩ` (`R1`) → Node → `10 kΩ` (`R2`) → `GND` | `GPIO34` (`ADC1_CH6`) | `7.80×` divider ratio. **Never apply `> 3.3 V` to `GPIO34`.** |
| **Solar Panel (-)** | `GND` | Common ground with ESP32 and relay module. |
| **Relay Module `IN`** | `GPIO26` | Active `LOW` (`LOW = ON`, `HIGH = OFF`). Boot-initialized to `HIGH` (`OFF`). |
| **Relay Module `VCC` / `GND`** | `VIN (5V)` / `GND` | Common ground required. |

---

## 4. Backend API & Upstash Redis Structure

### Render Environment Variables
Set these in Render Dashboard (and `.env` locally — never commit `.env`):
- `UPSTASH_REDIS_REST_URL` — Upstash Redis REST URL (Mumbai `ap-south-1`)
- `UPSTASH_REDIS_REST_TOKEN` — Upstash Redis REST token
- `DEVICE_API_KEY` — Shared secret sent by ESP32 in `X-Device-Key`
- `DEFAULT_DEVICE_ID=HELIOPULSE_ESP32_01`
- `ALLOWED_ORIGIN=https://your-vercel-site.vercel.app`
- `RELAY_CONTROL_SECRET` — Optional `x-relay-key` header for relay writes

### Implemented Endpoints
- `POST /api/device/telemetry` (`X-Device-Key`) — Stores `{ deviceId, voltage, relay, wifi, ip, rssi, uptime }` in Redis and returns `desiredRelay`.
- `GET /api/device/command?deviceId=HELIOPULSE_ESP32_01` (`X-Device-Key`) — Returns `{"ok":true,"deviceId":"...","state":"ON"|"OFF"|"NONE"}`.
- `GET /api/data?deviceId=HELIOPULSE_ESP32_01` — Returns live readings + 60-point history (`503` if offline/stale `>15s`).
- `POST /api/relay` — Queues relay command in Redis and waits up to `5 s` for ESP32 confirmation.
- `GET /api/health` — Returns backend & Upstash Redis connection status.

### Redis Keys
- `heliopulse:device:<deviceId>:telemetry`
- `heliopulse:device:<deviceId>:voltage`
- `heliopulse:device:<deviceId>:relay`
- `heliopulse:device:<deviceId>:status`
- `heliopulse:device:<deviceId>:last_seen`
- `heliopulse:device:<deviceId>:rssi`
- `heliopulse:device:<deviceId>:desired_relay`
- `heliopulse:device:<deviceId>:history`

---

## 5. Deployment Steps

1. **Upstash Redis (Mumbai)**: Create database in `ap-south-1` and copy REST URL + Token.
2. **Render Backend**: Deploy `server.js` + `package.json` (`Build: npm install`, `Start: npm start`) and set the Environment Variables above.
3. **Vercel Frontend**: Deploy `index.html`, `styles.css`, `app.js`, and `vercel.json` to Vercel. Open the dashboard, enter your Render Backend URL (`https://...onrender.com`) and `HELIOPULSE_ESP32_01` in **Cloud Connection**, and click **Save & Connect**.
4. **ESP32 Firmware**: Open `firmware/heliopulse_esp32/heliopulse_esp32.ino`, fill in `WIFI_SSID`, `WIFI_PASSWORD`, `BACKEND_URL` (your Render HTTPS URL), and `DEVICE_API_KEY`, then upload.

---

## 6. Serial Monitor Testing Procedure

1. Open Serial Monitor at **`115200` baud**.
2. Confirm startup logs:
   - `[RELAY] GPIO26 set to OFF (HIGH)`
   - `[WIFI] Connected! IP: ...`
   - `[NTP] Clock synchronized.`
   - `[TELEMETRY] Solar Voltage: XX.XX V | Relay: OFF`
   - `[TELEMETRY] HTTP 200`
3. Click **TURN ON** on the dashboard and confirm Serial Monitor prints `[RELAY] GPIO26 set to ON (LOW)` within ~2 seconds and the dashboard badge turns green **ON**.
