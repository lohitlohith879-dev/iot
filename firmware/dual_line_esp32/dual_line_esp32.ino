/*
 * DUAL LINE MONITORING SYSTEM - ESP32 DevKit V1 (R1 Test Firmware)
 * Preserves exact GPIO pins, 127.0/27.0 divider, Active-LOW Relay 2, OLED,
 * LEDs, Buzzer
 */

#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <Wire.h>

// ============================================================================
// 1. WI-FI & BACKEND CONFIGURATION
// ============================================================================
const char *WIFI_SSID = "vivo Y200e 5G";
const char *WIFI_PASSWORD = "123456789";

const char *BACKEND_URL = "https://iot-yv2e.onrender.com";
const char *DEVICE_ID = "esp32-dual-line-01";
const char *DEVICE_API_KEY = "4ee0cfe11e36f998a6907755a3647c3f";

// ============================================================================
// 2. HARDWARE PINS (DO NOT CHANGE)
// ============================================================================
#define SENSOR_R1_PIN 34
#define RELAY2_PIN 19
#define GREEN_LED_PIN 25
#define RED_LED_PIN 26
#define BUZZER_PIN 27
#define OLED_SDA 16
#define OLED_SCL 17

#define RELAY_ON LOW
#define RELAY_OFF HIGH

// ============================================================================
// 3. CALIBRATION & TIMING
// ============================================================================
const float MIN_SAFE_VOLTAGE = 12.0f;
const float DIVIDER_RATIO = 127.0f / 27.0f;
const int ADC_SAMPLES = 24;
const unsigned long TELEMETRY_INTERVAL_MS = 1000UL;
const unsigned long COMMAND_INTERVAL_MS = 500UL;
const unsigned long WIFI_CHECK_MS = 5000UL;
const unsigned long FAILSAFE_TIMEOUT_MS = 10000UL;

Adafruit_SSD1306 display(128, 64, &Wire, -1);
WiFiClientSecure secureClient;

float voltageR1 = 0.0f;
bool safeR1 = false;
bool r1State = false;
bool r2State = false;
bool r3State = false;
bool oledReady = false;
unsigned long lastTelemetryMs = 0;
unsigned long lastCommandMs = 0;
unsigned long lastCommandOkMs = 0;
unsigned long lastWifiCheckMs = 0;
long lastAckSeq = 0;

void writeRelay(uint8_t pin, bool on) {
  digitalWrite(pin, on ? RELAY_ON : RELAY_OFF);
}

float readLineVoltage(uint8_t pin) {
  uint32_t totalMv = 0;
  for (int i = 0; i < ADC_SAMPLES; i++) {
    totalMv += analogReadMilliVolts(pin);
    delayMicroseconds(150);
  }
  float pinV = (totalMv / static_cast<float>(ADC_SAMPLES)) / 1000.0f;
  if (!isfinite(pinV) || pinV < 0.0f || pinV > 3.30f)
    return 0.0f;
  float lineV = pinV * DIVIDER_RATIO;
  if (!isfinite(lineV) || lineV < 0.15f)
    return 0.0f;
  return roundf(lineV * 100.0f) / 100.0f;
}

void runLocalProtection() {
  voltageR1 = readLineVoltage(SENSOR_R1_PIN);
  safeR1 = (voltageR1 >= MIN_SAFE_VOLTAGE);
  r2State = safeR1; // R1 >= 12V: ON, R1 < 12V: OFF
  writeRelay(RELAY2_PIN, r2State);

  digitalWrite(GREEN_LED_PIN, safeR1 ? HIGH : LOW);
  digitalWrite(RED_LED_PIN, safeR1 ? LOW : HIGH);
  digitalWrite(BUZZER_PIN, safeR1 ? LOW : HIGH);
}

void updateOled() {
  if (!oledReady)
    return;
  display.clearDisplay();
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(0, 0);
  display.println("DUAL LINE MONITOR");
  display.printf("WiFi: %s\n", WiFi.status() == WL_CONNECTED ? "OK" : "DISC");
  display.printf("R1: %.2f V [%s]\n", voltageR1, safeR1 ? "SAFE" : "FAULT");
  display.printf("Relay 2: %s (AUTO)\n", r2State ? "ON" : "OFF");
  display.display();
}

void sendTelemetry() {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("[HTTP] Skipped: WiFi disconnected");
    return;
  }

  String url = String(BACKEND_URL) + "/api/device/telemetry";
  HTTPClient http;
  http.setTimeout(1500);
  http.begin(secureClient, url);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", DEVICE_API_KEY);

  JsonDocument doc;
  doc["deviceId"] = DEVICE_ID;
  doc["voltageR1"] = voltageR1;
  doc["safeR1"] = safeR1;
  doc["voltage6"] = voltageR1;
  doc["safe6"] = safeR1;
  doc["r1"] = r1State;
  doc["r2"] = r2State;
  doc["r3"] = r3State;
  doc["r4"] = false;
  doc["relay2Auto"] = true;
  doc["ads1115Connected"] = false;
  doc["wifiConnected"] = true;
  doc["ackSeq"] = lastAckSeq;
  doc["uptime"] = millis() / 1000UL;

  String payload;
  serializeJson(doc, payload);

  int code = http.POST(payload);
  String body = http.getString();
  Serial.printf("[HTTP] POST %d | %s\n", code, body.c_str());
  http.end();
}

void setup() {
  Serial.begin(115200);
  writeRelay(RELAY2_PIN, false);
  pinMode(RELAY2_PIN, OUTPUT);
  pinMode(GREEN_LED_PIN, OUTPUT);
  pinMode(RED_LED_PIN, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);

  analogReadResolution(12);
  analogSetPinAttenuation(SENSOR_R1_PIN, ADC_11db);

  Wire.begin(OLED_SDA, OLED_SCL);
  oledReady = display.begin(SSD1306_SWITCHCAPVCC, 0x3C);

  secureClient.setInsecure(); // Render HTTPS
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("[WiFi] Connecting");
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 10000UL) {
    delay(250);
    Serial.print(".");
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("[WiFi] Connected, IP: ");
    Serial.println(WiFi.localIP());
  }
}

void loop() {
  runLocalProtection();
  updateOled();

  if (millis() - lastWifiCheckMs >= WIFI_CHECK_MS) {
    lastWifiCheckMs = millis();
    if (WiFi.status() != WL_CONNECTED) {
      Serial.println("[WiFi] Reconnecting...");
      WiFi.disconnect();
      WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    }
  }

  if (millis() - lastCommandMs >= COMMAND_INTERVAL_MS) {
    lastCommandMs = millis();
    if (WiFi.status() == WL_CONNECTED) {
      HTTPClient http;
      http.setTimeout(1000);
      http.begin(secureClient, String(BACKEND_URL) + "/api/device/command?deviceId=" + String(DEVICE_ID));
      http.addHeader("X-Device-Key", DEVICE_API_KEY);
      int code = http.GET();
      if (code == 200) {
        JsonDocument cmdDoc;
        if (!deserializeJson(cmdDoc, http.getString())) {
          r1State = cmdDoc["relay1"] | false;
          r3State = cmdDoc["relay3"] | false;
          lastAckSeq = cmdDoc["cmdSeq"] | lastAckSeq;
          lastCommandOkMs = millis();
        }
      }
      http.end();
    }
    if (millis() - lastCommandOkMs > FAILSAFE_TIMEOUT_MS) {
      r1State = false;
      r3State = false;
    }
  }

  if (millis() - lastTelemetryMs >= TELEMETRY_INTERVAL_MS) {
    lastTelemetryMs = millis();
    sendTelemetry();
  }
}
