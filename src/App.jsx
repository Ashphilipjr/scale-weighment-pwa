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
  {
    id: "scale-1",
    name: "Yard Platform #1",
    mode: "sim",
    wsUrl: "ws://192.168.1.50:8080",
    manualGross: "",
    manualStable: true,
    simBase: 42.5,
    simJitter: 0.05,
  },
  {
    id: "scale-2",
    name: "Bin Scale #2",
    mode: "manual",
    wsUrl: "ws://192.168.1.51:8080",
    manualGross: "18.4",
    manualStable: true,
    simBase: 18.4,
    simJitter: 0.02,
  },
];

function safeReadJson(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function safeWriteJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore storage errors
  }
}

function computeNet(gross, first) {
  if (gross === null || gross === undefined || Number.isNaN(Number(gross))) {
    return null;
  }
  const g = Number(gross);
  const f =
    first === null || first === undefined || Number.isNaN(Number(first))
      ? 0
      : Number(first);
  return Number((g - f).toFixed(4));
}

function makeId(prefix = "id") {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function playTone({
  freq = 880,
  ms = 140,
  gainLevel = 0.14,
  type = "sine",
  pulses = 1,
  gapMs = 110,
}) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!playTone._ctx) playTone._ctx = new AudioCtx();
    const ctx = playTone._ctx;
    if (ctx.state === "suspended") {
      ctx.resume().catch(() => {});
    }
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
  } catch {
    // Ignore audio errors
  }
}

