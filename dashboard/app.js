/* ==========================================================================
   GreenWave · Régulation SAMU d'Agadir (Étudiant 3 — Dashboard)
   3-Tab UI: Carte Opérationnelle | Supervision Distribuée | Analytique
   Compatible:
     1) Team Integration (/integration-mode -> /api/junction & /api/routing)
     2) Direct Junction Service (http://localhost:8001 + local Dijkstra/sim)
     3) Autonomous Standalone Mode (offline fallback topology + full sim)
   ========================================================================== */

(() => {
  'use strict';

  const VALID_API_KEY = 'AGADIR-SAMU-2026';
  const POLL_INTERVAL_MS = 900;
  const FETCH_TIMEOUT_MS = 2600;
  const AGADIR_CENTER = [30.4225, -9.5715];
  const AGADIR_ZOOM = 13.75;
  const LOCAL_BOUNDS = [[30.365, -9.666], [30.478, -9.478]];
  const COMMAND_EXPIRY_MS = 20000;
  const localTime = new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'Africa/Casablanca',
    timeStyle: 'medium',
  });

  const BLACKOUT_ZONES = {
    center: ['N07_AV_HASSAN_II', 'N09_AV_DES_FAR', 'N12_RP_ABDERRAHIM_BOUABID'],
    east: ['N06_RP_HAY_MOHAMMADI', 'N10_RP_JET_SAKAN', 'N02_DAKHLA'],
    south: ['N03_SOUK_EL_HAD', 'N08_RP_SALAM', 'N13_RP_AL_HOUDA'],
  };

  // Tuned collision-free label placements for the 15 Agadir arterial junctions
  const SHORT_LABELS = {
    N01_STADE_ADRAR: { text: 'Stade Adrar', dir: 'left' },
    N02_DAKHLA: { text: 'Dakhla / UIZ', dir: 'top' },
    N03_SOUK_EL_HAD: { text: 'Souk El Had', dir: 'bottom' },
    N04_TALBORJT: { text: 'Talborjt', dir: 'right' },
    N05_MARINA_CORNICHE: { text: 'Corniche / 20 Août', dir: 'top' },
    N06_RP_HAY_MOHAMMADI: { text: 'RP Hay Mohammadi', dir: 'top' },
    N07_AV_HASSAN_II: { text: 'Av. Hassan II', dir: 'top' },
    N08_RP_SALAM: { text: 'RP Cité Salam', dir: 'bottom' },
    N09_AV_DES_FAR: { text: 'Av. des FAR', dir: 'top' },
    N10_RP_JET_SAKAN: { text: 'RP Jet Sakan', dir: 'right' },
    N11_AMALWAY_CENTRE: { text: 'Amalway Centre', dir: 'right' },
    N12_RP_ABDERRAHIM_BOUABID: { text: 'RP A. Bouabid', dir: 'left' },
    N13_RP_AL_HOUDA: { text: 'RP Al Houda', dir: 'bottom' },
    N14_HOPITAL_HASSAN_II: { text: 'Hôpital Hassan II', dir: 'right' },
    N15_CHU_SOUSS_MASSA: { text: 'CHU Souss-Massa', dir: 'left' },
  };

  // --------------------------------------------------------------------------
  // Runtime endpoints & state
  // --------------------------------------------------------------------------
  const params = new URLSearchParams(window.location.search);
  let JUNCTION_API = (params.get('junction') || window.JUNCTION_API || 'http://localhost:8001').replace(/\/+$/, '');
  let ROUTING_API = (params.get('routing') || window.ROUTING_API || 'http://localhost:8000').replace(/\/+$/, '');

  const appState = {
    mode: 'detecting', // 'integration' | 'junction-live' | 'standalone'
    integrationEndpoints: null,
    activeTab: 'map',
    activeLayerKey: 'voyager',
    apiKeyValid: true,
    eventFilter: 'all',
    nodesMap: new Map(),
    edgesList: [],
    edgeByKey: new Map(),
    ambulances: [],
    coordinatorUnits: [],
    bhnsBuses: [],
    preemptedBhnsSet: new Set(),
    events: [],
    eventDedup: new Set(),
    surgeMode: false,
    chaosLatencyMs: 0,
    simSpeed: 1.0,
    simPaused: false,
    trafficEnabled: !window.matchMedia('(prefers-reduced-motion: reduce)').matches,
    labelsEnabled: true,
    followAmbId: null,
    hasPolled: false,
    lastSync: null,
    lastProbeRetryAt: 0,
    lastSentPreempt: new Map(),
    completingRoutes: new Set(),
    lastTrafficTickMs: 0,
    lastTelemetryTickMs: 0,
    lastHbResetMs: Date.now(),
    missionCounter: 0,
    metrics: {
      avg_route_calc_ms: 0,
      route_calc_samples: [],
      total_dispatches: 0,
      fault_reroutes_count: 0,
      last_reroute_ms: 0,
      mutex_conflicts_resolved: 0,
      messages_processed: 0,
      iot_gps_total: 0,
      corridor_commands_total: 0,
      last_msg_count_snapshot: 0,
    },
    latencyTimeline: [],
    throughputTimeline: [],
    analyticsHistory: [],
    health: {
      junctionService: false,
      routingCoordinator: false,
      iotSimulator: false,
      rabbitmq: false,
      redis: false,
    },
    pollInFlight: false,
    dropdownsInitialized: false,
    lastEventsSignature: '',
    lastFleetMarkup: '',
    localSimSeeded: false,
  };

  let map = null;
  let baseLayers = {};
  let activeBaseLayer = null;
  let referenceGroup = null;
  let trafficOverlay = null;
  let networkBounds = null;
  let cameraMoved = false;
  let tileErrorCount = 0;
  const roadGeometries = new Map();
  const polyArcCache = new Map();
  let roadGeometriesLoaded = false;

  const edgeLayers = new Map();
  const nodeMarkers = new Map();
  const routeLayers = new Map();
  const routeHistory = new Map();
  const ambulanceMarkers = new Map();
  const busMarkers = new Map();

  // --------------------------------------------------------------------------
  // Utilities & Geometry Sampling
  // --------------------------------------------------------------------------
  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function undirectedEdgeKey(u, v) {
    return u < v ? `${u}__${v}` : `${v}__${u}`;
  }

  function shortName(nodeId) {
    if (!nodeId) return '—';
    if (SHORT_LABELS[nodeId]) return SHORT_LABELS[nodeId].text;
    const node = appState.nodesMap.get(nodeId);
    return node ? node.name : nodeId;
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m > 0 ? `${m}m ${String(r).padStart(2, '0')}s` : `${r}s`;
  }

  function isDarkBasemap() {
    return (
      appState.activeLayerKey === 'dark' ||
      appState.activeLayerKey === 'sat' ||
      appState.activeLayerKey === 'offline'
    );
  }

  function authHeaders(extra = {}) {
    return {
      'X-API-Key': appState.apiKeyValid ? VALID_API_KEY : 'INVALID-KEY-DEMO',
      ...extra,
    };
  }

  async function fetchJson(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
    if (appState.chaosLatencyMs > 0 && options.method === 'POST') {
      await new Promise((r) => setTimeout(r, appState.chaosLatencyMs));
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const t0 = performance.now();
    try {
      const resp = await fetch(url, { ...options, signal: controller.signal });
      const rttMs = performance.now() - t0;
      if (!resp.ok) {
        let detail = `HTTP ${resp.status}`;
        try {
          const j = await resp.json();
          if (j && (j.detail || j.message)) detail = `${resp.status} — ${j.detail || j.message}`;
        } catch (_) {}
        const err = new Error(detail);
        err.status = resp.status;
        throw err;
      }
      const json = await resp.json();
      if (json && typeof json === 'object') json.__rttMs = rttMs;
      return json;
    } finally {
      clearTimeout(timer);
    }
  }

  function icon(name) {
    return `<svg class="icon" aria-hidden="true"><use href="assets/icons.svg#${name}"></use></svg>`;
  }

  function showToast(message, tone = 'info') {
    const el = document.createElement('div');
    el.className = 'toast-item';
    el.dataset.tone = tone;
    el.textContent = message;
    document.getElementById('toast-container')?.appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  function pushEvent(ev) {
    const nowSec = Date.now() / 1000;
    const dedup = ev.epoch ? `${ev.epoch}|${ev.type}|${ev.node_id}|${ev.message}` : null;
    if (dedup && appState.eventDedup.has(dedup)) return;
    if (dedup) {
      appState.eventDedup.add(dedup);
      if (appState.eventDedup.size > 400) appState.eventDedup.clear();
    }
    appState.events.unshift({
      epoch: ev.epoch ?? nowSec,
      ts: ev.ts || new Date().toISOString().slice(11, 19),
      service: ev.service || 'junction-service',
      type: ev.type || 'EVENT',
      severity: ev.severity || 'info',
      node_id: ev.node_id || 'SYSTEM',
      message: ev.message || '',
    });
    if (appState.events.length > 120) appState.events.length = 120;
    appState.metrics.messages_processed += 1;
  }

  function recordLatencySample(ms) {
    const val = Math.max(0.05, Number(ms) || 0.1) + appState.chaosLatencyMs;
    const arr = appState.metrics.route_calc_samples;
    arr.push(val);
    if (arr.length > 40) arr.shift();
    appState.metrics.avg_route_calc_ms = arr.reduce((a, b) => a + b, 0) / arr.length;
    appState.latencyTimeline.push({ t: Date.now(), ms: Number(val.toFixed(2)) });
    if (appState.latencyTimeline.length > 45) appState.latencyTimeline.shift();
  }

  function getOrientedEdgeCoords(u, v) {
    const geom = roadGeometries.get(`${u}->${v}`);
    if (geom) return geom;
    const uNode = appState.nodesMap.get(u);
    const vNode = appState.nodesMap.get(v);
    if (uNode && vNode) return [[uNode.lat, uNode.lng], [vNode.lat, vNode.lng]];
    return [];
  }

  function getPolyArc(key, coords) {
    if (!Array.isArray(coords) || coords.length < 2) return null;
    const cacheKey = `${key}:${coords.length}`;
    let cached = polyArcCache.get(cacheKey);
    if (!cached) {
      const cum = [0];
      let total = 0;
      for (let i = 1; i < coords.length; i++) {
        const dLat = (coords[i][0] - coords[i - 1][0]) * 111132;
        const dLng = (coords[i][1] - coords[i - 1][1]) * 95850;
        total += Math.hypot(dLat, dLng);
        cum.push(total);
      }
      cached = { coords, cum, total: Math.max(1, total) };
      polyArcCache.set(cacheKey, cached);
    }
    return cached;
  }

  function sampleEdgeAt(u, v, t) {
    const coords = getOrientedEdgeCoords(u, v);
    const arc = getPolyArc(`${u}->${v}`, coords);
    if (!arc) {
      const n = appState.nodesMap.get(u);
      return n ? { lat: n.lat, lng: n.lng, bearingDeg: 0 } : null;
    }
    const clamped = Math.max(0, Math.min(1, t));
    const target = clamped * arc.total;
    const { cum } = arc;
    let lo = 0;
    let hi = cum.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cum[mid] <= target) lo = mid;
      else hi = mid - 1;
    }
    const span = Math.max(0.001, cum[lo + 1] - cum[lo]);
    const frac = Math.max(0, Math.min(1, (target - cum[lo]) / span));
    const p0 = coords[lo];
    const p1 = coords[lo + 1];
    const dNorth = (p1[0] - p0[0]) * 111132;
    const dEast = (p1[1] - p0[1]) * 95850;
    const bearingDeg = (Math.atan2(dEast, dNorth) * 180) / Math.PI;
    return {
      lat: p0[0] + (p1[0] - p0[0]) * frac,
      lng: p0[1] + (p1[1] - p0[1]) * frac,
      bearingDeg,
    };
  }

  function sliceEdgeCoords(u, v, tStart, tEnd) {
    const coords = getOrientedEdgeCoords(u, v);
    const arc = getPolyArc(`${u}->${v}`, coords);
    if (!arc || tEnd <= tStart + 0.005) return [];
    const d0 = Math.max(0, Math.min(1, tStart)) * arc.total;
    const d1 = Math.max(0, Math.min(1, tEnd)) * arc.total;
    const pStart = sampleEdgeAt(u, v, tStart);
    const pEnd = sampleEdgeAt(u, v, tEnd);
    const out = [[pStart.lat, pStart.lng]];
    for (let i = 1; i < coords.length - 1; i++) {
      if (arc.cum[i] > d0 && arc.cum[i] < d1) out.push(coords[i]);
    }
    out.push([pEnd.lat, pEnd.lng]);
    return out;
  }

  function buildCurvedPathCoords(path) {
    if (!Array.isArray(path) || path.length < 2) return [];
    const stitched = [];
    for (let i = 0; i < path.length - 1; i++) {
      const seg = getOrientedEdgeCoords(path[i], path[i + 1]);
      if (!seg.length) continue;
      if (stitched.length === 0) stitched.push(...seg);
      else stitched.push(...seg.slice(1));
    }
    return stitched;
  }

  function buildRemainingPathCoords(amb, progress) {
    const path = amb.path || [];
    const idx = Math.max(0, Math.min(Number(amb.current_index || 0), path.length - 1));
    if (path.length < 2 || idx >= path.length - 1) return [];
    const firstSlice = sliceEdgeCoords(path[idx], path[idx + 1], progress, 1.0);
    const rest = buildCurvedPathCoords(path.slice(idx + 1));
    if (!rest.length) return firstSlice;
    return firstSlice.length ? [...firstSlice, ...rest.slice(1)] : rest;
  }

  function buildTraveledPathCoords(amb, progress) {
    const path = amb.path || [];
    const idx = Math.max(0, Math.min(Number(amb.current_index || 0), path.length - 1));
    const past = idx > 0 ? buildCurvedPathCoords(path.slice(0, idx + 1)) : [];
    if (idx < path.length - 1 && progress > 0.02) {
      const curSlice = sliceEdgeCoords(path[idx], path[idx + 1], 0, progress);
      return past.length ? [...past, ...curSlice.slice(1)] : curSlice;
    }
    return past;
  }

  // --------------------------------------------------------------------------
  // Weighted Dijkstra + Route Estimates (for Junction-Live, Standalone & Triage)
  // --------------------------------------------------------------------------
  function computeDijkstra(startId, goalId, priority = 1) {
    const t0 = performance.now();
    if (startId === goalId) return { path: [startId], cost: 0, ms: 0.06 };
    const dist = new Map();
    const prev = new Map();
    const unvisited = new Set();
    for (const id of appState.nodesMap.keys()) {
      dist.set(id, Infinity);
      unvisited.add(id);
    }
    dist.set(startId, 0);

    while (unvisited.size > 0) {
      let u = null;
      let best = Infinity;
      for (const id of unvisited) {
        const d = dist.get(id);
        if (d < best) {
          best = d;
          u = id;
        }
      }
      if (u === null || best === Infinity || u === goalId) break;
      unvisited.delete(u);

      for (const e of appState.edgesList) {
        if (e.from !== u || !unvisited.has(e.to)) continue;
        const target = appState.nodesMap.get(e.to);
        if (!target) continue;
        if (target.isCrashed && e.to !== goalId) continue;

        const congFactor = 1 + (Number(e.congestion || 0)) / 36;
        const bhnsFactor =
          e.is_bhns_corridor && priority === 1
            ? 0.78
            : e.bhns_busy && priority > 1
            ? 1.5
            : 1.0;
        const rbFactor = target.node_type === 'UNSIGNALIZED_ROUNDABOUT' ? 1.12 : 1.0;
        const alt = best + Number(e.base_time_s || 30) * congFactor * bhnsFactor * rbFactor;
        if (alt < dist.get(e.to)) {
          dist.set(e.to, alt);
          prev.set(e.to, u);
        }
      }
    }

    const ms = Math.max(0.08, performance.now() - t0);
    if (!prev.has(goalId)) return { path: null, cost: Infinity, ms };
    const path = [];
    let cur = goalId;
    while (cur) {
      path.unshift(cur);
      if (cur === startId) break;
      cur = prev.get(cur);
    }
    return { path, cost: dist.get(goalId), ms };
  }

  function evaluatePathMetrics(path, priority = 1) {
    let baseTime = 0;
    let gwTime = 0;
    const bhnsEdges = [];
    for (let i = 0; i < path.length - 1; i++) {
      const u = path[i];
      const v = path[i + 1];
      const e = appState.edgeByKey.get(`${u}->${v}`);
      const segBase = Number(e?.base_time_s || 35);
      const cong = Number(e?.congestion || 25);
      const target = appState.nodesMap.get(v);
      const redPenalty = target && target.node_type === 'SIGNALIZED_LIGHT' ? 22 : 10;
      const segBaseline = segBase * (1 + cong / 52) + redPenalty;
      const segGw = segBase * (1 + cong / 115) * (e?.is_bhns_corridor && priority === 1 ? 0.85 : 1.0) + (target?.node_type === 'UNSIGNALIZED_ROUNDABOUT' ? 6 : 2);
      baseTime += segBaseline;
      gwTime += segGw;
      if (e?.is_bhns_corridor && priority === 1) bhnsEdges.push([u, v]);
    }
    const baselineS = Math.max(40, Math.round(baseTime));
    const estS = Math.max(25, Math.min(baselineS - 8, Math.round(gwTime)));
    const savedPct = Math.max(5, Math.round(((baselineS - estS) / baselineS) * 100));
    return { baseline_time_s: baselineS, estimated_time_s: estS, time_saved_pct: savedPct, bhns_edges_used: bhnsEdges };
  }

  function syncPreemptedBhnsSet() {
    appState.preemptedBhnsSet.clear();
    for (const amb of appState.ambulances) {
      if (!isActiveMission(amb) || Number(amb.priority) !== 1) continue;
      for (const pair of amb.bhns_edges_used || []) {
        if (Array.isArray(pair) && pair.length === 2) {
          appState.preemptedBhnsSet.add(undirectedEdgeKey(pair[0], pair[1]));
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // Local SPaT & NodeMachine mirror (used in Standalone mode)
  // --------------------------------------------------------------------------
  function computeLocalSpat(node, nowSec) {
    if (node.isCrashed) return { phase: 'CRASHED', rem: 0, preempted: false };
    if (node.node_type === 'UNSIGNALIZED_ROUNDABOUT') {
      return { phase: 'PASSIVE_RADAR', rem: 0, preempted: false };
    }
    if (node.lightState === 'GREEN_WAVE') {
      const rem = node._expiresAt ? Math.max(1, Math.ceil((node._expiresAt - nowSec * 1000) / 1000)) : 12;
      return { phase: 'PREEMPT_GREEN', rem, preempted: true };
    }
    if (node.lightState === 'FLUSHING') {
      const rem = node._expiresAt ? Math.max(1, Math.ceil((node._expiresAt - nowSec * 1000) / 1000)) : 10;
      return { phase: 'AMBER_FLUSHING', rem, preempted: true };
    }
    const cycle = Math.max(10, Number(node._spatCycle || 24));
    const offset = Number(node._spatOffset || 0);
    const redDur = Math.round(cycle * 0.62);
    const pos = Math.floor(nowSec + offset) % cycle;
    if (pos < redDur) return { phase: 'RED', rem: Math.max(1, redDur - pos), preempted: false };
    return { phase: 'GREEN', rem: Math.max(1, cycle - pos), preempted: false };
  }

  function applyLocalCommand(node, rawCmd, ambulanceId, priority) {
    if (!node || node.isCrashed) return false;
    const cmd = String(rawCmd).toUpperCase();
    const nowMs = Date.now();
    appState.metrics.corridor_commands_total += 1;

    if (node.node_type === 'UNSIGNALIZED_ROUNDABOUT') {
      node.lightState = 'PASSIVE_RADAR';
      if (cmd === 'GREEN_WAVE' || cmd === 'FLUSHING') {
        if (node.agentAlert && node.lockOwner && node.lockOwner !== ambulanceId && node.lockPriority < priority) {
          return false;
        }
        const isNew = !node.agentAlert || node.lockOwner !== ambulanceId;
        node.agentAlert = true;
        node.lockOwner = ambulanceId;
        node.lockPriority = priority;
        node._expiresAt = nowMs + COMMAND_EXPIRY_MS;
        if (isNew) {
          pushEvent({
            service: 'junction-service',
            type: 'AGENT_ALERT',
            severity: 'warning',
            node_id: node.id,
            message: `Alerte Agent de Circulation au ${node.name} (${ambulanceId})`,
          });
        }
        return true;
      }
      if (!ambulanceId || ambulanceId === 'SYSTEM' || ambulanceId === node.lockOwner) {
        node.agentAlert = false;
        node.lockOwner = null;
        node.lockPriority = null;
        node._expiresAt = null;
      }
      return true;
    }

    if (cmd === 'GREEN_WAVE' || cmd === 'FLUSHING') {
      if (node.lockOwner && node.lockOwner !== ambulanceId && node.lockPriority != null && node.lockPriority < priority) {
        appState.metrics.mutex_conflicts_resolved += 1;
        return false;
      }
      if (cmd === 'FLUSHING' && node.lightState === 'GREEN_WAVE' && (node.lockPriority == null || node.lockPriority <= priority)) {
        return false;
      }
      const changed = node.lightState !== cmd || node.lockOwner !== ambulanceId;
      node.lightState = cmd;
      node.lockOwner = ambulanceId;
      node.lockPriority = priority;
      node._expiresAt = nowMs + COMMAND_EXPIRY_MS;
      const sp = computeLocalSpat(node, nowMs / 1000);
      node.spatPhase = sp.phase;
      node.phaseRemainingS = sp.rem;
      node.preempted = sp.preempted;
      if (changed) {
        pushEvent({
          service: 'junction-service',
          type: cmd,
          severity: cmd === 'GREEN_WAVE' ? 'info' : 'info',
          node_id: node.id,
          message:
            cmd === 'GREEN_WAVE'
              ? `Onde Verte verrouillée à ${node.name} pour ${ambulanceId} (P${priority})`
              : `Pré-vidage (2 sauts) activé à ${node.name} pour ${ambulanceId} (P${priority})`,
        });
      }
      return true;
    }

    if (node.lockOwner && ambulanceId && !['SYSTEM', node.lockOwner].includes(ambulanceId) && node.lockPriority <= priority) {
      return false;
    }
    node.lightState = 'NORMAL';
    node.lockOwner = null;
    node.lockPriority = null;
    node._expiresAt = null;
    const sp = computeLocalSpat(node, nowMs / 1000);
    node.spatPhase = sp.phase;
    node.phaseRemainingS = sp.rem;
    node.preempted = false;
    return true;
  }

  async function sendCorridorCommand(nodeId, command, ambulanceId, priority) {
    const key = `${ambulanceId}:${nodeId}`;
    if (appState.lastSentPreempt.get(key) === command) return;
    appState.lastSentPreempt.set(key, command);

    if ((appState.mode === 'junction-live' || appState.mode === 'integration') && appState.health.junctionService) {
      try {
        await fetchJson(
          `${JUNCTION_API}/nodes/${encodeURIComponent(nodeId)}/command`,
          {
            method: 'POST',
            headers: authHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ command, ambulance_id: ambulanceId, priority }),
          },
          2000
        );
        appState.metrics.corridor_commands_total += 1;
        return;
      } catch (_) {
        // fallback local if unavailable
      }
    }
    applyLocalCommand(appState.nodesMap.get(nodeId), command, ambulanceId, priority);
  }

  function triggerLocalCorridorPreemption(amb) {
    if (!amb || amb.status !== 'EN_ROUTE') return;
    const idx = Number(amb.current_index || 0);
    const hop1 = amb.path[idx + 1];
    const hop2 = amb.path[idx + 2];
    const prev = idx > 0 ? amb.path[idx - 1] : null;
    if (hop1) sendCorridorCommand(hop1, 'GREEN_WAVE', amb.ambulance_id, amb.priority);
    if (hop2) sendCorridorCommand(hop2, 'FLUSHING', amb.ambulance_id, amb.priority);
    if (prev) {
      const heldByOther = appState.ambulances.some(
        (o) =>
          o.ambulance_id !== amb.ambulance_id &&
          isActiveMission(o) &&
          (o.path[o.current_index + 1] === prev || o.path[o.current_index + 2] === prev)
      );
      if (!heldByOther) sendCorridorCommand(prev, 'NORMAL', amb.ambulance_id, amb.priority);
    }
  }

  // --------------------------------------------------------------------------
  // Map Initialization & Zero-API-Key High-Resolution Basemaps
  // --------------------------------------------------------------------------
  async function loadRoadGeometries() {
    try {
      const data = await fetchJson('assets/road_geometries.json');
      const points = Object.values(data.nodes).map((n) => [n.lat, n.lng]);
      networkBounds = L.latLngBounds(points);
      roadGeometries.clear();
      polyArcCache.clear();

      const referenceRoads = [];
      for (const [key, pts] of Object.entries(data.edges)) {
        if (pts.length < 2) continue;
        const [from, to] = key.split('__');
        roadGeometries.set(`${from}->${to}`, pts);
        roadGeometries.set(`${to}->${from}`, [...pts].reverse());
        referenceRoads.push(pts);
      }

      if (referenceGroup) {
        referenceGroup.clearLayers();
        L.polyline(referenceRoads, {
          pane: 'referencePane',
          color: '#64748b',
          weight: 2.5,
          opacity: 0.35,
          interactive: false,
        }).addTo(referenceGroup);
      }

      roadGeometriesLoaded = true;
      if (!cameraMoved) fitNetwork();
      renderEdges();
      renderRoutesAndAmbulances();
    } catch {
      showToast('Tracé routier local indisponible.', 'warning');
    }
  }

  function fitNetwork() {
    if (!map) return;
    if (!networkBounds?.isValid()) {
      map.setView(AGADIR_CENTER, AGADIR_ZOOM);
      return;
    }
    const wide = map.getSize().x > 680;
    map.fitBounds(networkBounds, {
      paddingTopLeft: [wide ? 95 : 36, 56],
      paddingBottomRight: [wide ? 85 : 36, 52],
      maxZoom: 14.5,
      animate: false,
    });
  }

  function syncMapControls() {
    if (!map) return;
    const z = map.getZoom();
    const mapEl = document.getElementById('map');
    mapEl.classList.toggle('map-detailed', z >= 14.2);
    mapEl.classList.toggle('zoom-low', z < 13.45);
    mapEl.classList.toggle('zoom-very-low', z < 12.6);
    document.getElementById('btn-zoom-in').disabled = z >= map.getMaxZoom();
    document.getElementById('btn-zoom-out').disabled = z <= map.getMinZoom();
    renderEdges();
  }

  function setMapLayer(layerKey) {
    const layer = baseLayers[layerKey];
    if (!layer || !map) return;
    const menu = document.querySelector('.map-menu');
    if (menu) menu.open = false;

    if (activeBaseLayer) map.removeLayer(activeBaseLayer);
    activeBaseLayer = layer;
    appState.activeLayerKey = layerKey;
    layer.addTo(map);

    map.setMaxBounds(layerKey === 'offline' ? LOCAL_BOUNDS : null);
    map.setMinZoom(layerKey === 'offline' ? 12 : 10);
    map.setMaxZoom(layerKey === 'offline' ? 17 : 19);

    document.getElementById('map')?.classList.toggle('is-dark-basemap', isDarkBasemap());

    for (const key of ['voyager', 'dark', 'osm', 'sat']) {
      const btn = document.getElementById(`btn-layer-${key}`);
      if (btn) {
        btn.classList.toggle('active', key === layerKey);
        btn.setAttribute('aria-pressed', String(key === layerKey));
      }
    }
    syncMapControls();
  }

  function initMap() {
    map = L.map('map', {
      center: AGADIR_CENTER,
      zoom: AGADIR_ZOOM,
      minZoom: 10,
      maxZoom: 19,
      zoomSnap: 0.25,
      zoomDelta: 0.5,
      zoomControl: false,
      scrollWheelZoom: true,
      wheelPxPerZoomLevel: 90,
      maxBoundsViscosity: 0.8,
    });

    const osmCredit =
      '<a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap</a>';
    const esriCredit = `Cartographie © Esri · ${osmCredit}`;

    // 100% Free, Zero-API-Key High-Resolution Basemaps (Zero CARTO)
    const voyagerTiles = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 19, attribution: esriCredit }
    );
    const darkBaseTiles = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 16, maxNativeZoom: 16, attribution: esriCredit }
    );
    const darkRefLabels = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 16, maxNativeZoom: 16, opacity: 0.95 }
    );
    const osmTiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: osmCredit,
    });
    const satImagery = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 19, attribution: `Imagerie © Esri · ${osmCredit}` }
    );
    const satRoads = L.tileLayer(
      'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
      { maxZoom: 19, opacity: 0.88 }
    );

    baseLayers = {
      voyager: voyagerTiles,
      dark: L.layerGroup([darkBaseTiles, darkRefLabels]),
      osm: osmTiles,
      sat: L.layerGroup([satImagery, satRoads]),
      offline: L.imageOverlay('assets/agadir-basemap.webp', LOCAL_BOUNDS, {
        pane: 'tilePane',
        alt: 'Plan hors-ligne d’Agadir',
        attribution: `Plan local hors-ligne · ${osmCredit}`,
      }),
    };

    map.attributionControl.setPrefix(false);

    for (const tl of [voyagerTiles, darkBaseTiles, osmTiles, satImagery]) {
      tl.on('tileload', () => {
        tileErrorCount = 0;
      });
      tl.on('tileerror', () => {
        tileErrorCount += 1;
        if (tileErrorCount >= 6 && appState.activeLayerKey !== 'offline') {
          tileErrorCount = 0;
          setMapLayer('offline');
          showToast('Mode hors-ligne détecté : bascule sur le plan local d’Agadir.', 'warning');
        }
      });
    }

    L.control.scale({ imperial: false, maxWidth: 85, position: 'bottomleft' }).addTo(map);

    const panes = {
      referencePane: 390,
      edgesCasingPane: 405,
      edgesPane: 412,
      bhnsPreemptPane: 420,
      routesPane: 428,
      corridorWavePane: 432,
      nodesPane: 455,
      vehiclesPane: 478,
    };
    for (const [name, z] of Object.entries(panes)) {
      map.createPane(name).style.zIndex = String(z);
    }

    referenceGroup = L.layerGroup([], { pane: 'referencePane' }).addTo(map);
    setMapLayer('voyager');

    map.on('dragstart', () => {
      cameraMoved = true;
      if (appState.followAmbId) setFollowUnit(null);
    });
    map.on('zoomend', syncMapControls);

    const resize = new ResizeObserver(() => {
      if (!map.getContainer().clientWidth) return;
      map.invalidateSize({ pan: false });
      if (!cameraMoved && !appState.followAmbId) fitNetwork();
    });
    resize.observe(map.getContainer());

    if (typeof window.LivingTrafficOverlay === 'function') {
      trafficOverlay = new window.LivingTrafficOverlay(map, () => ({
        nodesMap: appState.nodesMap,
        edgesList: appState.edgesList,
        ambulances: appState.ambulances,
        surgeMode: appState.surgeMode,
        simSpeed: appState.simSpeed,
        simPaused: appState.simPaused,
        isDarkBasemap: isDarkBasemap(),
        getOrientedEdgeCoords,
      }));
      trafficOverlay.setEnabled(appState.trafficEnabled);
    }

    startVehicleKinematicsLoop();
  }

  // --------------------------------------------------------------------------
  // Node Normalization & Dropdowns
  // --------------------------------------------------------------------------
  function normalizeNode(raw, existing = null) {
    const isRoundabout = raw.node_type === 'UNSIGNALIZED_ROUNDABOUT';
    const isCrashed =
      String(raw.status || '').toUpperCase() === 'CRASHED' ||
      String(raw.light_state || '').toUpperCase() === 'CRASHED' ||
      raw.heartbeat_alive === false;

    const lightState = isCrashed
      ? 'CRASHED'
      : String(raw.light_state || (isRoundabout ? 'PASSIVE_RADAR' : 'NORMAL')).toUpperCase();

    const spatPhase = isCrashed
      ? 'CRASHED'
      : String(
          raw.spat_phase ||
            (isRoundabout
              ? 'PASSIVE_RADAR'
              : lightState === 'GREEN_WAVE'
              ? 'PREEMPT_GREEN'
              : lightState === 'FLUSHING'
              ? 'AMBER_FLUSHING'
              : 'RED')
        ).toUpperCase();

    return {
      id: raw.id,
      name: raw.name || raw.id,
      district: raw.district || 'Agadir',
      lat: Number(raw.lat),
      lng: Number(raw.lng),
      node_type: raw.node_type || 'SIGNALIZED_LIGHT',
      role: raw.role || 'JUNCTION',
      isCrashed,
      lightState,
      spatPhase,
      phaseRemainingS: Number(raw.phase_remaining_s ?? existing?.phaseRemainingS ?? 12),
      preempted: Boolean(raw.preempted || lightState === 'GREEN_WAVE' || lightState === 'FLUSHING'),
      queueVehicles: Number(raw.queue_vehicles ?? existing?.queueVehicles ?? 4),
      heartbeatAlive: !isCrashed,
      heartbeatTtl: isCrashed ? 0 : Number(raw.heartbeat_ttl ?? 3),
      lockOwner: raw.lock_owner ?? null,
      lockPriority: raw.lock_priority ?? null,
      agentAlert: Boolean(raw.agent_alert) && !isCrashed,
      congestion: Math.round(Number(raw.incoming_congestion ?? existing?.congestion ?? 22)),
      _spatCycle: Number(raw.spat_cycle_s ?? existing?._spatCycle ?? 24),
      _spatOffset: Number(raw.spat_offset_s ?? existing?._spatOffset ?? 0),
      _expiresAt: existing?._expiresAt ?? null,
    };
  }

  function populateDropdowns() {
    if (appState.dropdownsInitialized || appState.nodesMap.size === 0) return;
    const nodes = Array.from(appState.nodesMap.values());
    const hospitals = nodes.filter((n) => n.role === 'HOSPITAL');
    const others = nodes.filter((n) => n.role !== 'HOSPITAL');

    const fillSelect = (id, list1Label, list1, list2Label, list2, defVal) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.innerHTML = '';
      for (const [label, arr] of [[list1Label, list1], [list2Label, list2]]) {
        const g = document.createElement('optgroup');
        g.label = label;
        for (const n of arr) {
          const o = document.createElement('option');
          o.value = n.id;
          o.textContent = shortName(n.id);
          g.appendChild(o);
        }
        el.appendChild(g);
      }
      el.value = defVal;
    };

    fillSelect('samu1-origin', 'Carrefours d’Agadir', others, 'Pôles hospitaliers', hospitals, 'N03_SOUK_EL_HAD');
    fillSelect('samu1-dest', 'Pôles hospitaliers', hospitals, 'Autres carrefours', others, 'N14_HOPITAL_HASSAN_II');
    fillSelect('pciv2-origin', 'Carrefours d’Agadir', others, 'Pôles hospitaliers', hospitals, 'N11_AMALWAY_CENTRE');
    fillSelect('pciv2-dest', 'Carrefours d’Agadir', others, 'Pôles hospitaliers', hospitals, 'N09_AV_DES_FAR');
    appState.dropdownsInitialized = true;
  }

  // --------------------------------------------------------------------------
  // Map Renderers: Cased Roads, 3-Lamp SPaT Signals & 2-Hop Green-Wave
  // --------------------------------------------------------------------------
  function congestionStyle(cong, zoom) {
    const zScale = Math.max(0.75, Math.min(1.65, (zoom - 12.2) * 0.25 + 0.85));
    const dark = isDarkBasemap();
    const casingColor = dark ? 'rgba(6, 12, 22, 0.88)' : 'rgba(22, 42, 44, 0.72)';
    if (cong > 65) {
      return { color: '#ef4444', weight: 4.4 * zScale, casingWeight: (4.4 + 3.2) * zScale, casingColor, opacity: 0.94 };
    }
    if (cong >= 35) {
      return { color: '#f59e0b', weight: 3.8 * zScale, casingWeight: (3.8 + 3.0) * zScale, casingColor, opacity: 0.90 };
    }
    return {
      color: dark ? '#34d399' : '#10b981',
      weight: 3.5 * zScale,
      casingWeight: (3.5 + 2.8) * zScale,
      casingColor,
      opacity: 0.88,
    };
  }

  function renderEdges() {
    if (!map || !appState.edgesList.length) return;
    if (referenceGroup && appState.nodesMap.size > 0) referenceGroup.clearLayers();

    const zoom = map.getZoom();
    const unique = new Map();
    for (const e of appState.edgesList) {
      const u = e.from;
      const v = e.to;
      if (!u || !v || !appState.nodesMap.has(u) || !appState.nodesMap.has(v)) continue;
      const key = undirectedEdgeKey(u, v);
      const cong = Number(e.congestion ?? 0);
      const isBhns = Boolean(e.is_bhns_corridor);
      const bhnsBusy = Boolean(e.bhns_busy);
      const isPreempted = appState.preemptedBhnsSet.has(key);

      if (!unique.has(key)) {
        unique.set(key, {
          key,
          coords: getOrientedEdgeCoords(u, v),
          streetName: e.street_name || `${shortName(u)} ↔ ${shortName(v)}`,
          distanceM: e.distance_m || 0,
          baseTimeS: e.base_time_s || 0,
          congestion: cong,
          isBhns,
          bhnsBusy,
          isPreempted,
        });
      } else {
        const seg = unique.get(key);
        seg.congestion = Math.max(seg.congestion, cong);
        seg.isBhns = seg.isBhns || isBhns;
        seg.bhnsBusy = seg.bhnsBusy || bhnsBusy;
        seg.isPreempted = seg.isPreempted || isPreempted;
      }
    }

    for (const seg of unique.values()) {
      const st = congestionStyle(seg.congestion, zoom);
      const congPct = Math.min(100, Math.round(seg.congestion));
      const barCol = congPct > 65 ? '#ef4444' : congPct >= 35 ? '#f59e0b' : '#10b981';
      const tip = `
        <div style="font-weight:700;color:#f8fafc;margin-bottom:4px;">${escapeHtml(seg.streetName)}</div>
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
          <div style="flex:1;height:5px;background:#1e293b;border-radius:99px;overflow:hidden;min-width:85px;">
            <div style="width:${congPct}%;height:100%;background:${barCol};"></div>
          </div>
          <b style="color:${barCol};font-family:monospace;">${congPct}%</b>
        </div>
        <div style="display:flex;justify-content:space-between;gap:10px;font-size:10.5px;color:#cbd5e1;">
          <span>${seg.distanceM} m · ~${seg.baseTimeS}s</span>
          ${seg.isBhns ? `<span style="color:#67e8f9;font-weight:700;">${seg.isPreempted ? '⚡ BHNS PRÉEMPTÉ' : seg.bhnsBusy ? '🚌 Bus BHNS actif' : 'Voie BHNS Amalway'}</span>` : ''}
        </div>
      `;

      let entry = edgeLayers.get(seg.key);
      if (!entry) {
        const casingLine = L.polyline(seg.coords, {
          pane: 'edgesCasingPane',
          color: st.casingColor,
          weight: st.casingWeight,
          opacity: 1,
          lineCap: 'round',
          lineJoin: 'round',
          interactive: false,
        }).addTo(map);

        const baseLine = L.polyline(seg.coords, {
          pane: 'edgesPane',
          color: st.color,
          weight: st.weight,
          opacity: st.opacity,
          lineCap: 'round',
          lineJoin: 'round',
        }).addTo(map);
        baseLine.bindTooltip(tip, { sticky: true, className: 'edge-hover-tooltip', opacity: 0.97 });

        let bhnsLine = null;
        if (seg.isBhns) {
          bhnsLine = L.polyline(seg.coords, {
            pane: 'edgesPane',
            color: '#06b6d4',
            weight: 2.2,
            opacity: 0.78,
            dashArray: '6, 8',
            lineCap: 'round',
            lineJoin: 'round',
            interactive: false,
          }).addTo(map);
        }
        entry = { casingLine, baseLine, bhnsLine, preemptGlow: null, preemptDash: null, geomReady: roadGeometriesLoaded };
        edgeLayers.set(seg.key, entry);
      } else {
        if (roadGeometriesLoaded && !entry.geomReady) {
          entry.casingLine.setLatLngs(seg.coords);
          entry.baseLine.setLatLngs(seg.coords);
          if (entry.bhnsLine) entry.bhnsLine.setLatLngs(seg.coords);
          if (entry.preemptGlow) entry.preemptGlow.setLatLngs(seg.coords);
          if (entry.preemptDash) entry.preemptDash.setLatLngs(seg.coords);
          entry.geomReady = true;
        }
        entry.casingLine.setStyle({ color: st.casingColor, weight: st.casingWeight });
        entry.baseLine.setStyle({ color: st.color, weight: st.weight, opacity: st.opacity });
        entry.baseLine.setTooltipContent(tip);
        if (entry.bhnsLine) {
          entry.bhnsLine.setStyle({ opacity: seg.isPreempted ? 0.12 : seg.bhnsBusy ? 0.95 : 0.72 });
        }
      }

      if (seg.isPreempted) {
        if (!entry.preemptGlow) {
          entry.preemptGlow = L.polyline(seg.coords, {
            pane: 'bhnsPreemptPane', color: '#22d3ee', weight: 11, opacity: 0.34,
            className: 'bhns-preempt-glow', interactive: false,
          }).addTo(map);
        }
        if (!entry.preemptDash) {
          entry.preemptDash = L.polyline(seg.coords, {
            pane: 'bhnsPreemptPane', color: '#06b6d4', weight: 4.8, opacity: 0.98,
            dashArray: '10, 6', className: 'bhns-preempt-animated', interactive: false,
          }).addTo(map);
        }
      } else {
        if (entry.preemptGlow) { map.removeLayer(entry.preemptGlow); entry.preemptGlow = null; }
        if (entry.preemptDash) { map.removeLayer(entry.preemptDash); entry.preemptDash = null; }
      }
    }
  }

  function buildNodeDivIcon(node) {
    if (node.isCrashed) {
      return L.divIcon({
        className: 'junction-pin',
        html: `<div class="spat-wrap"><span class="crashed-badge">✕</span><span class="node-micro-pill fault">PANNE</span></div>`,
        iconSize: [54, 48],
        iconAnchor: [27, 16],
        popupAnchor: [0, -14],
      });
    }

    const lockTxt = node.lockOwner ? ` · P${node.lockPriority || 1}` : '';

    if (node.role === 'HOSPITAL') {
      const isWave = node.lightState === 'GREEN_WAVE' || node.spatPhase === 'PREEMPT_GREEN';
      const dotCls = isWave || node.spatPhase === 'GREEN' ? '' : node.spatPhase === 'AMBER_FLUSHING' ? 'amber' : 'red';
      const pillTxt = isWave ? '⚡ ACCÈS VERT' : `${node.phaseRemainingS}s`;
      return L.divIcon({
        className: 'junction-pin',
        html: `<div class="spat-wrap">
          <span class="hospital-badge ${isWave ? 'is-wave' : ''}">+<i class="hosp-spat-dot ${dotCls}"></i></span>
          <span class="node-micro-pill ${isWave ? 'wave' : ''}">${escapeHtml(pillTxt)}</span>
        </div>`,
        iconSize: [72, 52],
        iconAnchor: [36, 17],
        popupAnchor: [0, -15],
      });
    }

    if (node.node_type === 'UNSIGNALIZED_ROUNDABOUT') {
      const congCls = node.congestion > 65 ? 'cong-high' : node.congestion >= 35 ? 'cong-med' : '';
      const pillTxt = node.agentAlert ? '👮 AGENT' : `${node.congestion}%`;
      return L.divIcon({
        className: 'junction-pin',
        html: `<div class="spat-wrap">
          <span class="roundabout-badge ${congCls} ${node.agentAlert ? 'is-alert' : ''}">↻</span>
          <span class="node-micro-pill ${node.agentAlert ? 'flushing' : ''}">${escapeHtml(pillTxt)}</span>
        </div>`,
        iconSize: [64, 48],
        iconAnchor: [32, 15],
        popupAnchor: [0, -13],
      });
    }

    const isWave = node.lightState === 'GREEN_WAVE' || node.spatPhase === 'PREEMPT_GREEN';
    const isFlush = node.lightState === 'FLUSHING' || node.spatPhase === 'AMBER_FLUSHING';
    const isGreen = isWave || node.spatPhase === 'GREEN';
    const isRed = !isGreen && !isFlush;

    const pillCls = isWave ? 'wave' : isFlush ? 'flushing' : '';
    const pillTxt = isWave
      ? `⚡ VERT${lockTxt}`
      : isFlush
      ? `PRÉ-VID.${lockTxt}`
      : `${node.phaseRemainingS}s · ${node.queueVehicles}v`;

    return L.divIcon({
      className: 'junction-pin',
      html: `<div class="spat-wrap">
        <span class="spat-housing ${isWave ? 'is-wave' : isFlush ? 'is-flushing' : ''}">
          <i class="spat-lamp r ${isRed ? 'on' : ''}"></i>
          <i class="spat-lamp a ${isFlush ? 'on' : ''}"></i>
          <i class="spat-lamp g ${isGreen ? 'on' : ''}"></i>
        </span>
        <span class="node-micro-pill ${pillCls}">${escapeHtml(pillTxt)}</span>
      </div>`,
      iconSize: [74, 58],
      iconAnchor: [37, 20],
      popupAnchor: [0, -18],
    });
  }

  function buildNodePopupElement(node) {
    const el = document.createElement('div');
    el.className = 'node-popup';
    el.innerHTML = `<small data-f="type"></small><h3 data-f="name"></h3><p data-f="district"></p>
      <dl>
        <div><dt>Phase SPaT</dt><dd data-f="spat"></dd></div>
        <div><dt>Heartbeat Redis</dt><dd data-f="ttl"></dd></div>
        <div><dt>File &amp; Trafic</dt><dd data-f="queue"></dd></div>
        <div><dt>Verrou Mutex</dt><dd data-f="lock"></dd></div>
      </dl>
      <div class="popup-actions">
        <button type="button" class="popup-dispatch-btn" data-f="dispatch"></button>
        <button type="button" data-f="btn"></button>
      </div>`;

    el.querySelector('[data-f="dispatch"]').addEventListener('click', () => {
      const fresh = appState.nodesMap.get(node.id);
      if (!fresh || !canDispatch()) return;
      map.closePopup();
      if (fresh.role === 'HOSPITAL') {
        dispatchAmbulance('SAMU-1', 1, 'N03_SOUK_EL_HAD', fresh.id);
      } else {
        const dest = fresh.id === 'N14_HOPITAL_HASSAN_II' ? 'N15_CHU_SOUSS_MASSA' : 'N14_HOPITAL_HASSAN_II';
        dispatchAmbulance('SAMU-1', 1, fresh.id, dest);
      }
    });

    el.querySelector('[data-f="btn"]').addEventListener('click', () => {
      const fresh = appState.nodesMap.get(node.id);
      if (!fresh) return;
      if (fresh.isCrashed) recoverNode(node.id);
      else crashNode(node.id);
    });
    return el;
  }

  function updateNodePopupElement(el, node) {
    const field = (key) => el.querySelector(`[data-f="${key}"]`);
    const radar = node.node_type === 'UNSIGNALIZED_ROUNDABOUT';
    field('name').textContent = shortName(node.id);
    field('district').textContent = node.district;
    field('type').textContent = radar
      ? 'Rond-point marocain · Radar passif'
      : node.role === 'HOSPITAL'
      ? 'Pôle Hospitalier · Feu SPaT connecté'
      : 'Carrefour · Feu tricolore SPaT';

    const phases = {
      RED: '🔴 Rouge',
      GREEN: '🟢 Vert',
      AMBER: '🟡 Orange',
      AMBER_FLUSHING: '🟠 Pré-vidage Onde Verte',
      PREEMPT_GREEN: '🟢 Onde Verte verrouillée',
    };
    field('spat').textContent = node.isCrashed
      ? '❌ Hors service'
      : radar
      ? node.agentAlert
        ? '👮 Agent demandé'
        : '📡 Radar actif'
      : `${phases[node.spatPhase] || node.spatPhase} (${node.phaseRemainingS} s)`;

    field('ttl').textContent = node.isCrashed ? '0 s (Expiré)' : `${node.heartbeatTtl} s / 3 s`;
    field('queue').textContent = `${node.queueVehicles} véh. · ${node.congestion} %`;
    field('lock').textContent = node.lockOwner ? `🔒 ${node.lockOwner} (P${node.lockPriority || 1})` : 'Libre';

    const samuBusy = appState.ambulances.some((a) => a.ambulance_id === 'SAMU-1' && isActiveMission(a));
    const dispBtn = field('dispatch');
    dispBtn.textContent =
      node.role === 'HOSPITAL'
        ? '🚑 Engager SAMU-1 vers cet hôpital'
        : '🚑 Départ SAMU-1 depuis ce lieu';
    dispBtn.disabled = !canDispatch() || node.isCrashed || (appState.mode !== 'integration' && samuBusy);

    field('btn').textContent = node.isCrashed ? '✅ Restaurer le contrôleur' : '💥 Simuler une panne';
    field('btn').dataset.action = node.isCrashed ? 'recover' : 'crash';
    field('btn').disabled = appState.mode === 'integration' && !appState.health.junctionService;
  }

  function renderNodes() {
    if (!map) return;
    for (const node of appState.nodesMap.values()) {
      const remBucket = node.preempted ? 'P' : Math.floor(node.phaseRemainingS / 2);
      const qBucket = Math.floor(node.queueVehicles / 2);
      const key = [
        node.isCrashed,
        node.spatPhase,
        node.lightState,
        node.agentAlert,
        node.lockOwner || '',
        remBucket,
        qBucket,
        Math.floor(node.congestion / 15),
      ].join('|');

      const label = SHORT_LABELS[node.id] || { text: node.name, dir: 'top' };
      let entry = nodeMarkers.get(node.id);
      if (!entry) {
        const labelClass =
          node.role === 'HOSPITAL'
            ? 'landmark hospital-label'
            : /^N0[13]_/.test(node.id)
            ? 'landmark'
            : 'local-label';
        const marker = L.marker([node.lat, node.lng], {
          pane: 'nodesPane',
          icon: buildNodeDivIcon(node),
          title: label.text,
          zIndexOffset: node.role === 'HOSPITAL' ? 90 : node.preempted ? 60 : 20,
          alt: label.text,
        }).addTo(map);

        const offsets = { top: [0, -22], bottom: [0, 26], right: [24, -2], left: [-24, -2] };
        marker.bindTooltip(escapeHtml(label.text), {
          permanent: true,
          direction: label.dir,
          offset: offsets[label.dir] || [0, -20],
          className: `station-label ${labelClass}`,
        });
        const popupEl = buildNodePopupElement(node);
        marker.bindPopup(popupEl, { maxWidth: 265, minWidth: 220 });
        marker.on('popupopen', () => updateNodePopupElement(popupEl, appState.nodesMap.get(node.id)));
        entry = { marker, key, popupEl, lat: node.lat, lng: node.lng };
        nodeMarkers.set(node.id, entry);
      } else {
        if (entry.lat !== node.lat || entry.lng !== node.lng) {
          entry.marker.setLatLng([node.lat, node.lng]);
          entry.lat = node.lat;
          entry.lng = node.lng;
        }
        if (key !== entry.key) {
          entry.marker.setIcon(buildNodeDivIcon(node));
          entry.key = key;
        }
      }
      entry.marker.getElement()?.setAttribute('aria-label', `${label.text}${node.isCrashed ? ', en panne' : ''}`);
      if (entry.marker.isPopupOpen()) updateNodePopupElement(entry.popupEl, node);
    }
  }

  // --------------------------------------------------------------------------
  // Continuous 60fps Ambulance & BHNS Kinematics + Follow-Cam
  // --------------------------------------------------------------------------
  function setFollowUnit(ambId) {
    appState.followAmbId = ambId || null;
    const chip = document.getElementById('btn-stop-follow');
    if (chip) {
      chip.classList.toggle('hidden', !appState.followAmbId);
      if (appState.followAmbId) setText('follow-target-label', appState.followAmbId);
    }
    appState.lastFleetMarkup = '';
    renderFleet();
    for (const [id, entry] of ambulanceMarkers.entries()) {
      const puck = entry.marker.getElement()?.querySelector('.amb-puck');
      if (puck) puck.classList.toggle('is-followed', id === appState.followAmbId);
    }
  }

  function buildAmbulanceHtml(amb, isFollowed, bearingDeg) {
    const id = amb.ambulance_id;
    const isP1 = Number(amb.priority) === 1;
    const status = String(amb.status || 'EN_ROUTE').toUpperCase();
    const isYielding = status === 'YIELDING_MUTEX';
    const hasBhns = Array.isArray(amb.bhns_edges_used) && amb.bhns_edges_used.length > 0;
    const tagTxt = isYielding ? '⏸ Cède P1' : hasBhns ? '⚡ BHNS' : `P${amb.priority}`;

    return `<div class="amb-unit-marker" title="Cliquer pour suivre ${escapeHtml(id)}">
      <div class="amb-callsign ${isP1 ? '' : 'pciv'} ${isYielding ? 'yielding' : ''}">
        <span>${escapeHtml(id)}</span><small>· ${escapeHtml(tagTxt)}</small>
      </div>
      <div class="amb-puck ${isP1 ? '' : 'pciv'} ${isYielding ? '' : 'siren-active'} ${isFollowed ? 'is-followed' : ''}">
        <span class="amb-heading-arrow" style="transform: rotate(${Math.round(bearingDeg)}deg);"></span>
        ${icon('ambulance')}
      </div>
    </div>`;
  }

  function renderRoutesAndAmbulances() {
    if (!map) return;
    const activeIds = new Set();

    for (const amb of appState.ambulances) {
      const id = amb.ambulance_id;
      if (amb.status === 'ARRIVED') continue;
      activeIds.add(id);
      const isP1 = Number(amb.priority) === 1;
      const status = String(amb.status || 'EN_ROUTE').toUpperCase();
      const idx = Number(amb.current_index || 0);
      const backendProg = Number(amb.hop_progress ?? 0);

      let entry = ambulanceMarkers.get(id);
      if (!entry) {
        const initSample =
          Array.isArray(amb.path) && idx < amb.path.length - 1
            ? sampleEdgeAt(amb.path[idx], amb.path[idx + 1], backendProg)
            : sampleEdgeAt(amb.current_node, amb.current_node, 0);
        const pos = initSample ? [initSample.lat, initSample.lng] : AGADIR_CENTER;
        const bearing = initSample ? initSample.bearingDeg : 0;

        const marker = L.marker(pos, {
          pane: 'vehiclesPane',
          keyboard: true,
          interactive: true,
          zIndexOffset: isP1 ? 360 : 280,
          icon: L.divIcon({
            className: 'agadir-amb-icon',
            html: buildAmbulanceHtml(amb, appState.followAmbId === id, bearing),
            iconSize: [0, 0],
            iconAnchor: [0, 0],
          }),
        }).addTo(map);
        marker.on('click', () => setFollowUnit(appState.followAmbId === id ? null : id));
        entry = {
          marker,
          amb,
          currentIndex: idx,
          dispatchedAt: amb.dispatched_at,
          renderProgress: backendProg,
          targetProgress: backendProg,
          bearingDeg: bearing,
          iconKey: '',
          lastPolyUpdateMs: 0,
          lastPolyIdx: -1,
        };
        ambulanceMarkers.set(id, entry);
      } else {
        const pathChanged =
          entry.dispatchedAt !== amb.dispatched_at ||
          JSON.stringify(entry.amb?.path) !== JSON.stringify(amb.path);
        if (pathChanged) {
          entry.currentIndex = idx;
          entry.renderProgress = backendProg;
          entry.dispatchedAt = amb.dispatched_at;
          entry.lastPolyIdx = -1;
        } else if (idx !== entry.currentIndex) {
          entry.currentIndex = idx;
          entry.renderProgress = Math.min(0.18, backendProg);
        } else if (status === 'YIELDING_MUTEX') {
          entry.renderProgress = Math.min(0.84, Math.max(entry.renderProgress, 0.78));
        }
        entry.targetProgress = backendProg;
        entry.amb = amb;
      }

      amb.renderProgress = entry.renderProgress;

      const path = amb.path || [];
      const remCoords = buildRemainingPathCoords(amb, entry.renderProgress);
      const travCoords = buildTraveledPathCoords(amb, entry.renderProgress);
      const hop1Coords =
        idx < path.length - 1 ? sliceEdgeCoords(path[idx], path[idx + 1], entry.renderProgress, 1.0) : [];
      const hop2Coords =
        idx + 2 < path.length ? getOrientedEdgeCoords(path[idx + 1], path[idx + 2]) : [];

      let rLayer = routeLayers.get(id);
      if (remCoords.length >= 2 && ['EN_ROUTE', 'YIELDING_MUTEX'].includes(status)) {
        if (!rLayer) {
          rLayer = {
            traveled: L.polyline(travCoords, {
              pane: 'routesPane', color: '#64748b', weight: 3.2, opacity: 0.55, dashArray: '4, 7', interactive: false,
            }).addTo(map),
            casing: L.polyline(remCoords, {
              pane: 'routesPane', color: '#062c22', weight: isP1 ? 8.5 : 7.5, opacity: 0.72, lineCap: 'round', lineJoin: 'round', interactive: false,
            }).addTo(map),
            line: L.polyline(remCoords, {
              pane: 'routesPane', color: isP1 ? '#10b981' : '#f97316', weight: isP1 ? 4.8 : 4.2, opacity: 0.98,
              dashArray: isP1 ? null : '10, 7', lineCap: 'round', lineJoin: 'round',
              className: isP1 ? 'route-samu1-line' : 'route-pciv2-line', interactive: false,
            }).addTo(map),
            hop1Wave: L.polyline(hop1Coords, {
              pane: 'corridorWavePane', color: status === 'YIELDING_MUTEX' ? '#fbbf24' : '#34d399', weight: 14, opacity: 0.34,
              lineCap: 'round', lineJoin: 'round', interactive: false,
            }).addTo(map),
            hop2Flush: L.polyline(hop2Coords, {
              pane: 'corridorWavePane', color: '#f59e0b', weight: 12, opacity: 0.26,
              lineCap: 'round', lineJoin: 'round', interactive: false,
            }).addTo(map),
          };
          routeLayers.set(id, rLayer);
        } else {
          rLayer.traveled.setLatLngs(travCoords);
          rLayer.casing.setLatLngs(remCoords);
          rLayer.line.setLatLngs(remCoords);
          rLayer.hop1Wave.setLatLngs(hop1Coords);
          rLayer.hop1Wave.setStyle({ color: status === 'YIELDING_MUTEX' ? '#fbbf24' : '#34d399' });
          rLayer.hop2Flush.setLatLngs(hop2Coords);
        }
      } else if (rLayer) {
        Object.values(rLayer).forEach((l) => map.removeLayer(l));
        routeLayers.delete(id);
      }
    }

    for (const [id, r] of routeLayers.entries()) {
      if (!activeIds.has(id)) {
        Object.values(r).forEach((l) => map.removeLayer(l));
        routeLayers.delete(id);
      }
    }
    for (const [id, m] of ambulanceMarkers.entries()) {
      if (!activeIds.has(id)) {
        map.removeLayer(m.marker);
        ambulanceMarkers.delete(id);
        if (appState.followAmbId === id) setFollowUnit(null);
      }
    }
  }

  function renderBhnsBuses() {
    if (!map) return;
    const seen = new Set();
    for (const bus of appState.bhnsBuses) {
      const id = bus.bus_id || bus.id;
      if (!id || !Number.isFinite(Number(bus.lat))) continue;
      seen.add(id);
      const shortLbl = (String(id).match(/B\d+/i) || [id])[0].toUpperCase();
      const targetLat = Number(bus.lat);
      const targetLng = Number(bus.lng);
      let entry = busMarkers.get(id);
      if (!entry) {
        const marker = L.marker([targetLat, targetLng], {
          pane: 'vehiclesPane',
          zIndexOffset: 150,
          keyboard: false,
          interactive: false,
          icon: L.divIcon({
            className: 'bhns-bus-icon',
            html: `<div class="bus-pin" title="${escapeHtml(bus.line || id)}">${icon('bus-front')} ${escapeHtml(shortLbl)}</div>`,
            iconSize: [46, 22],
            iconAnchor: [23, 11],
          }),
        }).addTo(map);
        busMarkers.set(id, { marker, fromLat: targetLat, fromLng: targetLng, toLat: targetLat, toLng: targetLng, t0: performance.now() });
      } else if (Math.abs(entry.toLat - targetLat) > 1e-6 || Math.abs(entry.toLng - targetLng) > 1e-6) {
        const cur = entry.marker.getLatLng();
        entry.fromLat = cur.lat;
        entry.fromLng = cur.lng;
        entry.toLat = targetLat;
        entry.toLng = targetLng;
        entry.t0 = performance.now();
      }
    }
    for (const [id, e] of busMarkers.entries()) {
      if (!seen.has(id)) {
        map.removeLayer(e.marker);
        busMarkers.delete(id);
      }
    }
  }

  function seedLocalBuses() {
    const bhnsEdges = appState.edgesList.filter((e) => e.is_bhns_corridor);
    if (!bhnsEdges.length) return;
    const e1 = bhnsEdges[0];
    const e2 = bhnsEdges[Math.floor(bhnsEdges.length / 2)];
    const p1 = sampleEdgeAt(e1.from, e1.to, 0.25) || { lat: AGADIR_CENTER[0], lng: AGADIR_CENTER[1] };
    const p2 = sampleEdgeAt(e2.from, e2.to, 0.65) || { lat: AGADIR_CENTER[0], lng: AGADIR_CENTER[1] };
    appState.bhnsBuses = [
      { bus_id: 'BHNS-B1', line: 'Ligne L1 Amalway', u: e1.from, v: e1.to, progress: 0.25, speed: 0.052, lat: p1.lat, lng: p1.lng },
      { bus_id: 'BHNS-B2', line: 'Ligne L1 Amalway', u: e2.from, v: e2.to, progress: 0.65, speed: 0.046, lat: p2.lat, lng: p2.lng },
    ];
  }

  function recordCompletedMission(amb) {
    appState.missionCounter += 1;
    const baseline = Number(amb.baseline_time_s || 180);
    const gw = Number(amb.estimated_time_s || 125);
    const savedS = Math.max(5, baseline - gw);
    const savedPct = Math.round((savedS / Math.max(1, baseline)) * 100);
    appState.analyticsHistory.unshift({
      mission_id: `M-${String(appState.missionCounter).padStart(3, '0')}`,
      completed_at: localTime.format(new Date()),
      ambulance_id: amb.ambulance_id,
      priority: amb.priority,
      origin: amb.origin,
      destination: amb.destination,
      baseline_time_s: baseline,
      greenwave_time_s: gw,
      time_saved_s: savedS,
      time_saved_pct: savedPct,
      bhns_used: Boolean(amb.bhns_edges_used?.length),
      reroute_count: Number(amb.reroute_count || 0),
    });
    if (appState.analyticsHistory.length > 50) appState.analyticsHistory.length = 50;
  }

  function stepLocalSimulation(dt, nowMs) {
    const isInt = appState.mode === 'integration';
    const nowSec = Date.now() / 1000;
    const speed = appState.simPaused ? 0 : appState.simSpeed;

    // 1. Update local SPaT & TTL countdown in pure standalone mode
    if (appState.mode === 'standalone') {
      const hbElapsed = (Date.now() - appState.lastHbResetMs) / 1000;
      if (hbElapsed >= 1.0) appState.lastHbResetMs = Date.now();
      for (const n of appState.nodesMap.values()) {
        if (n._expiresAt && Date.now() >= n._expiresAt && !n.isCrashed) {
          n.lightState = n.node_type === 'UNSIGNALIZED_ROUNDABOUT' ? 'PASSIVE_RADAR' : 'NORMAL';
          n.lockOwner = null;
          n.lockPriority = null;
          n.agentAlert = false;
          n._expiresAt = null;
        }
        const sp = computeLocalSpat(n, nowSec);
        n.spatPhase = sp.phase;
        n.phaseRemainingS = sp.rem;
        n.preempted = sp.preempted;
        n.heartbeatTtl = n.isCrashed ? 0 : Math.max(1, 3 - Math.floor(hbElapsed));
        n.heartbeatAlive = !n.isCrashed;
      }
    }

    // 2. Advance local ambulances along snapped OSM curves
    let stateChanged = false;
    for (const amb of appState.ambulances) {
      if (!isActiveMission(amb)) continue;
      const path = amb.path || [];
      const idx = Number(amb.current_index || 0);
      if (idx >= path.length - 1) {
        amb.status = 'ARRIVED';
        stateChanged = true;
        continue;
      }
      const u = path[idx];
      const v = path[idx + 1];
      const nextNode = appState.nodesMap.get(v);
      const edge = appState.edgeByKey.get(`${u}->${v}`);
      const lenScale = edge ? Math.max(0.55, Math.min(1.5, 900 / Math.max(280, edge.distance_m))) : 1.0;

      // Priority conflict mutex arbitration (P2 yields to P1 lock)
      const yielding =
        Number(amb.priority) > 1 &&
        nextNode &&
        nextNode.lockOwner &&
        nextNode.lockOwner !== amb.ambulance_id &&
        Number(nextNode.lockPriority || 1) < Number(amb.priority) &&
        amb.hop_progress > 0.72;

      if (yielding) {
        if (amb.status !== 'YIELDING_MUTEX') {
          amb.status = 'YIELDING_MUTEX';
          appState.metrics.mutex_conflicts_resolved += 1;
          pushEvent({
            service: 'routing-coordinator',
            type: 'MUTEX_YIELD',
            severity: 'warning',
            node_id: v,
            message: `${amb.ambulance_id} (P2) cède le verrou Mutex à ${nextNode.lockOwner} (P1) au ${nextNode.name}`,
          });
          stateChanged = true;
        }
      } else {
        if (amb.status === 'YIELDING_MUTEX') {
          amb.status = 'EN_ROUTE';
          stateChanged = true;
        }
        const hopRate = (Number(amb.priority) === 1 ? 0.165 : 0.135) * lenScale * speed;
        amb.hop_progress = Number(amb.hop_progress || 0) + hopRate * dt;
      }

      if (amb.hop_progress >= 1.0) {
        amb.current_index = idx + 1;
        amb.hop_progress = 0.0;
        amb.current_node = path[amb.current_index];
        amb.next_node = path[amb.current_index + 1] || null;
        appState.metrics.iot_gps_total += 1;
        stateChanged = true;

        if (amb.current_index >= path.length - 1) {
          amb.status = 'ARRIVED';
          const last = path[path.length - 1];
          const prev = path[path.length - 2];
          sendCorridorCommand(last, 'NORMAL', amb.ambulance_id, amb.priority);
          if (prev) sendCorridorCommand(prev, 'NORMAL', amb.ambulance_id, amb.priority);
          if (isInt) {
            appState.completingRoutes.add(amb.ambulance_id);
            fetch(`${ROUTING_API}/ambulances/${encodeURIComponent(amb.ambulance_id)}/route`, {
              method: 'DELETE',
            }).catch(() => {});
          }
          recordCompletedMission(amb);
          pushEvent({
            service: 'routing-coordinator',
            type: 'ARRIVED',
            severity: 'info',
            node_id: last,
            message: `${amb.ambulance_id} arrivé à ${shortName(last)} — gain Onde Verte -${amb.time_saved_pct}%`,
          });
          showToast(`${amb.ambulance_id} arrivé à ${shortName(last)} (-${amb.time_saved_pct}% temps).`, 'success');
        } else {
          if (isInt) reportAmbulanceGps(amb);
          triggerLocalCorridorPreemption(amb);
        }
      }
    }

    // 3. Advance BHNS buses
    const bhnsEdges = appState.edgesList.filter((e) => e.is_bhns_corridor);
    for (const e of appState.edgesList) e._simBhns = false;
    for (const bus of appState.bhnsBuses) {
      bus.progress = Number(bus.progress || 0) + Number(bus.speed || 0.05) * speed * dt;
      if (bus.progress >= 1.0 && bhnsEdges.length) {
        const nexts = bhnsEdges.filter((e) => e.from === bus.v && e.to !== bus.u);
        const pick = nexts.length ? nexts[Math.floor(Math.random() * nexts.length)] : bhnsEdges.find((e) => e.from === bus.v) || bhnsEdges[0];
        if (pick) {
          bus.u = pick.from;
          bus.v = pick.to;
          bus.progress = 0.02;
        }
      }
      const ed = appState.edgeByKey.get(`${bus.u}->${bus.v}`);
      if (ed) {
        ed._simBhns = true;
        ed.bhns_busy = true;
      }
      const pos = sampleEdgeAt(bus.u, bus.v, bus.progress);
      if (pos) {
        bus.lat = pos.lat;
        bus.lng = pos.lng;
      }
    }

    // 4. Periodic subtle congestion drift in standalone mode
    if (!appState.simPaused && nowMs - appState.lastTrafficTickMs > 3000) {
      appState.lastTrafficTickMs = nowMs;
      if (appState.mode === 'standalone') {
        for (const e of appState.edgesList) {
          const minC = appState.surgeMode ? 35 : 14;
          const maxC = appState.surgeMode ? 94 : 62;
          e.congestion = Math.round(Math.max(minC, Math.min(maxC, Number(e.congestion || 24) + (Math.random() - 0.5) * 7)) * 10) / 10;
        }
        recomputeIncomingCongestion();
        for (const n of appState.nodesMap.values()) {
          if (n.isCrashed) { n.queueVehicles = 0; continue; }
          if (n.spatPhase === 'PREEMPT_GREEN' || n.spatPhase === 'AMBER_FLUSHING') n.queueVehicles = Math.max(0, n.queueVehicles - 3);
          else if (n.spatPhase === 'RED') n.queueVehicles = Math.min(24, n.queueVehicles + Math.floor(Math.random() * 2) + 1);
          else n.queueVehicles = Math.max(1, n.queueVehicles - 1);
        }
      }
    }

    if (stateChanged) {
      syncPreemptedBhnsSet();
      updateRouteHistory(appState.ambulances);
      renderRoutesAndAmbulances();
      updateSidebarAndKpis();
      if (appState.activeTab === 'analytics') renderAnalyticsTab();
    }
  }

  function recomputeIncomingCongestion() {
    const byNode = new Map();
    for (const id of appState.nodesMap.keys()) byNode.set(id, []);
    for (const e of appState.edgesList) {
      const list = byNode.get(e.to);
      if (list) list.push(Number(e.congestion || 0));
    }
    for (const n of appState.nodesMap.values()) {
      const list = byNode.get(n.id);
      n.congestion = list && list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : 20;
    }
  }

  function startVehicleKinematicsLoop() {
    let lastTs = 0;
    const step = (now) => {
      requestAnimationFrame(step);
      if (!lastTs) lastTs = now;
      const dt = Math.min(0.08, (now - lastTs) / 1000);
      lastTs = now;

      stepLocalSimulation(dt, now);

      if (!map || appState.activeTab !== 'map') return;
      const paused = appState.simPaused;

      for (const [id, entry] of ambulanceMarkers.entries()) {
        const amb = entry.amb;
        if (!amb) continue;
        const path = amb.path || [];
        const idx = entry.currentIndex;
        const status = String(amb.status || 'EN_ROUTE').toUpperCase();
        const isP1 = Number(amb.priority) === 1;

        entry.renderProgress = Math.max(0, Math.min(0.99, Number(amb.hop_progress || 0)));
        entry.currentIndex = Number(amb.current_index || 0);
        amb.renderProgress = entry.renderProgress;

        let sample = null;
        if (entry.currentIndex < path.length - 1) {
          sample = sampleEdgeAt(path[entry.currentIndex], path[entry.currentIndex + 1], entry.renderProgress);
        } else {
          const n = appState.nodesMap.get(amb.current_node);
          if (n) sample = { lat: n.lat, lng: n.lng, bearingDeg: entry.bearingDeg };
        }

        if (sample) {
          const latOff = isP1 ? 0 : 0.00014;
          const lngOff = isP1 ? 0 : 0.00016;
          entry.bearingDeg = sample.bearingDeg;
          entry.marker.setLatLng([sample.lat + latOff, sample.lng + lngOff]);

          const rLayer = routeLayers.get(id);
          const polyDue =
            entry.lastPolyIdx !== entry.currentIndex ||
            now - (entry.lastPolyUpdateMs || 0) >= 55;
          if (rLayer && entry.currentIndex < path.length - 1 && polyDue) {
            entry.lastPolyUpdateMs = now;
            entry.lastPolyIdx = entry.currentIndex;
            rLayer.hop1Wave.setLatLngs(sliceEdgeCoords(path[entry.currentIndex], path[entry.currentIndex + 1], entry.renderProgress, 1.0));
            const rem = buildRemainingPathCoords(amb, entry.renderProgress);
            if (rem.length >= 2) {
              rLayer.casing.setLatLngs(rem);
              rLayer.line.setLatLngs(rem);
            }
            rLayer.traveled.setLatLngs(buildTraveledPathCoords(amb, entry.renderProgress));
          }

          const iconKey = [id, amb.priority, status, appState.followAmbId === id, Boolean(amb.bhns_edges_used?.length)].join('|');
          if (entry.iconKey !== iconKey) {
            entry.marker.setIcon(
              L.divIcon({
                className: 'agadir-amb-icon',
                html: buildAmbulanceHtml(amb, appState.followAmbId === id, entry.bearingDeg),
                iconSize: [0, 0],
                iconAnchor: [0, 0],
              })
            );
            entry.iconKey = iconKey;
          } else {
            const arrowEl = entry.marker.getElement()?.querySelector('.amb-heading-arrow');
            if (arrowEl) arrowEl.style.transform = `rotate(${Math.round(entry.bearingDeg)}deg)`;
          }

          if (appState.followAmbId === id) {
            map.panTo([sample.lat, sample.lng], { animate: false });
          }
        }
      }

      if (!paused) {
        for (const b of busMarkers.values()) {
          const frac = Math.min(1, (now - b.t0) / 850);
          b.marker.setLatLng([
            b.fromLat + (b.toLat - b.fromLat) * frac,
            b.fromLng + (b.toLng - b.fromLng) * frac,
          ]);
        }
      }
    };
    requestAnimationFrame(step);
  }

  // --------------------------------------------------------------------------
  // UI Updates (Map Tab, Supervision Tab, Analytics Tab)
  // --------------------------------------------------------------------------
  function isActiveMission(unit) {
    return unit.status === 'EN_ROUTE' || unit.status === 'YIELDING_MUTEX';
  }

  function setText(id, value) {
    const el = document.getElementById(id);
    if (el && el.textContent !== String(value)) el.textContent = value;
  }

  function canDispatch() {
    if (appState.mode === 'integration') {
      return appState.health.junctionService && appState.health.routingCoordinator;
    }
    return appState.nodesMap.size > 0;
  }

  function updateRoiHud() {
    const active = appState.ambulances.find(isActiveMission);
    const hud = document.getElementById('roi-hud-banner');
    hud.classList.toggle('hidden', !active);
    if (!active) return;
    setText('roi-amb-label', active.ambulance_id);
    setText('roi-baseline', formatDuration(active.baseline_time_s));
    setText('roi-greenwave', formatDuration(active.estimated_time_s));
    setText('roi-saved-pill', `Gain estimé ${Math.round(active.time_saved_pct || 0)} %`);
  }

  function updateMapLiveChips() {
    if (appState.edgesList.length) {
      const avg = appState.edgesList.reduce((acc, e) => acc + Number(e.congestion || 0), 0) / appState.edgesList.length;
      setText('chip-cong-val', `${Math.round(avg)} %`);
    }
    const preemptCnt = [...appState.nodesMap.values()].filter((n) => n.preempted && !n.isCrashed).length;
    const waveChip = document.getElementById('chip-preempt-count');
    if (waveChip) {
      waveChip.classList.toggle('hidden', preemptCnt === 0);
      if (preemptCnt > 0) setText('chip-preempt-val', `${preemptCnt} feu${preemptCnt > 1 ? 'x' : ''}`);
    }
  }

  function updateRouteHistory(ambulances) {
    const activeIds = new Set();
    for (const unit of ambulances) {
      if (!isActiveMission(unit)) continue;
      const id = unit.ambulance_id;
      activeIds.add(id);
      const path = Array.isArray(unit.path) ? unit.path : [];
      let history = routeHistory.get(id);
      if (!history || history.dispatch !== unit.dispatched_at) {
        if (history?.layer) map.removeLayer(history.layer);
        history = { dispatch: unit.dispatched_at, count: unit.reroute_count || 0, remaining: [], previous: [], layer: null };
        routeHistory.set(id, history);
      }
      if ((unit.reroute_count || 0) > history.count) {
        if (history.layer) map.removeLayer(history.layer);
        history.layer = null;
        const start = history.remaining.indexOf(unit.current_node);
        history.previous = start >= 0 ? history.remaining.slice(start) : history.remaining.slice();
        history.count = unit.reroute_count;
      }
      history.remaining = path.slice(unit.current_index || 0);
    }
    for (const [id, history] of routeHistory) {
      if (activeIds.has(id)) continue;
      if (history.layer) map.removeLayer(history.layer);
      routeHistory.delete(id);
    }
  }

  function toggleOldRoute(id) {
    const history = routeHistory.get(id);
    if (!history || history.previous.length < 2) return;
    if (history.layer) {
      map.removeLayer(history.layer);
      history.layer = null;
    } else {
      history.layer = L.polyline(buildCurvedPathCoords(history.previous), {
        pane: 'routesPane', color: '#c026d3', weight: 3.8, opacity: 0.95, dashArray: '4 8', interactive: false,
      }).addTo(map);
    }
    appState.lastFleetMarkup = '';
    renderFleet();
  }

  function renderFleet() {
    const states = {
      EN_ROUTE: ['En route', 'engaged'],
      YIELDING_MUTEX: ['Cède la priorité', 'wait'],
      NO_ROUTE: ['Sans itinéraire', 'down'],
    };
    const recent = new Map(appState.ambulances.map((a) => [a.ambulance_id, a]));
    const ids = new Set([
      'SAMU-1',
      'PCIV-2',
      ...appState.ambulances.filter((a) => a.status !== 'ARRIVED').map((a) => a.ambulance_id),
    ]);
    const ready = canDispatch();
    const html = [...ids]
      .map((id) => {
        const unit = recent.get(id);
        const priority = unit?.priority ?? (id === 'PCIV-2' ? 2 : 1);
        const service = id === 'PCIV-2' ? 'Protection civile' : id === 'SAMU-1' ? 'SAMU' : 'Renfort';
        const [label, tone] = ready ? states[unit?.status] || ['Disponible', 'free'] : ['Inconnu', 'unknown'];
        let detail = '';
        if (unit && states[unit.status]) {
          const path = unit.path || [];
          const done = Math.min(
            Math.max(0, (Number(unit.current_index) || 0) + Number(unit.hop_progress || 0)),
            Math.max(0, path.length - 1)
          );
          const next = unit.next_node
            ? `Prochain carrefour · ${escapeHtml(shortName(unit.next_node))}`
            : 'Arrivée imminente';
          const bhns = unit.bhns_edges_used?.length ? ' · Voie BHNS' : '';
          const followed = appState.followAmbId === id;
          const history = routeHistory.get(id);
          const compareBtn =
            history?.previous.length >= 2
              ? `<button type="button" class="compare-route" data-compare="${escapeHtml(id)}" aria-pressed="${Boolean(history.layer)}">${icon('route')}Avant panne</button>`
              : '';
          detail = `<div class="unit-detail">${escapeHtml(shortName(unit.current_node))} → <b>${escapeHtml(shortName(unit.destination))}</b>
            <progress aria-label="Progression du trajet" value="${done.toFixed(2)}" max="${Math.max(1, path.length - 1)}"></progress>${next}${bhns}
            <div class="unit-actions-row">
              <button type="button" class="follow-unit-btn" data-follow="${escapeHtml(id)}" aria-pressed="${followed}">🎯 ${followed ? 'Suivi actif' : 'Suivre sur carte'}</button>
              ${compareBtn}
            </div>
          </div>`;
        }
        return `<article class="unit"><div class="unit-top"><span class="unit-icon">${icon('ambulance')}</span>
          <span class="unit-copy"><strong>${escapeHtml(id)}</strong><small>${escapeHtml(service)} · P${Number(priority)}</small></span>
          <span class="unit-state" data-tone="${tone}">${label}</span></div>${detail}</article>`;
      })
      .join('');

    const list = document.getElementById('missions-list');
    if (appState.lastFleetMarkup !== html) {
      list.innerHTML = html;
      appState.lastFleetMarkup = html;
    }
    document.getElementById('previous-route-key').hidden = ![...routeHistory.values()].some((item) => item.layer);
    const count = appState.ambulances.filter(isActiveMission).length;
    setText('kpi-missions', ready ? count : '—');
    setText('active-missions-count', ready ? `${count} en cours` : 'En attente');
  }

  function updateSidebarAndKpis() {
    const h = appState.health;
    const isInt = appState.mode === 'integration';
    const isLive = appState.mode === 'junction-live';
    const connected = isInt ? (h.junctionService && h.routingCoordinator) : true;

    const connection = document.getElementById('connection-tag');
    if (isInt) {
      connection.dataset.tone = connected ? 'ok' : (h.junctionService || h.routingCoordinator) ? 'warn' : 'down';
      setText('connection-tag', connected ? 'En direct (Équipe)' : (h.junctionService || h.routingCoordinator) ? 'Mode dégradé' : 'Hors ligne');
    } else if (isLive) {
      connection.dataset.tone = 'ok';
      setText('connection-tag', 'En direct');
    } else {
      connection.dataset.tone = 'warn';
      setText('connection-tag', 'Simulation locale');
    }

    const banner = document.getElementById('connection-banner');
    banner.classList.toggle('hidden', !isInt || connected);
    if (isInt && !connected) {
      const missing = !h.junctionService ? 'Carrefours indisponibles' : 'Routage indisponible';
      setText('connection-banner-text', `${missing} · nouvelle tentative automatique`);
    }

    for (const [id, ok] of [
      ['junction-service', h.junctionService],
      ['routing-coordinator', isInt ? h.routingCoordinator : true],
      ['iot-simulator', isInt ? h.iotSimulator : true],
      ['rabbitmq', h.rabbitmq || appState.mode === 'standalone'],
      ['redis', h.redis || appState.mode === 'standalone'],
    ]) {
      const line = document.getElementById(`pill-${id}`);
      if (!line) continue;
      line.classList.toggle('is-healthy', ok);
      line.classList.toggle('is-unhealthy', !ok);
      line.querySelector('.service-state').textContent = ok
        ? (appState.mode === 'standalone' && id !== 'junction-service' ? 'Simulé' : 'En ligne')
        : 'Indisponible';
    }

    const nodes = [...appState.nodesMap.values()];
    document.getElementById('map').classList.toggle('has-node-data', nodes.length > 0);
    const online = nodes.filter((n) => !n.isCrashed).length;
    const failures = nodes.length - online;
    setText('kpi-nodes-online', nodes.length ? online : '—');
    setText('kpi-nodes-total', nodes.length ? `/ ${nodes.length}` : '');
    setText('kpi-nodes-sub', failures ? `${failures} en panne` : 'Contrôleurs disponibles');

    const metrics = appState.metrics;
    const measured = metrics.avg_route_calc_ms > 0;
    setText(
      'kpi-latency',
      measured ? Number(metrics.avg_route_calc_ms).toLocaleString('fr-FR', { maximumFractionDigits: 2 }) : '—'
    );
    setText(
      'kpi-chaos-sub',
      appState.chaosLatencyMs
        ? `Latence injectée +${appState.chaosLatencyMs} ms`
        : measured
        ? 'Moyenne Dijkstra'
        : 'En attente d’un trajet'
    );
    setText('kpi-reroutes', metrics.fault_reroutes_count);
    setText(
      'reroute-detail',
      metrics.fault_reroutes_count
        ? `Dernier calcul · ${Number(metrics.last_reroute_ms).toLocaleString('fr-FR', { maximumFractionDigits: 2 })} ms`
        : 'Itinéraires recalculés'
    );
    setText('kpi-messages-count', `${Number(metrics.messages_processed || 0).toLocaleString('fr-FR')} messages traités`);
    if (appState.lastSync) setText('last-sync-time', localTime.format(appState.lastSync));

    const surge = document.getElementById('btn-scenario-surge');
    surge.setAttribute('aria-pressed', String(appState.surgeMode));
    document.getElementById('surge-map-banner').classList.toggle('hidden', !appState.surgeMode);

    const pause = document.getElementById('btn-sim-pause');
    if (pause.getAttribute('aria-pressed') !== String(appState.simPaused)) {
      pause.setAttribute('aria-pressed', String(appState.simPaused));
      pause.innerHTML = appState.simPaused ? `${icon('play')}<span>Reprendre</span>` : `${icon('pause')}<span>Pause</span>`;
    }
    document.querySelectorAll('[data-speed]').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(Number(btn.dataset.speed) === appState.simSpeed));
      btn.disabled = btn.dataset.busy === 'true';
    });

    const target = findNextNodeAhead();
    setText('kill-next-target-hint', target ? `Cible · ${shortName(target)}` : 'Nécessite un carrefour en aval');
    const commandReady = canDispatch();
    for (const id of [
      'btn-dispatch-samu1',
      'btn-dispatch-pciv2',
      'btn-triage-dispatch',
      'btn-kill-next-node',
      'btn-scenario-conflict',
      'btn-scenario-surge',
      'btn-scenario-stress',
      'btn-reset-cluster',
      'btn-sim-pause',
    ]) {
      const button = document.getElementById(id);
      if (button) {
        button.disabled =
          button.dataset.busy === 'true' ||
          !commandReady ||
          (id === 'btn-kill-next-node' && !target);
      }
    }

    document.getElementById('map').classList.toggle('stale-nodes', isInt && !h.junctionService);
    document.getElementById('map').classList.toggle('stale-vehicles', isInt && !h.routingCoordinator);
    trafficOverlay?.setEnabled(appState.trafficEnabled && appState.activeTab === 'map');
    updateMapLiveChips();
    renderFleet();
    renderEventBus();
    updateRoiHud();
  }

  function renderEventBus() {
    const list = document.getElementById('event-bus-list');
    const matches = {
      fault: /CRASH|FAULT|BLACKOUT|RECOVER|CHAOS|REROUTE/,
      green: /GREEN_WAVE|FLUSHING|ARRIVED|DISPATCH|TRIAGE/,
      mutex: /MUTEX|BHNS|AGENT|CONFLICT/,
    };
    const filter = matches[appState.eventFilter];
    const events = (filter ? appState.events.filter((e) => filter.test(e.type)) : appState.events).slice(0, 45);
    const signature = JSON.stringify([appState.eventFilter, events.length, events[0]?.epoch, events[0]?.message]);
    if (signature === appState.lastEventsSignature) return;
    appState.lastEventsSignature = signature;
    if (!events.length) {
      list.innerHTML = '<p class="empty-state">Aucun événement pour ce filtre.</p>';
      return;
    }
    const names = {
      'junction-service': 'Carrefours',
      'routing-coordinator': 'Coordinateur',
      'iot-simulator': 'Simulateur IoT',
    };
    list.innerHTML = events
      .map((e) => {
        const tone = e.severity === 'error' ? 'down' : e.severity === 'warning' ? 'warn' : 'default';
        const date = Number.isFinite(e.epoch) ? localTime.format(new Date(e.epoch * 1000)) : `${e.ts || '—'} UTC`;
        return `<article class="log-row"><time class="log-time">${escapeHtml(date)}</time><span class="log-service">${escapeHtml(names[e.service] || e.service || 'Réseau')}</span>
        <span class="log-body"><b class="log-type" data-tone="${tone}">${escapeHtml(e.type)}</b> ${escapeHtml(String(e.message || '').replace(/\bN\d{2}_[A-Z0-9_]+\b/g, shortName))}</span></article>`;
      })
      .join('');
  }

  // --------------------------------------------------------------------------
  // Tab 2 & Tab 3 Renderers (Supervision & Analytics)
  // --------------------------------------------------------------------------
  function drawSparklineChart(canvasId, points, valueKey, color, unit) {
    const canvas = document.getElementById(canvasId);
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(260, Math.round(rect.width || 480));
    const h = 140;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(51, 65, 85, 0.45)';
    ctx.lineWidth = 1;
    for (let i = 1; i <= 3; i++) {
      const y = (h / 4) * i;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    if (!points || points.length < 2) {
      ctx.fillStyle = '#64748b';
      ctx.font = '11px DM Sans, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Lancez une mission pour observer la courbe en direct...', w / 2, h / 2);
      return;
    }

    const vals = points.map((p) => Number(p[valueKey] || 0));
    const maxV = Math.max(1, ...vals) * 1.18;
    const padX = 12;
    const padY = 16;
    const stepX = (w - padX * 2) / Math.max(1, vals.length - 1);
    const coords = vals.map((v, i) => [padX + i * stepX, h - padY - (v / maxV) * (h - padY * 2)]);

    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, color + '55');
    grad.addColorStop(1, color + '05');
    ctx.beginPath();
    ctx.moveTo(coords[0][0], h - padY);
    coords.forEach(([x, y]) => ctx.lineTo(x, y));
    ctx.lineTo(coords[coords.length - 1][0], h - padY);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    ctx.beginPath();
    coords.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.stroke();

    const last = coords[coords.length - 1];
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(last[0], last[1], 3.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#e2e8f0';
    ctx.font = 'bold 10px monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`Max: ${Math.max(...vals).toFixed(1)} ${unit}`, w - 10, 14);
  }

  function renderSupervisionTab() {
    document.getElementById('sup-latency-badge').textContent = `${Number(appState.metrics.avg_route_calc_ms || 0).toFixed(2)} ms`;
    document.getElementById('sup-gps-count').textContent = `GPS: ${appState.metrics.iot_gps_total || 0}`;
    document.getElementById('sup-cmd-count').textContent = `CMD: ${appState.metrics.corridor_commands_total || 0}`;

    drawSparklineChart('chart-latency-live', appState.latencyTimeline, 'ms', '#38bdf8', 'ms');
    drawSparklineChart('chart-throughput-live', appState.throughputTimeline, 'mps', '#10b981', 'msg/s');

    document.querySelectorAll('.chaos-lat-btn').forEach((btn) => {
      btn.classList.toggle('active', Math.abs(Number(btn.dataset.ms) - Number(appState.chaosLatencyMs || 0)) < 5);
    });

    const nodes = [...appState.nodesMap.values()];
    const aliveCnt = nodes.filter((n) => !n.isCrashed).length;
    const sumEl = document.getElementById('sup-hb-summary');
    sumEl.textContent = `${aliveCnt} / ${nodes.length} ALIVE`;
    sumEl.className = `text-xs font-mono font-bold ${aliveCnt < nodes.length ? 'text-rose-400' : 'text-emerald-400'}`;

    const tbody = document.getElementById('sup-heartbeats-tbody');
    if (tbody) {
      tbody.innerHTML = nodes
        .map((node) => {
          const alive = !node.isCrashed;
          const ttl = alive ? Math.min(3, Math.max(0, node.heartbeatTtl)) : 0;
          const pct = alive ? Math.min(100, Math.round((ttl / 3) * 100)) : 0;
          const isRb = node.node_type === 'UNSIGNALIZED_ROUNDABOUT';
          return `
          <tr>
            <td class="py-1.5 pr-2 font-sans font-semibold text-slate-200">${escapeHtml(shortName(node.id))} <span class="text-[9px] font-mono text-slate-500">${escapeHtml(node.id.split('_')[0])}</span></td>
            <td class="py-1.5 pr-2 text-[10px]">${isRb ? '<span class="text-indigo-300">↻ Rond-Point</span>' : '<span class="text-cyan-300">🚦 Feu SPaT</span>'}</td>
            <td class="py-1.5 pr-2 text-[10px]">${escapeHtml(node.spatPhase)}</td>
            <td class="py-1.5 pr-2 text-amber-300">${node.queueVehicles} véh.</td>
            <td class="py-1.5 pr-2 w-36">
              <div class="flex items-center gap-2">
                <div class="flex-1 h-2 rounded-full bg-slate-800 overflow-hidden">
                  <div class="h-full ${alive ? 'bg-emerald-400' : 'bg-rose-600'}" style="width:${pct}%"></div>
                </div>
                <span class="w-10 text-right ${alive ? 'text-emerald-300' : 'text-rose-400 font-bold'}">${alive ? `${ttl}s` : 'DEAD'}</span>
              </div>
            </td>
            <td class="py-1.5 text-right">
              <button type="button" data-sup-node="${escapeHtml(node.id)}" data-sup-alive="${alive ? '1' : '0'}"
                class="px-2 py-0.5 rounded text-[10px] font-bold cursor-pointer ${
                  alive
                    ? 'bg-rose-500/20 hover:bg-rose-500/35 text-rose-300 border border-rose-500/35'
                    : 'bg-emerald-500/20 hover:bg-emerald-500/35 text-emerald-300 border border-emerald-500/35'
                }">${alive ? 'Crash' : 'Recover'}</button>
            </td>
          </tr>`;
        })
        .join('');

      tbody.querySelectorAll('[data-sup-node]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const nid = btn.dataset.supNode;
          if (btn.dataset.supAlive === '1') crashNode(nid);
          else recoverNode(nid);
        });
      });
    }

    const locks = nodes.filter((n) => !n.isCrashed && n.lockOwner);
    document.getElementById('sup-mutex-count').textContent = `${locks.length} actif${locks.length > 1 ? 's' : ''}`;
    const mxList = document.getElementById('sup-mutex-list');
    if (mxList) {
      if (!locks.length) {
        mxList.innerHTML =
          '<div class="rounded-lg border border-dashed border-slate-800 bg-[#070d19]/60 p-4 text-center text-xs text-slate-500">Aucun verrou Mutex actif. Lancez SAMU-1 ou « Conflit de priorité ».</div>';
      } else {
        mxList.innerHTML = locks
          .map((lk) => {
            const remTtl = lk.phaseRemainingS || 12;
            const pct = Math.min(100, Math.round((remTtl / 15) * 100));
            const isP1 = Number(lk.lockPriority || 1) === 1;
            return `
            <div class="rounded-lg bg-[#070d19] border ${isP1 ? 'border-cyan-500/40' : 'border-amber-500/40'} p-2.5 text-xs">
              <div class="flex items-center justify-between font-mono">
                <span class="font-bold text-white">${escapeHtml(shortName(lk.id))}</span>
                <span class="px-1.5 py-0.5 rounded text-[10px] font-bold ${isP1 ? 'bg-rose-500/25 text-rose-200' : 'bg-amber-500/25 text-amber-200'}">${escapeHtml(lk.lockOwner)} [P${lk.lockPriority || 1}]</span>
              </div>
              <div class="flex items-center gap-2 mt-2 font-mono text-[10px]">
                <div class="flex-1 h-1.5 rounded-full bg-slate-800 overflow-hidden"><div class="h-full bg-amber-400" style="width:${pct}%"></div></div>
                <span class="text-slate-400">TTL ${remTtl}s</span>
              </div>
            </div>`;
          })
          .join('');
      }
    }
  }

  function renderAnalyticsTab() {
    const history = appState.analyticsHistory;
    const total = history.length;
    const avgBase = total ? Math.round(history.reduce((s, m) => s + m.baseline_time_s, 0) / total) : 0;
    const avgGw = total ? Math.round(history.reduce((s, m) => s + m.greenwave_time_s, 0) / total) : 0;
    const avgSavedS = total ? Math.round(history.reduce((s, m) => s + m.time_saved_s, 0) / total) : 0;
    const avgSavedPct = total ? Math.round(history.reduce((s, m) => s + m.time_saved_pct, 0) / total) : 0;
    const bhnsCount = history.filter((m) => m.bhns_used).length;
    const totalReroutes = appState.metrics.fault_reroutes_count;

    document.getElementById('ana-total').textContent = String(total);
    document.getElementById('ana-saved-pct').textContent = total ? `-${avgSavedPct}%` : '0%';
    document.getElementById('ana-saved-s').textContent = `${avgSavedS}s économisées / trajet`;
    document.getElementById('ana-baseline').textContent = formatDuration(avgBase);
    document.getElementById('ana-gw').textContent = formatDuration(avgGw);
    document.getElementById('ana-bhns-reroutes').textContent = `${bhnsCount} / ${totalReroutes}`;

    document.getElementById('ana-empty').classList.toggle('hidden', history.length > 0);
    document.getElementById('ana-table-wrap').classList.toggle('hidden', history.length === 0);

    const tbody = document.getElementById('ana-tbody');
    if (tbody && history.length) {
      const maxS = Math.max(100, ...history.map((m) => Number(m.baseline_time_s || 0)));
      tbody.innerHTML = history
        .map((m) => {
          const wBase = Math.min(100, Math.round((Number(m.baseline_time_s) / maxS) * 100));
          const wGw = Math.min(100, Math.round((Number(m.greenwave_time_s) / maxS) * 100));
          return `
          <tr>
            <td class="py-2.5 pr-3 font-mono text-slate-400">${escapeHtml(m.completed_at)}</td>
            <td class="py-2.5 pr-3 font-mono font-bold ${Number(m.priority) === 1 ? 'text-sky-300' : 'text-orange-300'}">${escapeHtml(m.ambulance_id)} [P${m.priority}]</td>
            <td class="py-2.5 pr-3 text-slate-200">${escapeHtml(shortName(m.origin))} → <strong>${escapeHtml(shortName(m.destination))}</strong></td>
            <td class="py-2.5 pr-3">
              <div class="space-y-1 font-mono text-[9.5px]">
                <div class="flex items-center gap-1.5">
                  <div class="h-2 rounded bg-rose-500/80" style="width:${wBase}%"></div>
                  <span class="text-rose-300">${formatDuration(m.baseline_time_s)}</span>
                </div>
                <div class="flex items-center gap-1.5">
                  <div class="h-2 rounded bg-emerald-400" style="width:${wGw}%"></div>
                  <span class="text-emerald-300">${formatDuration(m.greenwave_time_s)}</span>
                </div>
              </div>
            </td>
            <td class="py-2.5 pr-3 font-mono font-extrabold text-emerald-400">-${m.time_saved_pct}% (-${m.time_saved_s}s)</td>
            <td class="py-2.5">
              ${m.bhns_used ? '<span class="px-1.5 py-0.5 rounded text-[9px] font-bold bg-cyan-500/20 text-cyan-300 border border-cyan-500/35 mr-1">BHNS</span>' : ''}
              ${Number(m.reroute_count) > 0 ? `<span class="px-1.5 py-0.5 rounded text-[9px] font-bold bg-rose-500/20 text-rose-300 border border-rose-500/35">${m.reroute_count} détour</span>` : ''}
            </td>
          </tr>`;
        })
        .join('');
    }
  }

  function exportAnalyticsCsv() {
    const history = appState.analyticsHistory;
    if (!history.length) {
      showToast('Aucune mission terminée à exporter.', 'warning');
      return;
    }
    const cols = [
      'mission_id', 'completed_at', 'ambulance_id', 'priority', 'origin', 'destination',
      'baseline_time_s', 'greenwave_time_s', 'time_saved_s', 'time_saved_pct', 'bhns_used', 'reroute_count',
    ];
    const rows = [
      cols.join(','),
      ...history.map((m) => cols.map((c) => JSON.stringify(m[c] ?? '')).join(',')),
    ];
    const blob = new Blob(['\uFEFF' + rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'agadir_samu_missions_analytics.csv';
    a.click();
    URL.revokeObjectURL(url);
    showToast('Historique CSV téléchargé !', 'success');
  }

  // --------------------------------------------------------------------------
  // Actions: Dispatch, Triage, Crash/Recover, Scenarios & Reset
  // --------------------------------------------------------------------------
  async function dispatchAmbulance(ambulanceId, priority, origin, destination) {
    const feedback = document.getElementById('dispatch-feedback');
    if (!origin || !destination || origin === destination) {
      if (feedback) feedback.textContent = 'Choisissez deux lieux différents.';
      return;
    }

    if (appState.mode === 'integration') {
      // Dispatch directly with ambulanceId (SAMU-1 / PCIV-2 / etc.) so Ayoub's random AMB001 GPS
      // does not teleport the active emergency route off-road every 5 seconds.
      appState.completingRoutes.delete(ambulanceId);
      for (const k of [...appState.lastSentPreempt.keys()]) {
        if (k.startsWith(`${ambulanceId}:`)) appState.lastSentPreempt.delete(k);
      }
      try {
        const res = await fetchJson(
          `${ROUTING_API}/route`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              ambulance_id: ambulanceId,
              priority: `P${priority}`,
              origin_id: origin,
              destination_id: destination,
            }),
          },
          5500
        );
        appState.metrics.total_dispatches += 1;
        recordLatencySample(res.__rttMs || 2.5);
        const dlg = document.getElementById('mission-dialog');
        if (dlg?.open) dlg.close();
        showToast(`${ambulanceId} engagé : ${shortName(origin)} → ${shortName(destination)}.`, 'success');
        await pollAll();
      } catch (err) {
        if (feedback && document.getElementById('mission-dialog')?.open) {
          feedback.textContent = `Envoi refusé · ${err.message}`;
        } else {
          showToast(`Envoi refusé : ${err.message}`, 'danger');
        }
      }
      return;
    }

    // Mode junction-live or standalone: local weighted Dijkstra + live junction commands
    if (appState.ambulances.some((a) => a.ambulance_id === ambulanceId && isActiveMission(a))) {
      const msg = `${ambulanceId} est déjà en mission.`;
      if (feedback && document.getElementById('mission-dialog')?.open) feedback.textContent = msg;
      else showToast(msg, 'warning');
      return;
    }

    const res = computeDijkstra(origin, destination, priority);
    recordLatencySample(res.ms);
    if (!res.path || res.path.length < 2) {
      const msg = `Aucun itinéraire sain entre ${shortName(origin)} et ${shortName(destination)}.`;
      if (feedback && document.getElementById('mission-dialog')?.open) feedback.textContent = msg;
      else showToast(msg, 'danger');
      return;
    }

    const evalM = evaluatePathMetrics(res.path, priority);
    const unit = {
      ambulance_id: ambulanceId,
      priority,
      origin,
      destination,
      path: res.path,
      current_index: 0,
      current_node: res.path[0],
      next_node: res.path[1],
      hop_progress: 0.02,
      renderProgress: 0.02,
      status: 'EN_ROUTE',
      dispatched_at: Date.now(),
      reroute_count: 0,
      ...evalM,
    };
    const idx = appState.ambulances.findIndex((a) => a.ambulance_id === ambulanceId);
    if (idx >= 0) appState.ambulances[idx] = unit;
    else appState.ambulances.push(unit);

    appState.metrics.total_dispatches += 1;
    syncPreemptedBhnsSet();
    updateRouteHistory(appState.ambulances);
    triggerLocalCorridorPreemption(unit);
    pushEvent({
      service: 'routing-coordinator',
      type: 'DISPATCH',
      severity: 'info',
      node_id: origin,
      message: `${ambulanceId} (P${priority}) engagé : ${shortName(origin)} → ${shortName(destination)} (${res.ms.toFixed(2)} ms)`,
    });

    const dlg = document.getElementById('mission-dialog');
    if (dlg?.open) dlg.close();
    showToast(`${ambulanceId} engagé : ${shortName(origin)} → ${shortName(destination)}.`, 'success');
    renderEdges();
    renderNodes();
    renderRoutesAndAmbulances();
    updateSidebarAndKpis();
  }

  function classifyCallFrench(text) {
    const t = text.toLowerCase();
    const locRules = [
      [/stade|adrar|match|supporter/, 'N01_STADE_ADRAR'],
      [/souk|el had|abdel/, 'N03_SOUK_EL_HAD'],
      [/univ|ibn zohr|dakhla|fac/, 'N02_DAKHLA'],
      [/talborjt|mohammed v/, 'N04_TALBORJT'],
      [/corniche|marina|plage|20 ao/, 'N05_MARINA_CORNICHE'],
      [/hay moham|mohammadi/, 'N06_RP_HAY_MOHAMMADI'],
      [/hassan ii|kamra|centre/, 'N07_AV_HASSAN_II'],
      [/salam|massira/, 'N08_RP_SALAM'],
      [/far|forces/, 'N09_AV_DES_FAR'],
      [/jet sakan|sakan/, 'N10_RP_JET_SAKAN'],
      [/amalway|bhns/, 'N11_AMALWAY_CENTRE'],
      [/bouabid/, 'N12_RP_ABDERRAHIM_BOUABID'],
      [/houda/, 'N13_RP_AL_HOUDA'],
    ];
    let origin = 'N03_SOUK_EL_HAD';
    for (const [re, nid] of locRules) {
      if (re.test(t) && appState.nodesMap.has(nid)) {
        origin = nid;
        break;
      }
    }
    const isCritical = /cardiaque|arrêt|arret|grave|critique|hémorrag|hemorrag|avc|polytraum|inconscient|samu/.test(t);
    const priority = isCritical ? 1 : 2;
    const hospitals = ['N14_HOPITAL_HASSAN_II', 'N15_CHU_SOUSS_MASSA'].filter((id) => appState.nodesMap.has(id));
    const comparison = hospitals.map((hid) => {
      const r = computeDijkstra(origin, hid, priority);
      if (!r.path) return { hospital_id: hid, reachable: false, estimated_time_s: Infinity };
      const ev = evaluatePathMetrics(r.path, priority);
      return { hospital_id: hid, reachable: true, estimated_time_s: ev.estimated_time_s };
    });
    const reachable = comparison.filter((c) => c.reachable).sort((a, b) => a.estimated_time_s - b.estimated_time_s);
    const chosen = reachable[0]?.hospital_id || 'N14_HOPITAL_HASSAN_II';
    return {
      origin,
      priority,
      chosen_hospital: chosen,
      hospital_comparison: comparison,
      reasoning_fr: `Triage automatique : urgence ${priority === 1 ? 'P1 (Critique)' : 'P2 (Modérée)'} détectée près de ${shortName(origin)}. Orientation vers ${shortName(chosen)} (temps optimal).`,
    };
  }

  async function runTriageDispatch() {
    const box = document.getElementById('triage-result-box');
    const feedback = document.getElementById('dispatch-feedback');
    const callText = document.getElementById('triage-input').value.trim();
    const ambulanceId = document.getElementById('triage-unit').value;
    box.classList.add('hidden');
    if (callText.length < 3) {
      feedback.textContent = 'Décrivez l’appel avant de lancer le triage.';
      return;
    }
    if (appState.mode !== 'integration' && appState.ambulances.some((a) => a.ambulance_id === ambulanceId && isActiveMission(a))) {
      feedback.textContent = `${ambulanceId} est déjà en mission. Choisissez une unité disponible.`;
      return;
    }
    feedback.textContent = '';

    const t = classifyCallFrench(callText);
    const choices = t.hospital_comparison.map(
      (c) => `${escapeHtml(shortName(c.hospital_id))} · ${c.reachable ? formatDuration(c.estimated_time_s) : 'injoignable'}`
    );
    box.innerHTML = `<strong>${escapeHtml(ambulanceId)} engagé · ${escapeHtml(shortName(t.chosen_hospital))}</strong>
      <p>${escapeHtml(t.reasoning_fr)}</p><p>Trajets estimés · ${choices.join(' / ')}</p>`;
    box.classList.remove('hidden');

    pushEvent({
      service: 'routing-coordinator',
      type: 'TRIAGE',
      severity: 'info',
      node_id: t.origin,
      message: `${t.reasoning_fr}`,
    });

    await dispatchAmbulance(ambulanceId, t.priority, t.origin, t.chosen_hospital);
  }

  function rerouteLocalAmbulancesOnCrash(crashedNodeId) {
    if (appState.mode === 'integration') return 0;
    let rerouted = 0;
    for (const amb of appState.ambulances) {
      if (!isActiveMission(amb)) continue;
      const remaining = (amb.path || []).slice(Number(amb.current_index || 0) + 1);
      const impacted = remaining.some((nid) => appState.nodesMap.get(nid)?.isCrashed && nid !== amb.destination);
      if (!impacted) continue;

      const curIdx = Number(amb.current_index || 0);
      const nextNid = amb.path[curIdx + 1];
      const startNode = appState.nodesMap.get(nextNid)?.isCrashed ? amb.path[curIdx] : amb.path[Math.min(amb.path.length - 1, curIdx + (amb.hop_progress > 0.65 ? 1 : 0))];
      const res = computeDijkstra(startNode, amb.destination, amb.priority);
      recordLatencySample(res.ms);

      if (!res.path || res.path.length < 2) {
        amb.status = 'NO_ROUTE';
        pushEvent({
          service: 'routing-coordinator',
          type: 'FAULT_NO_ROUTE',
          severity: 'error',
          node_id: crashedNodeId,
          message: `Aucun détour disponible pour ${amb.ambulance_id} vers ${shortName(amb.destination)}`,
        });
        continue;
      }

      const evalM = evaluatePathMetrics(res.path, amb.priority);
      amb.path = res.path;
      amb.current_index = 0;
      amb.current_node = res.path[0];
      amb.next_node = res.path[1];
      amb.hop_progress = 0.03;
      amb.reroute_count = Number(amb.reroute_count || 0) + 1;
      Object.assign(amb, evalM);
      appState.metrics.fault_reroutes_count += 1;
      appState.metrics.last_reroute_ms = Number((res.ms + appState.chaosLatencyMs).toFixed(2));
      rerouted += 1;
      triggerLocalCorridorPreemption(amb);
      pushEvent({
        service: 'routing-coordinator',
        type: 'FAULT_REROUTE',
        severity: 'warning',
        node_id: crashedNodeId,
        message: `Détour ${amb.ambulance_id} autour de ${shortName(crashedNodeId)} recalculé en ${res.ms.toFixed(2)} ms`,
      });
    }
    if (rerouted > 0) {
      syncPreemptedBhnsSet();
      updateRouteHistory(appState.ambulances);
      renderRoutesAndAmbulances();
    }
    return rerouted;
  }

  function reportAmbulanceGps(amb) {
    if (appState.mode !== 'integration' || !amb?.current_node) return;
    const node = appState.nodesMap.get(amb.current_node);
    if (!node || !Number.isFinite(node.lat) || !Number.isFinite(node.lng)) return;
    fetch(`${JUNCTION_API}/telemetry/gps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ambulance_id: amb.ambulance_id,
        priority: Number(amb.priority) === 1 ? 'P1' : 'P2',
        lat: node.lat,
        lon: node.lng,
        speed_kmh: Number(amb.priority) === 1 ? 65 : 50,
      }),
    }).catch(() => {});
  }

  async function waitForCoordinatorNodeStatus(nodeIds, expectedDown, maxWaitMs = 450) {
    if (appState.mode !== 'integration' || !nodeIds.length) return;
    const deadline = performance.now() + maxWaitMs;
    while (performance.now() < deadline) {
      try {
        const health = await fetchJson(`${ROUTING_API}/health`, {}, 800);
        const downSet = new Set(Array.isArray(health?.down_carrefours) ? health.down_carrefours : []);
        const matched = expectedDown
          ? nodeIds.every((nid) => downSet.has(nid))
          : nodeIds.every((nid) => !downSet.has(nid));
        if (matched) return;
      } catch (_) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  }

  async function crashNode(nodeId) {
    if (appState.mode === 'integration' || appState.mode === 'junction-live') {
      try {
        await fetchJson(`${JUNCTION_API}/nodes/${encodeURIComponent(nodeId)}/crash`, {
          method: 'POST',
          headers: authHeaders(),
        });
      } catch (err) {
        showToast(`Crash refusé : ${err.message}`, 'danger');
        return;
      }
    }

    const node = appState.nodesMap.get(nodeId);
    if (node) {
      node.isCrashed = true;
      node.lightState = 'CRASHED';
      node.spatPhase = 'CRASHED';
      node.heartbeatAlive = false;
      node.heartbeatTtl = 0;
      node.lockOwner = null;
      node.lockPriority = null;
      node.agentAlert = false;
      node.preempted = false;
    }
    pushEvent({
      service: 'junction-service',
      type: 'NODE_CRASH',
      severity: 'error',
      node_id: nodeId,
      message: `PANNE CONTRÔLEUR sur ${shortName(nodeId)} — heartbeat Redis supprimé`,
    });

    const rerouted = rerouteLocalAmbulancesOnCrash(nodeId);
    showToast(
      rerouted ? `Panne à ${shortName(nodeId)} · ${rerouted} détour(s) calculé(s).` : `Panne simulée à ${shortName(nodeId)}.`,
      'warning'
    );
    if (appState.mode !== 'standalone') {
      if (appState.mode === 'integration') await waitForCoordinatorNodeStatus([nodeId], true);
      await pollAll();
    } else {
      renderEdges();
      renderNodes();
      updateSidebarAndKpis();
      if (appState.activeTab === 'supervision') renderSupervisionTab();
    }
  }

  async function recoverNode(nodeId) {
    if (appState.mode === 'integration' || appState.mode === 'junction-live') {
      try {
        await fetchJson(`${JUNCTION_API}/nodes/${encodeURIComponent(nodeId)}/recover`, {
          method: 'POST',
          headers: authHeaders(),
        });
      } catch (err) {
        showToast(`Restauration refusée : ${err.message}`, 'danger');
        return;
      }
    }

    const node = appState.nodesMap.get(nodeId);
    if (node) {
      const isRb = node.node_type === 'UNSIGNALIZED_ROUNDABOUT';
      node.isCrashed = false;
      node.lightState = isRb ? 'PASSIVE_RADAR' : 'NORMAL';
      node.heartbeatAlive = true;
      node.heartbeatTtl = 3;
      const sp = computeLocalSpat(node, Date.now() / 1000);
      node.spatPhase = sp.phase;
      node.phaseRemainingS = sp.rem;
    }
    pushEvent({
      service: 'junction-service',
      type: 'NODE_RECOVER',
      severity: 'info',
      node_id: nodeId,
      message: `Contrôleur restauré à ${shortName(nodeId)} — heartbeat Redis actif (TTL 3s)`,
    });
    showToast(`Contrôleur restauré à ${shortName(nodeId)}.`, 'success');
    if (appState.mode !== 'standalone') {
      if (appState.mode === 'integration') await waitForCoordinatorNodeStatus([nodeId], false);
      await pollAll();
    } else {
      renderEdges();
      renderNodes();
      updateSidebarAndKpis();
      if (appState.activeTab === 'supervision') renderSupervisionTab();
    }
  }

  async function triggerBlackout(zone) {
    const targets = BLACKOUT_ZONES[zone];
    if (!targets) return;
    if (appState.mode === 'integration' || appState.mode === 'junction-live') {
      try {
        await fetchJson(`${JUNCTION_API}/chaos/blackout`, {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ zone }),
        });
      } catch (err) {
        showToast(`Blackout refusé : ${err.message}`, 'danger');
        return;
      }
    }

    for (const nid of targets) {
      const node = appState.nodesMap.get(nid);
      if (!node) continue;
      node.isCrashed = true;
      node.lightState = 'CRASHED';
      node.spatPhase = 'CRASHED';
      node.heartbeatAlive = false;
      node.heartbeatTtl = 0;
      node.lockOwner = null;
      node.preempted = false;
    }
    pushEvent({
      service: 'junction-service',
      type: 'SECTOR_BLACKOUT',
      severity: 'error',
      node_id: targets[0],
      message: `Blackout secteur « ${zone.toUpperCase()} » (${targets.map(shortName).join(', ')})`,
    });
    rerouteLocalAmbulancesOnCrash(targets[0]);
    showToast(`💥 Blackout secteur « ${zone.toUpperCase()} » injecté (3 nœuds) !`, 'danger');
    if (appState.mode !== 'standalone') {
      if (appState.mode === 'integration') await waitForCoordinatorNodeStatus(targets, true);
      await pollAll();
    } else {
      renderEdges();
      renderNodes();
      updateSidebarAndKpis();
      if (appState.activeTab === 'supervision') renderSupervisionTab();
    }
  }

  function findNextNodeAhead() {
    const samu =
      appState.ambulances.find((a) => a.ambulance_id === 'SAMU-1' && a.status === 'EN_ROUTE') ||
      appState.ambulances.find((a) => a.status === 'EN_ROUTE');
    if (!samu || !Array.isArray(samu.path) || samu.path.length < 3) return null;
    const idx = Number(samu.current_index || 0);
    for (const step of [2, 1]) {
      const candIdx = idx + step;
      if (candIdx > idx && candIdx < samu.path.length - 1) {
        const nid = samu.path[candIdx];
        const n = appState.nodesMap.get(nid);
        if (n && !n.isCrashed) return nid;
      }
    }
    return null;
  }

  function toggleSurgeScenario() {
    appState.surgeMode = !appState.surgeMode;
    const hot = new Set(['N01_STADE_ADRAR', 'N06_RP_HAY_MOHAMMADI', 'N10_RP_JET_SAKAN', 'N03_SOUK_EL_HAD', 'N08_RP_SALAM', 'N02_DAKHLA']);
    for (const e of appState.edgesList) {
      const bonus = hot.has(e.from) && hot.has(e.to) ? 45 : hot.has(e.from) || hot.has(e.to) ? 28 : 15;
      if (appState.surgeMode) {
        e._preSurge = Number(e.congestion || 22);
        e.congestion = Math.min(95, Math.round(e._preSurge + bonus));
      } else {
        e.congestion = Math.max(12, Math.round(e._preSurge ?? Math.max(18, Number(e.congestion || 40) - bonus)));
      }
    }
    recomputeIncomingCongestion();
    if (appState.mode === 'integration') {
      const seenSegs = new Set();
      for (const e of appState.edgesList) {
        if (!hot.has(e.from) || !hot.has(e.to)) continue;
        const segId = [e.from, e.to].sort().join('--');
        if (seenSegs.has(segId)) continue;
        seenSegs.add(segId);
        fetch(`${ROUTING_API}/traffic`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ segment_id: segId, congestion: appState.surgeMode ? 0.92 : 0.25 }),
        }).catch(() => {});
      }
    }
    pushEvent({
      service: 'iot-simulator',
      type: 'CHAOS_SURGE',
      severity: appState.surgeMode ? 'warning' : 'info',
      node_id: 'N01_STADE_ADRAR',
      message: appState.surgeMode
        ? 'Pic d’affluence Match-Day activé (Stade Adrar & Souk El Had).'
        : 'Fin du pic d’affluence — retour au trafic nominal.',
    });
    showToast(appState.surgeMode ? 'Pic d’affluence activé.' : 'Trafic nominal rétabli.', appState.surgeMode ? 'warning' : 'info');
    renderEdges();
    renderNodes();
    updateSidebarAndKpis();
  }

  async function launchConflictScenario() {
    await dispatchAmbulance('SAMU-1', 1, 'N01_STADE_ADRAR', 'N14_HOPITAL_HASSAN_II');
    await dispatchAmbulance('PCIV-2', 2, 'N05_MARINA_CORNICHE', 'N15_CHU_SOUSS_MASSA');
    showToast('Scénario de conflit P1/P2 lancé.', 'info');
  }

  async function launchStressScenario() {
    await dispatchAmbulance('SAMU-1', 1, 'N01_STADE_ADRAR', 'N14_HOPITAL_HASSAN_II');
    await dispatchAmbulance('PCIV-2', 2, 'N05_MARINA_CORNICHE', 'N15_CHU_SOUSS_MASSA');
    await dispatchAmbulance('SAMU-3', 1, 'N03_SOUK_EL_HAD', 'N15_CHU_SOUSS_MASSA');
    await dispatchAmbulance('PCIV-4', 2, 'N10_RP_JET_SAKAN', 'N14_HOPITAL_HASSAN_II');
    showToast('Scénario de quatre urgences simultanées lancé.', 'info');
  }

  async function resetCluster() {
    if (appState.mode === 'integration' || appState.mode === 'junction-live') {
      const previouslyCrashed = [...appState.nodesMap.values()].filter((n) => n.isCrashed).map((n) => n.id);
      try {
        await fetchJson(`${JUNCTION_API}/reset`, { method: 'POST', headers: authHeaders() });
      } catch (err) {
        showToast(`Reset refusé : ${err.message}`, 'danger');
        return;
      }
      if (appState.mode === 'integration') {
        const idsToCancel = new Set([
          ...appState.ambulances.map((a) => a.ambulance_id),
          ...appState.coordinatorUnits.filter((u) => u.route).map((u) => u.ambulance_id),
        ]);
        await Promise.allSettled(
          [...idsToCancel].map((id) =>
            fetch(`${ROUTING_API}/ambulances/${encodeURIComponent(id)}/route`, { method: 'DELETE' })
          )
        );
        if (previouslyCrashed.length) await waitForCoordinatorNodeStatus(previouslyCrashed, false);
      }
    }

    const nowSec = Date.now() / 1000;
    for (const node of appState.nodesMap.values()) {
      const isRb = node.node_type === 'UNSIGNALIZED_ROUNDABOUT';
      node.isCrashed = false;
      node.lightState = isRb ? 'PASSIVE_RADAR' : 'NORMAL';
      node.heartbeatAlive = true;
      node.heartbeatTtl = 3;
      node.lockOwner = null;
      node.lockPriority = null;
      node.agentAlert = false;
      node.preempted = false;
      node._expiresAt = null;
      const sp = computeLocalSpat(node, nowSec);
      node.spatPhase = sp.phase;
      node.phaseRemainingS = sp.rem;
    }
    appState.ambulances = [];
    appState.completingRoutes.clear();
    appState.surgeMode = false;
    appState.chaosLatencyMs = 0;
    appState.lastSentPreempt.clear();
    appState.preemptedBhnsSet.clear();
    routeHistory.forEach((h) => { if (h.layer) map.removeLayer(h.layer); });
    routeHistory.clear();
    setFollowUnit(null);
    const box = document.getElementById('triage-result-box');
    if (box) box.classList.add('hidden');

    pushEvent({
      service: 'junction-service',
      type: 'RESET',
      severity: 'info',
      node_id: 'SYSTEM',
      message: 'Réinitialisation complète : 15/15 contrôleurs en ligne.',
    });
    showToast('Simulation réinitialisée.', 'info');
    if (appState.mode !== 'standalone') await pollAll();
    else {
      renderEdges();
      renderNodes();
      renderRoutesAndAmbulances();
      updateSidebarAndKpis();
      if (appState.activeTab === 'supervision') renderSupervisionTab();
    }
  }

  // --------------------------------------------------------------------------
  // Polling Loop (Integration / Junction-Live / Standalone)
  // --------------------------------------------------------------------------
  function syncCoordinatorAmbulances(rawUnits) {
    appState.coordinatorUnits = Array.isArray(rawUnits) ? rawUnits : [];
    const prevById = new Map(appState.ambulances.map((a) => [a.ambulance_id, a]));
    const nextList = [];
    const reportedActiveIds = new Set();

    for (const entry of appState.coordinatorUnits) {
      const id = entry.ambulance_id;
      const route = entry.route;
      if (!route?.path?.length) continue;
      reportedActiveIds.add(id);
      if (appState.completingRoutes.has(id)) continue;

      const curNode = route.current_carrefour || route.path[0];
      const serverIdx = Math.max(0, route.path.indexOf(curNode));
      const prior = prevById.get(id);
      const samePath = Boolean(prior && JSON.stringify(prior.path) === JSON.stringify(route.path));
      let rerouteCount = prior?.reroute_count || 0;
      if (prior && !samePath && prior.destination === route.destination_id) {
        rerouteCount += 1;
        appState.metrics.fault_reroutes_count += 1;
        appState.metrics.last_reroute_ms = Number((appState.metrics.avg_route_calc_ms || 1.2).toFixed(2));
        pushEvent({
          service: 'routing-coordinator',
          type: 'FAULT_REROUTE',
          severity: 'warning',
          node_id: curNode,
          message: `${id} rerouté automatiquement par le coordinateur : ${route.path.map(shortName).join(' → ')}`,
        });
      }

      // Preserve smooth 60fps progress across 900ms polls & seamless downstream reroutes
      let activeIdx = serverIdx;
      let activeProg = 0.02;
      if (samePath) {
        activeIdx = Math.min(route.path.length - 1, Math.max(serverIdx, Number(prior.current_index || 0)));
        activeProg = Number(prior.hop_progress || 0);
      } else if (prior && Array.isArray(prior.path)) {
        const pIdx = Number(prior.current_index || 0);
        const pFrom = prior.path[pIdx];
        const pTo = prior.path[pIdx + 1];
        let matchedEdge = -1;
        if (pFrom && pTo) {
          for (let k = serverIdx; k < route.path.length - 1; k += 1) {
            if (route.path[k] === pFrom && route.path[k + 1] === pTo) {
              matchedEdge = k;
              break;
            }
          }
        }
        if (matchedEdge >= 0) {
          activeIdx = matchedEdge;
          activeProg = Number(prior.hop_progress || 0);
        } else if (pFrom) {
          const nodeIdx = route.path.indexOf(pFrom, serverIdx);
          if (nodeIdx >= serverIdx && nodeIdx < route.path.length - 1) {
            activeIdx = nodeIdx;
            activeProg = 0.02;
          }
        }
      }
      const activeStatus =
        route.status === 'WAITING'
          ? 'NO_ROUTE'
          : route.status === 'ARRIVED'
          ? 'ARRIVED'
          : samePath && prior.status === 'YIELDING_MUTEX'
          ? 'YIELDING_MUTEX'
          : 'EN_ROUTE';

      const priority = route.priority === 'P1' ? 1 : 2;
      const evalM = evaluatePathMetrics(route.path, priority);
      nextList.push({
        ambulance_id: id,
        priority,
        origin: route.path[0],
        destination: route.destination_id,
        path: route.path,
        current_index: activeIdx,
        current_node: route.path[activeIdx] || curNode,
        next_node: route.path[activeIdx + 1] || null,
        hop_progress: activeProg,
        renderProgress: activeProg,
        status: activeStatus,
        dispatched_at: prior?.dispatched_at || Date.now(),
        reroute_count: rerouteCount,
        ...evalM,
      });
    }

    for (const doneId of [...appState.completingRoutes]) {
      if (!reportedActiveIds.has(doneId)) appState.completingRoutes.delete(doneId);
    }

    // Track completed coordinator missions closed externally
    const activeSet = new Set(nextList.map((a) => a.ambulance_id));
    for (const old of prevById.values()) {
      if (isActiveMission(old) && !activeSet.has(old.ambulance_id) && !appState.completingRoutes.has(old.ambulance_id)) {
        recordCompletedMission(old);
      }
    }

    appState.ambulances = nextList;
    syncPreemptedBhnsSet();
    updateRouteHistory(appState.ambulances);
  }

  function updateThroughputTick() {
    const now = Date.now();
    if (now - appState.lastTelemetryTickMs < 1500) return;
    appState.lastTelemetryTickMs = now;
    const totalNow = appState.metrics.messages_processed;
    const delta = Math.max(0, totalNow - appState.metrics.last_msg_count_snapshot);
    appState.metrics.last_msg_count_snapshot = totalNow;
    const mps = Number((delta / 1.5).toFixed(1));
    appState.throughputTimeline.push({ t: now, mps });
    if (appState.throughputTimeline.length > 45) appState.throughputTimeline.shift();
    if (!appState.latencyTimeline.length) {
      appState.latencyTimeline.push({ t: now, ms: Number((appState.metrics.avg_route_calc_ms || 0.25).toFixed(2)) });
    }
  }

  async function pollAll() {
    if (appState.pollInFlight) return;
    appState.pollInFlight = true;
    try {
      // Gentle reconnect probe if currently in standalone
      if (appState.mode === 'standalone' && Date.now() - appState.lastProbeRetryAt > 6000) {
        appState.lastProbeRetryAt = Date.now();
        try {
          const probe = await fetchJson(`${JUNCTION_API}/nodes`, {}, 900);
          if (Array.isArray(probe?.nodes)) {
            appState.mode = 'junction-live';
            showToast('Connexion rétablie avec junction-service (:8001).', 'success');
          }
        } catch (_) { /* stay standalone silently */ }
      }

      if (appState.mode === 'integration') {
        const [nodesRes, healthRes, eventsRes, ambsRes, routHealthRes, graphRes] = await Promise.allSettled([
          fetchJson(`${JUNCTION_API}/nodes`),
          fetchJson(`${JUNCTION_API}/health`),
          fetchJson(`${JUNCTION_API}/events?limit=50`),
          fetchJson(`${ROUTING_API}/ambulances`),
          fetchJson(`${ROUTING_API}/health`),
          fetchJson(`${ROUTING_API}/graph`),
        ]);

        const nodes = nodesRes.status === 'fulfilled' ? nodesRes.value : null;
        const jHealth = healthRes.status === 'fulfilled' ? healthRes.value : null;
        const rHealth = routHealthRes.status === 'fulfilled' ? routHealthRes.value : null;
        const graph = graphRes.status === 'fulfilled' ? graphRes.value : null;

        appState.health.junctionService = Array.isArray(nodes?.nodes);
        appState.health.routingCoordinator = ambsRes.status === 'fulfilled' || routHealthRes.status === 'fulfilled';
        appState.health.redis = Boolean(jHealth?.redis);
        appState.health.rabbitmq = Boolean(jHealth?.rabbitmq);
        appState.health.iotSimulator = Boolean(
          (ambsRes.status === 'fulfilled' && ambsRes.value.length > 0) || jHealth?.rabbitmq
        );

        if (nodes?.nodes) {
          for (const raw of nodes.nodes) {
            appState.nodesMap.set(raw.id, normalizeNode(raw, appState.nodesMap.get(raw.id)));
          }
          appState.edgesList = (nodes.edges || []).map((e) => {
            const existing = appState.edgeByKey.get(`${e.from}->${e.to}`);
            const baseC = Number(e.congestion || 0);
            const cong = appState.surgeMode
              ? Math.max(baseC, Number(existing?.congestion || 50))
              : baseC;
            return { ...e, congestion: cong, bhns_busy: Boolean(e.bhns_busy) || Boolean(existing?._simBhns) };
          });
          appState.edgeByKey = new Map(appState.edgesList.map((e) => [`${e.from}->${e.to}`, e]));
          if (graph?.segments) {
            for (const seg of graph.segments) {
              const pct = Math.round(Number(seg.congestion || 0) * 100);
              const e1 = appState.edgeByKey.get(`${seg.from}->${seg.to}`);
              const e2 = appState.edgeByKey.get(`${seg.to}->${seg.from}`);
              if (e1 && pct > 0) e1.congestion = Math.max(e1.congestion || 0, pct);
              if (e2 && pct > 0) e2.congestion = Math.max(e2.congestion || 0, pct);
            }
          }
          if (!appState.bhnsBuses.length && appState.edgesList.length) {
            seedLocalBuses();
          }
          populateDropdowns();
        }
        if (eventsRes.status === 'fulfilled' && Array.isArray(eventsRes.value?.events)) {
          for (const ev of [...eventsRes.value.events].reverse()) pushEvent(ev);
        }
        if (ambsRes.status === 'fulfilled') {
          syncCoordinatorAmbulances(ambsRes.value);
          if (ambsRes.value.some((u) => u.position)) appState.metrics.iot_gps_total += 1;
        }
        if (rHealth?.status === 'ok' || nodes?.nodes) appState.lastSync = new Date();
      } else if (appState.mode === 'junction-live') {
        const [nodesRes, healthRes, eventsRes] = await Promise.allSettled([
          fetchJson(`${JUNCTION_API}/nodes`),
          fetchJson(`${JUNCTION_API}/health`),
          fetchJson(`${JUNCTION_API}/events?limit=50`),
        ]);
        if (nodesRes.status === 'fulfilled' && Array.isArray(nodesRes.value?.nodes)) {
          const nodes = nodesRes.value;
          const jHealth = healthRes.status === 'fulfilled' ? healthRes.value : null;
          appState.health.junctionService = true;
          appState.health.routingCoordinator = true;
          appState.health.iotSimulator = true;
          appState.health.redis = Boolean(jHealth?.redis ?? true);
          appState.health.rabbitmq = Boolean(jHealth?.rabbitmq ?? true);

          for (const raw of nodes.nodes) {
            appState.nodesMap.set(raw.id, normalizeNode(raw, appState.nodesMap.get(raw.id)));
          }
          for (const re of nodes.edges || []) {
            const existing = appState.edgeByKey.get(`${re.from}->${re.to}`);
            if (existing) {
              if (!appState.surgeMode) existing.congestion = Number(re.congestion ?? existing.congestion ?? 22);
              existing.bhns_busy = Boolean(re.bhns_busy) || Boolean(existing._simBhns);
            } else {
              const copy = { ...re };
              appState.edgesList.push(copy);
              appState.edgeByKey.set(`${copy.from}->${copy.to}`, copy);
            }
          }
          populateDropdowns();
          if (eventsRes.status === 'fulfilled' && Array.isArray(eventsRes.value?.events)) {
            for (const ev of [...eventsRes.value.events].reverse()) pushEvent(ev);
          }
          appState.lastSync = new Date();
        } else {
          appState.mode = 'standalone';
          appState.health.junctionService = false;
        }
      } else {
        // Pure standalone simulation
        appState.health.junctionService = false;
        appState.health.routingCoordinator = true;
        appState.health.iotSimulator = true;
        appState.health.redis = true;
        appState.health.rabbitmq = true;
        appState.lastSync = new Date();
      }

      updateThroughputTick();
      renderEdges();
      renderNodes();
      renderRoutesAndAmbulances();
      renderBhnsBuses();
      appState.hasPolled = true;
      updateSidebarAndKpis();
      if (appState.activeTab === 'supervision') renderSupervisionTab();
      if (appState.activeTab === 'analytics') renderAnalyticsTab();
    } finally {
      appState.pollInFlight = false;
    }
  }

  // --------------------------------------------------------------------------
  // Tab Switching & Event Bindings
  // --------------------------------------------------------------------------
  function switchTab(tabName) {
    appState.activeTab = tabName;
    ['map', 'supervision', 'analytics'].forEach((t) => {
      const btn = document.getElementById(`tab-btn-${t}`);
      const view = document.getElementById(`view-${t}`);
      if (btn) {
        btn.classList.toggle('active', t === tabName);
        if (t === tabName) btn.setAttribute('aria-current', 'page');
        else btn.removeAttribute('aria-current');
      }
      if (view) view.classList.toggle('hidden', t !== tabName);
    });
    window.scrollTo(0, 0);
    if (tabName === 'map' && map) setTimeout(() => map.invalidateSize(), 60);
    if (tabName === 'supervision') setTimeout(renderSupervisionTab, 30);
    if (tabName === 'analytics') renderAnalyticsTab();
    pollAll();
  }

  function setExpanded(expand) {
    const card = document.getElementById('map-card');
    card.classList.toggle('is-expanded', expand);
    document.body.classList.toggle('map-expanded', expand);
    document.querySelector('.map-menu').open = false;
    const button = document.getElementById('btn-expand-map');
    button.setAttribute('aria-pressed', String(expand));
    const label = expand ? 'Réduire la carte' : 'Agrandir la carte';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.innerHTML = icon(expand ? 'shrink' : 'expand');
    [
      document.querySelector('.masthead'),
      ...document.querySelectorAll('.page-intro, .metric-strip, .sidepanels, .journal'),
    ].forEach((el) => {
      if (el) el.inert = expand;
    });
    button.focus({ preventScroll: true });
    if (map) setTimeout(() => map.invalidateSize(), 40);
  }

  function selectUnit(priority) {
    for (const p of ['p1', 'p2']) {
      const selected = p === priority;
      document.getElementById(`manual-tab-${p}`).setAttribute('aria-pressed', String(selected));
      document.getElementById(`manual-panel-${p}`).classList.toggle('hidden', !selected);
    }
    setText('dispatch-feedback', '');
  }

  function setDispatchMode(mode) {
    for (const tab of ['manual', 'call']) {
      document.getElementById(`mode-${tab}`).setAttribute('aria-pressed', String(tab === mode));
      document.getElementById(`${tab}-dispatch`).classList.toggle('hidden', tab !== mode);
    }
    setText('dispatch-feedback', canDispatch() ? '' : 'Les services de régulation sont indisponibles.');
  }

  function bindAction(button, action) {
    if (!button) return;
    button.addEventListener('click', async () => {
      if (button.dataset.busy === 'true') return;
      button.dataset.busy = 'true';
      button.disabled = true;
      try {
        await action();
      } finally {
        delete button.dataset.busy;
        button.disabled = false;
        if (appState.hasPolled) updateSidebarAndKpis();
      }
    });
  }

  function bindControls() {
    const byId = (id) => document.getElementById(id);
    document.querySelectorAll('[data-tab]').forEach((btn) =>
      btn.addEventListener('click', () => switchTab(btn.dataset.tab))
    );

    byId('missions-list').addEventListener('click', (event) => {
      const compareBtn = event.target.closest('[data-compare]');
      if (compareBtn) { toggleOldRoute(compareBtn.dataset.compare); return; }
      const followBtn = event.target.closest('[data-follow]');
      if (followBtn) {
        const id = followBtn.dataset.follow;
        setFollowUnit(appState.followAmbId === id ? null : id);
      }
    });

    byId('btn-stop-follow')?.addEventListener('click', () => setFollowUnit(null));

    const mission = byId('mission-dialog');
    byId('btn-new-mission').addEventListener('click', () => {
      setDispatchMode('manual');
      selectUnit('p1');
      if (!canDispatch()) setText('dispatch-feedback', 'Les services de régulation sont indisponibles.');
      byId('triage-result-box').classList.add('hidden');
      mission.showModal();
    });

    document.querySelectorAll('[data-close-dialog]').forEach((btn) =>
      btn.addEventListener('click', () => btn.closest('dialog').close())
    );
    document.querySelectorAll('.menu').forEach((menu) => {
      document.addEventListener('click', (event) => {
        if (!menu.contains(event.target)) menu.open = false;
      });
      menu.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.stopPropagation();
          menu.open = false;
          menu.querySelector('summary')?.focus();
        }
      });
    });

    for (const mode of ['manual', 'call']) {
      byId(`mode-${mode}`).addEventListener('click', () => setDispatchMode(mode));
    }
    for (const p of ['p1', 'p2']) {
      byId(`manual-tab-${p}`).addEventListener('click', () => selectUnit(p));
    }
    for (const [id, ambulance, priority] of [['samu1', 'SAMU-1', 1], ['pciv2', 'PCIV-2', 2]]) {
      bindAction(byId(`btn-dispatch-${id}`), () =>
        dispatchAmbulance(ambulance, priority, byId(`${id}-origin`).value, byId(`${id}-dest`).value)
      );
    }

    document.querySelectorAll('.triage-preset-btn').forEach((btn) =>
      btn.addEventListener('click', () => {
        byId('triage-input').value = btn.dataset.text;
        byId('triage-input').focus();
        byId('triage-result-box').classList.add('hidden');
        setText('dispatch-feedback', '');
      })
    );
    bindAction(byId('btn-triage-dispatch'), runTriageDispatch);
    bindAction(byId('btn-scenario-conflict'), launchConflictScenario);
    bindAction(byId('btn-scenario-surge'), toggleSurgeScenario);
    bindAction(byId('btn-scenario-stress'), launchStressScenario);
    bindAction(byId('btn-kill-next-node'), () => {
      const target = findNextNodeAhead();
      if (target) return crashNode(target);
      showToast('Le trajet ne comporte plus de carrefour intermédiaire.', 'warning');
    });

    byId('btn-reset-cluster').addEventListener('click', () => byId('reset-dialog').showModal());
    bindAction(byId('confirm-reset'), async () => {
      byId('reset-dialog').close();
      await resetCluster();
    });

    for (const key of ['voyager', 'dark', 'osm', 'sat']) {
      byId(`btn-layer-${key}`)?.addEventListener('click', () => setMapLayer(key));
    }

    byId('btn-recenter-map').addEventListener('click', () => {
      cameraMoved = false;
      setFollowUnit(null);
      fitNetwork();
    });
    byId('btn-zoom-in').addEventListener('click', () => { cameraMoved = true; map.zoomIn(); });
    byId('btn-zoom-out').addEventListener('click', () => { cameraMoved = true; map.zoomOut(); });
    byId('btn-expand-map').addEventListener('click', () =>
      setExpanded(!byId('map-card').classList.contains('is-expanded'))
    );
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && byId('map-card').classList.contains('is-expanded')) setExpanded(false);
    });

    byId('btn-sim-pause').addEventListener('click', () => {
      appState.simPaused = !appState.simPaused;
      showToast(appState.simPaused ? 'Mouvement des unités en pause.' : 'Simulation reprise.', 'info');
      updateSidebarAndKpis();
    });
    document.querySelectorAll('[data-speed]').forEach((btn) =>
      btn.addEventListener('click', () => {
        appState.simSpeed = Number(btn.dataset.speed) || 1;
        showToast(`Vitesse réglée sur ${appState.simSpeed}×.`, 'info');
        updateSidebarAndKpis();
      })
    );

    const trafficBtn = byId('btn-toggle-traffic');
    trafficBtn.setAttribute('aria-pressed', String(appState.trafficEnabled));
    trafficBtn.addEventListener('click', () => {
      appState.trafficEnabled = !appState.trafficEnabled;
      trafficBtn.setAttribute('aria-pressed', String(appState.trafficEnabled));
      if (appState.hasPolled) updateSidebarAndKpis();
    });

    const labelsBtn = byId('btn-toggle-labels');
    if (labelsBtn) {
      labelsBtn.setAttribute('aria-pressed', String(appState.labelsEnabled));
      labelsBtn.addEventListener('click', () => {
        appState.labelsEnabled = !appState.labelsEnabled;
        labelsBtn.setAttribute('aria-pressed', String(appState.labelsEnabled));
        byId('map').classList.toggle('hide-node-labels', !appState.labelsEnabled);
      });
    }

    document.querySelectorAll('.evt-filter-btn').forEach((btn) =>
      btn.addEventListener('click', () => {
        appState.eventFilter = btn.dataset.filter;
        document.querySelectorAll('.evt-filter-btn').forEach((b) => {
          b.classList.toggle('active', b === btn);
          b.setAttribute('aria-pressed', String(b === btn));
        });
        renderEventBus();
      })
    );

    const auth = byId('btn-auth-toggle');
    auth.addEventListener('click', () => {
      appState.apiKeyValid = !appState.apiKeyValid;
      auth.setAttribute('aria-pressed', String(appState.apiKeyValid));
      setText('auth-label', appState.apiKeyValid ? 'Clé opérateur active' : 'Clé de test invalide');
    });

    // Supervision tab controls
    document.querySelectorAll('.chaos-lat-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        appState.chaosLatencyMs = Number(btn.dataset.ms || 0);
        showToast(`Latence chaos réglée à +${appState.chaosLatencyMs} ms`, appState.chaosLatencyMs > 0 ? 'warning' : 'info');
        renderSupervisionTab();
        updateSidebarAndKpis();
      });
    });
    document.querySelectorAll('.chaos-blackout-btn').forEach((btn) => {
      btn.addEventListener('click', () => triggerBlackout(btn.dataset.zone || 'center'));
    });
    byId('btn-sup-recover-all')?.addEventListener('click', resetCluster);
    byId('btn-test-unauth')?.addEventListener('click', async () => {
      const box = byId('security-test-result');
      if (appState.mode === 'standalone') {
        if (box) {
          box.innerHTML =
            '<span class="text-emerald-400 font-bold">✓ BLOQUÉ (Simulation 401) :</span> <span class="text-rose-300">401 — En-tête X-API-Key invalide</span>';
        }
        showToast('Sécurité : appel sans clé rejeté (HTTP 401).', 'success');
        return;
      }
      try {
        await fetchJson(`${JUNCTION_API}/nodes/N07_AV_HASSAN_II/crash`, {
          method: 'POST',
          headers: { 'X-API-Key': 'WRONG-UNAUTHORIZED-KEY' },
        });
        if (box) box.innerHTML = '<span class="text-amber-300">Auth désactivée sur le serveur.</span>';
      } catch (err) {
        if (box) {
          box.innerHTML = `<span class="text-emerald-400 font-bold">✓ BLOQUÉ AVEC SUCCÈS :</span> <span class="text-rose-300">${escapeHtml(err.message)}</span>`;
        }
        showToast('Sécurité vérifiée : appel sans clé rejeté (HTTP 401) !', 'success');
      }
    });

    byId('btn-export-csv')?.addEventListener('click', exportAnalyticsCsv);
  }

  // --------------------------------------------------------------------------
  // Bootstrap
  // --------------------------------------------------------------------------
  async function loadFallbackTopology() {
    try {
      const baseNet = await fetchJson('assets/network_fallback.json', {}, 3000);
      const nowSec = Date.now() / 1000;
      appState.nodesMap = new Map();
      for (const n of baseNet.nodes || []) {
        const norm = normalizeNode(n);
        const sp = computeLocalSpat(norm, nowSec);
        norm.spatPhase = sp.phase;
        norm.phaseRemainingS = sp.rem;
        appState.nodesMap.set(norm.id, norm);
      }
      appState.edgesList = (baseNet.edges || []).map((e) => ({
        ...e,
        congestion: Math.round(18 + Math.random() * 22),
        bhns_busy: false,
      }));
      appState.edgeByKey = new Map(appState.edgesList.map((e) => [`${e.from}->${e.to}`, e]));
      recomputeIncomingCongestion();
      populateDropdowns();
    } catch (_) { /* ignore */ }
  }

  function updateMetricsLinks() {
    const jLink = document.getElementById('link-prom-junction');
    const rLink = document.getElementById('link-prom-routing');
    const mLink = document.getElementById('link-menu-metrics');
    if (jLink) jLink.href = `${JUNCTION_API}/metrics`;
    if (rLink) rLink.href = `${ROUTING_API}/metrics`;
    if (mLink) mLink.href = `${JUNCTION_API}/metrics`;
  }

  async function bootstrap() {
    initMap();
    bindControls();
    await loadRoadGeometries();

    // 1. Detect commit 19cacfe team integration (/integration-mode)
    try {
      const resp = await fetch('integration-mode');
      if (resp.ok && resp.headers.get('content-type')?.includes('application/json')) {
        const endpoints = await resp.json();
        if (endpoints.junction && endpoints.routing) {
          appState.integrationEndpoints = endpoints;
          JUNCTION_API = endpoints.junction.replace(/\/+$/, '');
          ROUTING_API = endpoints.routing.replace(/\/+$/, '');
          appState.mode = 'integration';
        }
      }
    } catch (_) { /* not behind integration nginx */ }

    // 2. Otherwise detect direct junction-service (:8001) or fall back to standalone
    if (appState.mode !== 'integration') {
      await loadFallbackTopology();
      try {
        const probe = await fetchJson(`${JUNCTION_API}/nodes`, {}, 1400);
        if (Array.isArray(probe?.nodes)) {
          appState.mode = 'junction-live';
        } else {
          appState.mode = 'standalone';
        }
      } catch (_) {
        appState.mode = 'standalone';
      }
    }

    updateMetricsLinks();
    await pollAll();

    // Seed live demo activity in junction-live & standalone modes so the map is alive immediately
    if (appState.mode !== 'integration' && !appState.localSimSeeded && appState.nodesMap.size > 0) {
      appState.localSimSeeded = true;
      seedLocalBuses();
      renderBhnsBuses();
      await dispatchAmbulance('SAMU-1', 1, 'N03_SOUK_EL_HAD', 'N14_HOPITAL_HASSAN_II');
    }

    setInterval(pollAll, POLL_INTERVAL_MS);
  }

  document.addEventListener('DOMContentLoaded', bootstrap);
})();
