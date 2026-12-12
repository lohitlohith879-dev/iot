/*
 * ESP32 Dual Line Voltage Monitoring and Automatic Motor Protection System
 * Target Board: ESP32 Dev Module (Espressif ESP32 Core 3.3.11)
 *
 * Pinout:
 *  - Voltage Sensor 1 : GPIO 34 (ADC1_CH6)
 *  - Voltage Sensor 2 : GPIO 35 (ADC1_CH7)
 *  - Green LED        : GPIO 25
 *  - Red LED          : GPIO 26
 *  - Buzzer           : GPIO 27
 *  - Relay 1 (Line 1) : GPIO 18 (Active LOW)
 *  - Relay 2 (Motor 1): GPIO 19 (Active LOW)
 *  - Relay 3 (Line 2) : GPIO 32 (Active LOW)
 *  - Relay 4 (Motor 2): GPIO 33 (Active LOW)
 *  - OLED SSD1306     : SDA = GPIO 21, SCL = GPIO 22 (128x64 I2C 0x3C)
 *
 * Libraries Required:
 *  - Built-in ESP32: WiFi, NetworkClientSecure, HTTPClient, Wire
 *  - Library Manager: ArduinoJson (v7.x), Adafruit GFX Library, Adafruit
 * SSD1306
 */

#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <NetworkClientSecure.h>
#include <WiFi.h>
#include <Wire.h>
#include <math.h>
#include <time.h>

// ============================================================================
// 1. WI-FI & BACKEND CONFIGURATION (Replace placeholders before uploading)
// ============================================================================
const char *WIFI_SSID = "vivo Y200e 5G";
const char *WIFI_PASSWORD = "123456789";

// ======================================
// RENDER BACKEND
// ======================================

const char *SERVER_URL = "https://iot-yv2e.onrender.com";

const char *DEVICE_ID = "esp32-dual-line-01";
const char *DEVICE_API_KEY = "4ee0cfe11e36f998a6907755a3647c3f";

// ============================================================================
// 2. TLS ROOT CA (Render / Google Trust Services R4 & ISRG Root X1)
// ============================================================================
const char *RENDER_ROOT_CA =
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
    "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\n"
    "5Xos1AnX5iItreGCc=\n"
    "-----END CERTIFICATE-----\n";

// ============================================================================
// 3. EXACT HARDWARE PINS
// ============================================================================
#define SENSOR1_PIN 34
#define SENSOR2_PIN 35

#define GREEN_LED_PIN 25
#define RED_LED_PIN 26
#define BUZZER_PIN 27

#define RELAY1_PIN 18 // Line 1 Protection
#define RELAY2_PIN 19 // Motor 1 Control
#define RELAY3_PIN 32 // Line 2 Protection
#define RELAY4_PIN 33 // Motor 2 Control

#define OLED_SDA 21
#define OLED_SCL 22

#define RELAY_ON LOW
#define RELAY_OFF HIGH

// ============================================================================
// 4. PROTECTION & SENSOR CONSTANTS
// ============================================================================
const float MIN_SAFE_VOLTAGE = 12.0f;
const float DIVIDER_RATIO = 7.80f; // Adjust for your voltage divider resistors
const float CALIBRATION_FACTOR_1 = 1.000f;
const float CALIBRATION_FACTOR_2 = 1.000f;
const float CALIBRATION_FACTOR_3 = 1.000f;
const float CALIBRATION_FACTOR_4 = 1.000f;
const float CALIBRATION_FACTOR_5 = 1.000f;
const int ADC_SAMPLES = 24;

#define SENSOR3_PIN 36 // ADC1_CH0 (VP)
#define SENSOR4_PIN 39 // ADC1_CH3 (VN)
#define SENSOR5_PIN 14 // Adjust to your 5th voltage sensor pin

const unsigned long TELEMETRY_INTERVAL_MS = 2000UL;
const unsigned long COMMAND_INTERVAL_MS = 1000UL;
const unsigned long WIFI_CHECK_MS = 10000UL;

// ============================================================================
// 5. GLOBAL STATE
// ============================================================================
Adafruit_SSD1306 display(128, 64, &Wire, -1);
NetworkClientSecure secureClient;

