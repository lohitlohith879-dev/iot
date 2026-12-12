/*
 * HelioPulse Solar IoT Monitoring & Relay Control - ESP32 Firmware
 * Target Board : ESP32 Dev Module (Espressif ESP32 Arduino Core 3.3.11)
 *
 * Hardware Configuration:
 *  - Solar Panel    : 12V DC
 *  - Voltage Divider: R1 = 68k Ohm (Panel + to GPIO34), R2 = 10k Ohm (GPIO34 to GND)
 *  - Divider Ratio  : (68k + 10k) / 10k = 7.80
 *  - Voltage Input  : GPIO34 (ADC1_CH6, max 3.3V input)
 *  - Relay Module   : GPIO26 (Active LOW: LOW = ON, HIGH = OFF)
 *
 * Backend API Endpoints (Render + Upstash Redis):
 *  - POST /api/device/telemetry
 *  - GET  /api/device/command?deviceId=HELIOPULSE_ESP32_01
 *
 * Required Libraries:
 *  - Built-in ESP32 3.3.11: WiFi, NetworkClientSecure, HTTPClient
 *  - Library Manager      : ArduinoJson (v7.x)
 */

#include <WiFi.h>
#include <NetworkClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <time.h>
#include <math.h>

// ============================================================================
// 1. USER CONFIGURATION (Replace placeholders before uploading)
// ============================================================================
#include "arduino_secrets.h"

// Production Render Backend URL (HTTPS, no trailing slash, no localhost)
const char* BACKEND_URL    = "https://your-heliopulse-backend.onrender.com";
const char* DEVICE_API_KEY = "YOUR_DEVICE_API_KEY";
const char* DEVICE_ID      = "HELIOPULSE_ESP32_01";

const char* TELEMETRY_PATH = "/api/device/telemetry";
const char* COMMAND_PATH   = "/api/device/command";

