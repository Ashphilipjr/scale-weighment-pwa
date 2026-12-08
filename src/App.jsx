import { useCallback, useEffect, useMemo, useRef, useState } from "react";

const K = {
  dev: "scale_devices_v2",
  act: "scale_active_device_v2",
  rec: "scale_records_v1",
  tkt: "scale_open_tickets_v1",
  q: "scale_drive_queue_v1",
  fw: "scale_first_weights_v1",
  url: "scale_apps_script_url_v1",
  dark: "scale_dark_mode_v1",
};

const TCP_TARGET = "192.168.1.251:8000";
const WS_TARGET = "ws://192.168.1.251:8000";

const DEFAULTS = [
  {
    id: "scale-1",
    name: "scale",
    mode: "tcp",
    tcpTarget: TCP_TARGET,
    wsUrl: WS_TARGET,
    manualGross: "",
    manualStable: true,
    simBase: 42.5,
    simJitter: 0.05,
  },
  {
    id: "scale-2",
    name: "scale #2",
    mode: "manual",
    tcpTarget: TCP_TARGET,
    wsUrl: WS_TARGET,
    manualGross: "18.4",
    manualStable: true,
    simBase: 18.4,
    simJitter: 0.02,
  },
];

const readJ = (k, fb) => {
  try {
    return JSON.parse(window.localStorage.getItem(k) || "null") ?? fb;
  } catch {
    return fb;
  }
};
const writeJ = (k, v) => {
  try {
    window.localStorage.setItem(k, JSON.stringify(v));
  } catch {}
};
const numOrNull = (v) => {
  if (v === null || v === undefined || String(v).trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const calcNet = (g, f) => {
  const gross = numOrNull(g);
  if (gross === null) return null;
  return Number((gross - (numOrNull(f) ?? 0)).toFixed(4));
};
const uid = (p) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

function parseHostPort(addr, fallbackHost = "192.168.1.251", fallbackPort = 8000) {
  const clean = String(addr || "")
    .replace(/^tcp:\/\//i, "")
    .trim();
  if (!clean) return { host: fallbackHost, port: fallbackPort };
  const idx = clean.lastIndexOf(":");
  if (idx === -1) return { host: clean, port: fallbackPort };
  const host = clean.slice(0, idx).trim() || fallbackHost;
  const parsedPort = parseInt(clean.slice(idx + 1).trim(), 10);
  const port = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : fallbackPort;
  return { host, port };
}

function parseScaleFrame(rawText) {
  const text = String(rawText ?? "").trim();
  if (!text) return null;
  try {
    const j = JSON.parse(text);
    const w = numOrNull(j.weight ?? j.grossWeight ?? j.gross ?? j.net);
    if (w !== null) {
      return {
        weight: w,
        stable: j.stable !== undefined ? Boolean(j.stable) : !/US|UNSTABLE|MOTION/i.test(text),
        raw: text,
      };
    }
  } catch {}

  const match = text.match(/[-+]?\d+(?:\.\d+)?/);
  if (!match) return null;
  const num = numOrNull(match[0]);
  if (num === null) return null;
  const unstableHint = /\b(US|UNSTABLE|MOV|MOTION|IN\s*MOTION|\?)\b/i.test(text);
  const stableHint = /\b(ST|STABLE|OK|GROSS|NET)\b/i.test(text);
  return {
    weight: num,
    stable: unstableHint ? false : stableHint ? true : true,
    raw: text,
  };
}

function beep(freq = 880, ms = 130, pulses = 1) {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!beep.ctx) beep.ctx = new AC();
    if (beep.ctx.state === "suspended") beep.ctx.resume().catch(() => {});
    for (let i = 0; i < pulses; i++) {
      const t = beep.ctx.currentTime + (i * (ms + 110)) / 1000;
      const o = beep.ctx.createOscillator();
      const g = beep.ctx.createGain();
      o.frequency.setValueAtTime(freq, t);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.14, t + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, t + ms / 1000);
      o.connect(g);
      g.connect(beep.ctx.destination);
      o.start(t);
      o.stop(t + ms / 1000 + 0.02);
    }
  } catch {}
}

