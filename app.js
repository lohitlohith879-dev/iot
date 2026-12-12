(() => {
  "use strict";

  const STORAGE_KEY_SETTINGS = "heliopulse_cloud_settings_v1";
  const MAX_HISTORY_POINTS = 60;
  const MAX_VOLTAGE_SCALE = 25;
  const FETCH_TIMEOUT_MS = 6500;

  function getDefaultBackendUrl() {
    const host = window.location.hostname;
    if (host === "localhost" || host === "127.0.0.1") {
      return window.location.origin;
    }
    // On Vercel production, default to same-origin only if rewritten or user-configured Render URL
    return "";
  }

  function loadSettings() {
    const defaults = {
      backendUrl: getDefaultBackendUrl(),
      deviceId: "HELIOPULSE_ESP32_01",
      refreshIntervalSec: 2,
    };
    try {
      const raw = localStorage.getItem(STORAGE_KEY_SETTINGS);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      return {
        backendUrl:
          typeof parsed.backendUrl === "string" && parsed.backendUrl.trim()
            ? parsed.backendUrl.trim().replace(/\/+$/, "")
            : defaults.backendUrl,
        deviceId:
          typeof parsed.deviceId === "string" && parsed.deviceId.trim()
            ? parsed.deviceId.trim()
            : defaults.deviceId,
        refreshIntervalSec:
          Number.isInteger(parsed.refreshIntervalSec) &&
            parsed.refreshIntervalSec >= 1 &&
            parsed.refreshIntervalSec <= 60
            ? parsed.refreshIntervalSec
            : defaults.refreshIntervalSec,
      };
    } catch {
      return defaults;
    }
  }

  function saveSettings(settings) {
    localStorage.setItem(STORAGE_KEY_SETTINGS, JSON.stringify(settings));
  }

  const state = {
    settings: loadSettings(),
    backendOnline: false,
    redisConnected: false,
    esp32Online: false,
    relayState: null,
    relayPending: false,
    voltage: null,
    minVoltage: null,
    maxVoltage: null,
    sumVoltage: 0,
    totalReadings: 0,
    lastUpdate: null,
    lastPlottedTs: null,
    historyLabels: [],
    historyValues: [],
    pollTimerId: null,
    pollInFlight: false,
    activeRequests: 0,
  };

  const el = {
    sidebar: document.getElementById("sidebar"),
    sidebarBackdrop: document.getElementById("sidebarBackdrop"),
    openSidebarBtn: document.getElementById("openSidebarBtn"),
    closeSidebarBtn: document.getElementById("closeSidebarBtn"),
    navLinks: document.querySelectorAll(".nav-link"),

    connectionSettingsForm: document.getElementById("connectionSettingsForm"),
    backendUrlInput: document.getElementById("backendUrlInput"),
    deviceIdInput: document.getElementById("deviceIdInput"),
    refreshIntervalInput: document.getElementById("refreshIntervalInput"),
    settingsFeedback: document.getElementById("settingsFeedback"),
    sidebarPollingRate: document.getElementById("sidebarPollingRate"),
    sidebarBufferCount: document.getElementById("sidebarBufferCount"),

    apiLoadingIndicator: document.getElementById("apiLoadingIndicator"),
    apiLoadingText: document.getElementById("apiLoadingText"),
    headerStatusDot: document.getElementById("headerStatusDot"),
    headerConnectionText: document.getElementById("headerConnectionText"),
    headerLastUpdate: document.getElementById("headerLastUpdate"),

    alertBanner: document.getElementById("alertBanner"),
    alertMessage: document.getElementById("alertMessage"),
    retryConnectionBtn: document.getElementById("retryConnectionBtn"),

    voltageLiveBadge: document.getElementById("voltageLiveBadge"),
    voltageLiveText: document.getElementById("voltageLiveText"),
    voltageGaugeArc: document.getElementById("voltageGaugeArc"),
    voltageValue: document.getElementById("voltageValue"),
    voltageTier: document.getElementById("voltageTier"),
    voltagePercentLabel: document.getElementById("voltagePercentLabel"),
    voltageProgressBar: document.getElementById("voltageProgressBar"),
    voltageBarFill: document.getElementById("voltageBarFill"),
    minVoltage: document.getElementById("minVoltage"),
    cardAvgVoltage: document.getElementById("cardAvgVoltage"),
    maxVoltage: document.getElementById("maxVoltage"),
    totalReadingsCount: document.getElementById("totalReadingsCount"),
    resetStatsBtn: document.getElementById("resetStatsBtn"),

    relayConnPill: document.getElementById("relayConnPill"),
    relayStatusCard: document.getElementById("relayStatusCard"),
    relayStateBadge: document.getElementById("relayStateBadge"),
    relayStateDesc: document.getElementById("relayStateDesc"),
    relayOnBtn: document.getElementById("relayOnBtn"),
    relayOffBtn: document.getElementById("relayOffBtn"),
    relayNotification: document.getElementById("relayNotification"),
    relayLastEndpoint: document.getElementById("relayLastEndpoint"),

    graphSubtitle: document.getElementById("graphSubtitle"),
    avgVoltage: document.getElementById("avgVoltage"),
    windowCount: document.getElementById("windowCount"),
    clearGraphBtn: document.getElementById("clearGraphBtn"),
    voltageChartCanvas: document.getElementById("voltageChart"),

    deviceConnBadge: document.getElementById("deviceConnBadge"),
    cardDeviceName: document.getElementById("cardDeviceName"),
    cardDeviceIp: document.getElementById("cardDeviceIp"),
    cardDeviceUptime: document.getElementById("cardDeviceUptime"),
    cardLastUpdate: document.getElementById("cardLastUpdate"),

    rssiBars: document.getElementById("rssiBars"),
    cardWifiDot: document.getElementById("cardWifiDot"),
    cardWifiStatus: document.getElementById("cardWifiStatus"),
    cardWifiRssi: document.getElementById("cardWifiRssi"),
    cardWifiQuality: document.getElementById("cardWifiQuality"),
    cardRedisStatus: document.getElementById("cardRedisStatus"),

    sysBackendDot: document.getElementById("sysBackendDot"),
    sysBackendStatus: document.getElementById("sysBackendStatus"),
    sysRedisStatus: document.getElementById("sysRedisStatus"),
    sysBaseUrl: document.getElementById("sysBaseUrl"),
    sysWifiDot: document.getElementById("sysWifiDot"),
    sysWifiStatus: document.getElementById("sysWifiStatus"),
    sysLastUpdate: document.getElementById("sysLastUpdate"),
    sysRelayStatus: document.getElementById("sysRelayStatus"),
  };

  const GAUGE_CIRCUMFERENCE = 2 * Math.PI * 74;
  let voltageChart = null;
  let relayNoticeTimer = null;

  function formatTime(ms) {
    if (!ms) return "N/A";
    return new Date(ms).toLocaleTimeString([], {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function formatUptime(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return "N/A";
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m ${String(rem).padStart(2, "0")}s`;
    if (m > 0) return `${m}m ${String(rem).padStart(2, "0")}s`;
    return `${rem}s`;
  }

  function getRssiMeta(rssi) {
    if (rssi === null || rssi === undefined || !Number.isFinite(rssi)) {
      return { text: "N/A", quality: "N/A", bars: 0, tierClass: "" };
    }
    if (rssi >= -55) return { text: `${rssi} dBm`, quality: "Excellent", bars: 4, tierClass: "good" };
    if (rssi >= -67) return { text: `${rssi} dBm`, quality: "Good", bars: 3, tierClass: "good" };
    if (rssi >= -78) return { text: `${rssi} dBm`, quality: "Fair", bars: 2, tierClass: "fair" };
    return { text: `${rssi} dBm`, quality: "Weak", bars: 1, tierClass: "weak" };
  }

  function beginLoading(label) {
    state.activeRequests += 1;
    el.apiLoadingText.textContent = label || "Syncing...";
    el.apiLoadingIndicator.classList.remove("hidden");
  }

  function endLoading() {
    state.activeRequests = Math.max(0, state.activeRequests - 1);
    if (state.activeRequests === 0) el.apiLoadingIndicator.classList.add("hidden");
  }

  function showRelayNotification(message, type) {
    if (relayNoticeTimer) clearTimeout(relayNoticeTimer);
    el.relayNotification.textContent = message;
    el.relayNotification.className = `relay-notification ${type}`;
    el.relayNotification.classList.remove("hidden");
    relayNoticeTimer = setTimeout(() => {
      el.relayNotification.classList.add("hidden");
    }, 5000);
  }

  async function fetchJson(url, options = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        ...options,
        cache: "no-store",
        signal: controller.signal,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const err = new Error(body.error || `HTTP ${response.status}`);
        err.status = response.status;
        err.body = body;
        throw err;
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }

  function initChart() {
    if (typeof Chart === "undefined") return;
    const ctx = el.voltageChartCanvas.getContext("2d");
    const gradient = ctx.createLinearGradient(0, 0, 0, 300);
    gradient.addColorStop(0, "rgba(56, 189, 248, 0.35)");
    gradient.addColorStop(0.55, "rgba(34, 197, 94, 0.14)");
    gradient.addColorStop(1, "rgba(15, 23, 42, 0)");

    voltageChart = new Chart(ctx, {
      type: "line",
      data: {
        labels: state.historyLabels,
        datasets: [
          {
            label: "Solar Voltage (V)",
            data: state.historyValues,
            borderColor: "#38bdf8",
            backgroundColor: gradient,
            borderWidth: 2.5,
            pointRadius: 2.5,
            pointHoverRadius: 6,
            pointBackgroundColor: "#facc15",
            fill: true,
            tension: 0.3,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 240 },
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: "rgba(15, 23, 42, 0.95)",
            borderColor: "rgba(56, 189, 248, 0.45)",
            borderWidth: 1,
            callbacks: {
              label: (item) => `Voltage: ${Number(item.parsed.y).toFixed(2)} V`,
            },
          },
        },
        scales: {
          x: {
            grid: { color: "rgba(148, 163, 184, 0.1)" },
            ticks: { color: "#94a3b8", maxTicksLimit: 8, font: { family: "JetBrains Mono", size: 11 } },
          },
          y: {
            min: 0,
            suggestedMax: 22,
            grid: { color: "rgba(148, 163, 184, 0.12)" },
            ticks: { color: "#94a3b8", callback: (v) => `${v} V`, font: { family: "JetBrains Mono", size: 11 } },
          },
        },
      },
    });
  }

  function pushGraphPoint(timeLabel, voltage) {
    state.historyLabels.push(timeLabel);
    state.historyValues.push(Number(voltage.toFixed(2)));
    if (state.historyLabels.length > MAX_HISTORY_POINTS) {
      state.historyLabels.shift();
      state.historyValues.shift();
    }
    const count = state.historyValues.length;
    el.windowCount.textContent = `${count} / ${MAX_HISTORY_POINTS}`;
    el.sidebarBufferCount.textContent = `${count} / ${MAX_HISTORY_POINTS}`;
    if (count > 0) {
      const avg = state.historyValues.reduce((a, b) => a + b, 0) / count;
      el.avgVoltage.textContent = `${avg.toFixed(2)} V`;
    } else {
      el.avgVoltage.textContent = "N/A";
    }
    if (voltageChart) voltageChart.update();
  }

  function hydrateHistory(historyArr) {
    if (!Array.isArray(historyArr) || state.historyValues.length > 0 || historyArr.length === 0) {
      return;
    }
    for (const item of historyArr.slice(-MAX_HISTORY_POINTS)) {
      if (typeof item.voltage === "number") {
        state.historyLabels.push(formatTime(item.ts));
        state.historyValues.push(Number(item.voltage.toFixed(2)));
      }
    }
    const count = state.historyValues.length;
    el.windowCount.textContent = `${count} / ${MAX_HISTORY_POINTS}`;
    el.sidebarBufferCount.textContent = `${count} / ${MAX_HISTORY_POINTS}`;
    if (count > 0) {
      const avg = state.historyValues.reduce((a, b) => a + b, 0) / count;
      el.avgVoltage.textContent = `${avg.toFixed(2)} V`;
    }
    if (voltageChart) voltageChart.update();
  }

  function renderVoltage(voltage) {
    const clamped = Math.max(0, Math.min(MAX_VOLTAGE_SCALE, voltage));
    const ratio = clamped / MAX_VOLTAGE_SCALE;
    const pct = Math.round(ratio * 100);
    const dashOffset = GAUGE_CIRCUMFERENCE * (1 - ratio);

    el.voltageValue.textContent = voltage.toFixed(2);
    el.voltageGaugeArc.style.strokeDashoffset = dashOffset.toFixed(2);
    el.voltageBarFill.style.width = `${pct}%`;
    el.voltagePercentLabel.textContent = `${pct}%`;
    el.voltageProgressBar.setAttribute("aria-valuenow", voltage.toFixed(2));

    let tier = "Low Output";
    if (voltage >= 16.5) tier = "Peak Solar";
    else if (voltage >= 11.5) tier = "Charging";
    else if (voltage >= 4.0) tier = "Low Light";
    el.voltageTier.textContent = tier;

    if (state.minVoltage === null || voltage < state.minVoltage) state.minVoltage = voltage;
    if (state.maxVoltage === null || voltage > state.maxVoltage) state.maxVoltage = voltage;
    state.sumVoltage += voltage;
    state.totalReadings += 1;

    el.minVoltage.textContent = state.minVoltage.toFixed(2);
    el.cardAvgVoltage.textContent = (state.sumVoltage / state.totalReadings).toFixed(2);
    el.maxVoltage.textContent = state.maxVoltage.toFixed(2);
    el.totalReadingsCount.textContent = String(state.totalReadings);
  }

  function clearLiveVoltage(tierText) {
    state.voltage = null;
    el.voltageValue.textContent = "N/A";
    el.voltageGaugeArc.style.strokeDashoffset = GAUGE_CIRCUMFERENCE.toFixed(2);
    el.voltageBarFill.style.width = "0%";
    el.voltagePercentLabel.textContent = "0%";
    el.voltageTier.textContent = tierText;
  }

  function renderRelay(relayStr, syncLabel, known = true) {
    const norm = known && typeof relayStr === "string" ? relayStr.trim().toUpperCase() : null;
    if (!known || (norm !== "ON" && norm !== "OFF")) {
      state.relayState = null;
      el.relayStatusCard.classList.remove("is-on");
      el.relayStateBadge.textContent = "N/A";
      el.relayStateDesc.textContent = "Awaiting ESP32 confirmation";
      el.relayOnBtn.classList.remove("active-state");
      el.relayOffBtn.classList.remove("active-state");
    } else {
      const isOn = norm === "ON";
      state.relayState = norm;
      el.relayStatusCard.classList.toggle("is-on", isOn);
      el.relayStateBadge.textContent = norm;
      el.relayStateDesc.textContent = isOn
        ? "GPIO26 = LOW (Load Powered)"
        : "GPIO26 = HIGH (Load Disconnected)";
      el.relayOnBtn.classList.toggle("active-state", isOn);
      el.relayOffBtn.classList.toggle("active-state", !isOn);
    }

    el.relayConnPill.textContent = syncLabel;
    el.relayConnPill.classList.toggle("connected", state.esp32Online && known);
    el.sysRelayStatus.textContent = syncLabel;
  }

  function renderDeviceAndWifi(data) {
    if (!data || !state.esp32Online) {
      el.deviceConnBadge.textContent = "Offline";
      el.deviceConnBadge.classList.remove("connected");
      el.cardDeviceName.textContent = "N/A";
      el.cardDeviceIp.textContent = "N/A";
      el.cardDeviceUptime.textContent = "N/A";
      el.cardLastUpdate.textContent = state.lastUpdate || "N/A";
      el.cardWifiDot.className = "status-dot offline";
      el.cardWifiStatus.textContent = "Disconnected";
      el.cardWifiRssi.textContent = "N/A";
      el.cardWifiQuality.textContent = "N/A";
      el.rssiBars.querySelectorAll(".rssi-bar").forEach((b) => {
        b.className = b.className.replace(/\b(active|good|fair|weak)\b/g, "").trim();
      });
      return;
    }

    el.deviceConnBadge.textContent = "Connected";
    el.deviceConnBadge.classList.add("connected");
    el.cardDeviceName.textContent = data.deviceId || state.settings.deviceId;
    el.cardDeviceIp.textContent = data.ip || "N/A";
    el.cardDeviceUptime.textContent = formatUptime(data.uptime);
    el.cardLastUpdate.textContent = state.lastUpdate || "N/A";

    const rssiMeta = getRssiMeta(data.rssi);
    el.cardWifiDot.className = "status-dot online";
    el.cardWifiStatus.textContent = data.wifi || "Connected";
    el.cardWifiRssi.textContent = rssiMeta.text;
    el.cardWifiQuality.textContent = rssiMeta.quality;

    el.rssiBars.querySelectorAll(".rssi-bar").forEach((bar, idx) => {
      bar.classList.remove("active", "good", "fair", "weak");
      if (idx < rssiMeta.bars && rssiMeta.tierClass) {
        bar.classList.add("active", rssiMeta.tierClass);
      }
    });
  }

  function renderSettingsMeta() {
    el.sidebarPollingRate.textContent = `${state.settings.refreshIntervalSec.toFixed(1)} s`;
    el.graphSubtitle.textContent = `Rolling 60-reading telemetry window (${state.settings.refreshIntervalSec} s interval)`;
    el.sysBaseUrl.textContent = state.settings.backendUrl || "Not configured";
  }

  async function pollBackend() {
    if (!state.settings.backendUrl) {
      state.backendOnline = false;
      state.esp32Online = false;
      el.headerConnectionText.textContent = "Not Configured";
      el.alertMessage.textContent = "Enter your Render Backend URL in the sidebar and click Save & Connect.";
      el.alertBanner.classList.remove("hidden");
      clearLiveVoltage("Not Configured");
      renderRelay(null, "Disconnected", false);
      renderDeviceAndWifi(null);
      return;
    }

    if (state.pollInFlight) return;
    state.pollInFlight = true;
    beginLoading("Syncing...");

    try {
      const health = await fetchJson(
        `${state.settings.backendUrl}/api/health?deviceId=${encodeURIComponent(state.settings.deviceId)}`
      );

      state.backendOnline = true;
      state.redisConnected = Boolean(health.redisConnected);

      el.sysBackendDot.className = "status-dot online";
      el.sysBackendStatus.textContent = "Online (Render)";
      el.sysRedisStatus.textContent = state.redisConnected
        ? "Connected (Mumbai)"
        : `Error: ${health.redisError || "Not configured"}`;
      el.cardRedisStatus.textContent = state.redisConnected ? "Connected (Mumbai)" : "Error";

      const data = await fetchJson(
        `${state.settings.backendUrl}/api/data?deviceId=${encodeURIComponent(state.settings.deviceId)}`
      );

      state.esp32Online = Boolean(data.online);
      const timeStr = formatTime(data.updatedAt);
      state.lastUpdate = timeStr;

      el.headerStatusDot.className = "status-dot online";
      el.headerConnectionText.textContent = "Online";
      el.sysWifiDot.className = "status-dot online";
      el.sysWifiStatus.textContent = "Connected (Live)";
      el.voltageLiveBadge.classList.remove("paused");
      el.voltageLiveText.textContent = `LIVE ${state.settings.refreshIntervalSec}s`;
      el.alertBanner.classList.add("hidden");

      el.headerLastUpdate.textContent = timeStr;
      el.sysLastUpdate.textContent = timeStr;

      renderVoltage(Number(data.voltage));
      if (!state.relayPending) {
        renderRelay(data.relay, "Synchronized", true);
      }
      renderDeviceAndWifi(data);

      hydrateHistory(data.history);
      if (data.updatedAt && data.updatedAt !== state.lastPlottedTs) {
        state.lastPlottedTs = data.updatedAt;
        pushGraphPoint(timeStr, Number(data.voltage));
      }
    } catch (err) {
      state.esp32Online = false;
      const isOffline503 = err.status === 503;

      if (!isOffline503) {
        state.backendOnline = false;
        el.sysBackendDot.className = "status-dot offline";
        el.sysBackendStatus.textContent = "Unreachable";
      }

      el.headerStatusDot.className = "status-dot offline";
      el.headerConnectionText.textContent = "Offline";
      el.sysWifiDot.className = "status-dot offline";
      el.sysWifiStatus.textContent = "Offline";
      el.voltageLiveBadge.classList.add("paused");
      el.voltageLiveText.textContent = "OFFLINE";

      el.alertMessage.textContent = err.message || "Unable to reach HelioPulse backend.";
      el.alertBanner.classList.remove("hidden");

      clearLiveVoltage("Offline");
      renderRelay(null, "Disconnected", false);
      renderDeviceAndWifi(null);
    } finally {
      state.pollInFlight = false;
      endLoading();
    }
  }

  async function sendRelayCommand(targetState) {
    if (!state.settings.backendUrl || state.relayPending) return;

    state.relayPending = true;
    el.relayOnBtn.disabled = true;
    el.relayOffBtn.disabled = true;
    el.relayConnPill.textContent = `Sending ${targetState}...`;
    el.relayLastEndpoint.textContent = `POST /api/relay (${targetState})`;
    beginLoading(`Relay ${targetState}...`);

    try {
      const res = await fetchJson(`${state.settings.backendUrl}/api/relay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: state.settings.deviceId,
          state: targetState,
        }),
      });

      if (res.confirmed) {
        state.esp32Online = true;
        renderRelay(res.relay, "Confirmed", true);
        if (typeof res.voltage === "number") renderVoltage(res.voltage);
        showRelayNotification(`ESP32 confirmed GPIO26 relay ${res.relay}.`, "success");
      }
    } catch (err) {
      showRelayNotification(`Relay command failed: ${err.message}`, "error");
      pollBackend();
    } finally {
      state.relayPending = false;
      el.relayOnBtn.disabled = false;
      el.relayOffBtn.disabled = false;
      endLoading();
    }
  }

  function startPolling() {
    if (state.pollTimerId) clearInterval(state.pollTimerId);
    renderSettingsMeta();
    pollBackend();
    state.pollTimerId = setInterval(pollBackend, state.settings.refreshIntervalSec * 1000);
  }

  function bindEvents() {
    const openSidebar = () => {
      el.sidebar.classList.add("open");
      el.sidebarBackdrop.classList.add("visible");
    };
    const closeSidebar = () => {
      el.sidebar.classList.remove("open");
      el.sidebarBackdrop.classList.remove("visible");
    };

    el.openSidebarBtn.addEventListener("click", openSidebar);
    el.closeSidebarBtn.addEventListener("click", closeSidebar);
    el.sidebarBackdrop.addEventListener("click", closeSidebar);

    el.navLinks.forEach((link) => {
      link.addEventListener("click", () => {
        el.navLinks.forEach((item) => item.classList.remove("active"));
        link.classList.add("active");
        if (window.innerWidth <= 900) closeSidebar();
      });
    });

    el.connectionSettingsForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const backendUrl = el.backendUrlInput.value.trim().replace(/\/+$/, "");
      const deviceId = el.deviceIdInput.value.trim();
      const refreshIntervalSec = Number.parseInt(el.refreshIntervalInput.value, 10);

      if (!/^https?:\/\/.+/.test(backendUrl)) {
        el.settingsFeedback.textContent = "Enter a valid Render backend URL (https://...).";
        el.settingsFeedback.classList.add("error");
        return;
      }
      if (!/^[a-zA-Z0-9_-]{2,48}$/.test(deviceId)) {
        el.settingsFeedback.textContent = "Invalid Device ID format.";
        el.settingsFeedback.classList.add("error");
        return;
      }
      if (!Number.isInteger(refreshIntervalSec) || refreshIntervalSec < 1 || refreshIntervalSec > 60) {
        el.settingsFeedback.textContent = "Refresh must be 1–60 seconds.";
        el.settingsFeedback.classList.add("error");
        return;
      }

      state.settings = { backendUrl, deviceId, refreshIntervalSec };
      saveSettings(state.settings);
      el.settingsFeedback.textContent = `Connected target saved (${deviceId}).`;
      el.settingsFeedback.classList.remove("error");
      startPolling();
    });

    el.relayOnBtn.addEventListener("click", () => sendRelayCommand("ON"));
    el.relayOffBtn.addEventListener("click", () => sendRelayCommand("OFF"));
    el.retryConnectionBtn.addEventListener("click", pollBackend);

    el.resetStatsBtn.addEventListener("click", () => {
      state.minVoltage = state.voltage;
      state.maxVoltage = state.voltage;
      state.sumVoltage = state.voltage !== null ? state.voltage : 0;
      state.totalReadings = state.voltage !== null ? 1 : 0;
      el.minVoltage.textContent = state.minVoltage !== null ? state.minVoltage.toFixed(2) : "N/A";
      el.cardAvgVoltage.textContent = state.voltage !== null ? state.voltage.toFixed(2) : "N/A";
      el.maxVoltage.textContent = state.maxVoltage !== null ? state.maxVoltage.toFixed(2) : "N/A";
      el.totalReadingsCount.textContent = String(state.totalReadings);
    });

    el.clearGraphBtn.addEventListener("click", () => {
      state.historyLabels.length = 0;
      state.historyValues.length = 0;
      el.windowCount.textContent = `0 / ${MAX_HISTORY_POINTS}`;
      el.sidebarBufferCount.textContent = `0 / ${MAX_HISTORY_POINTS}`;
      el.avgVoltage.textContent = "N/A";
      if (voltageChart) voltageChart.update();
    });
  }

  function init() {
    el.backendUrlInput.value = state.settings.backendUrl;
    el.deviceIdInput.value = state.settings.deviceId;
    el.refreshIntervalInput.value = String(state.settings.refreshIntervalSec);
    el.voltageGaugeArc.style.strokeDasharray = GAUGE_CIRCUMFERENCE.toFixed(2);
    el.voltageGaugeArc.style.strokeDashoffset = GAUGE_CIRCUMFERENCE.toFixed(2);

    initChart();
    bindEvents();
    renderRelay(null, "Disconnected", false);
    renderDeviceAndWifi(null);
    startPolling();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