// ============================================================================
// 2. TLS ROOT CA CERTIFICATES FOR HTTPS VALIDATION (Render / Let's Encrypt)
//    Includes GTS Root R4 (Google Trust Services) and ISRG Root X1
// ============================================================================
const char* RENDER_ROOT_CA =
"-----BEGIN CERTIFICATE-----\n"
"MIICCTCCAY6gAwIBAgINAgPlwGjvYxqccpBQUjAKBggqhkjOPQQDAzBHMQswCQYD\n"
"VQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2VzIExMQzEUMBIG\n"
"A1UEAxMLR1RTIFJvb3QgUjQwHhcNMTYwNjIyMDAwMDAwWhcNMzYwNjIyMDAwMDAw\n"
"WjBHMQswCQYDVQQGEwJVUzEiMCAGA1UEChMZR29vZ2xlIFRydXN0IFNlcnZpY2Vz\n"
"IExMQzEUMBIGA1UEAxMLR1RTIFJvb3QgUjQwdjAQBgcqhkjOPQIBBgUrgQQAIgNi\n"
"AATzdHOnaItgrkO4NcWBMHtLSZ37wWHO5t5GvWvVYRg1rkDdc/eJkTBa6zzuhXyi\n"
"QHY7qca4R9gq55KRanPpsXI5nymfopjTX15YhmUPoYRlBtHci8nHc8iMai/lxKvR\n"
"HYqjQjBAMA4GA1UdDwEB/wQEAwIBhjAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQW\n"
"BBSATNbrdP9JNqPV2Py1PsVq8JQdjDAKBggqhkjOPQQDAwNpADBmAjEA6ED/g94D\n"
"9J+uHXqnLrmvT/aDHQ4thQEd0dlq7A/Cr8deVl5c1RxYIigL9zC2L7F8AjEA8GE8\n"
"p/SgguMh1YQdc4acLa/KNJvxn7kjNuK8YAOdgLOaVsjh4rsUecrNIdSUtUlD\n"
"-----END CERTIFICATE-----\n"
"-----BEGIN CERTIFICATE-----\n"
"MIIFazCCA1OgAwIBAgIRAIIQz7DSQONZRGPgu2OCiwAwDQYJKoZIhvcNAQELBQAw\n"
"TzELMAkGA1UEBhMCVVMxKTAnBgNVBAoTIEludGVybmV0IFNlY3VyaXR5IFJlc2Vh\n"
"cmNoIEdyb3VwMRUwEwYDVQQDEwxJU1JHIFJvb3QgWDEwHhcNMTUwNjA0MTEwNDM4\n"
"WhcNMzUwNjA0MTEwNDM4WjBPMQswCQYDVQQGEwJVUzEpMCcGA1UEChMgSW50ZXJu\n"
"ZXQgU2VjdXJpdHkgUmVzZWFyY2ggR3JvdXAxFTATBgNVBAMTDElTUkcgUm9vdCBY\n"
"MTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBAK3oJHP0FDfzm54rVygc\n"
"h77ct984kIxuPOZXoHj3dcKi/vVqbvYATyjb3miGbESTtrFj/RQSa78f0uoxmyF+\n"
"0TM8ukj13Xnfs7j/EvEhmkvBioZxaUpmZmyPfjxwv60pIgbz5MDmgK7iS4+3mX6\n"
"UA5/TR5d8mUgjU+g4rk8Kb4Mu0UlXjIB0ttov0DiNewNwIRt18jA8+o+u3dpjq+s\n"
"WT8KOEUt+zwvo/7V3LvSye0rgTBIlDHCNAymg4VMk7BPZ7hm/ELNKjD+Jo2FR3q\n"
"yHB5T0Y3HsLuJvW5iB4YlcNHlsdu87kGJ55tukmi8mxdAQ4Q7e2RCOFvu396j3x\n"
"+UCB5iPNgiV5+I3lg02dZ77DnKxHZu8A/lJBdiB3QW0KtZB6awBdpUKD9jf1b0S\n"
"HzUvKBds0pjBqAlkd25HN7rOrFleaJ1/ctaJxQZBKT5ZPt0m9STJEadao0xAH0a\n"
"hmbWnOlFuhjuefXKnEgV4We0+UXgVCwOPjdAvBbI+e0ocS3MFEvzG6uBQE3xDk3\n"
"SzynTnjh8BCNAw1FtxNrQHusEwMFxIt4I7mKZ9YIqioymCzLq9gwQbooMDQaHWB\n"
"fEbwrbwqHyGO0aoSCqI3Haadr8faqU9GY/rOPNk3sgrDQoo//fb4hVC1CLQJ13h\n"
"ef4Y53CIrU7m2Ys6xt0nUW7/vGT1M0NPAgMBAAGjQjBAMA4GA1UdDwEB/wQEAwIB\n"
"BjAPBgNVHRMBAf8EBTADAQH/MB0GA1UdDgQWBBR5tFnme7bl5AFzgAiIyBpY9umb\n"
"bjANBgkqhkiG9w0BAQsFAAOCAgEAVR9YqbyyqFDQDLHYGmkgJykIrGF1XIpu+ILl\n"
"aS/V9lZLubhzEFnTIZd+50xx+7LSYK05qAvqFyFWhfFQDlnrzuBZ6brJFe+GnY+\n"
"EgPbk6ZGQ3BebYhtF8GaV0nxvwuo77x/Py9auJ/GpsMiu/X1+mvoiBOv/2X/qkS\n"
"sisRcOj/KKNFtY2PwByVS5uCbMiogziUwthDyC3+6WVwW6LLv3xLfHTjuCvjHII\n"
"nNzktHCgKQ5ORAzI4JMPJ+GslWYHb4phowim57iaztXOoJwTdwJx4nLCgdNbOhd\n"
"jsnvzqvHu7UrTkXWStAmzOVyyghqpZXjFaH3pO3JLF+l+/+sKAIuvtd7u+Nxe5A\n"
"W0wdeRlN8NwdCjNPElpzVmbUq4JUagEiuTDkHzsxHpFKVK7q4+63SM1N95R1Nbd\n"
"WhscdCb+ZAJzVcoyi3B43njTOQ5yOf+1CceWxG1bQVs5ZufpsMljq4Ui0/1lvh+\n"
"wjChP4kqKOJ2qxq4RgqsahDYVvTH9w7jXbyLeiNdd8XM2w9U/t7y0Ff/9yi0GE4\n"
"4Za4rF2LN9d11TPAmRGunUHBcnWEvgJBQl9nJEiU0Zsnvgc/ubhPgXRR4Xq37Z0\n"
"j4r7g1SgEEzwxA57demyPxgcYxn/eR44/KJ4EBs+lVDR3veyJm+kXQ99b21/+jh\n"
"5Xos1AnX5iItreGCc=\n"
"-----END CERTIFICATE-----\n";

// ============================================================================
// 3. HARDWARE PINS & VOLTAGE DIVIDER CONSTANTS
// ============================================================================
#define VOLTAGE_PIN 34
#define RELAY_PIN   26

