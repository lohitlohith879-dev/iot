(() => {
  "use strict";

  const DEVICE_ID = "esp32-dual-line-01";
  const TOKEN_KEY = "fiveline_auth_token";
  const SETTINGS_KEY = "fiveline_settings";
  const MIN_SAFE_V = 12.0;

  let authToken = sessionStorage.getItem(TOKEN_KEY) || "";
  let pollTimer = null;
  let ws = null;
  let socket = null;
  let kvItems = [];
  let wsReconnectTimer = null;
  let chartPaused = false;
  let activeRange = "1m";
  let pendingConfirmMotor = null;
  let voltageChart = null;
  let prevVoltages = [null, null, null, null, null, null, null];
  let lastOnlineState = null;
  let lastFaultKey = "";
  let lastAdsState = null;
  let lastRelays = { r1: null, r2: null, r3: null, r4: null };
  let packetCount = 0;
  let commFailures = 0;
  const alerts = [];

  const settings = (() => {
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
      return {
        timeoutSec: Math.min(120, Math.max(5, Number(saved.timeoutSec) || 5)),
        pollSec: Math.min(30, Math.max(1, Number(saved.pollSec) || 1)),
      };
    } catch {
      return { timeoutSec: 5, pollSec: 1 };
    }
  })();

  const $ = (id) => document.getElementById(id);

  function fmtTime(ts) {
    if (!ts) return "--";
    return new Date(ts).toLocaleTimeString([], { hour12: false });
  }

  function fmtUptime(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return "--";
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return `${h}h ${m}m ${s}s`;
  }

  function addAlert(severity, message) {
    const now = fmtTime(Date.now());
    alerts.unshift({ severity, message, time: now });
    if (alerts.length > 50) alerts.pop();
    renderAlerts();
  }

  function renderAlerts() {
    const list = $("alerts-list");
    if (!list) return;
    if (!alerts.length) {
      list.innerHTML = '<li class="alert-empty">No alerts recorded yet.</li>';
      return;
    }
    list.innerHTML = alerts
      .map(
        (a) =>
          `<li class="alert-item alert-${a.severity}"><span class="mono">[${a.time}]</span> <strong>${a.severity.toUpperCase()}</strong> — ${a.message}</li>`
      )
      .join("");
  }

  function setBadge(el, text, cls) {
    if (!el) return;
    el.textContent = text;
    el.className = `badge ${cls}`;
  }

  async function apiFetch(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    const res = await fetch(url, { ...opts, headers });
    if (res.status === 401) {
      logout();
      throw new Error("Session expired.");
    }
    return res;
  }

  function showApp() {
    $("login-overlay").classList.add("hidden");
    $("app-shell").classList.remove("hidden");
    if (window.lucide) window.lucide.createIcons();
    initChart();
    connectSocketIO();
    connectWebSocket();
    loadKvData();
    startPolling();
  }

  function connectSocketIO() {
    if (!window.io || (socket && socket.connected)) return;
    socket = window.io({ auth: { token: authToken } });
    socket.on("connect", () => {
      $("perf-ws").textContent = "Socket.IO Connected";
      setBadge($("perf-ws-badge"), "Socket.IO: Live", "badge-safe");
    });
    socket.on("telemetry", (msg) => {
      if (msg && msg.telemetry) {
        packetCount += 1;
        $("perf-pkts").textContent = String(packetCount);
        renderTelemetry({
          deviceId: msg.deviceId,
          online: true,
          telemetryAgeMs: msg.telemetry.updatedAt ? Math.max(0, Date.now() - msg.telemetry.updatedAt) : 0,
          telemetry: msg.telemetry,
          commands: { relay1: Boolean(msg.telemetry.manualRelay1Request), relay3: Boolean(msg.telemetry.manualRelay3Request) },
          redisConnected: true,
          serverTime: Date.now(),
        });
      }
    });
    socket.on("iot:update", (evt) => {
      if (evt?.type === "kv_update" || evt?.type === "kv_delete") loadKvData();
    });
    socket.on("command_ack", (ack) => addAlert("info", `Command ${ack?.command_id || ""} ${ack?.status || "acked"}.`));
    socket.on("device_offline", () => addAlert("critical", "ESP32 offline."));
    socket.on("device_online", () => addAlert("info", "ESP32 online."));
  }

  async function loadKvData() {
    try {
      const res = await apiFetch(`/api/kv/${DEVICE_ID}`);
      if (!res.ok) return;
      const data = await res.json();
      kvItems = Array.isArray(data.items) ? data.items : [];
      renderKvList();
    } catch {
      // ignore if Redis unavailable
    }
  }

  function renderKvList() {
    const el = $("kv-list");
    if (!el) return;
    const q = ($("kv-search")?.value || "").trim().toLowerCase();
    const tf = $("kv-type-filter")?.value || "all";
    const filtered = kvItems.filter((item) => {
      if (q && !String(item.key).toLowerCase().includes(q)) return false;
      if (tf !== "all" && item.type !== tf) return false;
      return true;
    });
    if (!filtered.length) {
      el.innerHTML = '<div class="muted">No matching keys.</div>';
      return;
    }
    el.innerHTML = filtered
      .map((item) => {
        const valStr = typeof item.value === "object" ? JSON.stringify(item.value) : String(item.value);
        return `<div class="kv" style="padding:0.4rem 0;border-bottom:1px solid var(--border);align-items:center">
          <span><strong>${item.key}</strong> <small class="muted">(${item.type})</small></span>
          <span class="mono" style="display:flex;gap:0.5rem;align-items:center">${valStr}
            <button type="button" class="btn btn-danger btn-sm" onclick="window.__delKv('${item.key}')">Del</button>
          </span>
        </div>`;
      })
      .join("");
  }

  window.__delKv = async (key) => {
    await apiFetch(`/api/kv/${DEVICE_ID}/${encodeURIComponent(key)}`, { method: "DELETE" });
    loadKvData();
  };

  function logout() {
    authToken = "";
    sessionStorage.removeItem(TOKEN_KEY);
    if (pollTimer) clearInterval(pollTimer);
    if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
    if (ws) {
      ws.close();
      ws = null;
    }
    $("app-shell").classList.add("hidden");
    $("login-overlay").classList.remove("hidden");
  }

  function connectWebSocket() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws/telemetry`);
    ws.onopen = () => {
      $("perf-ws").textContent = "Connected";
      setBadge($("perf-ws-badge"), "WS: Connected", "badge-safe");
    };
    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === "telemetry" && msg.telemetry) {
          packetCount += 1;
          $("perf-pkts").textContent = String(packetCount);
          if (msg.metrics?.processingMs != null) $("perf-proc").textContent = `${msg.metrics.processingMs} ms`;
          if (msg.metrics?.redisMs != null) $("perf-redis").textContent = `${msg.metrics.redisMs} ms`;
          const ageMs = msg.telemetry.updatedAt ? Math.max(0, Date.now() - msg.telemetry.updatedAt) : 0;
          $("perf-age").textContent = `${(ageMs / 1000).toFixed(1)} s`;
          renderTelemetry({
            deviceId: msg.deviceId,
            online: true,
            telemetryAgeMs: ageMs,
            telemetry: msg.telemetry,
            commands: { relay1: Boolean(msg.telemetry.manualRelay1Request), relay3: Boolean(msg.telemetry.manualRelay3Request) },
            redisConnected: true,
            serverTime: Date.now(),
          });
        }
      } catch {
        // ignore malformed frame
      }
    };
    ws.onclose = () => {
      ws = null;
      $("perf-ws").textContent = "Reconnecting...";
      setBadge($("perf-ws-badge"), "WS: Fallback HTTP", "badge-neutral");
      if (authToken) {
        wsReconnectTimer = setTimeout(connectWebSocket, 3000);
      }
    };
    ws.onerror = () => {
      if (ws) ws.close();
    };
  }

  function initChart() {
    if (voltageChart) return;
    const ctx = $("voltage-chart").getContext("2d");
    const colors = ["#38bdf8", "#22c55e", "#a855f7", "#f59e0b", "#ec4899", "#14b8a6", "#f97316"];
    const labels = ["Line 1 (V)", "Line 2 (V)", "Line 3 (V)", "Line 4 (V)", "Line 5 (V)", "LINE R1 (V)", "LINE R2 (V)"];
    voltageChart = new Chart(ctx, {
      type: "line",
      data: {
        labels: [],
        datasets: labels.map((lbl, idx) => ({
          label: lbl,
          data: [],
          borderColor: colors[idx],
          backgroundColor: "transparent",
          borderWidth: 2,
          pointRadius: 0,
          tension: 0.25,
        })),
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "index", intersect: false },
        scales: {
          x: { ticks: { color: "#94a3b8", maxTicksLimit: 8 }, grid: { color: "rgba(148,163,184,0.1)" } },
          y: {
            min: 0,
            max: 25,
            ticks: { color: "#94a3b8" },
            grid: { color: "rgba(148,163,184,0.1)" },
          },
        },
        plugins: {
          legend: { labels: { color: "#e2e8f0" } },
          annotation: {
            annotations: {
              minSafe: {
                type: "line",
                yMin: MIN_SAFE_V,
                yMax: MIN_SAFE_V,
                borderColor: "#ef4444",
                borderWidth: 1.5,
                borderDash: [6, 4],
                label: { display: true, content: "12V Min Safe", color: "#ef4444", position: "end" },
              },
            },
          },
        },
      },
    });
  }

  function updateChart(history) {
    if (!voltageChart || chartPaused) return;
    voltageChart.data.labels = history.map((h) => fmtTime(h.ts));
    for (let i = 1; i <= 7; i += 1) {
      voltageChart.data.datasets[i - 1].data = history.map((h) => h[`voltage${i}`] ?? null);
    }
    voltageChart.update("none");
  }

  function resetOfflineUI(ageMs) {
    setBadge($("topbar-esp-badge"), "ESP32 OFFLINE", "badge-fault");
    $("sidebar-conn-dot").className = "dot dot-offline";
    $("sidebar-conn-label").textContent = "ESP32 Offline";
    $("ov-conn-val").textContent = "Offline";
    $("ov-conn-age").textContent = ageMs !== null ? `Last seen ${Math.round(ageMs / 1000)}s ago` : "Last seen: --";
    setBadge($("overview-condition"), "ESP32 Disconnected", "badge-fault");

    for (let i = 1; i <= 5; i += 1) {
      $(`ov-l${i}-val`).textContent = "--";
      $(`ov-l${i}-trend`).textContent = "Trend: --";
      $(`ov-l${i}-ts`).textContent = "--";
      setBadge($(`ov-l${i}-badge`), "--", "badge-neutral");
      $(`l${i}-volt`).textContent = "--";
      $(`l${i}-bar`).style.width = "0%";
      $(`l${i}-trend`).textContent = "--";
      $(`l${i}-ts`).textContent = "--";
      setBadge($(`l${i}-status`), "--", "badge-neutral");
    }
    $("l1-r1").textContent = "--";
    $("l2-r3").textContent = "--";
    $("ov-motors-val").textContent = "--";
    $("ov-healthy-val").textContent = "--";
    $("sh-online").textContent = "Offline";
  }

  function renderTelemetry(data) {
    $("topbar-sync").textContent = fmtTime(data.serverTime || Date.now());
    const effectiveOnline =
      data.online && data.telemetryAgeMs !== null && data.telemetryAgeMs <= settings.timeoutSec * 1000;

    if (lastOnlineState !== null && lastOnlineState !== effectiveOnline) {
      addAlert(
        effectiveOnline ? "info" : "critical",
        effectiveOnline ? "ESP32 reconnected." : "ESP32 disconnected (telemetry timeout)."
      );
    }
    lastOnlineState = effectiveOnline;

    $("sh-backend").textContent = "Online";
    $("sh-redis").textContent = data.redisConnected ? "Connected" : "Error";

    if (!effectiveOnline || !data.telemetry) {
      resetOfflineUI(data.telemetryAgeMs);
      updateChart(data.history || []);
      return;
    }

    const t = data.telemetry;
    const cmds = data.commands || { motor1: false, motor2: false };
    const tsStr = fmtTime(t.updatedAt);

    setBadge($("topbar-esp-badge"), "ESP32 ONLINE", "badge-safe");
    $("sidebar-conn-dot").className = "dot dot-online";
    $("sidebar-conn-label").textContent = "ESP32 Online";
    $("ov-conn-val").textContent = "Online";
    $("ov-conn-age").textContent = `Updated ${tsStr}`;

    let healthyCount = 0;
    const faultLines = [];

    for (let i = 1; i <= 5; i += 1) {
      const rawV = t[`voltage${i}`];
      if (rawV === null || rawV === undefined) {
        $(`ov-l${i}-val`).textContent = "--";
        $(`ov-l${i}-trend`).textContent = "Not Connected";
        $(`ov-l${i}-ts`).textContent = tsStr;
        setBadge($(`ov-l${i}-badge`), "DISCONNECTED", "badge-neutral");
        $(`l${i}-volt`).textContent = "--";
        $(`l${i}-bar`).style.width = "0%";
        $(`l${i}-trend`).textContent = "Not Connected";
        $(`l${i}-ts`).textContent = tsStr;
        setBadge($(`l${i}-status`), "DISCONNECTED", "badge-neutral");
        continue;
      }
      const v = Number(rawV);
      const safe = Boolean(t[`safe${i}`]);
      if (safe) healthyCount += 1;
      else faultLines.push(`L${i}`);

      const prev = prevVoltages[i - 1];
      let trend = "Stable";
      if (prev !== null) {
        if (v - prev > 0.05) trend = "Rising";
        else if (prev - v > 0.05) trend = "Falling";
      }
      prevVoltages[i - 1] = v;

      const vText = Number.isFinite(v) ? v.toFixed(2) : "--";
      $(`ov-l${i}-val`).textContent = vText;
      $(`ov-l${i}-trend`).textContent = `Trend: ${trend}`;
      $(`ov-l${i}-ts`).textContent = tsStr;
      setBadge($(`ov-l${i}-badge`), safe ? "SAFE" : "FAULT", safe ? "badge-safe" : "badge-fault");

      $(`l${i}-volt`).textContent = vText;
      $(`l${i}-bar`).style.width = `${Math.min(100, Math.max(0, (v / 25) * 100))}%`;
      $(`l${i}-bar`).className = `gauge-fill ${safe ? "fill-safe" : "fill-fault"}`;
      $(`l${i}-trend`).textContent = trend;
      $(`l${i}-ts`).textContent = tsStr;
      setBadge($(`l${i}-status`), safe ? "SAFE" : "FAULT", safe ? "badge-safe" : "badge-fault");
    }

    const faultKey = faultLines.join(",");
    if (faultKey && faultKey !== lastFaultKey) {
      addAlert("critical", `Low voltage fault on ${faultLines.join(", ")} (< 12.0V).`);
    }
    lastFaultKey = faultKey;

    $("l1-r1").textContent = t.r1 ? "ON" : "OFF";
    $("l2-r3").textContent = t.r3 ? "ON" : "OFF";
    $("ov-healthy-val").textContent = String(healthyCount);
    $("ov-ads-val").textContent = t.ads1115Connected ? "Connected" : "Disconnected";
    $("ov-ads-sub").textContent = t.ads1115Connected ? "R1 & R2 Active" : "ADS1115 Offline";
    if (lastAdsState !== false && t.ads1115Connected === false) {
      addAlert("critical", "ADS1115 ADC disconnected!");
    }
    lastAdsState = t.ads1115Connected;

    // LINE R1 & LINE R2
    const r1v = Number(t.voltageR1 ?? t.voltage6);
    const r2v = Number(t.voltageR2 ?? t.voltage7);
    const r1s = Boolean(t.safeR1 ?? t.safe6);
    const r2s = Boolean(t.safeR2 ?? t.safe7);
    if (r1s) healthyCount += 1;
    else faultLines.push("R1");
    if (r2s) healthyCount += 1;
    else faultLines.push("R2");
    $("ov-healthy-val").textContent = String(healthyCount);

    $("ov-r1-val").textContent = Number.isFinite(r1v) ? r1v.toFixed(2) : "--";
    $("ov-r1-ts").textContent = tsStr;
    setBadge($("ov-r1-badge"), r1s ? "SAFE" : "FAULT", r1s ? "badge-safe" : "badge-fault");
    $("ov-r2-val").textContent = Number.isFinite(r2v) ? r2v.toFixed(2) : "--";
    $("ov-r2-ts").textContent = tsStr;
    setBadge($("ov-r2-badge"), r2s ? "SAFE" : "FAULT", r2s ? "badge-safe" : "badge-fault");

    setBadge(
      $("overview-condition"),
      faultLines.length ? `FAULT (${faultLines.join(", ")})` : "ALL 7 LINES SAFE",
      faultLines.length ? "badge-fault" : "badge-safe"
    );

    // Motors (Motor 1 follows Relay 1, Motor 2 follows Relay 3)
    $("m1-req").textContent = cmds.relay1 ? "ON" : "OFF";
    $("m1-act").textContent = t.r1 ? "RUNNING (ON)" : "STOPPED (OFF)";
    $("m1-volt").textContent = Number.isFinite(Number(t.voltage1)) ? `${Number(t.voltage1).toFixed(2)} V` : "--";
    $("m1-cmd-ts").textContent = fmtTime(cmds.requestedAt);
    setBadge($("m1-prot-badge"), t.r1 ? "RELAY 1 ON" : "RELAY 1 OFF", t.r1 ? "badge-safe" : "badge-neutral");

    $("m2-req").textContent = cmds.relay3 ? "ON" : "OFF";
    $("m2-act").textContent = t.r3 ? "RUNNING (ON)" : "STOPPED (OFF)";
    $("m2-volt").textContent = Number.isFinite(Number(t.voltage2)) ? `${Number(t.voltage2).toFixed(2)} V` : "--";
    $("m2-cmd-ts").textContent = fmtTime(cmds.requestedAt);
    setBadge($("m2-prot-badge"), t.r3 ? "RELAY 3 ON" : "RELAY 3 OFF", t.r3 ? "badge-safe" : "badge-neutral");

    // Relays (R1 & R3 manual, R2 & R4 automatic)
    ["r1", "r2", "r3", "r4"].forEach((rk, idx) => {
      const cur = Boolean(t[rk]);
      if (lastRelays[rk] !== null && lastRelays[rk] !== cur) {
        addAlert("info", `Relay ${idx + 1} changed to ${cur ? "ON" : "OFF"}.`);
      }
      lastRelays[rk] = cur;
    });
    setBadge($("rc-r1-badge"), t.r1 ? "ON" : "OFF", t.r1 ? "badge-safe" : "badge-neutral");
    $("rc-r1-req").textContent = cmds.relay1 ? "ON" : "OFF";
    setBadge($("rc-r2-badge"), t.r2 ? "ON" : "OFF", t.r2 ? "badge-safe" : "badge-fault");
    $("rc-r2-prot").textContent = r1s ? "R1 >= 12V" : "R1 < 12V (OFF)";
    setBadge($("rc-r3-badge"), t.r3 ? "ON" : "OFF", t.r3 ? "badge-safe" : "badge-neutral");
    $("rc-r3-req").textContent = cmds.relay3 ? "ON" : "OFF";
    setBadge($("rc-r4-badge"), t.r4 ? "ON" : "OFF", t.r4 ? "badge-safe" : "badge-fault");
    $("rc-r4-prot").textContent = r2s ? "R2 >= 12V" : "R2 < 12V (OFF)";

    // System Health
    $("sh-online").textContent = "Online";
    $("sh-wifi").textContent = t.wifiConnected ? "Connected" : "Disconnected";
    $("sh-last").textContent = tsStr;
    $("sh-5line").textContent = `${healthyCount}/5 Safe`;
    $("sh-m1").textContent = t.motor1 ? "Running" : "Stopped";
    $("sh-m2").textContent = t.motor2 ? "Running" : "Stopped";
    $("sh-faults").textContent = faultLines.length ? faultLines.join(", ") : "None";
    $("sh-uptime").textContent = fmtUptime(t.uptime);

    updateChart(data.history || []);
  }

  async function pollTelemetry(force = false) {
    if (!force && ws && ws.readyState === WebSocket.OPEN) {
      return;
    }
    try {
      const res = await apiFetch(`/api/telemetry?deviceId=${DEVICE_ID}&range=${activeRange}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Telemetry error");
      packetCount += 1;
      $("perf-pkts").textContent = String(packetCount);
      $("perf-dash").textContent = `${settings.pollSec * 1000} ms`;
      if (data.telemetryAgeMs != null) {
        $("perf-age").textContent = `${(data.telemetryAgeMs / 1000).toFixed(1)} s`;
      }
      renderTelemetry(data);
    } catch (err) {
      commFailures += 1;
      $("perf-fails").textContent = String(commFailures);
      $("sh-backend").textContent = "Error";
      addAlert("warning", `Telemetry fetch failed: ${err.message}`);
    }
  }

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTelemetry();
    pollTimer = setInterval(pollTelemetry, settings.pollSec * 1000);
  }

  async function sendMotorCommand(motor, state) {
    const fb = $(motor === "motor1" ? "m1-feedback" : "m2-feedback");
    fb.textContent = "Sending command...";
    try {
      const res = await apiFetch("/api/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: DEVICE_ID, [motor]: state }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Command rejected");
      fb.textContent = `Requested ${motor.toUpperCase()} ${state ? "ON" : "OFF"} — awaiting ESP32 confirmation.`;
      addAlert("info", `Command sent: ${motor.toUpperCase()} -> ${state ? "ON" : "OFF"}.`);
      pollTelemetry();
    } catch (err) {
      fb.textContent = `Error: ${err.message}`;
      addAlert("warning", `Command failed: ${err.message}`);
    }
  }

  // Event Listeners
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("login-error");
    errEl.classList.add("hidden");
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: $("login-password").value }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Login failed");
      authToken = data.token;
      sessionStorage.setItem(TOKEN_KEY, authToken);
      showApp();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    }
  });

  $("kv-search")?.addEventListener("input", renderKvList);
  $("kv-type-filter")?.addEventListener("change", renderKvList);
  $("kv-refresh-btn")?.addEventListener("click", loadKvData);
  $("kv-save-btn")?.addEventListener("click", async () => {
    const key = ($("kv-new-key")?.value || "").trim();
    const raw = ($("kv-new-val")?.value || "").trim();
    if (!key) return;
    let value = raw;
    try { value = JSON.parse(raw); } catch { /* keep as string */ }
    await apiFetch(`/api/kv/${DEVICE_ID}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, value }),
    });
    $("kv-new-key").value = "";
    $("kv-new-val").value = "";
    loadKvData();
  });

  $("logout-btn").addEventListener("click", logout);

  async function sendRelayCommand(relay, state) {
    try {
      const res = await apiFetch("/api/command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: DEVICE_ID, relay, state }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Command rejected");
      addAlert("info", `Relay ${relay} command sent: ${state ? "ON" : "OFF"}.`);
      pollTelemetry();
    } catch (err) {
      addAlert("warning", `Relay ${relay} command failed: ${err.message}`);
    }
  }

  $("r1-on-btn").addEventListener("click", () => sendRelayCommand(1, true));
  $("r1-off-btn").addEventListener("click", () => sendRelayCommand(1, false));
  $("r3-on-btn").addEventListener("click", () => sendRelayCommand(3, true));
  $("r3-off-btn").addEventListener("click", () => sendRelayCommand(3, false));

  $("m1-on-btn").addEventListener("click", () => {
    pendingConfirmMotor = "motor1";
    $("confirm-message").textContent = "Confirm Motor 1 ON command? Local 12V protection on Line 1 remains active.";
    $("confirm-modal").classList.remove("hidden");
  });
  $("m2-on-btn").addEventListener("click", () => {
    pendingConfirmMotor = "motor2";
    $("confirm-message").textContent = "Confirm Motor 2 ON command? Local 12V protection on Line 2 remains active.";
    $("confirm-modal").classList.remove("hidden");
  });
  $("m1-off-btn").addEventListener("click", () => sendRelayCommand(1, false));
  $("m2-off-btn").addEventListener("click", () => sendRelayCommand(3, false));

  $("confirm-cancel").addEventListener("click", () => {
    pendingConfirmMotor = null;
    $("confirm-modal").classList.add("hidden");
  });
  $("confirm-proceed").addEventListener("click", () => {
    const m = pendingConfirmMotor;
    pendingConfirmMotor = null;
    $("confirm-modal").classList.add("hidden");
    if (m === "motor1") sendRelayCommand(1, true);
    if (m === "motor2") sendRelayCommand(3, true);
  });

  document.querySelectorAll(".range-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".range-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      activeRange = btn.dataset.range;
      pollTelemetry();
    });
  });

  $("chart-pause-btn").addEventListener("click", () => {
    chartPaused = !chartPaused;
    $("chart-pause-btn").querySelector("span").textContent = chartPaused ? "Resume" : "Pause";
  });

  $("clear-alerts-btn").addEventListener("click", () => {
    alerts.length = 0;
    renderAlerts();
  });

  $("setting-timeout").value = settings.timeoutSec;
  $("setting-poll").value = settings.pollSec;
  $("save-settings-btn").addEventListener("click", () => {
    settings.timeoutSec = Math.min(120, Math.max(5, Number($("setting-timeout").value) || 15));
    settings.pollSec = Math.min(30, Math.max(2, Number($("setting-poll").value) || 2));
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    $("settings-saved-msg").textContent = "Saved.";
    startPolling();
  });

  // Mobile sidebar
  $("sidebar-open").addEventListener("click", () => {
    $("sidebar").classList.add("open");
    $("sidebar-backdrop").classList.remove("hidden");
  });
  const closeSidebar = () => {
    $("sidebar").classList.remove("open");
    $("sidebar-backdrop").classList.add("hidden");
  };
  $("sidebar-close").addEventListener("click", closeSidebar);
  $("sidebar-backdrop").addEventListener("click", closeSidebar);
  document.querySelectorAll(".nav-item").forEach((item) => {
    item.addEventListener("click", () => {
      document.querySelectorAll(".nav-item").forEach((n) => n.classList.remove("active"));
      item.classList.add("active");
      closeSidebar();
    });
  });

  setInterval(() => {
    $("topbar-clock").textContent = new Date().toLocaleTimeString([], { hour12: false });
  }, 1000);

  // Auto-verify existing session
  if (authToken) {
    apiFetch("/api/auth/verify")
      .then((r) => (r.ok ? showApp() : logout()))
      .catch(() => logout());
  } else if (window.lucide) {
    window.lucide.createIcons();
  }
})();