float voltage1 = 0.0f;
float voltage2 = 0.0f;
float voltage3 = 0.0f;
float voltage4 = 0.0f;
float voltage5 = 0.0f;
bool safe1 = false;
bool safe2 = false;
bool safe3 = false;
bool safe4 = false;
bool safe5 = false;
bool r1State = false;
bool r2State = false;
bool r3State = false;
bool r4State = false;
bool reqMotor1 = false;
bool reqMotor2 = false;
bool motor1Actual = false;
bool motor2Actual = false;
bool oledReady = false;
bool ntpSynced = false;

unsigned long lastTelemetryMs = 0;
unsigned long lastCommandMs = 0;
unsigned long lastWifiCheckMs = 0;

// ============================================================================
// 6. HARDWARE HELPERS
// ============================================================================
void writeRelay(int pin, bool on) {
  digitalWrite(pin, on ? RELAY_ON : RELAY_OFF);
}

float readLineVoltage(int pin, float calFactor) {
  uint32_t totalMv = 0;
  for (int i = 0; i < ADC_SAMPLES; i++) {
    totalMv += analogReadMilliVolts(pin);
    delayMicroseconds(200);
  }
  float pinV = (totalMv / static_cast<float>(ADC_SAMPLES)) / 1000.0f;
  if (!isfinite(pinV) || pinV < 0.0f || pinV > 3.30f)
    return 0.0f;
  float lineV = pinV * DIVIDER_RATIO * calFactor;
  if (!isfinite(lineV) || lineV < 0.15f)
    return 0.0f;
  return roundf(lineV * 100.0f) / 100.0f;
}

// Local autonomous protection — runs even if Wi-Fi/internet is offline
void runLocalProtection() {
  voltage1 = readLineVoltage(SENSOR1_PIN, CALIBRATION_FACTOR_1);
  voltage2 = readLineVoltage(SENSOR2_PIN, CALIBRATION_FACTOR_2);
  voltage3 = readLineVoltage(SENSOR3_PIN, CALIBRATION_FACTOR_3);
  voltage4 = readLineVoltage(SENSOR4_PIN, CALIBRATION_FACTOR_4);
  voltage5 = readLineVoltage(SENSOR5_PIN, CALIBRATION_FACTOR_5);

  safe1 = (voltage1 >= MIN_SAFE_VOLTAGE);
  safe2 = (voltage2 >= MIN_SAFE_VOLTAGE);
  safe3 = (voltage3 >= MIN_SAFE_VOLTAGE);
  safe4 = (voltage4 >= MIN_SAFE_VOLTAGE);
  safe5 = (voltage5 >= MIN_SAFE_VOLTAGE);

  // Line 1 & Motor 1 Protection
  r1State = safe1;
  motor1Actual = safe1 && reqMotor1;
  r2State = motor1Actual;

  // Line 2 & Motor 2 Protection
  r3State = safe2;
  motor2Actual = safe2 && reqMotor2;
  r4State = motor2Actual;

  writeRelay(RELAY1_PIN, r1State);
  writeRelay(RELAY2_PIN, r2State);
  writeRelay(RELAY3_PIN, r3State);
  writeRelay(RELAY4_PIN, r4State);

  bool allSafe = (safe1 && safe2);
  digitalWrite(GREEN_LED_PIN, allSafe ? HIGH : LOW);
  digitalWrite(RED_LED_PIN, allSafe ? LOW : HIGH);
  digitalWrite(BUZZER_PIN, allSafe ? LOW : HIGH);
}

void updateOled() {
  if (!oledReady)
    return;
  display.clearDisplay();
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(0, 0);
  display.println("DUAL LINE MONITOR");
  display.printf("L1: %.2fV [%s]\n", voltage1, safe1 ? "SAFE" : "FAULT");
  display.printf("L2: %.2fV [%s]\n", voltage2, safe2 ? "SAFE" : "FAULT");
  display.printf("M1: %s  M2: %s\n", motor1Actual ? "ON" : "OFF",
                 motor2Actual ? "ON" : "OFF");
  display.printf("WiFi: %s\n",
                 WiFi.status() == WL_CONNECTED ? "OK" : "OFFLINE");
  display.display();
}

// ============================================================================
// 7. WI-FI, NTP & BACKEND SYNC
// ============================================================================
void syncNtp() {
  if (WiFi.status() != WL_CONNECTED)
    return;
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
  time_t now = time(nullptr);
  unsigned long start = millis();
  while (now < 1700000000L && (millis() - start) < 5000UL) {
    delay(200);
    now = time(nullptr);
  }
  ntpSynced = (now >= 1700000000L);
}