// Active LOW relay logic
#define RELAY_ON    LOW
#define RELAY_OFF   HIGH

// 68k Ohm + 10k Ohm divider -> ratio = (68000 + 10000) / 10000 = 7.80
const float R1_OHMS                    = 68000.0f;
const float R2_OHMS                    = 10000.0f;
const float DIVIDER_RATIO              = (R1_OHMS + R2_OHMS) / R2_OHMS;
const float VOLTAGE_CALIBRATION_FACTOR = 1.000f;

const int   ADC_SAMPLES       = 32;
const float MAX_ADC_PIN_VOLTS = 3.30f;
const float NOISE_FLOOR_VOLTS = 0.15f;
const float MAX_VALID_VOLTS   = 30.0f;

// ============================================================================
// 4. TIMING & STATE
// ============================================================================
const unsigned long TELEMETRY_INTERVAL_MS      = 3000UL;
const unsigned long COMMAND_INTERVAL_MS        = 2000UL;
const unsigned long WIFI_RECONNECT_INTERVAL_MS = 10000UL;

bool relayState                = false; // Always initialized OFF
bool ntpSynced                 = false;
unsigned long lastTelemetryMs  = 0;
unsigned long lastCommandMs    = 0;
unsigned long lastWifiCheckMs  = 0;

NetworkClientSecure secureClient;

// ============================================================================
// 5. RELAY & VOLTAGE SENSOR HELPERS
// ============================================================================
void setRelay(bool turnOn) {
  relayState = turnOn;
  digitalWrite(RELAY_PIN, turnOn ? RELAY_ON : RELAY_OFF);
  Serial.print("[RELAY] GPIO26 set to ");
  Serial.println(turnOn ? "ON (LOW)" : "OFF (HIGH)");
}

float readSolarVoltage() {
  uint32_t totalMilliVolts = 0;

  for (int i = 0; i < ADC_SAMPLES; i++) {
    totalMilliVolts += analogReadMilliVolts(VOLTAGE_PIN);
    delayMicroseconds(250);
  }

  float pinVolts = (totalMilliVolts / static_cast<float>(ADC_SAMPLES)) / 1000.0f;
  if (!isfinite(pinVolts) || pinVolts < 0.0f || pinVolts > MAX_ADC_PIN_VOLTS) {
    Serial.println("[SENSOR] Out-of-range ADC reading rejected.");
    return 0.0f;
  }

  float panelVolts = pinVolts * DIVIDER_RATIO * VOLTAGE_CALIBRATION_FACTOR;
  if (!isfinite(panelVolts) || panelVolts < NOISE_FLOOR_VOLTS) {
    return 0.0f;
  }
  if (panelVolts > MAX_VALID_VOLTS) {
    return MAX_VALID_VOLTS;
  }

  return roundf(panelVolts * 100.0f) / 100.0f;
}

// ============================================================================
// 6. WI-FI & NTP TIME SYNC (Required for X.509 TLS Certificate Validation)
// ============================================================================
void syncClockViaNtp() {
  if (WiFi.status() != WL_CONNECTED) return;

  Serial.print("[NTP] Synchronizing UTC clock for TLS...");
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");

  time_t now = time(nullptr);
  unsigned long start = millis();
  while (now < 1700000000L && (millis() - start) < 6000UL) {
    delay(250);
    Serial.print(".");
    now = time(nullptr);
  }
  Serial.println();

  if (now >= 1700000000L) {
    ntpSynced = true;
    Serial.println("[NTP] Clock synchronized.");
  } else {
    Serial.println("[NTP] Sync delayed; will retry automatically.");
  }
}

void connectWiFi() {
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.persistent(false);

  Serial.print("[WIFI] Connecting to ");
  Serial.println(WIFI_SSID);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  unsigned long startAttempt = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - startAttempt) < 15000UL) {
    delay(500);
    Serial.print(".");
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("[WIFI] Connected! IP: ");
    Serial.println(WiFi.localIP());
    Serial.print("[WIFI] RSSI: ");
    Serial.print(WiFi.RSSI());
    Serial.println(" dBm");
    syncClockViaNtp();
  } else {
    Serial.println("[WIFI] Initial connection failed; retrying in loop.");
  }
}

void maintainWiFi() {
  if (millis() - lastWifiCheckMs < WIFI_RECONNECT_INTERVAL_MS) return;
  lastWifiCheckMs = millis();

  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("[WIFI] Disconnected. Attempting reconnect...");
    WiFi.disconnect();
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  } else if (!ntpSynced) {
    syncClockViaNtp();
  }
}

