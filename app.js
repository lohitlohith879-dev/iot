(() => {
  "use strict";

  const TOKEN_KEY = "dual_line_auth_token";
  const SETTINGS_KEY = "dual_line_settings_v1";
  const GAUGE_CIRCUMFERENCE = 2 * Math.PI * 64;
  const MAX_VOLTAGE_SCALE = 25;
  const MIN_SAFE_VOLTAGE = 12.0;

  function loadSettings() {
    try {
      const parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
      return {
        deviceId: typeof parsed.deviceId === "string" && parsed.deviceId.trim()
          ? parsed.deviceId.trim()
          : "esp32-dual-line-01",
        pollSec: Number.isInteger(parsed.pollSec) && parsed.pollSec >= 2 && parsed.pollSec <= 30
          ? parsed.pollSec
          : 2,
      };
    } catch {
      return { deviceId: "esp32-dual-line-01", pollSec: 2 };
    }
  }

  const state = {
    token: sessionStorage.getItem(TOKEN_KEY) || "",
    settings: loadSettings(),
    pollTimer: null,
    pollInFlight: false,
    chartPaused: false,
    chart: null,
    pendingConfirm: null,
    prevAlertState: {},
  };

  const el = {
    loginOverlay: document.getElementById("loginOverlay"),
    loginForm: document.getElementById("loginForm"),
    loginPasswordInput: document.getElementById("loginPasswordInput"),
    loginError: document.getElementById("loginError"),
    logoutBtn: document.getElementById("logoutBtn"),

    confirmModal: document.getElementById("confirmModal"),
    confirmMessage: document.getElementById("confirmMessage"),
    confirmCancelBtn: document.getElementById("confirmCancelBtn"),
    confirmProceedBtn: document.getElementById("confirmProceedBtn"),

    sidebar: document.getElementById("sidebar"),
    sidebarBackdrop: document.getElementById("sidebarBackdrop"),
    openSidebarBtn: document.getElementById("openSidebarBtn"),
    closeSidebarBtn: document.getElementById("closeSidebarBtn"),
    navLinks: document.querySelectorAll(".nav-link"),
    sidebarDeviceId: document.getElementById("sidebarDeviceId"),

    livePollDot: document.getElementById("livePollDot"),
    livePollText: document.getElementById("livePollText"),
    headerEspDot: document.getElementById("headerEspDot"),
    headerEspBadge: document.getElementById("headerEspBadge"),
    headerClockDate: document.getElementById("headerClockDate"),
    headerClockTime: document.getElementById("headerClockTime"),
    headerLastSync: document.getElementById("headerLastSync"),

    ovV1: document.getElementById("ovV1"),
    ovV2: document.getElementById("ovV2"),
    ovS1: document.getElementById("ovS1"),
    ovS2: document.getElementById("ovS2"),
    ovActiveMotors: document.getElementById("ovActiveMotors"),
    ovMotorsSub: document.getElementById("ovMotorsSub"),
    ovHealthyLines: document.getElementById("ovHealthyLines"),
    ovEspStatus: document.getElementById("ovEspStatus"),
    ovOverallCond: document.getElementById("ovOverallCond"),

    l1Badge: document.getElementById("l1Badge"),
    l1GaugeArc: document.getElementById("l1GaugeArc"),
    l1Voltage: document.getElementById("l1Voltage"),
    l1R1: document.getElementById("l1R1"),
    l1R2: document.getElementById("l1R2"),
    l1Motor1: document.getElementById("l1Motor1"),
    l1Updated: document.getElementById("l1Updated"),

    l2Badge: document.getElementById("l2Badge"),
    l2GaugeArc: document.getElementById("l2GaugeArc"),
    l2Voltage: document.getElementById("l2Voltage"),
    l2R3: document.getElementById("l2R3"),
    l2R4: document.getElementById("l2R4"),
    l2Motor2: document.getElementById("l2Motor2"),
    l2Updated: document.getElementById("l2Updated"),

    cmdPendingBadge: document.getElementById("cmdPendingBadge"),
    m1ActualBadge: document.getElementById("m1ActualBadge"),
    m1Requested: document.getElementById("m1Requested"),
    m1Actual: document.getElementById("m1Actual"),
    m1ProtectionWarn: document.getElementById("m1ProtectionWarn"),
    m1OnBtn: document.getElementById("m1OnBtn"),
    m1OffBtn: document.getElementById("m1OffBtn"),

    m2ActualBadge: document.getElementById("m2ActualBadge"),
    m2Requested: document.getElementById("m2Requested"),
    m2Actual: document.getElementById("m2Actual"),
    m2ProtectionWarn: document.getElementById("m2ProtectionWarn"),
    m2OnBtn: document.getElementById("m2OnBtn"),
    m2OffBtn: document.getElementById("m2OffBtn"),
    motorConfirmMsg: document.getElementById("motorConfirmMsg"),

    r1State: document.getElementById("r1State"),
    r2State: document.getElementById("r2State"),
    r3State: document.getElementById("r3State"),
    r4State: document.getElementById("r4State"),

    dualVoltageChart: document.getElementById("dualVoltageChart"),
    pauseChartBtn: document.getElementById("pauseChartBtn"),

    sysDeviceId: document.getElementById("sysDeviceId"),
    sysWifi: document.getElementById("sysWifi"),
    sysBackend: document.getElementById("sysBackend"),
    sysRedis: document.getElementById("sysRedis"),
    sysLastTelemetry: document.getElementById("sysLastTelemetry"),
    sysAge: document.getElementById("sysAge"),
    sysUptime: document.getElementById("sysUptime"),
    sysOnline: document.getElementById("sysOnline"),

    alertsFeed: document.getElementById("alertsFeed"),
    clearAlertsBtn: document.getElementById("clearAlertsBtn"),

    settingsForm: document.getElementById("settingsForm"),
    deviceIdInput: document.getElementById("deviceIdInput"),
    pollIntervalInput: document.getElementById("pollIntervalInput"),
  };

  function formatTime(ms) {
    if (!ms) return "--";
    return new Date(ms).toLocaleTimeString([], { hour12: false });
  }

  function pushAlert(key, text, level = "info") {
    if (key && state.prevAlertState[key] === text) return;
    if (key) state.prevAlertState[key] = text;

    const li = document.createElement("li");
    li.className = `alert-item ${level}`;
    li.textContent = `[${formatTime(Date.now())}] ${text}`;
    el.alertsFeed.prepend(li);
    while (el.alertsFeed.children.length > 25) {
      el.alertsFeed.removeChild(el.alertsFeed.lastChild);
    }
  }

  async function apiFetch(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (state.token) {
      headers.Authorization = `Bearer ${state.token}`;
    }
    const res = await fetch(path, { ...options, headers, cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== "/api/auth/login") {
      handleLogout();
      throw new Error("Session expired. Please sign in again.");
    }
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function handleLogout() {
    state.token = "";
    sessionStorage.removeItem(TOKEN_KEY);
    if (state.pollTimer) clearInterval(state.pollTimer);
    el.loginOverlay.classList.remove("hidden");
  }

  function initChart() {
    if (typeof Chart === "undefined") return;
    state.chart = new Chart(el.dualVoltageChart.getContext("2d"), {
      type: "line",
      data: {
        labels: [],
        datasets: [
          {
            label: "Line 1 Voltage (V)",
            data: [],
            borderColor: "#3b82f6",
            backgroundColor: "rgba(59, 130, 246, 0.12)",
            borderWidth: 2.2,
            pointRadius: 1.5,
            tension: 0.25,
          },
          {
            label: "Line 2 Voltage (V)",
            data: [],
            borderColor: "#06b6d4",
            backgroundColor: "rgba(6, 182, 212, 0.12)",
            borderWidth: 2.2,
            pointRadius: 1.5,
            tension: 0.25,
          },
          {
            label: "12V Safety Threshold",
            data: [],
            borderColor: "#ef4444",
            borderDash: [6, 5],
            borderWidth: 1.5,
            pointRadius: 0,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 180 },
        plugins: {
          legend: { labels: { color: "#cbd5e1", font: { size: 11 } } },
        },
        scales: {
          x: { grid: { color: "rgba(148,163,184,0.08)" }, ticks: { color: "#94a3b8", maxTicksLimit: 8 } },
          y: { min: 0, suggestedMax: 20, grid: { color: "rgba(148,163,184,0.1)" }, ticks: { color: "#94a3b8", callback: (v) => `${v} V` } },
        },
      },
    });
  }

  function updateGauge(arcEl, volts) {
    if (volts === null || volts === undefined) {
      arcEl.style.strokeDashoffset = GAUGE_CIRCUMFERENCE.toFixed(2);
      return;
    }
    const ratio = Math.max(0, Math.min(1, volts / MAX_VOLTAGE_SCALE));
    arcEl.style.strokeDashoffset = (GAUGE_CIRCUMFERENCE * (1 - ratio)).toFixed(2);
  }

  function renderRelayPill(pillEl, val, online) {
    if (!online || typeof val !== "boolean") {
      pillEl.textContent = "--";
      pillEl.className = "relay-pill neutral";
      return;
    }
    pillEl.textContent = val ? "ON" : "OFF";
    pillEl.className = `relay-pill ${val ? "on" : "off"}`;
  }

  function renderTelemetry(data) {
    const online = Boolean(data.online && data.telemetry);
    const t = data.telemetry;
    const cmd = data.commands || { motor1: false, motor2: false };

    el.livePollDot.className = `status-dot ${online ? "online" : "offline"}`;
    el.headerEspDot.className = `status-dot ${online ? "online" : "offline"}`;
    el.headerEspBadge.textContent = online ? "Online" : "Offline";
    el.ovEspStatus.textContent = online ? "Online" : "Offline";
    el.sysOnline.textContent = online ? "Online" : "Offline";
    el.sysBackend.textContent = "Online";
    el.sysRedis.textContent = data.redisConnected ? "Connected" : "Error";
    el.sysDeviceId.textContent = data.deviceId;
    el.sidebarDeviceId.textContent = data.deviceId;
    el.headerLastSync.textContent = formatTime(data.serverTime);
    el.sysLastTelemetry.textContent = formatTime(data.lastSeenAt);
    el.sysAge.textContent = data.telemetryAgeMs !== null ? `${Math.round(data.telemetryAgeMs / 1000)}s` : "--";

    if (!online) {
      pushAlert("esp-status", `ESP32 '${data.deviceId}' is offline (>15s no telemetry).`, "fault");
      el.ovV1.textContent = "--";
      el.ovV2.textContent = "--";
      el.ovS1.textContent = "--";
      el.ovS1.className = "status-badge neutral";
      el.ovS2.textContent = "--";
      el.ovS2.className = "status-badge neutral";
      el.ovActiveMotors.textContent = "--";
      el.ovHealthyLines.textContent = "--";
      el.ovOverallCond.textContent = "System Condition: Offline";

      el.l1Voltage.textContent = "--";
      el.l2Voltage.textContent = "--";
      updateGauge(el.l1GaugeArc, null);
      updateGauge(el.l2GaugeArc, null);
      el.l1Badge.textContent = "--";
      el.l1Badge.className = "status-badge neutral";
      el.l2Badge.textContent = "--";
      el.l2Badge.className = "status-badge neutral";

      el.l1R1.textContent = "--";
      el.l1R2.textContent = "--";
      el.l1Motor1.textContent = "--";
      el.l2R3.textContent = "--";
      el.l2R4.textContent = "--";
      el.l2Motor2.textContent = "--";
      el.l1Updated.textContent = "--";
      el.l2Updated.textContent = "--";
      el.sysWifi.textContent = "Disconnected";
      el.sysUptime.textContent = "--";

      renderRelayPill(el.r1State, null, false);
      renderRelayPill(el.r2State, null, false);
      renderRelayPill(el.r3State, null, false);
      renderRelayPill(el.r4State, null, false);
    } else {
      pushAlert("esp-status", `ESP32 '${data.deviceId}' online.`, "success");

      el.ovV1.textContent = t.voltage1.toFixed(2);
      el.ovV2.textContent = t.voltage2.toFixed(2);
      el.ovS1.textContent = t.safe1 ? "SAFE" : "FAULT";
      el.ovS1.className = `status-badge ${t.safe1 ? "safe" : "fault"}`;
      el.ovS2.textContent = t.safe2 ? "SAFE" : "FAULT";
      el.ovS2.className = `status-badge ${t.safe2 ? "safe" : "fault"}`;

      const activeMotors = (t.motor1 ? 1 : 0) + (t.motor2 ? 1 : 0);
      const healthyLines = (t.safe1 ? 1 : 0) + (t.safe2 ? 1 : 0);
      el.ovActiveMotors.textContent = String(activeMotors);
      el.ovHealthyLines.textContent = String(healthyLines);
      el.ovMotorsSub.textContent = `M1: ${t.motor1 ? "ON" : "OFF"} | M2: ${t.motor2 ? "ON" : "OFF"}`;
      el.ovOverallCond.textContent =
        t.safe1 && t.safe2 ? "System Condition: NORMAL" : "System Condition: FAULT";

      el.l1Voltage.textContent = t.voltage1.toFixed(2);
      el.l2Voltage.textContent = t.voltage2.toFixed(2);
      updateGauge(el.l1GaugeArc, t.voltage1);
      updateGauge(el.l2GaugeArc, t.voltage2);

      el.l1Badge.textContent = t.safe1 ? "SAFE" : "FAULT (<12V)";
      el.l1Badge.className = `status-badge ${t.safe1 ? "safe" : "fault"}`;
      el.l2Badge.textContent = t.safe2 ? "SAFE" : "FAULT (<12V)";
      el.l2Badge.className = `status-badge ${t.safe2 ? "safe" : "fault"}`;

      el.l1R1.textContent = t.r1 ? "ON" : "OFF";
      el.l1R2.textContent = t.r2 ? "ON" : "OFF";
      el.l1Motor1.textContent = t.motor1 ? "ON" : "OFF";
      el.l2R3.textContent = t.r3 ? "ON" : "OFF";
      el.l2R4.textContent = t.r4 ? "ON" : "OFF";
      el.l2Motor2.textContent = t.motor2 ? "ON" : "OFF";
      el.l1Updated.textContent = formatTime(t.updatedAt);
      el.l2Updated.textContent = formatTime(t.updatedAt);

      el.sysWifi.textContent = t.wifiConnected ? "Connected" : "Disconnected";
      el.sysUptime.textContent = t.uptime !== null ? `${t.uptime}s` : "--";

      renderRelayPill(el.r1State, t.r1, true);
      renderRelayPill(el.r2State, t.r2, true);
      renderRelayPill(el.r3State, t.r3, true);
      renderRelayPill(el.r4State, t.r4, true);

      if (!t.safe1) pushAlert("l1-fault", `Line 1 low voltage (${t.voltage1.toFixed(2)}V < 12V).`, "fault");
      if (!t.safe2) pushAlert("l2-fault", `Line 2 low voltage (${t.voltage2.toFixed(2)}V < 12V).`, "fault");
    }

    // Requested vs Actual Motor States (never show ON unless confirmed by ESP32)
    el.m1Requested.textContent = cmd.motor1 ? "ON" : "OFF";
    el.m2Requested.textContent = cmd.motor2 ? "ON" : "OFF";
    el.m1Actual.textContent = online ? (t.motor1 ? "ON" : "OFF") : "--";
    el.m2Actual.textContent = online ? (t.motor2 ? "ON" : "OFF") : "--";

    el.m1ActualBadge.textContent = online ? `Actual: ${t.motor1 ? "ON" : "OFF"}` : "Actual: --";
    el.m1ActualBadge.className = `status-badge ${online ? (t.motor1 ? "safe" : "neutral") : "neutral"}`;
    el.m2ActualBadge.textContent = online ? `Actual: ${t.motor2 ? "ON" : "OFF"}` : "Actual: --";
    el.m2ActualBadge.className = `status-badge ${online ? (t.motor2 ? "safe" : "neutral") : "neutral"}`;

    const m1Blocked = online && cmd.motor1 && !t.safe1;
    const m2Blocked = online && cmd.motor2 && !t.safe2;
    el.m1ProtectionWarn.classList.toggle("hidden", !m1Blocked);
    el.m2ProtectionWarn.classList.toggle("hidden", !m2Blocked);
    if (m1Blocked) pushAlert("m1-block", "Motor 1 ON rejected due to Line 1 low voltage (<12V).", "warn");
    if (m2Blocked) pushAlert("m2-block", "Motor 2 ON rejected due to Line 2 low voltage (<12V).", "warn");

    // Chart update
    if (!state.chartPaused && state.chart && Array.isArray(data.history)) {
      const pts = data.history.slice(-60);
      state.chart.data.labels = pts.map((p) => formatTime(p.ts));
      state.chart.data.datasets[0].data = pts.map((p) => p.voltage1);
      state.chart.data.datasets[1].data = pts.map((p) => p.voltage2);
      state.chart.data.datasets[2].data = pts.map(() => MIN_SAFE_VOLTAGE);
      state.chart.update();
    }
  }

  async function pollTelemetry() {
    if (!state.token || state.pollInFlight) return;
    state.pollInFlight = true;
    try {
      const data = await apiFetch(`/api/telemetry?deviceId=${encodeURIComponent(state.settings.deviceId)}`);
      renderTelemetry(data);
    } catch (err) {
      el.sysBackend.textContent = "Error";
      pushAlert("poll-err", `Telemetry error: ${err.message}`, "fault");
    } finally {
      state.pollInFlight = false;
    }
  }

  async function sendMotorCommand(motor, desiredState) {
    el.cmdPendingBadge.classList.remove("hidden");
    el.m1OnBtn.disabled = true;
    el.m1OffBtn.disabled = true;
    el.m2OnBtn.disabled = true;
    el.m2OffBtn.disabled = true;

    try {
      await apiFetch("/api/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: state.settings.deviceId,
          motor,
          state: desiredState,
        }),
      });
      el.motorConfirmMsg.textContent = `Motor ${motor} ${desiredState ? "ON" : "OFF"} command queued in Redis. Waiting for ESP32 confirmation.`;
      el.motorConfirmMsg.className = "command-notice success";
      el.motorConfirmMsg.classList.remove("hidden");
      pushAlert(null, `Motor ${motor} ${desiredState ? "ON" : "OFF"} command sent.`, "info");
      await pollTelemetry();
    } catch (err) {
      el.motorConfirmMsg.textContent = `Command failed: ${err.message}`;
      el.motorConfirmMsg.className = "command-notice error";
      el.motorConfirmMsg.classList.remove("hidden");
    } finally {
      el.cmdPendingBadge.classList.add("hidden");
      el.m1OnBtn.disabled = false;
      el.m1OffBtn.disabled = false;
      el.m2OnBtn.disabled = false;
      el.m2OffBtn.disabled = false;
    }
  }

  function requestMotorOn(motor) {
    state.pendingConfirm = motor;
    el.confirmMessage.textContent = `Confirm turning Motor ${motor} ON? ESP32 will only energize the motor if Line ${motor} voltage is >= 12.0 V.`;
    el.confirmModal.classList.remove("hidden");
  }

  function startPolling() {
    if (state.pollTimer) clearInterval(state.pollTimer);
    pollTelemetry();
    state.pollTimer = setInterval(pollTelemetry, state.settings.pollSec * 1000);
  }

  function bindEvents() {
    setInterval(() => {
      const now = new Date();
      el.headerClockDate.textContent = now.toLocaleDateString();
      el.headerClockTime.textContent = now.toLocaleTimeString([], { hour12: false });
    }, 1000);

    el.openSidebarBtn.addEventListener("click", () => {
      el.sidebar.classList.add("open");
      el.sidebarBackdrop.classList.add("visible");
    });
    const closeSidebar = () => {
      el.sidebar.classList.remove("open");
      el.sidebarBackdrop.classList.remove("visible");
    };
    el.closeSidebarBtn.addEventListener("click", closeSidebar);
    el.sidebarBackdrop.addEventListener("click", closeSidebar);
    el.navLinks.forEach((l) => l.addEventListener("click", () => { if (window.innerWidth <= 900) closeSidebar(); }));

    el.loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      el.loginError.classList.add("hidden");
      try {
        const res = await apiFetch("/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password: el.loginPasswordInput.value }),
        });
        state.token = res.token;
        sessionStorage.setItem(TOKEN_KEY, res.token);
        el.loginPasswordInput.value = "";
        el.loginOverlay.classList.add("hidden");
        startPolling();
      } catch (err) {
        el.loginError.textContent = err.message;
        el.loginError.classList.remove("hidden");
      }
    });

    el.logoutBtn.addEventListener("click", handleLogout);

    el.m1OnBtn.addEventListener("click", () => requestMotorOn(1));
    el.m2OnBtn.addEventListener("click", () => requestMotorOn(2));
    el.m1OffBtn.addEventListener("click", () => sendMotorCommand(1, false));
    el.m2OffBtn.addEventListener("click", () => sendMotorCommand(2, false));

    el.confirmCancelBtn.addEventListener("click", () => {
      state.pendingConfirm = null;
      el.confirmModal.classList.add("hidden");
    });
    el.confirmProceedBtn.addEventListener("click", () => {
      const m = state.pendingConfirm;
      state.pendingConfirm = null;
      el.confirmModal.classList.add("hidden");
      if (m === 1 || m === 2) sendMotorCommand(m, true);
    });

    el.pauseChartBtn.addEventListener("click", () => {
      state.chartPaused = !state.chartPaused;
      el.pauseChartBtn.textContent = state.chartPaused ? "Resume Chart" : "Pause Chart";
    });

    el.clearAlertsBtn.addEventListener("click", () => {
      el.alertsFeed.innerHTML = "";
      state.prevAlertState = {};
    });

    el.settingsForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const deviceId = el.deviceIdInput.value.trim();
      const pollSec = Number.parseInt(el.pollIntervalInput.value, 10) || 2;
      state.settings = { deviceId, pollSec: Math.max(2, Math.min(30, pollSec)) };
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
      startPolling();
      pushAlert(null, `Settings updated: ${deviceId} (${state.settings.pollSec}s).`, "info");
    });
  }

  async function init() {
    if (typeof lucide !== "undefined") lucide.createIcons();
    el.l1GaugeArc.style.strokeDasharray = GAUGE_CIRCUMFERENCE.toFixed(2);
    el.l2GaugeArc.style.strokeDasharray = GAUGE_CIRCUMFERENCE.toFixed(2);
    el.deviceIdInput.value = state.settings.deviceId;
    el.pollIntervalInput.value = String(state.settings.pollSec);

    initChart();
    bindEvents();

    if (state.token) {
      try {
        await apiFetch("/api/auth/verify");
        el.loginOverlay.classList.add("hidden");
        startPolling();
      } catch {
        handleLogout();
      }
    }
  }

  document.addEventListener("DOMContentLoaded", init);
})();