function speak(txt) {
  try {
    if (!("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(txt);
    u.rate = 1.05;
    window.speechSynthesis.speak(u);
  } catch {}
}

async function sendBatch(url, payload) {
  if (!url || !url.trim()) throw new Error("Apps Script URL missing");
  const r = await fetch(url.trim(), {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(payload),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const txt = await r.text();
  try {
    const j = JSON.parse(txt);
    if (j && j.ok === false) throw new Error(j.error || "Rejected");
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
  }
}

export default function App() {
  const [dark, setDark] = useState(() => Boolean(readJ(K.dark, true)));
  const [devices, setDevices] = useState(() => {
    const s = readJ(K.dev, null);
    return Array.isArray(s) && s.length ? s : DEFAULTS;
  });
  const [activeId, setActiveId] = useState(() => readJ(K.act, null) || DEFAULTS[0].id);
  const [newName, setNewName] = useState("");
  const [newMode, setNewMode] = useState("tcp");
  const [newTcp, setNewTcp] = useState(TCP_TARGET);
  const [newWs, setNewWs] = useState(WS_TARGET);
  const [wsMap, setWsMap] = useState({});
  const [tcpMap, setTcpMap] = useState({});
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [tick, setTick] = useState(0);
  const [firstMap, setFirstMap] = useState(() => readJ(K.fw, {}));
  const [firstDraft, setFirstDraft] = useState("");
  const [tickets, setTickets] = useState(() => readJ(K.tkt, []));
  const [activeTktId, setActiveTktId] = useState(null);
  const [tktLabel, setTktLabel] = useState("");
  const [records, setRecords] = useState(() => readJ(K.rec, []));
  const [filterId, setFilterId] = useState("ALL");

  const [cwOn, setCwOn] = useState(false);
  const [cwAuto, setCwAuto] = useState(true);
  const [cwTwo, setCwTwo] = useState(false);
  const [cwMinNet, setCwMinNet] = useState(1);
  const [cwMinAdd, setCwMinAdd] = useState(2);
  const [cwNeg, setCwNeg] = useState(true);
  const [cwBatchN, setCwBatchN] = useState(0);
  const [cwSound, setCwSound] = useState("beep");
  const [cwNote, setCwNote] = useState("Co-worker standing by.");
  const [flagged, setFlagged] = useState(null);

  const [syncUrl, setSyncUrl] = useState(() => readJ(K.url, ""));
  const [queue, setQueue] = useState(() => readJ(K.q, []));
  const [syncMsg, setSyncMsg] = useState("Idle");
  const [flushing, setFlushing] = useState(false);

  const lastSig = useRef("");
  const armed = useRef(true);
  const lastStep = useRef("");
  const lastWarn = useRef("");
  const buf = useRef([]);
  const urlRef = useRef(syncUrl);
  urlRef.current = syncUrl;

  useEffect(() => writeJ(K.dark, dark), [dark]);
  useEffect(() => writeJ(K.dev, devices), [devices]);
  useEffect(() => writeJ(K.act, activeId), [activeId]);
  useEffect(() => writeJ(K.rec, records), [records]);
  useEffect(() => writeJ(K.tkt, tickets), [tickets]);
  useEffect(() => writeJ(K.q, queue), [queue]);
  useEffect(() => writeJ(K.fw, firstMap), [firstMap]);
  useEffect(() => writeJ(K.url, syncUrl), [syncUrl]);

  const dev = useMemo(
    () => devices.find((d) => d.id === activeId) || devices[0] || DEFAULTS[0],
    [devices, activeId]
  );
  useEffect(() => {
    if (dev?.id && dev.id !== activeId) setActiveId(dev.id);
  }, [dev?.id, activeId]);
  useEffect(() => {
    const id = setInterval(() => setTick((n) => n + 1), 900);
    return () => clearInterval(id);
  }, []);

  // Native Capacitor ScaleTcp connection for active TCP device
  useEffect(() => {
    const tcpPlugin = window.Capacitor?.Plugins?.ScaleTcp;
    if (!dev || dev.mode !== "tcp") return;

    const { host, port } = parseHostPort(dev.tcpTarget || TCP_TARGET);
    if (!tcpPlugin) {
      setTcpMap((p) => ({
        ...p,
        [dev.id]: {
          ...(p[dev.id] || {}),
          status: "plugin-missing",
          message: "ScaleTcp native plugin not registered",
        },
      }));
      return;
    }

    let cancelled = false;
    const handles = [];

    setTcpMap((p) => ({
      ...p,
      [dev.id]: {
        ...(p[dev.id] || {}),
        status: "connecting",
        message: `${host}:${port}`,
      },
    }));

    (async () => {
      try {
        const hStatus = await tcpPlugin.addListener("scaleStatus", (ev) => {
          if (cancelled) return;
          setTcpMap((p) => ({
            ...p,
            [dev.id]: {
              ...(p[dev.id] || {}),
              status: ev?.status || "connected",
              message: ev?.message || "",
            },
          }));
        });
        if (hStatus) handles.push(hStatus);

        const hData = await tcpPlugin.addListener("scaleData", (ev) => {
          if (cancelled) return;
          const parsed = parseScaleFrame(ev?.raw ?? ev?.data ?? ev?.line ?? "");
          if (parsed) {
            setTcpMap((p) => ({
              ...p,
              [dev.id]: {
                ...(p[dev.id] || {}),
                weight: parsed.weight,
                stable: parsed.stable,
                raw: parsed.raw,
                status: "connected",
              },
            }));
          } else if (ev?.raw) {
            setTcpMap((p) => ({
              ...p,
              [dev.id]: { ...(p[dev.id] || {}), raw: String(ev.raw) },
            }));
          }
        });
        if (hData) handles.push(hData);

        if (!cancelled) {
          await tcpPlugin.connect({ host, port });
        }
      } catch (err) {
        if (!cancelled) {
          setTcpMap((p) => ({
            ...p,
            [dev.id]: {
              ...(p[dev.id] || {}),
              status: "error",
              message: err?.message || "TCP connect failed",
            },
          }));
        }
      }
    })();

    return () => {
      cancelled = true;
      handles.forEach((h) => {
        try {
          h.remove?.();
        } catch {}
      });
      try {
        tcpPlugin.disconnect?.();
      } catch {}
    };
  }, [dev?.id, dev?.mode, dev?.tcpTarget, reconnectNonce]);

  // WebSocket connections for WS mode devices
  useEffect(() => {
    const wsDevs = devices.filter((d) => d.mode === "ws" && d.wsUrl);
    if (!wsDevs.length) return;
    const socks = wsDevs.map((d) => {
      try {
        setWsMap((p) => ({ ...p, [d.id]: { ...(p[d.id] || {}), status: "connecting" } }));
        const ws = new WebSocket(d.wsUrl);
        ws.onopen = () => setWsMap((p) => ({ ...p, [d.id]: { ...(p[d.id] || {}), status: "connected" } }));
        ws.onmessage = (ev) => {
          const parsed = parseScaleFrame(ev.data);
          if (parsed) {
            setWsMap((p) => ({
              ...p,
              [d.id]: { ...parsed, status: "connected" },
            }));
          }
        };
        ws.onerror = () => setWsMap((p) => ({ ...p, [d.id]: { ...(p[d.id] || {}), status: "error" } }));
        ws.onclose = () => setWsMap((p) => ({ ...p, [d.id]: { ...(p[d.id] || {}), status: "disconnected" } }));
        return ws;
      } catch {
        setWsMap((p) => ({ ...p, [d.id]: { ...(p[d.id] || {}), status: "error" } }));
        return null;
      }
    });
    return () =>
      socks.forEach((s) => {
        try {
          s?.close();
        } catch {}
      });
  }, [devices]);

  const { liveW, stable, raw, conn } = useMemo(() => {
    if (!dev) return { liveW: null, stable: false, raw: "", conn: "None" };
    if (dev.mode === "tcp") {
      const x = tcpMap[dev.id];
      return {
        liveW: numOrNull(x?.weight),
        stable: Boolean(x?.stable),
        raw: x?.raw || "",
        conn: x?.status || "tcp",
      };
    }
    if (dev.mode === "manual") {
      return {
        liveW: numOrNull(dev.manualGross),
        stable: Boolean(dev.manualStable),
        raw: `MANUAL:${dev.manualGross || 0}`,
        conn: "Keypad",
      };
    }
    if (dev.mode === "ws") {
      const x = wsMap[dev.id];
      return {
        liveW: numOrNull(x?.weight),
        stable: Boolean(x?.stable),
        raw: x?.raw || "",
        conn: x?.status || "ws",
      };
    }
    const base = numOrNull(dev.simBase) ?? 0;
    const jit = numOrNull(dev.simJitter) ?? 0.03;
    const settle = tick % 6 === 0;
    const val = Number(
      (base + (settle ? ((tick % 3) - 1) * Math.max(jit * 4, 0.25) : Math.sin(tick * 1.7) * jit)).toFixed(2)
    );
    return { liveW: val, stable: !settle, raw: `SIM,ST,${val.toFixed(2)},kg`, conn: "Simulated" };
  }, [dev, tick, tcpMap, wsMap]);

  const firstW = useMemo(() => (dev ? numOrNull(firstMap[dev.id]) : null), [dev, firstMap]);
  useEffect(() => setFirstDraft(firstW === null ? "" : String(firstW)), [firstW, dev?.id]);
  const netW = useMemo(() => calcNet(liveW, firstW), [liveW, firstW]);
  const setFirstW = useCallback(
    (v) => {
      if (dev) setFirstMap((p) => ({ ...p, [dev.id]: numOrNull(v) }));
    },
    [dev]
  );

  const addRec = useCallback(
    (part) => {
      const gross = numOrNull(part.grossWeight);
      const first = numOrNull(part.firstWeight) ?? firstW ?? 0;
      const entry = {
        id: uid("rec"),
        timestamp: new Date().toISOString(),
        deviceId: part.deviceId || dev?.id || "unknown",
        deviceName: part.deviceName || dev?.name || "scale",
        label: part.label || "",
        grossWeight: gross,
        firstWeight: first,
        netWeight: numOrNull(part.netWeight) ?? calcNet(gross, first),
        source: part.source || "manual",
        note: part.note || "",
        raw: part.raw || "",
      };
      setRecords((p) => [entry, ...p]);
      return entry;
    },
    [dev, firstW]
  );

  const actTkt = useMemo(() => tickets.find((t) => t.id === activeTktId) || tickets[0] || null, [tickets, activeTktId]);

  const startTkt = useCallback(
    ({ grossReading, raw: r, label }) => {
      const g = numOrNull(grossReading);
      if (g === null) return null;
      const t = {
        id: uid("tkt"),
        deviceId: dev?.id || "unknown",
        deviceName: dev?.name || "scale",
        label: (label || "").trim() || `TKT-${String(tickets.length + 1).padStart(3, "0")}`,
        firstWeight: Number(g.toFixed(4)),
        firstTimestamp: new Date().toISOString(),
        firstRaw: r || "",
      };
      setTickets((p) => [t, ...p]);
      setActiveTktId(t.id);
      return t;
    },
    [dev, tickets.length]
  );

  const finishTkt = useCallback(
    ({ ticketId, grossReading, raw: r, source = "two-step" }) => {
      const target = tickets.find((t) => t.id === (ticketId || actTkt?.id));
      const g = numOrNull(grossReading);
      if (!target || g === null) return null;
      const grossVal = Number(g.toFixed(4));
      const saved = addRec({
        deviceId: target.deviceId,
        deviceName: target.deviceName,
        label: target.label,
        grossWeight: grossVal,
        firstWeight: target.firstWeight,
        netWeight: calcNet(grossVal, target.firstWeight),
        source,
        raw: r,
      });
      setTickets((p) => {
        const nx = p.filter((x) => x.id !== target.id);
        setActiveTktId(nx[0]?.id ?? null);
        return nx;
      });
      return saved;
    },
    [actTkt, tickets, addRec]
  );

  const pushBatch = useCallback(async (list, trigger = "auto-batch") => {
    if (!list?.length) return;
    const batchId = uid("batch");
    setSyncMsg(`Syncing ${list.length} record(s)...`);
    try {
      await sendBatch(urlRef.current, { batchId, sentAt: new Date().toISOString(), records: list });
      setSyncMsg(`Synced ${batchId} (${list.length} rows).`);
    } catch (e) {
      setQueue((p) => [
        ...p,
        {
          batchId,
          createdAt: new Date().toISOString(),
          trigger,
          attempts: 0,
          lastError: e.message || "Sync failed",
          records: list,
        },
      ]);
      setSyncMsg(`Queued offline (${e.message || "no connection"}).`);
    }
  }, []);

  const flushQ = useCallback(async () => {
    if (flushing || !queue.length) return;
    setFlushing(true);
    setSyncMsg("Flushing queue...");
    const rem = [];
    for (const b of queue) {
      try {
        await sendBatch(urlRef.current, { batchId: b.batchId, sentAt: new Date().toISOString(), records: b.records });
      } catch (e) {
        rem.push({ ...b, attempts: (b.attempts || 0) + 1, lastError: e.message || "Retry failed" });
      }
    }
    setQueue(rem);
    setFlushing(false);
    setSyncMsg(rem.length ? `${rem.length} batch(es) still queued.` : "All queued batches synced.");
  }, [flushing, queue]);

  useEffect(() => {
    window.addEventListener("online", flushQ);
    return () => window.removeEventListener("online", flushQ);
  }, [flushQ]);

  const okCue = useCallback(
    (phrase, freq = 920) => {
      if (cwSound === "off") return;
      if (cwSound === "beep" || cwSound === "both") beep(freq, 130, 1);
      if (cwSound === "speak" || cwSound === "both") setTimeout(() => speak(phrase), cwSound === "both" ? 160 : 0);
    },
    [cwSound]
  );

  const warnCue = useCallback(
    (key, freq = 270, pulses = 2) => {
      if (!cwOn || cwSound === "off" || lastWarn.current === key) return;
      lastWarn.current = key;
      beep(freq, 200, pulses);
    },
    [cwOn, cwSound]
  );

  useEffect(() => {
    if (!cwOn) return setCwNote("Co-worker paused.");
    if (liveW === null) return setCwNote("Waiting for live scale reading...");
    const zero = Math.abs(liveW) <= 0.25;
    if (cwTwo) {
      if (!stable) return setCwNote(`Two-step watching ${liveW} kg (settling)...`);
      if (!actTkt) {
        if (zero) {
          lastStep.current = "";
          return setCwNote("Two-step ready for Step 1.");
        }
        const k1 = `s1-${dev?.id}-${liveW}`;
        if (lastStep.current === k1) return;
        lastStep.current = k1;
        const t = startTkt({
          grossReading: liveW,
          raw,
          label: `CW-${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`,
        });
        if (t) {
          okCue(`First weight ${liveW} kilograms`, 660);
          setCwNote(`Step 1 saved (${liveW} kg) for ${t.label}.`);
        }
        return;
      }
      const add = Number((liveW - actTkt.firstWeight).toFixed(4));
      if (add < cwMinAdd)
        return setCwNote(`Open ${actTkt.label} (First ${actTkt.firstWeight} kg). Need +${cwMinAdd} kg (delta ${add}).`);
      const k2 = `s2-${actTkt.id}-${liveW}`;
      if (lastStep.current === k2) return;
      lastStep.current = k2;
      const done = finishTkt({ ticketId: actTkt.id, grossReading: liveW, raw, source: "ai-coworker-two-step" });
      if (done) {
        okCue(`Net weight ${done.netWeight} kilograms`, 980);
        setCwNote(`Step 2 saved ${done.label}: Net ${done.netWeight} kg.`);
        if (cwBatchN >= 1) {
          buf.current.push(done);
          if (buf.current.length >= cwBatchN) pushBatch(buf.current.splice(0, cwBatchN), "ai-coworker-two-step");
        }
      }
      return;
    }
    if (zero) {
      armed.current = true;
      lastSig.current = "";
      lastWarn.current = "";
      return setCwNote("At zero — armed.");
    }
    if (!stable) {
      setCwNote(`Unstable (${liveW} kg)...`);
      return warnCue(`u-${Math.round(liveW * 10)}`, 310, 1);
    }
    const sig = `${dev?.id}|${liveW}|${firstW ?? 0}|${netW}`;
    if (!armed.current || lastSig.current === sig) return setCwNote(`Already handled ${liveW} kg.`);
    if (netW === null || netW < cwMinNet) {
      setCwNote(`Net ${netW ?? "--"} kg < min ${cwMinNet} kg.`);
      return warnCue(`m-${netW}`, 260, 2);
    }
    if (cwNeg && netW < 0) {
      lastSig.current = sig;
      armed.current = false;
      const reason = `Negative net weight (${netW} kg)`;
      setFlagged({
        deviceId: dev?.id || "unknown",
        deviceName: dev?.name || "scale",
        grossWeight: liveW,
        firstWeight: firstW ?? 0,
        netWeight: netW,
        raw,
        reason,
      });
      setCwNote(`Flagged: ${reason}`);
      return warnCue(`n-${netW}`, 230, 3);
    }
    if (cwAuto) {
      lastSig.current = sig;
      armed.current = false;
      lastWarn.current = "";
      const saved = addRec({ grossWeight: liveW, firstWeight: firstW ?? 0, netWeight: netW, source: "ai-coworker", raw });
      okCue(`Captured ${netW} kilograms`, 920);
      if (cwBatchN >= 1) {
        buf.current.push(saved);
        setCwNote(`Captured Net ${netW} kg (${buf.current.length}/${cwBatchN} in batch).`);
        if (buf.current.length >= cwBatchN) pushBatch(buf.current.splice(0, cwBatchN), "ai-coworker-auto-batch");
      } else setCwNote(`Auto-captured Net ${netW} kg.`);
    } else setCwNote(`Stable Net ${netW} kg ready.`);
  }, [
    cwOn,
    liveW,
    stable,
    cwTwo,
    actTkt,
    dev,
    raw,
    cwMinAdd,
    cwMinNet,
    cwNeg,
    cwAuto,
    firstW,
    netW,
    startTkt,
    finishTkt,
    addRec,
    pushBatch,
    okCue,
    warnCue,
  ]);

  const patchDev = (patch) => dev && setDevices((p) => p.map((d) => (d.id === dev.id ? { ...d, ...patch } : d)));
  const shown = useMemo(() => (filterId === "ALL" ? records : records.filter((r) => r.deviceId === filterId)), [records, filterId]);

  const exportCsv = () => {
    const h = ["id", "timestamp", "deviceId", "deviceName", "label", "grossWeight", "firstWeight", "netWeight", "source", "note"];
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const blob = new Blob(
      [[h.join(","), ...shown.map((r) => h.map((k) => esc(r[k])).join(","))].join("\n")],
      { type: "text/csv;charset=utf-8;" }
    );
    const u = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = u;
    a.download = `weighments-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(u);
  };

  const t = dark
    ? {
        pageBg: "#0b0f17",
        cardBg: "#131a26",
        heroBg: "#0f172a",
        border: "#263248",
        text: "#f1f5f9",
        muted: "#94a3b8",
        inputBg: "#0b0f17",
        btnBg: "#2563eb",
        btnBorder: "#3b82f6",
        btnText: "#fff",
        subBg: "#1e293b",
        subBorder: "#334155",
        subText: "#e2e8f0",
        softBox: "#192232",
        rowBg: "#101722",
      }
    : {
        pageBg: "#f3f4f6",
        cardBg: "#ffffff",
        heroBg: "#111827",
        border: "#d1d5db",
        text: "#111827",
        muted: "#4b5563",
        inputBg: "#ffffff",
        btnBg: "#111827",
        btnBorder: "#111827",
        btnText: "#fff",
        subBg: "#f3f4f6",
        subBorder: "#9ca3af",
        subText: "#111827",
        softBox: "#f9fafb",
        rowBg: "#f9fafb",
      };

  const card = { background: t.cardBg, border: `1px solid ${t.border}`, borderRadius: 12, padding: 14, marginBottom: 12 };
  const btn = {
    padding: "10px 14px",
    borderRadius: 8,
    border: `1px solid ${t.btnBorder}`,
    background: t.btnBg,
    color: t.btnText,
    fontWeight: 600,
    fontSize: 14,
    cursor: "pointer",
  };
  const sub = { ...btn, background: t.subBg, color: t.subText, border: `1px solid ${t.subBorder}` };
  const inp = { padding: 8, borderRadius: 8, border: `1px solid ${t.border}`, background: t.inputBg, color: t.text };

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", background: t.pageBg, minHeight: "100vh", padding: 12, color: t.text }}>
      <div style={{ maxWidth: 680, margin: "0 auto" }}>
        <header style={{ ...card, background: t.heroBg, color: "#fff" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
            <div>
              <div style={{ fontSize: 12, opacity: 0.78 }}>
                {dev?.name} • {conn} {dev?.mode === "tcp" ? `(${dev.tcpTarget || TCP_TARGET})` : ""}
              </div>
              <div style={{ fontSize: 32, fontWeight: 800 }}>
                {netW ?? "--"} <span style={{ fontSize: 16, fontWeight: 500 }}>kg NET</span>
              </div>
              <div style={{ fontSize: 13, opacity: 0.88 }}>
                Gross: {liveW ?? "--"} kg | First: {firstW ?? 0} kg |{" "}
                <strong style={{ color: stable ? "#34d399" : "#fbbf24" }}>{stable ? "STABLE" : "UNSTABLE"}</strong>
              </div>
              {raw && (
                <div style={{ fontSize: 11, opacity: 0.72, marginTop: 2, fontFamily: "monospace" }}>
                  Raw: {raw}
                </div>
              )}
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => setDark((d) => !d)}
                style={{
                  padding: "8px 10px",
                  borderRadius: 8,
                  border: "1px solid #475569",
                  background: "#1e293b",
                  color: "#f8fafc",
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {dark ? "Light Mode" : "Dark Mode"}
              </button>
              <button
                type="button"
                style={{ ...btn, background: "#059669", borderColor: "#059669" }}
                disabled={liveW === null}
                onClick={() => {
                  addRec({ grossWeight: liveW, firstWeight: firstW ?? 0, netWeight: netW, source: "manual", raw });
                  okCue(`Saved ${netW} kilograms`);
                }}
              >
                Capture
              </button>
            </div>
          </div>

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 12, alignItems: "center" }}>
            <select
              aria-label="Client selector"
              value={dev?.id || ""}
              onChange={(e) => {
                setActiveId(e.target.value);
                armed.current = true;
                lastSig.current = "";
              }}
              style={{
                padding: "8px 10px",
                borderRadius: 8,
                border: "1px solid #475569",
                background: "#1e293b",
                color: "#fff",
                fontSize: 13,
                fontWeight: 600,
              }}
            >
              {devices.map((d, i) => (
                <option key={d.id} value={d.id}>
                  #{i + 1}: {d.name} ({d.mode})
                </option>
              ))}
            </select>
            {devices.map((d, i) => (
              <button
                key={d.id}
                type="button"
                onClick={() => {
                  setActiveId(d.id);
                  armed.current = true;
                  lastSig.current = "";
                }}
                style={{
                  padding: "6px 10px",
                  borderRadius: 999,
                  border: "1px solid #4b5563",
                  background: d.id === dev?.id ? "#2563eb" : "#1e293b",
                  color: "#fff",
                  fontSize: 12,
                  cursor: "pointer",
                }}
              >
                #{i + 1} {d.name}
              </button>
            ))}
          </div>
        </header>

        {dev && (
          <section style={card}>
            <h3 style={{ margin: "0 0 8px", fontSize: 16 }}>Scale / Client Settings</h3>
            <div style={{ display: "grid", gap: 8 }}>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <input
                  type="text"
                  value={dev.name}
                  onChange={(e) => patchDev({ name: e.target.value })}
                  style={{ ...inp, flex: 1, minWidth: 150 }}
                />
                <select value={dev.mode} onChange={(e) => patchDev({ mode: e.target.value })} style={inp}>
                  <option value="tcp">Raw TCP (Capacitor)</option>
                  <option value="ws">WebSocket Bridge</option>
                  <option value="sim">Simulator</option>
                  <option value="manual">Manual Keypad</option>
                </select>
              </div>
              {dev.mode === "tcp" && (
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                  <input
                    type="text"
                    placeholder="192.168.1.251:8000"
                    value={dev.tcpTarget || TCP_TARGET}
                    onChange={(e) => patchDev({ tcpTarget: e.target.value })}
                    style={{ ...inp, flex: 1, minWidth: 180 }}
                  />
                  <button type="button" style={sub} onClick={() => setReconnectNonce((n) => n + 1)}>
                    Reconnect TCP
                  </button>
                </div>
              )}
              {dev.mode === "ws" && (
                <input
                  type="text"
                  value={dev.wsUrl || ""}
                  onChange={(e) => patchDev({ wsUrl: e.target.value })}
                  style={inp}
                />
              )}
              {dev.mode === "manual" && (
                <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  <input
                    type="number"
                    step="any"
                    value={dev.manualGross}
                    onChange={(e) => patchDev({ manualGross: e.target.value })}
                    style={{ ...inp, flex: 1 }}
                  />
                  <label style={{ fontSize: 13 }}>
                    <input
                      type="checkbox"
                      checked={Boolean(dev.manualStable)}
                      onChange={(e) => patchDev({ manualStable: e.target.checked })}
                    />{" "}
                    Stable
                  </label>
                </div>
              )}
              {dev.mode === "sim" && (
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <label style={{ fontSize: 13 }}>
                    Sim Base:{" "}
                    <input
                      type="number"
                      step="any"
                      value={dev.simBase}
                      onChange={(e) => patchDev({ simBase: numOrNull(e.target.value) ?? 0 })}
                      style={{ ...inp, width: 90, padding: 6 }}
                    />
                  </label>
                  <button type="button" style={sub} onClick={() => patchDev({ simBase: 0 })}>
                    Zero (0 kg)
                  </button>
                </div>
              )}
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const d = {
                  id: uid("scale"),
                  name: newName.trim() || `scale #${devices.length + 1}`,
                  mode: newMode,
                  tcpTarget: newTcp.trim() || TCP_TARGET,
                  wsUrl: newWs.trim() || WS_TARGET,
                  manualGross: "0",
                  manualStable: true,
                  simBase: 25,
                  simJitter: 0.03,
                };
                setDevices((p) => [...p, d]);
                setActiveId(d.id);
                setNewName("");
              }}
              style={{
                display: "flex",
                gap: 6,
                flexWrap: "wrap",
                marginTop: 12,
                paddingTop: 10,
                borderTop: `1px solid ${t.border}`,
              }}
            >
              <input
                type="text"
                placeholder="New client name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                style={{ ...inp, flex: 1, minWidth: 120 }}
              />
              <select value={newMode} onChange={(e) => setNewMode(e.target.value)} style={inp}>
                <option value="tcp">TCP</option>
                <option value="ws">WS</option>
                <option value="sim">Sim</option>
                <option value="manual">Manual</option>
              </select>
              {newMode === "tcp" && (
                <input
                  type="text"
                  value={newTcp}
                  onChange={(e) => setNewTcp(e.target.value)}
                  style={{ ...inp, flex: 1, minWidth: 140 }}
                />
              )}
              {newMode === "ws" && (
                <input
                  type="text"
                  value={newWs}
                  onChange={(e) => setNewWs(e.target.value)}
                  style={{ ...inp, flex: 1, minWidth: 140 }}
                />
              )}
              <button type="submit" style={sub}>
                + Add
              </button>
            </form>
          </section>
        )}

        <section style={card}>
          <h3 style={{ margin: "0 0 8px", fontSize: 16 }}>First / Container Weight (Tare)</h3>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input
              type="number"
              step="any"
              placeholder="Container kg"
              value={firstDraft}
              onChange={(e) => {
                setFirstDraft(e.target.value);
                setFirstW(e.target.value);
              }}
              style={{ ...inp, width: 140 }}
            />
            <button
              type="button"
              style={sub}
              disabled={liveW === null}
              onClick={() => setFirstW(Number(liveW.toFixed(4)))}
            >
              Use Current ({liveW ?? "--"} kg)
            </button>
            <button type="button" style={sub} disabled={firstW === null} onClick={() => setFirstW(null)}>
              Clear
            </button>
          </div>
        </section>

        <section style={card}>
          <h3 style={{ margin: "0 0 8px", fontSize: 16 }}>Two-Step Weighment (First → Gross)</h3>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
            <input
              type="text"
              placeholder="Truck / Tote ID"
              value={tktLabel}
              onChange={(e) => setTktLabel(e.target.value)}
              style={{ ...inp, flex: 1, minWidth: 130 }}
            />
            <button
              type="button"
              style={sub}
              disabled={liveW === null}
              onClick={() => {
                startTkt({ grossReading: liveW, raw, label: tktLabel });
                setTktLabel("");
              }}
            >
              Step 1: First ({liveW ?? "--"} kg)
            </button>
          </div>
          {actTkt ? (
            <div
              style={{
                background: dark ? "#172554" : "#eff6ff",
                padding: 10,
                borderRadius: 8,
                border: `1px solid ${dark ? "#1d4ed8" : "#bfdbfe"}`,
              }}
            >
              <div style={{ fontSize: 14, fontWeight: 700 }}>
                Open: {actTkt.label} • First: {actTkt.firstWeight} kg
              </div>
              <div style={{ fontSize: 13, margin: "4px 0 8px" }}>
                Preview Net: <strong>{calcNet(liveW, actTkt.firstWeight) ?? "--"} kg</strong>
              </div>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <button
                  type="button"
                  style={btn}
                  disabled={liveW === null}
                  onClick={() => finishTkt({ ticketId: actTkt.id, grossReading: liveW, raw })}
                >
                  Step 2: Save Gross & Net
                </button>
                <button
                  type="button"
                  style={sub}
                  onClick={() => setTickets((p) => p.filter((x) => x.id !== actTkt.id))}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <div style={{ fontSize: 13, color: t.muted }}>No open first-weight tickets.</div>
          )}
        </section>

        <section style={card}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
            <h3 style={{ margin: 0, fontSize: 16 }}>AI Co-Worker</h3>
            <label style={{ fontSize: 14, fontWeight: 600 }}>
              <input type="checkbox" checked={cwOn} onChange={(e) => setCwOn(e.target.checked)} /> Enabled
            </label>
          </div>
          <div style={{ fontSize: 13, background: t.softBox, padding: 8, borderRadius: 8, marginBottom: 10 }}>
            {cwNote}
          </div>
          {flagged && (
            <div
              style={{
                background: dark ? "#450a0a" : "#fef2f2",
                border: `1px solid ${dark ? "#991b1b" : "#fca5a5"}`,
                padding: 10,
                borderRadius: 8,
                marginBottom: 10,
              }}
            >
              <div style={{ fontWeight: 700, color: dark ? "#fecaca" : "#991b1b", fontSize: 13 }}>
                Review Flag: {flagged.reason} ({flagged.netWeight} kg)
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                <button
                  type="button"
                  style={{ ...btn, background: "#b91c1c", borderColor: "#b91c1c" }}
                  onClick={() => {
                    addRec({ ...flagged, source: "ai-coworker-approved", note: flagged.reason });
                    setFlagged(null);
                  }}
                >
                  Approve & Save
                </button>
                <button type="button" style={sub} onClick={() => setFlagged(null)}>
                  Dismiss
                </button>
              </div>
            </div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, fontSize: 13 }}>
            <label>
              <input type="checkbox" checked={cwAuto} onChange={(e) => setCwAuto(e.target.checked)} /> Auto-save stable
            </label>
            <label>
              <input type="checkbox" checked={cwTwo} onChange={(e) => setCwTwo(e.target.checked)} /> Auto Two-Step
            </label>
            <label>
              <input type="checkbox" checked={cwNeg} onChange={(e) => setCwNeg(e.target.checked)} /> Flag negative net
            </label>
            <label>
              Sound:{" "}
              <select
                value={cwSound}
                onChange={(e) => setCwSound(e.target.value)}
                style={{ ...inp, padding: 4 }}
              >
                <option value="beep">Beep</option>
                <option value="speak">Voice</option>
                <option value="both">Both</option>
                <option value="off">Off</option>
              </select>
            </label>
            <label>
              Min Net:{" "}
              <input
                type="number"
                step="0.5"
                value={cwMinNet}
                onChange={(e) => setCwMinNet(numOrNull(e.target.value) ?? 0)}
                style={{ ...inp, width: 68, padding: 4 }}
              />
            </label>
            <label>
              Min Added 2-Step:{" "}
              <input
                type="number"
                step="0.5"
                value={cwMinAdd}
                onChange={(e) => setCwMinAdd(numOrNull(e.target.value) ?? 0.1)}
                style={{ ...inp, width: 68, padding: 4 }}
              />
            </label>
            <label style={{ gridColumn: "1 / -1" }}>
              Auto-Sync Every N:{" "}
              <input
                type="number"
                min="0"
                step="1"
                value={cwBatchN}
                onChange={(e) => setCwBatchN(Math.max(0, Math.floor(numOrNull(e.target.value) ?? 0)))}
                style={{ ...inp, width: 68, padding: 4 }}
              />
            </label>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
            <button
              type="button"
              style={sub}
              onClick={() => {
                armed.current = true;
                lastSig.current = "";
                lastWarn.current = "";
                setCwNote("Co-worker re-armed.");
              }}
            >
              Re-Arm Cycle
            </button>
            {cwBatchN > 0 && (
              <button
                type="button"
                style={sub}
                onClick={() => buf.current.length && pushBatch(buf.current.splice(0), "manual-flush")}
              >
                Flush Buffer ({buf.current.length}/{cwBatchN})
              </button>
            )}
          </div>
        </section>

        <section style={card}>
          <h3 style={{ margin: "0 0 8px", fontSize: 16 }}>Sheets Sync & Offline Queue ({queue.length})</h3>
          <input
            type="text"
            placeholder="https://script.google.com/macros/s/.../exec"
            value={syncUrl}
            onChange={(e) => setSyncUrl(e.target.value)}
            style={{ ...inp, width: "100%", boxSizing: "border-box", marginBottom: 8 }}
          />
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <button
              type="button"
              style={btn}
              disabled={!records.length}
              onClick={() => pushBatch(records.slice(0, 25), "send-recent")}
            >
              Send Latest ({Math.min(records.length, 25)})
            </button>
            <button type="button" style={sub} disabled={flushing || !queue.length} onClick={flushQ}>
              {flushing ? "Retrying..." : `Retry Queue (${queue.length})`}
            </button>
            <span style={{ fontSize: 12, color: t.muted }}>{syncMsg}</span>
          </div>
          {queue.map((b) => (
            <div
              key={b.batchId}
              style={{
                fontSize: 12,
                background: dark ? "#422006" : "#fffbeb",
                border: `1px solid ${dark ? "#a16207" : "#fcd34d"}`,
                padding: 8,
                borderRadius: 8,
                marginTop: 8,
              }}
            >
              <strong>{b.batchId}</strong> • {b.records.length} rows • {b.lastError || "Pending"}
              <button
                type="button"
                style={{ ...sub, padding: "4px 8px", fontSize: 11, marginLeft: 8 }}
                onClick={() => setQueue((p) => p.filter((x) => x.batchId !== b.batchId))}
              >
                Discard
              </button>
            </div>
          ))}
        </section>

        <section style={card}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
              marginBottom: 8,
            }}
          >
            <h3 style={{ margin: 0, fontSize: 16 }}>Saved Records ({shown.length})</h3>
            <div style={{ display: "flex", gap: 6 }}>
              <select
                value={filterId}
                onChange={(e) => setFilterId(e.target.value)}
                style={{ ...inp, padding: 6, borderRadius: 6, fontSize: 12 }}
              >
                <option value="ALL">All Scales</option>
                {devices.map((d) => (
                  <option key={d.id} value={d.id}>
                    {d.name}
                  </option>
                ))}
              </select>
              <button type="button" style={{ ...sub, padding: "6px 10px", fontSize: 12 }} onClick={exportCsv}>
                Export CSV
              </button>
            </div>
          </div>
          {!shown.length ? (
            <div style={{ fontSize: 13, color: t.muted }}>No records captured yet.</div>
          ) : (
            <div style={{ display: "grid", gap: 6, maxHeight: 340, overflowY: "auto" }}>
              {shown.map((r) => (
                <div
                  key={r.id}
                  style={{
                    padding: 8,
                    borderRadius: 8,
                    background: t.rowBg,
                    border: `1px solid ${t.border}`,
                    fontSize: 13,
                    display: "flex",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <div>
                    <strong>{r.netWeight} kg NET</strong>{" "}
                    <span style={{ color: t.muted }}>
                      (Gross {r.grossWeight} − First {r.firstWeight})
                    </span>
                    <div style={{ fontSize: 11, color: t.muted }}>
                      {r.deviceName} {r.label ? `• ${r.label}` : ""} • {r.source} •{" "}
                      {new Date(r.timestamp).toLocaleTimeString()}
                    </div>
                  </div>
                  <button
                    type="button"
                    style={{ ...sub, padding: "4px 8px", fontSize: 11, height: "fit-content" }}
                    onClick={() => setRecords((p) => p.filter((x) => x.id !== r.id))}
                  >
                    Del
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
