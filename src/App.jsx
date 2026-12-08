import { useCallback, useEffect, useMemo, useRef, useState } from "react";

const STORAGE_KEYS = {
  devices: "scale_devices_v1",
  activeDeviceId: "scale_active_device_v1",
  records: "scale_records_v1",
  openTickets: "scale_open_tickets_v1",
  queue: "scale_drive_queue_v1",
  firstWeights: "scale_first_weights_v1",
  syncUrl: "scale_apps_script_url_v1",
};

const DEFAULT_DEVICES = [
  { id: "scale-1", name: "Yard Platform #1", mode: "sim", wsUrl: "ws://192.168.1.50:8080", manualGross: "", manualStable: true, simBase: 42.5, simJitter: 0.05 },
  { id: "scale-2", name: "Bin Scale #2", mode: "manual", wsUrl: "ws://192.168.1.51:8080", manualGross: "18.4", manualStable: true, simBase: 18.4, simJitter: 0.02 },
];

function safeReadJson(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) ?? fallback : fallback;
  } catch {
    return fallback;
  }
}

function safeWriteJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function computeNet(gross, first) {
  if (gross === null || gross === undefined || Number.isNaN(Number(gross))) return null;
  const f = first === null || first === undefined || Number.isNaN(Number(first)) ? 0 : Number(first);
  return Number((Number(gross) - f).toFixed(4));
}

function makeId(prefix = "id") {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function playTone({ freq = 880, ms = 140, gainLevel = 0.14, type = "sine", pulses = 1, gapMs = 110 }) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!playTone._ctx) playTone._ctx = new AudioCtx();
    const ctx = playTone._ctx;
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    for (let i = 0; i < pulses; i++) {
      const start = ctx.currentTime + (i * (ms + gapMs)) / 1000;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(gainLevel, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + ms / 1000);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + ms / 1000 + 0.02);
    }
  } catch {}
}