// ============================================================================
// 7. BACKEND HTTPS COMMUNICATION
// ============================================================================
void uploadTelemetry() {
  if (WiFi.status() != WL_CONNECTED) return;

  float voltage = readSolarVoltage();
  Serial.print("[TELEMETRY] Solar Voltage: ");
  Serial.print(voltage, 2);
  Serial.print(" V | Relay: ");
  Serial.println(relayState ? "ON" : "OFF");

  HTTPClient http;
  String url = String(BACKEND_URL) + TELEMETRY_PATH;

  if (!http.begin(secureClient, url)) {
    Serial.println("[HTTPS] Failed to initialize telemetry connection.");
    return;
  }

  http.setTimeout(8000);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", DEVICE_API_KEY);

  JsonDocument doc;
  doc["deviceId"] = DEVICE_ID;
  doc["voltage"]  = voltage;
  doc["relay"]    = relayState ? "ON" : "OFF";
  doc["wifi"]     = "Connected";
  doc["ip"]       = WiFi.localIP().toString();
  doc["rssi"]     = WiFi.RSSI();
  doc["uptime"]   = millis() / 1000UL;

  String payload;
  serializeJson(doc, payload);

  int statusCode = http.POST(payload);
  if (statusCode > 0) {
    Serial.print("[TELEMETRY] HTTP ");
    Serial.println(statusCode);
    if (statusCode < 200 || statusCode >= 300) {
      Serial.println(http.getString());
    }
  } else {
    Serial.print("[TELEMETRY] Request error: ");
    Serial.println(http.errorToString(statusCode));
  }

  http.end();
}

void checkRelayCommand() {
  if (WiFi.status() != WL_CONNECTED) return;

  HTTPClient http;
  String url = String(BACKEND_URL) + COMMAND_PATH + "?deviceId=" + String(DEVICE_ID);

  if (!http.begin(secureClient, url)) {
    Serial.println("[COMMAND] Failed to initialize command connection.");
    return;
  }

  http.setTimeout(8000);
  http.addHeader("X-Device-Key", DEVICE_API_KEY);

  int statusCode = http.GET();
  if (statusCode == 200) {
    String response = http.getString();
    JsonDocument doc;
    DeserializationError err = deserializeJson(doc, response);

    if (!err) {
      String cmdState = String(doc["state"] | "");
      cmdState.trim();
      cmdState.toUpperCase();

      if (cmdState == "ON" && !relayState) {
        setRelay(true);
        http.end();
        uploadTelemetry();
        return;
      } else if (cmdState == "OFF" && relayState) {
        setRelay(false);
        http.end();
        uploadTelemetry();
        return;
      }
    } else {
      Serial.println("[COMMAND] Invalid JSON from backend.");
    }
  } else if (statusCode > 0) {
    Serial.print("[COMMAND] HTTP ");
    Serial.println(statusCode);
  } else {
    Serial.print("[COMMAND] Request error: ");
    Serial.println(http.errorToString(statusCode));
  }

  http.end();
}

// ============================================================================
// 8. SETUP & MAIN LOOP
// ============================================================================
void setup() {
  Serial.begin(115200);
  delay(300);

  Serial.println();
  Serial.println("==========================================");
  Serial.println("   HelioPulse Solar IoT - ESP32 Firmware  ");
  Serial.println("==========================================");

  // Safe relay initialization: set OFF (HIGH) before enabling output driver
  digitalWrite(RELAY_PIN, RELAY_OFF);
  pinMode(RELAY_PIN, OUTPUT);
  setRelay(false);

  // Configure ADC on GPIO34
  analogReadResolution(12);
  analogSetPinAttenuation(VOLTAGE_PIN, ADC_11db);

  // Enable strict HTTPS certificate validation against Render Root CAs
  secureClient.setCACert(RENDER_ROOT_CA);

  connectWiFi();
  Serial.println("[SYSTEM] Initialization complete.");
}

void loop() {
  maintainWiFi();

  unsigned long now = millis();
  if (now - lastTelemetryMs >= TELEMETRY_INTERVAL_MS) {
    lastTelemetryMs = now;
    uploadTelemetry();
  }

  if (now - lastCommandMs >= COMMAND_INTERVAL_MS) {
    lastCommandMs = now;
    checkRelayCommand();
  }
}