function speakText(text) {
  try {
    if (!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.rate = 1.05;
    window.speechSynthesis.speak(utter);
  } catch {
    // Ignore speech synthesis errors
  }
}

async function postBatchToAppsScript(url, batchPayload) {
  if (!url || !url.trim()) {
    throw new Error("Apps Script Web App URL is not set");
  }
  const res = await fetch(url.trim(), {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(batchPayload),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const text = await res.text();
  try {
    const json = JSON.parse(text);
    if (json && json.ok === false) {
      throw new Error(json.error || "Apps Script rejected batch");
    }
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      throw err;
    }
  }
  return { ok: true };
}

export default function App() {
  const [devices, setDevices] = useState(() => {
    const saved = safeReadJson(STORAGE_KEYS.devices, null);
    return Array.isArray(saved) && saved.length > 0 ? saved : DEFAULT_DEVICES;
  });
  const [activeDeviceId, setActiveDeviceId] = useState(() => {
    const savedId = safeReadJson(STORAGE_KEYS.activeDeviceId, null);
    return savedId || DEFAULT_DEVICES[0].id;
  });
  const [newDeviceName, setNewDeviceName] = useState("");
  const [newDeviceMode, setNewDeviceMode] = useState("sim");
  const [newDeviceWs, setNewDeviceWs] = useState("ws://192.168.1.52:8080");

  const [telemetryByDevice, setTelemetryByDevice] = useState({});
  const [simTick, setSimTick] = useState(0);

  const [firstWeightsByDevice, setFirstWeightsByDevice] = useState(() =>
    safeReadJson(STORAGE_KEYS.firstWeights, {})
  );
  const [firstWeightDraft, setFirstWeightDraft] = useState("");

  const [openTickets, setOpenTickets] = useState(() =>
    safeReadJson(STORAGE_KEYS.openTickets, [])
  );
  const [activeTicketId, setActiveTicketId] = useState(null);
  const [ticketLabelInput, setTicketLabelInput] = useState("");

  const [records, setRecords] = useState(() =>
    safeReadJson(STORAGE_KEYS.records, [])
  );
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

  const [appsScriptUrl, setAppsScriptUrl] = useState(() =>
    safeReadJson(STORAGE_KEYS.syncUrl, "")
  );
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
  useEffect(
    () => safeWriteJson(STORAGE_KEYS.activeDeviceId, activeDeviceId),
    [activeDeviceId]
  );
  useEffect(() => safeWriteJson(STORAGE_KEYS.records, records), [records]);
  useEffect(
    () => safeWriteJson(STORAGE_KEYS.openTickets, openTickets),
    [openTickets]
  );
  useEffect(() => safeWriteJson(STORAGE_KEYS.queue, queue), [queue]);
  useEffect(
    () => safeWriteJson(STORAGE_KEYS.firstWeights, firstWeightsByDevice),
    [firstWeightsByDevice]
  );
  useEffect(
    () => safeWriteJson(STORAGE_KEYS.syncUrl, appsScriptUrl),
    [appsScriptUrl]
  );

  const activeDevice = useMemo(
    () => devices.find((d) => d.id === activeDeviceId) || devices[0],
    [devices, activeDeviceId]
  );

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
        setTelemetryByDevice((prev) => ({
          ...prev,
          [dev.id]: { ...(prev[dev.id] || {}), status: "connecting" },
        }));
        const ws = new WebSocket(dev.wsUrl);
        sockets.push(ws);

        ws.onopen = () => {
          setTelemetryByDevice((prev) => ({
            ...prev,
            [dev.id]: { ...(prev[dev.id] || {}), status: "connected" },
          }));
        };

        ws.onmessage = (event) => {
          try {
            const payload = JSON.parse(event.data);
            const w = Number(
              payload.weight ?? payload.grossWeight ?? payload.gross
            );
            if (!Number.isFinite(w)) return;
            setTelemetryByDevice((prev) => ({
              ...prev,
              [dev.id]: {
                weight: w,
                stable:
                  payload.stable !== undefined ? Boolean(payload.stable) : true,
                raw:
                  typeof event.data === "string"
                    ? event.data
                    : JSON.stringify(payload),
                status: "connected",
              },
            }));
          } catch {
            const num = parseFloat(
              String(event.data).replace(/[^0-9.-]/g, "")
            );
            if (Number.isFinite(num)) {
              setTelemetryByDevice((prev) => ({
                ...prev,
                [dev.id]: {
                  weight: num,
                  stable: /ST|OK|S/i.test(String(event.data)),
                  raw: String(event.data),
                  status: "connected",
                },
              }));
            }
          }
        };

        ws.onerror = () => {
          setTelemetryByDevice((prev) => ({
            ...prev,
            [dev.id]: { ...(prev[dev.id] || {}), status: "error" },
          }));
        };

        ws.onclose = () => {
          setTelemetryByDevice((prev) => ({
            ...prev,
            [dev.id]: { ...(prev[dev.id] || {}), status: "disconnected" },
          }));
        };
      } catch {
        setTelemetryByDevice((prev) => ({
          ...prev,
          [dev.id]: { ...(prev[dev.id] || {}), status: "error" },
        }));
      }
    }

    return () => {
      for (const s of sockets) {
        try {
          s.close();
        } catch {
          // Ignore close errors
        }
      }
    };
  }, [devices]);

  const { liveWeight, isStable, rawFrame, connectionLabel } = useMemo(() => {
    if (!activeDevice) {
      return {
        liveWeight: null,
        isStable: false,
        rawFrame: "",
        connectionLabel: "None",
      };
    }
    if (activeDevice.mode === "manual") {
      const parsed =
        activeDevice.manualGross === "" ? null : Number(activeDevice.manualGross);
      return {
        liveWeight: parsed !== null && Number.isFinite(parsed) ? parsed : null,
        isStable: Boolean(activeDevice.manualStable),
        rawFrame: `MANUAL:${activeDevice.manualGross || 0}`,
        connectionLabel: "Keypad",
      };
    }
    if (activeDevice.mode === "ws") {
      const live = telemetryByDevice[activeDevice.id];
      return {
        liveWeight: live?.weight ?? null,
        isStable: Boolean(live?.stable),
        rawFrame: live?.raw || "",
        connectionLabel: live?.status || "ws",
      };
    }
    const base = Number(activeDevice.simBase) || 0;
    const jitter = Number(activeDevice.simJitter) || 0;
    const settlingPhase = simTick % 6 === 0;
    const delta = settlingPhase
      ? ((simTick % 3) - 1) * Math.max(jitter * 4, 0.25)
      : Math.sin(simTick * 1.7) * jitter;
    const val = Number((base + delta).toFixed(2));
    return {
      liveWeight: val,
      isStable: !settlingPhase,
      rawFrame: `SIM,ST,${val.toFixed(2)},kg`,
      connectionLabel: "Simulated",
    };
  }, [activeDevice, simTick, telemetryByDevice]);

  const currentFirstWeight = useMemo(() => {
    if (!activeDevice) return null;
    const val = firstWeightsByDevice[activeDevice.id];
    return val === undefined || val === null || Number.isNaN(Number(val))
      ? null
      : Number(val);
  }, [activeDevice, firstWeightsByDevice]);

  useEffect(() => {
    setFirstWeightDraft(
      currentFirstWeight === null ? "" : String(currentFirstWeight)
    );
  }, [currentFirstWeight, activeDevice?.id]);

  const netWeight = useMemo(
    () => computeNet(liveWeight, currentFirstWeight),
    [liveWeight, currentFirstWeight]
  );

  const setDeviceFirstWeight = useCallback(
    (val) => {
      if (!activeDevice) return;
      setFirstWeightsByDevice((prev) => ({
        ...prev,
        [activeDevice.id]:
          val === null || val === "" || Number.isNaN(Number(val))
            ? null
            : Number(val),
      }));
    },
    [activeDevice]
  );

  const saveRecord = useCallback(
    (partial) => {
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
    },
    [activeDevice, currentFirstWeight]
  );

  const activeTicket = useMemo(
    () =>
      openTickets.find((t) => t.id === activeTicketId) || openTickets[0] || null,
    [openTickets, activeTicketId]
  );

  const recordFirstTicket = useCallback(
    ({ grossReading, raw, label }) => {
      if (
        grossReading === null ||
        grossReading === undefined ||
        Number.isNaN(Number(grossReading))
      ) {
        return null;
      }
      const cleanLabel =
        (label || "").trim() ||
        `TKT-${String(openTickets.length + 1).padStart(3, "0")}`;
      const ticket = {
        id: makeId("tkt"),
        deviceId: activeDevice?.id || "unknown",
        deviceName: activeDevice?.name || "Scale",
        label: cleanLabel,
        firstWeight: Number(Number(grossReading).toFixed(4)),
        firstTimestamp: new Date().toISOString(),
        firstRaw: raw || "",
      };
      setOpenTickets((prev) => [ticket, ...prev]);
      setActiveTicketId(ticket.id);
      return ticket;
    },
    [activeDevice, openTickets.length]
  );

  const completeGrossTicket = useCallback(
    ({ ticketId, grossReading, raw, source = "two-step" }) => {
      const target = openTickets.find(
        (t) => t.id === (ticketId || activeTicket?.id)
      );
      if (
        !target ||
        grossReading === null ||
        grossReading === undefined ||
        Number.isNaN(Number(grossReading))
      ) {
        return null;
      }
      const grossVal = Number(Number(grossReading).toFixed(4));
      const netVal = computeNet(grossVal, target.firstWeight);
      const saved = saveRecord({
        deviceId: target.deviceId,
        deviceName: target.deviceName,
        label: target.label,
        grossWeight: grossVal,
        firstWeight: target.firstWeight,
        netWeight: netVal,
        source,
        raw,
      });
      setOpenTickets((prev) => {
        const next = prev.filter((t) => t.id !== target.id);
        setActiveTicketId(next[0]?.id ?? null);
        return next;
      });
      return saved;
    },
    [activeTicket, openTickets, saveRecord]
  );

  const enqueueBatch = useCallback((batchRecords, meta = {}) => {
    if (!Array.isArray(batchRecords) || batchRecords.length === 0) return;
    const batch = {
      batchId: meta.batchId || makeId("batch"),
      createdAt: new Date().toISOString(),
      trigger: meta.trigger || "manual",
      attempts: 0,
      lastError: meta.error || "",
      records: batchRecords,
    };
    setQueue((prev) => [...prev, batch]);
  }, []);

  const dispatchBatch = useCallback(
    async (batchRecords, trigger = "auto-batch") => {
      if (!batchRecords || batchRecords.length === 0) return;
      const batchId = makeId("batch");
      setSyncStatus(`Syncing ${batchRecords.length} record(s)...`);
      try {
        await postBatchToAppsScript(appsScriptUrlRef.current, {
          batchId,
          sentAt: new Date().toISOString(),
          records: batchRecords,
        });
        setSyncStatus(`Synced batch ${batchId} (${batchRecords.length} rows).`);
      } catch (err) {
        enqueueBatch(batchRecords, {
          batchId,
          trigger,
          error: err.message || "Sync failed",
        });
        setSyncStatus(
          `Queued batch offline (${err.message || "no connection"}).`
        );
      }
    },
    [enqueueBatch]
  );

  const flushQueue = useCallback(async () => {
    if (isFlushing || queue.length === 0) return;
    setIsFlushing(true);
    setSyncStatus("Flushing queued batches...");
    const remaining = [];
    for (const batch of queue) {
      try {
        await postBatchToAppsScript(appsScriptUrlRef.current, {
          batchId: batch.batchId,
          sentAt: new Date().toISOString(),
          records: batch.records,
        });
      } catch (err) {
        remaining.push({
          ...batch,
          attempts: (batch.attempts || 0) + 1,
          lastError: err.message || "Retry failed",
        });
      }
    }
    setQueue(remaining);
    setIsFlushing(false);
    setSyncStatus(
      remaining.length === 0
        ? "All queued batches synced."
        : `${remaining.length} batch(es) still waiting in queue.`
    );
  }, [isFlushing, queue]);

  useEffect(() => {
    const onOnline = () => {
      flushQueue();
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [flushQueue]);

  const cueSuccess = useCallback(
    (phrase, freq = 920) => {
      if (cwSoundMode === "off") return;
      if (cwSoundMode === "beep" || cwSoundMode === "both") {
        playTone({ freq, ms: 130, gainLevel: 0.14, type: "sine", pulses: 1 });
      }
      if (cwSoundMode === "speak" || cwSoundMode === "both") {
        const delay = cwSoundMode === "both" ? 160 : 0;
        setTimeout(() => speakText(phrase), delay);
      }
    },
    [cwSoundMode]
  );

  const cueWarning = useCallback(
    (key, freq = 270, pulses = 2) => {
      if (!cwEnabled || cwSoundMode === "off") return;
      if (lastWarnKeyRef.current === key) return;
      lastWarnKeyRef.current = key;
      playTone({
        freq,
        ms: 200,
        gainLevel: 0.14,
        type: "triangle",
        pulses,
        gapMs: 110,
      });
    },
    [cwEnabled, cwSoundMode]
  );

  useEffect(() => {
    if (!cwEnabled) {
      setCwNote("Co-worker paused.");
      return;
    }
    if (liveWeight === null || liveWeight === undefined) {
      setCwNote("Waiting for live scale reading...");
      return;
    }

    const nearZero = Math.abs(liveWeight) <= 0.25;

    if (cwAutoTwoStep) {
      if (!isStable) {
        setCwNote(
          `Two-step watching ${liveWeight} kg (waiting for stability)...`
        );
        return;
      }
      if (!activeTicket) {
        if (nearZero) {
          lastStepKeyRef.current = "";
          setCwNote("Two-step ready: place empty tote/vehicle for Step 1.");
          return;
        }
        const s1Key = `s1-${activeDevice?.id}-${liveWeight}`;
        if (lastStepKeyRef.current === s1Key) return;
        lastStepKeyRef.current = s1Key;
        const created = recordFirstTicket({
          grossReading: liveWeight,
          raw: rawFrame,
          label: `CW-${new Date().toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          })}`,
        });
        if (created) {
          cueSuccess(`First weight ${liveWeight} kilograms`, 660);
          setCwNote(
            `Step 1 saved (${liveWeight} kg) for ${created.label}. Load material now.`
          );
        }
        return;
      }

      const added = Number((liveWeight - activeTicket.firstWeight).toFixed(4));
      if (added < cwMinAdded) {
        setCwNote(
          `Ticket ${activeTicket.label} open (First ${activeTicket.firstWeight} kg). Need +${cwMinAdded} kg; delta is ${added} kg.`
        );
        return;
      }
      const s2Key = `s2-${activeTicket.id}-${liveWeight}`;
      if (lastStepKeyRef.current === s2Key) return;
      lastStepKeyRef.current = s2Key;
      const done = completeGrossTicket({
        ticketId: activeTicket.id,
        grossReading: liveWeight,
        raw: rawFrame,
        source: "ai-coworker-two-step",
      });
      if (done) 