function speakText(text) {
  try {
    if (!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.rate = 1.05;
    window.speechSynthesis.speak(utter);
  } catch {}
}

async function postBatchToAppsScript(url, batchPayload) {
  if (!url || !url.trim()) throw new Error("Apps Script Web App URL is not set");
  const res = await fetch(url.trim(), {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(batchPayload),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();
  try {
    const json = JSON.parse(text);
    if (json && json.ok === false) throw new Error(json.error || "Apps Script rejected batch");
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
  }
  return { ok: true };
}

export default function App() {
  const [devices, setDevices] = useState(() => {
    const saved = safeReadJson(STORAGE_KEYS.devices, null);
    return Array.isArray(saved) && saved.length > 0 ? saved : DEFAULT_DEVICES;
  });
  const [activeDeviceId, setActiveDeviceId] = useState(() => safeReadJson(STORAGE_KEYS.activeDeviceId, null) || DEFAULT_DEVICES[0].id);
  const [newDeviceName, setNewDeviceName] = useState("");
  const [newDeviceMode, setNewDeviceMode] = useState("sim");
  const [newDeviceWs, setNewDeviceWs] = useState("ws://192.168.1.52:8080");
  const [telemetryByDevice, setTelemetryByDevice] = useState({});
  const [simTick, setSimTick] = useState(0);
  const [firstWeightsByDevice, setFirstWeightsByDevice] = useState(() => safeReadJson(STORAGE_KEYS.firstWeights, {}));
  const [firstWeightDraft, setFirstWeightDraft] = useState("");
  const [openTickets, setOpenTickets] = useState(() => safeReadJson(STORAGE_KEYS.openTickets, []));
  const [activeTicketId, setActiveTicketId] = useState(null);
  const [ticketLabelInput, setTicketLabelInput] = useState("");
  const [records, setRecords] = useState(() => safeReadJson(STORAGE_KEYS.records, []));
  const [filterDeviceId, setFilterDeviceId] = useState("ALL");
  const [cwEnabled, setCwEnabled] = useState(false);
  const [cwAutoSave, setCwAutoSave] = useState(true);
  const [cwAutoTwoStep, setCwAutoTwoStep] = useState(false);
  const [cwMinNet, setCwMinNet] = useState(1);
  const [cwMinAdded, setCwMinAdded] = useState(2);
  const [cwFlagNegative, setCwFlagNegative] = useState(true);
  const [cwAutoBatchCount, setCwAutoBatchCount] = useState(0);
  const [cwSoundMode, setCwSoundMode] = useState("beep");
  const [cwNote, setCwNote] = useState("Co-worker standing by.");
  const [flaggedReading, setFlaggedReading] = useState(null);
  const [appsScriptUrl, setAppsScriptUrl] = useState(() => safeReadJson(STORAGE_KEYS.syncUrl, ""));
  const [queue, setQueue] = useState(() => safeReadJson(STORAGE_KEYS.queue, []));
  const [syncStatus, setSyncStatus] = useState("Idle");
  const [isFlushing, setIsFlushing] = useState(false);

  const lastCapturedSigRef = useRef("");
  const armedRef = useRef(true);
  const lastStepKeyRef = useRef("");
  const lastWarnKeyRef = useRef("");
  const batchBufferRef = useRef([]);
  const appsScriptUrlRef = useRef(appsScriptUrl);
  appsScriptUrlRef.current = appsScriptUrl;

  useEffect(() => safeWriteJson(STORAGE_KEYS.devices, devices), [devices]);
  useEffect(() => safeWriteJson(STORAGE_KEYS.activeDeviceId, activeDeviceId), [activeDeviceId]);
  useEffect(() => safeWriteJson(STORAGE_KEYS.records, records), [records]);
  useEffect(() => safeWriteJson(STORAGE_KEYS.openTickets, openTickets), [openTickets]);
  useEffect(() => safeWriteJson(STORAGE_KEYS.queue, queue), [queue]);
  useEffect(() => safeWriteJson(STORAGE_KEYS.firstWeights, firstWeightsByDevice), [firstWeightsByDevice]);
  useEffect(() => safeWriteJson(STORAGE_KEYS.syncUrl, appsScriptUrl), [appsScriptUrl]);

  const activeDevice = useMemo(() => devices.find((d) => d.id === activeDeviceId) || devices[0], [devices, activeDeviceId]);
  useEffect(() => {
    const timer = setInterval(() => setSimTick((t) => t + 1), 900);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const wsDevices = devices.filter((d) => d.mode === "ws" && d.wsUrl);
    if (wsDevices.length === 0) return;
    const sockets = [];
    for (const dev of wsDevices) {
      try {
        setTelemetryByDevice((prev) => ({ ...prev, [dev.id]: { ...(prev[dev.id] || {}), status: "connecting" } }));
        const ws = new WebSocket(dev.wsUrl);
        sockets.push(ws);
        ws.onopen = () => setTelemetryByDevice((prev) => ({ ...prev, [dev.id]: { ...(prev[dev.id] || {}), status: "connected" } }));
        ws.onmessage = (event) => {
          try {
            const payload = JSON.parse(event.data);
            const w = Number(payload.weight ?? payload.grossWeight ?? payload.gross);
            if (!Number.isFinite(w)) return;
            setTelemetryByDevice((prev) => ({ ...prev, [dev.id]: { weight: w, stable: payload.stable !== undefined ? Boolean(payload.stable) : true, raw: typeof event.data === "string" ? event.data : JSON.stringify(payload), status: "connected" } }));
          } catch {
            const num = parseFloat(String(event.data).replace(/[^0-9.-]/g, ""));
            if (Number.isFinite(num)) setTelemetryByDevice((prev) => ({ ...prev, [dev.id]: { weight: num, stable: /ST|OK|S/i.test(String(event.data)), raw: String(event.data), status: "connected" } }));
          }
        };
        ws.onerror = () => setTelemetryByDevice((prev) => ({ ...prev, [dev.id]: { ...(prev[dev.id] || {}), status: "error" } }));
        ws.onclose = () => setTelemetryByDevice((prev) => ({ ...prev, [dev.id]: { ...(prev[dev.id] || {}), status: "disconnected" } }));
      } catch {
        setTelemetryByDevice((prev) => ({ ...prev, [dev.id]: { ...(prev[dev.id] || {}), status: "error" } }));
      }
    }
    return () => {
      for (const s of sockets) {
        try { s.close(); } catch {}
      }
    };
  }, [devices]);

  const { liveWeight, isStable, rawFrame, connectionLabel } = useMemo(() => {
    if (!activeDevice) return { liveWeight: null, isStable: false, rawFrame: "", connectionLabel: "None" };
    if (activeDevice.mode === "manual") {
      const parsed = activeDevice.manualGross === "" ? null : Number(activeDevice.manualGross);
      return { liveWeight: parsed !== null && Number.isFinite(parsed) ? parsed : null, isStable: Boolean(activeDevice.manualStable), rawFrame: `MANUAL:${activeDevice.manualGross || 0}`, connectionLabel: "Keypad" };
    }
    if (activeDevice.mode === "ws") {
      const live = telemetryByDevice[activeDevice.id];
      return { liveWeight: live?.weight ?? null, isStable: Boolean(live?.stable), rawFrame: live?.raw || "", connectionLabel: live?.status || "ws" };
    }
    const base = Number(activeDevice.simBase) || 0;
    const jitter = Number(activeDevice.simJitter) || 0;
    const settlingPhase = simTick % 6 === 0;
    const delta = settlingPhase ? ((simTick % 3) - 1) * Math.max(jitter * 4, 0.25) : Math.sin(simTick * 1.7) * jitter;
    const val = Number((base + delta).toFixed(2));
    return { liveWeight: val, isStable: !settlingPhase, rawFrame: `SIM,ST,${val.toFixed(2)},kg`, connectionLabel: "Simulated" };
  }, [activeDevice, simTick, telemetryByDevice]);

  const currentFirstWeight = useMemo(() => {
    if (!activeDevice) return null;
    const val = firstWeightsByDevice[activeDevice.id];
    return val === undefined || val === null || Number.isNaN(Number(val)) ? null : Number(val);
  }, [activeDevice, firstWeightsByDevice]);

  useEffect(() => {
    setFirstWeightDraft(currentFirstWeight === null ? "" : String(currentFirstWeight));
  }, [currentFirstWeight, activeDevice?.id]);

  const netWeight = useMemo(() => computeNet(liveWeight, currentFirstWeight), [liveWeight, currentFirstWeight]);

  const setDeviceFirstWeight = useCallback((val) => {
    if (!activeDevice) return;
    setFirstWeightsByDevice((prev) => ({ ...prev, [activeDevice.id]: val === null || val === "" || Number.isNaN(Number(val)) ? null : Number(val) }));
  }, [activeDevice]);

  const saveRecord = useCallback((partial) => {
    const gross = partial.grossWeight;
    const first = partial.firstWeight ?? currentFirstWeight ?? 0;
    const net = partial.netWeight ?? computeNet(gross, first);
    const entry = {
      id: makeId("rec"),
      timestamp: new Date().toISOString(),
      deviceId: partial.deviceId || activeDevice?.id || "unknown",
      deviceName: partial.deviceName || activeDevice?.name || "Scale",
      label: partial.label || "",
      grossWeight: gross,
      firstWeight: first,
      netWeight: net,
      source: partial.source || "manual",
      note: partial.note || "",
      raw: partial.raw || "",
    };
    setRecords((prev) => [entry, ...prev]);
    return entry;
  }, [activeDevice, currentFirstWeight]);

  const activeTicket = useMemo(() => openTickets.find((t) => t.id === activeTicketId) || openTickets[0] || null, [openTickets, activeTicketId]);

  const recordFirstTicket = useCallback(({ grossReading, raw, label }) => {
    if (grossReading === null || grossReading === undefined || Number.isNaN(Number(grossReading))) return null;
    const cleanLabel = (label || "").trim() || `TKT-${String(openTickets.length + 1).padStart(3, "0")}`;
    const ticket = { id: makeId("tkt"), deviceId: activeDevice?.id || "unknown", deviceName: activeDevice?.name || "Scale", label: cleanLabel, firstWeight: Number(Number(grossReading).toFixed(4)), firstTimestamp: new Date().toISOString(), firstRaw: raw || "" };
    setOpenTickets((prev) => [ticket, ...prev]);
    setActiveTicketId(ticket.id);
    return ticket;
  }, [activeDevice, openTickets.length]);

  const completeGrossTicket = useCallback(({ ticketId, grossReading, raw, source = "two-step" }) => {
    const target = openTickets.find((t) => t.id === (ticketId || activeTicket?.id));
    if (!target || grossReading === null || grossReading === undefined || Number.isNaN(Number(grossReading))) return null;
    const grossVal = Number(Number(grossReading).toFixed(4));
    const saved = saveRecord({ deviceId: target.deviceId, deviceName: target.deviceName, label: target.label, grossWeight: grossVal, firstWeight: target.firstWeight, netWeight: computeNet(grossVal, target.firstWeight), source, raw });
    setOpenTickets((prev) => {
      const next = prev.filter((t) => t.id !== target.id);
      setActiveTicketId(next[0]?.id ?? null);
      return next;
    });
    return saved;
  }, [activeTicket, openTickets, saveRecord]);

  const enqueueBatch = useCallback((batchRecords, meta = {}) => {
    if (!Array.isArray(batchRecords) || batchRecords.length === 0) return;
    setQueue((prev) => [...prev, { batchId: meta.batchId || makeId("batch"), createdAt: new Date().toISOString(), trigger: meta.trigger || "manual", attempts: 0, lastError: meta.error || "", records: batchRecords }]);
  }, []);

  const dispatchBatch = useCallback(async (batchRecords, trigger = "auto-batch") => {
    if (!batchRecords || batchRecords.length === 0) return;
    const batchId = makeId("batch");
    setSyncStatus(`Syncing ${batchRecords.length} record(s)...`);
    try {
      await postBatchToAppsScript(appsScriptUrlRef.current, { batchId, sentAt: new Date().toISOString(), records: batchRecords });
      setSyncStatus(`Synced batch ${batchId} (${batchRecords.length} rows).`);
    } catch (err) {
      enqueueBatch(batchRecords, { batchId, trigger, error: err.message || "Sync failed" });
      setSyncStatus(`Queued batch offline (${err.message || "no connection"}).`);
    }
  }, [enqueueBatch]);

  const flushQueue = useCallback(async () => {
    if (isFlushing || queue.length === 0) return;
    setIsFlushing(true);
    setSyncStatus("Flushing queued batches...");
    const remaining = [];
    for (const batch of queue) {
      try {
        await postBatchToAppsScript(appsScriptUrlRef.current, { batchId: batch.batchId, sentAt: new Date().toISOString(), records: batch.records });
      } catch (err) {
        remaining.push({ ...batch, attempts: (batch.attempts || 0) + 1, lastError: err.message || "Retry failed" });
      }
    }
    setQueue(remaining);
    setIsFlushing(false);
    setSyncStatus(remaining.length === 0 ? "All queued batches synced." : `${remaining.length} batch(es) still waiting in queue.`);
  }, [isFlushing, queue]);

  useEffect(() => {
    const onOnline = () => flushQueue();
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [flushQueue]);

  const cueSuccess = useCallback((phrase, freq = 920) => {
    if (cwSoundMode === "off") return;
    if (cwSoundMode === "beep" || cwSoundMode === "both") playTone({ freq, ms: 130, gainLevel: 0.14, type: "sine", pulses: 1 });
    if (cwSoundMode === "speak" || cwSoundMode === "both") setTimeout(() => speakText(phrase), cwSoundMode === "both" ? 160 : 0);
  }, [cwSoundMode]);

  const cueWarning = useCallback((key, freq = 270, pulses = 2) => {
    if (!cwEnabled || cwSoundMode === "off" || lastWarnKeyRef.current === key) return;
    lastWarnKeyRef.current = key;
    playTone({ freq, ms: 200, gainLevel: 0.14, type: "triangle", pulses, gapMs: 110 });
  }, [cwEnabled, cwSoundMode]);
    useEffect(() => {
    if (!cwEnabled) return setCwNote("Co-worker paused.");
    if (liveWeight === null || liveWeight === undefined) return setCwNote("Waiting for live scale reading...");
    const nearZero = Math.abs(liveWeight) <= 0.25;
    if (cwAutoTwoStep) {
      if (!isStable) return setCwNote(`Two-step watching ${liveWeight} kg (waiting for stability)...`);
      if (!activeTicket) {
        if (nearZero) {
          lastStepKeyRef.current = "";
          return setCwNote("Two-step ready: place empty tote/vehicle for Step 1.");
        }
        const s1Key = `s1-${activeDevice?.id}-${liveWeight}`;
        if (lastStepKeyRef.current === s1Key) return;
        lastStepKeyRef.current = s1Key;
        const created = recordFirstTicket({ grossReading: liveWeight, raw: rawFrame, label: `CW-${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` });
        if (created) {
          cueSuccess(`First weight ${liveWeight} kilograms`, 660);
          setCwNote(`Step 1 saved (${liveWeight} kg) for ${created.label}. Load material now.`);
        }
        return;
      }
      const added = Number((liveWeight - activeTicket.firstWeight).toFixed(4));
      if (added < cwMinAdded) return setCwNote(`Ticket ${activeTicket.label} open (First ${activeTicket.firstWeight} kg). Need +${cwMinAdded} kg; delta is ${added} kg.`);
      const s2Key = `s2-${activeTicket.id}-${liveWeight}`;
      if (lastStepKeyRef.current === s2Key) return;
      lastStepKeyRef.current = s2Key;
      const done = completeGrossTicket({ ticketId: activeTicket.id, grossReading: liveWeight, raw: rawFrame, source: "ai-coworker-two-step" });
      if (done) {
        cueSuccess(`Net weight ${done.netWeight} kilograms`, 980);
        setCwNote(`Step 2 saved ${done.label}: Net ${done.netWeight} kg.`);
        if (cwAutoBatchCount >= 1) {
          batchBufferRef.current.push(done);
          if (batchBufferRef.current.length >= cwAutoBatchCount) dispatchBatch(batchBufferRef.current.splice(0, cwAutoBatchCount), "ai-coworker-two-step");
        }
      }
      return;
    }
    if (nearZero) {
      armedRef.current = true;
      lastCapturedSigRef.current = "";
      lastWarnKeyRef.current = "";
      return setCwNote("Scale at zero — armed for next load.");
    }
    if (!isStable) {
      setCwNote(`Unstable load (${liveWeight} kg) — waiting to settle...`);
      return cueWarning(`unstable-${Math.round(liveWeight * 10)}`, 310, 1);
    }
    const sig = `${activeDevice?.id}|${liveWeight}|${currentFirstWeight ?? 0}|${netWeight}`;
    if (!armedRef.current || lastCapturedSigRef.current === sig) return setCwNote(`Reading ${liveWeight} kg already handled — zero or move load to re-arm.`);
    if (netWeight === null || netWeight < cwMinNet) {
      setCwNote(`Net ${netWeight ?? "--"} kg is below minimum ${cwMinNet} kg.`);
      return cueWarning(`under-min-${netWeight}`, 260, 2);
    }
    if (cwFlagNegative && netWeight < 0) {
      lastCapturedSigRef.current = sig;
      armedRef.current = false;
      const reason = `Negative net weight (${netWeight} kg)`;
      setFlaggedReading({ deviceId: activeDevice?.id || "unknown", deviceName: activeDevice?.name || "Scale", grossWeight: liveWeight, firstWeight: currentFirstWeight ?? 0, netWeight, raw: rawFrame, reason });
      setCwNote(`Flagged for review: ${reason}`);
      return cueWarning(`neg-${netWeight}`, 230, 3);
    }
    if (cwAutoSave) {
      lastCapturedSigRef.current = sig;
      armedRef.current = false;
      lastWarnKeyRef.current = "";
      const saved = saveRecord({ grossWeight: liveWeight, firstWeight: currentFirstWeight ?? 0, netWeight, source: "ai-coworker", raw: rawFrame });
      cueSuccess(`Captured ${netWeight} kilograms`, 920);
      if (cwAutoBatchCount >= 1) {
        batchBufferRef.current.push(saved);
        setCwNote(`Captured Net ${netWeight} kg (${batchBufferRef.current.length}/${cwAutoBatchCount} in batch).`);
        if (batchBufferRef.current.length >= cwAutoBatchCount) dispatchBatch(batchBufferRef.current.splice(0, cwAutoBatchCount), "ai-coworker-auto-batch");
      } else {
        setCwNote(`Auto-captured Net ${netWeight} kg.`);
      }
    } else {
      setCwNote(`Stable Net ${netWeight} kg ready for manual capture.`);
    }
  }, [activeDevice, activeTicket, completeGrossTicket, cueSuccess, cueWarning, currentFirstWeight, cwAutoBatchCount, cwAutoSave, cwAutoTwoStep, cwEnabled, cwFlagNegative, cwMinAdded, cwMinNet, dispatchBatch, isStable, liveWeight, netWeight, rawFrame, recordFirstTicket, saveRecord]);

  function addDevice(e) {
    e.preventDefault();
    const dev = { id: makeId("scale"), name: newDeviceName.trim() || `Scale #${devices.length + 1}`, mode: newDeviceMode, wsUrl: newDeviceWs.trim() || "ws://192.168.1.50:8080", manualGross: "0", manualStable: true, simBase: 25, simJitter: 0.03 };
    setDevices((prev) => [...prev, dev]);
    setActiveDeviceId(dev.id);
    setNewDeviceName("");
  }

  function updateActiveDevice(patch) {
    if (!activeDevice) return;
    setDevices((prev) => prev.map((d) => (d.id === activeDevice.id ? { ...d, ...patch } : d)));
  }

  const visibleRecords = useMemo(() => (filterDeviceId === "ALL" ? records : records.filter((r) => r.deviceId === filterDeviceId)), [records, filterDeviceId]);

  function exportCsv() {
    const headers = ["id", "timestamp", "deviceId", "deviceName", "label", "grossWeight", "firstWeight", "netWeight", "source", "note"];
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const blob = new Blob([[headers.join(","), ...visibleRecords.map((r) => headers.map((h) => esc(r[h])).join(","))].join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `weighments-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const card = { background: "#fff", border: "1px solid #d1d5db", borderRadius: 12, padding: 14, marginBottom: 12 };
  const btn = { padding: "10px 14px", borderRadius: 8, border: "1px solid #111827", background: "#111827", color: "#fff", fontWeight: 600, fontSize: 14, cursor: "pointer" };
  const subBtn = { ...btn, background: "#f3f4f6", color: "#111827", border: "1px solid #9ca3af" };
  const inp = { padding: 8, borderRadius: 8, border: "1px solid #d1d5db" };

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", background: "#f3f4f6", minHeight: "100vh", padding: 12, color: "#111827" }}>
      <div style={{ maxWidth: 680, margin: "0 auto" }}>
        <header style={{ ...card, background: "#111827", color: "#fff" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <div>
              <div style={{ fontSize: 12, opacity: 0.75 }}>{activeDevice?.name} • {connectionLabel}</div>
              <div style={{ fontSize: 32, fontWeight: 800 }}>{netWeight ?? "--"} <span style={{ fontSize: 16, fontWeight: 500 }}>kg NET</span></div>
              <div style={{ fontSize: 13, opacity: 0.85 }}>
                Gross: {liveWeight ?? "--"} kg | First: {currentFirstWeight ?? 0} kg |{" "}
                <strong style={{ color: isStable ? "#34d399" : "#fbbf24" }}>{isStable ? "STABLE" : "UNSTABLE"}</strong>
              </div>
            </div>
            <button type="button" style={{ ...btn, background: "#059669", borderColor: "#059669" }} disabled={liveWeight === null || liveWeight === undefined} onClick={() => { saveRecord({ grossWeight: liveWeight, firstWeight: currentFirstWeight ?? 0, netWeight, source: "manual", raw: rawFrame }); cueSuccess(`Saved ${netWeight} kilograms`); }}>
              Capture
            </button>
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 12 }}>
            {devices.map((dev) => (
              <button key={dev.id} type="button" onClick={() => { setActiveDeviceId(dev.id); armedRef.current = true; lastCapturedSigRef.current = ""; }} style={{ padding: "6px 10px", borderRadius: 999, border: "1px solid #4b5563", background: dev.id === activeDevice?.id ? "#2563eb" : "#1f2937", color: "#fff", fontSize: 13, fontWeight: dev.id === activeDevice?.id ? 700 : 500, cursor: "pointer" }}>
                {dev.name} ({dev.mode})
              </button>
            ))}
          </div>
        </header>

        {activeDevice && (
          <section style={card}>
            <h3 style={{ margin: "0 0 8px", fontSize: 16 }}>Active Scale Device</h3>
            <div style={{ display: "grid", gap: 8 }}>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <input type="text" value={activeDevice.name} onChange={(e) => updateActiveDevice({ name: e.target.value })} style={{ ...inp, flex: 1, minWidth: 150 }} />
                <select value={activeDevice.mode} onChange={(e) => updateActiveDevice({ mode: e.target.value })} style={inp}>
                  <option value="sim">Simulator</option>
                  <option value="ws">WebSocket Bridge</option>
                  <option value="manual">Manual Keypad</option>
                </select>
              </div>
              {activeDevice.mode === "ws" && <input type="text" value={activeDevice.wsUrl} onChange={(e) => updateActiveDevice({ wsUrl: e.target.value })} style={inp} />}
              {activeDevice.mode === "manual" && (
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input type="number" step="any" value={activeDevice.manualGross} placeholder="Enter gross kg" onChange={(e) => updateActiveDevice({ manualGross: e.target.value })} style={{ ...inp, flex: 1 }} />
                  <label style={{ fontSize: 13 }}><input type="checkbox" checked={Boolean(activeDevice.manualStable)} onChange={(e) => updateActiveDevice({ manualStable: e.target.checked })} /> Stable</label>
                </div>
              )}
              {activeDevice.mode === "sim" && (
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <label style={{ fontSize: 13 }}>Sim Base (kg): <input type="number" step="any" value={activeDevice.simBase} onChange={(e) => updateActiveDevice({ simBase: Number(e.target.value) })} style={{ width: 90, padding: 6, borderRadius: 6, border: "1px solid #d1d5db" }} /></label>
                  <button type="button" style={subBtn} onClick={() => updateActiveDevice({ simBase: 0 })}>Zero (0 kg)</button>
                </div>
              )}
            </div>
            <form onSubmit={addDevice} style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 12, paddingTop: 10, borderTop: "1px solid #e5e7eb" }}>
              <input type="text" placeholder="New scale name" value={newDeviceName} onChange={(e) => setNewDeviceName(e.target.value)} style={{ ...inp, flex: 1, minWidth: 120 }} />
              <select value={newDeviceMode} onChange={(e) => setNewDeviceMode(e.target.value)} style={inp}><option value="sim">Sim</option><option value="ws">WS</option><option value="manual">Manual</option></select>
              {newDeviceMode === "ws" && <input type="text" value={newDeviceWs} onChange={(e) => setNewDeviceWs(e.target.value)} style={{ ...inp, flex: 1, minWidth: 140 }} />}
              <button type="submit" style={subBtn}>+ Add Scale</button>
            </form>
          </section>
        )}

        <section style={card}>
          <h3 style={{ margin: "0 0 8px", fontSize: 16 }}>First / Container Weight (Tare)</h3>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input type="number" step="any" placeholder="Container kg" value={firstWeightDraft} onChange={(e) => { setFirstWeightDraft(e.target.value); if (e.target.value.trim() === "") setDeviceFirstWeight(null); else if (Number.isFinite(Number(e.target.value))) setDeviceFirstWeight(Number(e.target.value)); }} style={{ ...inp, width: 140 }} />
            <button type="button" style={subBtn} disabled={liveWeight === null || liveWeight === undefined} onClick={() => setDeviceFirstWeight(Number(Number(liveWeight).toFixed(4)))}>Use Current ({liveWeight ?? "--"} kg)</button>
            <button type="button" style={subBtn} disabled={currentFirstWeight === null} onClick={() => setDeviceFirstWeight(null)}>Clear</button>
          </div>
        </section>

        <section style={card}>
          <h3 style={{ margin: "0 0 8px", fontSize: 16 }}>Two-Step Weighment (First → Gross)</h3>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
            <input type="text" placeholder="Truck / Tote ID" value={ticketLabelInput} onChange={(e) => setTicketLabelInput(e.target.value)} style={{ ...inp, flex: 1, minWidth: 130 }} />
            <button type="button" style={subBtn} disabled={liveWeight === null || liveWeight === undefined} onClick={() => { recordFirstTicket({ grossReading: liveWeight, raw: rawFrame, label: ticketLabelInput }); setTicketLabelInput(""); }}>Step 1: First ({liveWeight ?? "--"} kg)</button>
          </div>
          {activeTicket ? (
            <div style={{ background: "#eff6ff", padding: 10, borderRadius: 8, border: "1px solid #bfdbfe" }}>
              <div style={{ fontSize: 14, fontWeight: 700 }}>Open: {activeTicket.label} • First: {activeTicket.firstWeight} kg</div>
              <div style={{ fontSize: 13, margin: "4px 0 8px" }}>Preview Net: <strong>{computeNet(liveWeight, activeTicket.firstWeight) ?? "--"} kg</strong></div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button type="button" style={btn} disabled={liveWeight === null || liveWeight === undefined} onClick={() => completeGrossTicket({ ticketId: activeTicket.id, grossReading: liveWeight, raw: rawFrame })}>Step 2: Save Gross & Net</button>
                <button type="button" style={subBtn} onClick={() => setOpenTickets((prev) => prev.filter((t) => t.id !== activeTicket.id))}>Cancel</button>
              </div>
            </div>
          ) : <div style={{ fontSize: 13, color: "#4b5563" }}>No open first-weight tickets.</div>}
          {openTickets.length > 1 && (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
              {openTickets.map((t) => <button key={t.id} type="button" style={{ ...subBtn, padding: "6px 10px", fontSize: 12, background: activeTicket?.id === t.id ? "#dbeafe" : "#f3f4f6" }} onClick={() => setActiveTicketId(t.id)}>{t.label} ({t.firstWeight} kg)</button>)}
            </div>
          )}
        </section>

        <section style={card}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <h3 style={{ margin: 0, fontSize: 16 }}>AI Co-Worker</h3>
            <label style={{ fontSize: 14, fontWeight: 600 }}><input type="checkbox" checked={cwEnabled} onChange={(e) => setCwEnabled(e.target.checked)} /> Enabled</label>
          </div>
          <div style={{ fontSize: 13, background: "#f9fafb", padding: 8, borderRadius: 8, marginBottom: 10 }}>{cwNote}</div>
          {flaggedReading && (
            <div style={{ background: "#fef2f2", border: "1px solid #fca5a5", padding: 10, borderRadius: 8, marginBottom: 10 }}>
              <div style={{ fontWeight: 700, color: "#991b1b", fontSize: 13 }}>Review Flag: {flaggedReading.reason} ({flaggedReading.netWeight} kg)</div>
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                <button type="button" style={{ ...btn, background: "#b91c1c", borderColor: "#b91c1c" }} onClick={() => { saveRecord({ ...flaggedReading, source: "ai-coworker-approved", note: flaggedReading.reason }); setFlaggedReading(null); }}>Approve & Save</button>
                <button type="button" style={subBtn} onClick={() => setFlaggedReading(null)}>Dismiss</button>
              </div>
            </div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, fontSize: 13 }}>
            <label><input type="checkbox" checked={cwAutoSave} onChange={(e) => setCwAutoSave(e.target.checked)} /> Auto-save stable</label>
            <label><input type="checkbox" checked={cwAutoTwoStep} onChange={(e) => setCwAutoTwoStep(e.target.checked)} /> Auto Two-Step</label>
            <label><input type="checkbox" checked={cwFlagNegative} onChange={(e) => setCwFlagNegative(e.target.checked)} /> Flag negative net</label>
            <label>Sound: <select value={cwSoundMode} onChange={(e) => setCwSoundMode(e.target.value)}><option value="beep">Beep</option><option value="speak">Voice</option><option value="both">Both</option><option value="off">Off</option></select></label>
            <label>Min Net (kg): <input type="number" step="0.5" value={cwMinNet} onChange={(e) => setCwMinNet(Number(e.target.value) || 0)} style={{ width: 68, padding: 4 }} /></label>
            <label>Min Added 2-Step: <input type="number" step="0.5" value={cwMinAdded} onChange={(e) => setCwMinAdded(Number(e.target.value) || 0.1)} style={{ width: 68, padding: 4 }} /></label>
            <label style={{ gridColumn: "1 / -1" }}>Auto-Sync Batch Every N Captures (0 = off): <input type="number" min="0" step="1" value={cwAutoBatchCount} onChange={(e) => setCwAutoBatchCount(Math.max(0, Math.floor(Number(e.target.value) || 0)))} style={{ width: 68, padding: 4 }} /></label>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
            <button type="button" style={subBtn} onClick={() => { armedRef.current = true; lastCapturedSigRef.current = ""; lastWarnKeyRef.current = ""; setCwNote("Co-worker re-armed."); }}>Re-Arm Cycle</button>
            {cwAutoBatchCount > 0 && <button type="button" style={subBtn} onClick={() => { if (batchBufferRef.current.length) dispatchBatch(batchBufferRef.current.splice(0), "manual-flush"); }}>Flush Buffer ({batchBufferRef.current.length}/{cwAutoBatchCount})</button>}
          </div>
        </section>

        <section style={card}>
          <h3 style={{ margin: "0 0 8px", fontSize: 16 }}>Sheets Sync & Offline Queue ({queue.length})</h3>
          <input type="text" placeholder="https://script.google.com/macros/s/.../exec" value={appsScriptUrl} onChange={(e) => setAppsScriptUrl(e.target.value)} style={{ ...inp, width: "100%", boxSizing: "border-box", marginBottom: 8 }} />
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <button type="button" style={btn} disabled={records.length === 0} onClick={() => dispatchBatch(records.slice(0, 25), "send-recent")}>Send Latest ({Math.min(records.length, 25)})</button>
            <button type="button" style={subBtn} disabled={isFlushing || queue.length === 0} onClick={flushQueue}>{isFlushing ? "Retrying..." : `Retry Queue (${queue.length})`}</button>
            <span style={{ fontSize: 12, color: "#374151" }}>{syncStatus}</span>
          </div>
          {queue.length > 0 && (
            <div style={{ marginTop: 10, display: "grid", gap: 6 }}>
              {queue.map((b) => (
                <div key={b.batchId} style={{ fontSize: 12, background: "#fffbeb", border: "1px solid #fcd34d", padding: 8, borderRadius: 8 }}>
                  <strong>{b.batchId}</strong> • {b.records.length} rows • {b.lastError || "Pending"}
                  <button type="button" style={{ ...subBtn, padding: "4px 8px", fontSize: 11, marginLeft: 8 }} onClick={() => setQueue((prev) => prev.filter((item) => item.batchId !== b.batchId))}>Discard</button>
                </div>
              ))}
            </div>
          )}
        </section>

        <section style={card}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
            <h3 style={{ margin: 0, fontSize: 16 }}>Saved Records ({visibleRecords.length})</h3>
            <div sty
                                    