void connectWiFi() {
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - start) < 12000UL) {
    delay(300);
    runLocalProtection();
  }
  if (WiFi.status() == WL_CONNECTED) {
    syncNtp();
  }
}

void fetchCommands() {
  if (WiFi.status() != WL_CONNECTED)
    return;
  HTTPClient http;
  String url =
      String(BACKEND_URL) + "/api/device/command?deviceId=" + String(DEVICE_ID);
  if (!http.begin(secureClient, url))
    return;

  http.setTimeout(5000);
  http.addHeader("X-Device-Key", DEVICE_API_KEY);
  int code = http.GET();
  if (code == 200) {
    JsonDocument doc;
    if (!deserializeJson(doc, http.getString())) {
      reqMotor1 = doc["motor1"] | false;
      reqMotor2 = doc["motor2"] | false;
    }
  }
  http.end();
}

void sendTelemetry() {
  if (WiFi.status() != WL_CONNECTED)
    return;
  HTTPClient http;
  String url = String(BACKEND_URL) + "/api/device/telemetry";
  if (!http.begin(secureClient, url))
    return;

  http.setTimeout(5000);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", DEVICE_API_KEY);

  JsonDocument doc;
  doc["deviceId"] = DEVICE_ID;
  doc["voltage1"] = voltage1;
  doc["voltage2"] = voltage2;
  doc["voltage3"] = voltage3;
  doc["voltage4"] = voltage4;
  doc["voltage5"] = voltage5;
  doc["safe1"] = safe1;
  doc["safe2"] = safe2;
  doc["safe3"] = safe3;
  doc["safe4"] = safe4;
  doc["safe5"] = safe5;
  doc["r1"] = r1State;
  doc["r2"] = r2State;
  doc["r3"] = r3State;
  doc["r4"] = r4State;
  doc["motor1"] = motor1Actual;
  doc["motor2"] = motor2Actual;
  doc["wifiConnected"] = (WiFi.status() == WL_CONNECTED);
  doc["uptime"] = millis() / 1000UL;

  String payload;
  serializeJson(doc, payload);
  http.POST(payload);
  http.end();
}

void setup() {
  Serial.begin(115200);

  // Initialize all 4 relays OFF before enabling outputs
  writeRelay(RELAY1_PIN, false);
  writeRelay(RELAY2_PIN, false);
  writeRelay(RELAY3_PIN, false);
  writeRelay(RELAY4_PIN, false);
  pinMode(RELAY1_PIN, OUTPUT);
  pinMode(RELAY2_PIN, OUTPUT);
  pinMode(RELAY3_PIN, OUTPUT);
  pinMode(RELAY4_PIN, OUTPUT);

  pinMode(GREEN_LED_PIN, OUTPUT);
  pinMode(RED_LED_PIN, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);

  analogReadResolution(12);
  analogSetPinAttenuation(SENSOR1_PIN, ADC_11db);
  analogSetPinAttenuation(SENSOR2_PIN, ADC_11db);
  analogSetPinAttenuation(SENSOR3_PIN, ADC_11db);
  analogSetPinAttenuation(SENSOR4_PIN, ADC_11db);
  analogSetPinAttenuation(SENSOR5_PIN, ADC_11db);

  Wire.begin(OLED_SDA, OLED_SCL);
  oledReady = display.begin(SSD1306_SWITCHCAPVCC, 0x3C);

  secureClient.setCACert(RENDER_ROOT_CA);
  connectWiFi();
  runLocalProtection();
  updateOled();
}

void loop() {
  runLocalProtection();
  updateOled();

  if (millis() - lastWifiCheckMs >= WIFI_CHECK_MS) {
    lastWifiCheckMs = millis();
    if (WiFi.status() != WL_CONNECTED) {
      WiFi.disconnect();
      WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    } else if (!ntpSynced) {
      syncNtp();
    }
  }

  if (millis() - lastCommandMs >= COMMAND_INTERVAL_MS) {
    lastCommandMs = millis();
    fetchCommands();
  }

  if (millis() - lastTelemetryMs >= TELEMETRY_INTERVAL_MS) {
    lastTelemetryMs = millis();
    runLocalProtection(); // Re-apply protection immediately with latest
                          // commands
    sendTelemetry();
  }
}
