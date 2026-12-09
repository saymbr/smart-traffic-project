/* ==========================================================================
   AGADIR ONDE VERTE — UNIFIED DARK TRAFFIC CONTROL ROOM (NOC) v3.0
   Étudiant 3 — Interface Leaflet + OpenStreetMap / Esri (zéro CARTO)
   Connectée à Junction Service (:8001) avec mode simulation autonome complet
   ========================================================================== */

(() => {
  'use strict';

  // --------------------------------------------------------------------------
  // Constantes & configuration
  // --------------------------------------------------------------------------
  const AGADIR_CENTER = [30.4225, -9.5735];
  const LOCAL_BOUNDS = [[30.365, -9.666], [30.478, -9.478]];
  const DEFAULT_API_KEY = 'AGADIR-SAMU-2026';
  const STORAGE_KEY = 'agadir_noc_config_v3';
  const COMMAND_EXPIRY_MS = 20000;
  const MAX_HISTORY_POINTS = 60;
  const MAX_EVENTS = 160;

  const BLACKOUT_ZONES = {
    center: ['N07_AV_HASSAN_II', 'N09_AV_DES_FAR', 'N12_RP_ABDERRAHIM_BOUABID'],
    east: ['N06_RP_HAY_MOHAMMADI', 'N10_RP_JET_SAKAN', 'N02_DAKHLA'],
    south: ['N03_SOUK_EL_HAD', 'N08_RP_SALAM', 'N13_RP_AL_HOUDA'],
  };

  // Directions d'étiquettes calibrées sans chevauchement (1440×900 vérifié)
  const SHORT_LABELS = {
    N01_STADE_ADRAR:           { text: 'Stade Adrar',     dir: 'left',   offset: [-14, 0] },
    N02_DAKHLA:                { text: 'Dakhla / UIZ',    dir: 'top',    offset: [0, -18] },
    N03_SOUK_EL_HAD:           { text: 'Souk El Had',     dir: 'bottom', offset: [0, 18] },
    N04_TALBORJT:              { text: 'Talborjt',        dir: 'left',   offset: [-14, 0] },
    N05_MARINA_CORNICHE:       { text: 'Corniche',        dir: 'top',    offset: [0, -18] },
    N06_RP_HAY_MOHAMMADI:      { text: 'RP Hay Moh.',     dir: 'top',    offset: [0, -16] },
    N07_AV_HASSAN_II:          { text: 'Av. Hassan II',   dir: 'top',    offset: [0, -18] },
    N08_RP_SALAM:              { text: 'RP Cité Salam',   dir: 'bottom', offset: [0, 16] },
    N09_AV_DES_FAR:            { text: 'Av. des FAR',     dir: 'top',    offset: [0, -18] },
    N10_RP_JET_SAKAN:          { text: 'RP Jet Sakan',    dir: 'right',  offset: [16, 0] },
    N11_AMALWAY_CENTRE:        { text: 'Amalway',         dir: 'right',  offset: [14, 0] },
    N12_RP_ABDERRAHIM_BOUABID: { text: 'RP Bouabid',      dir: 'left',   offset: [-16, 0] },
    N13_RP_AL_HOUDA:           { text: 'RP Al Houda',     dir: 'bottom', offset: [0, 16] },
    N14_HOPITAL_HASSAN_II:     { text: 'Hôp. Hassan II',  dir: 'top',    offset: [0, -22] },
    N15_CHU_SOUSS_MASSA:       { text: 'CHU Souss-Massa', dir: 'bottom', offset: [0, 18] },
  };

  const MISSION_PRESETS = {
    p1: [
      ['N01_STADE_ADRAR', 'N14_HOPITAL_HASSAN_II'],
      ['N05_MARINA_CORNICHE', 'N15_CHU_SOUSS_MASSA'],
      ['N13_RP_AL_HOUDA', 'N14_HOPITAL_HASSAN_II'],
      ['N03_SOUK_EL_HAD', 'N15_CHU_SOUSS_MASSA'],
    ],
    p2: [
      ['N04_TALBORJT', 'N15_CHU_SOUSS_MASSA'],
      ['N01_STADE_ADRAR', 'N03_SOUK_EL_HAD'],
      ['N02_DAKHLA', 'N14_HOPITAL_HASSAN_II'],
      ['N10_RP_JET_SAKAN', 'N05_MARINA_CORNICHE'],
    ],
  };

  // --------------------------------------------------------------------------
  // État global applicatif
  // --------------------------------------------------------------------------
  const state = {
    config: loadConfig(),
    connMode: 'connecting', // 'live' | 'sim' | 'connecting'
    backendModeLabel: 'auto',
    integrationEndpoints: null,
    routingPoll: 0,
    coordinatorUnits: [],
    activeTab: 'map',
    currentBasemap: 'dark',
    tileErrorCount: 0,
    offlineFallbackActive: false,

    // Topologie & géométries OSM
    roadGeoms: { nodes: {}, edges: {} },
    orientedCache: new Map(),
    nodes: [],
    nodesMap: new Map(),
    edges: [],
    edgeByKey: new Map(),

    // Simulation locale & contrôle
    simPaused: false,
    simSpeed: 1,
    surgeMode: false,
    selectedNodeId: null,
    followingAmbId: null,
    presetIdx: { p1: 0, p2: 0 },
    lastSentPreempt: new Map(),

    // Unités mobiles
    ambulances: [],
    buses: [],

    // Couches visibles
    layers: {
      traffic: true,
      congestion: true,
      bhns: true,
      labels: true,
    },

    // Événements RabbitMQ
    events: [],
    eventIds: new Set(),
    eventsPaused: false,
    queueCounts: {
      'corridor.commands': 0,
      'iot.gps': 0,
      'iot.traffic': 0,
      'system.events': 0,
    },
    evQueueFilter: 'all',
    evSevFilter: 'all',
    evSearch: '',

    // Filtres tableau carrefours
    nodeFilter: 'all',
    nodeSearch: '',

    // Métriques & historique latence
    apiLatencies: [],
    preemptLatencies: [],
    dijkstraLatencies: [],
    recoveryLatencies: [],
    telemetryHistory: [],
    commandsTotal: 0,
    reroutesTotal: 0,
    agentAlertsTotal: 0,
    crashTotal: 0,
    lastPromText: '',
    lastTickTs: 0,
    lastUiRenderTs: 0,
    lastGpsLogTs: 0,
    lastTrafficLogTs: 0,
    lastTelemetrySampleTs: 0,
    lastHbResetTs: Date.now(),
  };

  // Références Leaflet
  let map = null;
  let basemapLayers = {};
  let activeBasemapGroup = null;
  let offlineUnderlay = null;
  let trafficOverlay = null;
  const edgeLayers = new Map();       // axisKey -> { casing, inner, bhns }
  const routeLayers = new Map();      // ambId -> { glow, line }
  const nodeMarkers = new Map();      // nodeId -> L.Marker
  const ambMarkers = new Map();       // ambId -> L.Marker
  const busMarkers = new Map();       // busId -> L.Marker

  // --------------------------------------------------------------------------
  // Utilitaires
  // --------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function utcTimeStr(date = new Date()) {
    return date.toISOString().slice(11, 19);
  }

  function avg(arr) {
    if (!arr.length) return null;
    return arr.reduce((a, b) => a + b, 0) / arr.length;
  }

  function p95(arr) {
    if (!arr.length) return null;
    const sorted = [...arr].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    return sorted[idx];
  }

  function pushCapped(arr, val, cap = 80) {
    arr.push(val);
    if (arr.length > cap) arr.shift();
  }

  function loadConfig() {
    const params = new URLSearchParams(window.location.search);
    const defaults = {
      junctionUrl: params.get('junction') || 'http://localhost:8001',
      routingUrl: params.get('routing') || 'http://localhost:8000',
      apiKey: params.get('key') || DEFAULT_API_KEY,
      relayCommands: true,
    };
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      return {
        junctionUrl: (params.get('junction') || saved.junctionUrl || defaults.junctionUrl).replace(/\/+$/, ''),
        routingUrl: (params.get('routing') || saved.routingUrl || defaults.routingUrl).replace(/\/+$/, ''),
        apiKey: params.get('key') || saved.apiKey || defaults.apiKey,
        relayCommands: saved.relayCommands !== undefined ? Boolean(saved.relayCommands) : true,
      };
    } catch {
      return defaults;
    }
  }

  function saveConfig(cfg) {
    state.config = {
      junctionUrl: cfg.junctionUrl.trim().replace(/\/+$/, '') || 'http://localhost:8001',
      routingUrl: cfg.routingUrl.trim().replace(/\/+$/, '') || 'http://localhost:8000',
      apiKey: cfg.apiKey.trim() || DEFAULT_API_KEY,
      relayCommands: Boolean(cfg.relayCommands),
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state.config));
    } catch { /* ignore storage restrictions */ }
  }

  function toast(message, kind = 'info') {
    const stack = $('toast-stack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = message;
    stack.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity 220ms ease';
      setTimeout(() => el.remove(), 240);
    }, 3000);
  }

  function congestionColor(pct) {
    if (pct >= 72) return '#f43f5e';
    if (pct >= 46) return '#f59e0b';
    if (pct >= 28) return '#22c55e';
    return '#10b981';
  }

  function shortName(nodeId) {
    return SHORT_LABELS[nodeId]?.text || state.nodesMap.get(nodeId)?.name || nodeId;
  }

  // --------------------------------------------------------------------------
  // Géométries OSM & échantillonnage polyligne
  // --------------------------------------------------------------------------
  function getOrientedEdgeCoords(u, v) {
    const cacheKey = `${u}->${v}`;
    const hit = state.orientedCache.get(cacheKey);
    if (hit) return hit;

    const fwd = state.roadGeoms.edges?.[`${u}__${v}`];
    if (Array.isArray(fwd) && fwd.length >= 2) {
      state.orientedCache.set(cacheKey, fwd);
      return fwd;
    }
    const rev = state.roadGeoms.edges?.[`${v}__${u}`];
    if (Array.isArray(rev) && rev.length >= 2) {
      const flipped = [...rev].reverse();
      state.orientedCache.set(cacheKey, flipped);
      return flipped;
    }
    const nu = state.nodesMap.get(u);
    const nv = state.nodesMap.get(v);
    if (nu && nv) {
      return [[nu.lat, nu.lng], [nv.lat, nv.lng]];
    }
    return null;
  }

  function samplePolyline(coords, t) {
    if (!coords || coords.length === 0) return AGADIR_CENTER;
    if (coords.length === 1) return coords[0];
    const clamped = Math.max(0, Math.min(1, t));
    const cum = [0];
    let total = 0;
    for (let i = 1; i < coords.length; i++) {
      const dLat = (coords[i][0] - coords[i - 1][0]) * 111132;
      const dLng = (coords[i][1] - coords[i - 1][1]) * 95850;
      total += Math.hypot(dLat, dLng);
      cum.push(total);
    }
    if (total <= 0) return coords[0];
    const target = clamped * total;
    let lo = 0;
    let hi = cum.length - 2;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cum[mid] <= target) lo = mid;
      else hi = mid - 1;
    }
    const span = Math.max(1e-6, cum[lo + 1] - cum[lo]);
    const frac = (target - cum[lo]) / span;
    return [
      coords[lo][0] + (coords[lo + 1][0] - coords[lo][0]) * frac,
      coords[lo][1] + (coords[lo + 1][1] - coords[lo][1]) * frac,
    ];
  }

  // --------------------------------------------------------------------------
  // Algorithme de Dijkstra pondéré (évite les nœuds CRASHED : W = +∞)
  // --------------------------------------------------------------------------
  function computeDijkstra(startId, goalId, priority = 1) {
    const t0 = performance.now();
    if (startId === goalId) return { path: [startId], cost: 0, ms: 0.05 };

    const dist = new Map();
    const prev = new Map();
    const unvisited = new Set();

    for (const n of state.nodes) {
      dist.set(n.id, Infinity);
      unvisited.add(n.id);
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

      for (const e of state.edges) {
        if (e.from !== u || !unvisited.has(e.to)) continue;
        const target = state.nodesMap.get(e.to);
        if (!target) continue;
        // Nœud en panne -> poids infini (sauf si destination finale)
        if (target.status === 'CRASHED' && e.to !== goalId) continue;

        const congFactor = 1 + (e.congestion || 0) / 36;
        const bhnsFactor = e.bhns_busy && priority > 1 ? 1.55 : e.is_bhns_corridor && priority === 1 ? 0.85 : 1.0;
        const rbPenalty = target.node_type === 'UNSIGNALIZED_ROUNDABOUT' ? 1.12 : 1.0;
        const alt = best + e.base_time_s * congFactor * bhnsFactor * rbPenalty;
        if (alt < dist.get(e.to)) {
          dist.set(e.to, alt);
          prev.set(e.to, u);
        }
      }
    }

    const ms = Math.max(0.08, performance.now() - t0);
    pushCapped(state.dijkstraLatencies, ms, 60);

    if (!prev.has(goalId)) {
      return { path: null, cost: Infinity, ms };
    }
    const path = [];
    let cur = goalId;
    while (cur) {
      path.unshift(cur);
      if (cur === startId) break;
      cur = prev.get(cur);
    }
    return { path, cost: dist.get(goalId), ms };
  }

  // --------------------------------------------------------------------------
  // Machine à états locale (miroir fidèle de state_machine.py en mode autonome)
  // --------------------------------------------------------------------------
  function computeLocalSpat(node, nowSec) {
    if (node.status === 'CRASHED' || node.light_state === 'CRASHED') {
      return { phase: 'CRASHED', rem: 0, preempted: false };
    }
    if (node.node_type === 'UNSIGNALIZED_ROUNDABOUT') {
      return { phase: 'PASSIVE_RADAR', rem: 0, preempted: false };
    }
    if (node.light_state === 'GREEN_WAVE') {
      const rem = node._expiresAt ? Math.max(1, Math.ceil((node._expiresAt - nowSec * 1000) / 1000)) : (node.phase_remaining_s || 12);
      return { phase: 'PREEMPT_GREEN', rem, preempted: true };
    }
    if (node.light_state === 'FLUSHING') {
      const rem = node._expiresAt ? Math.max(1, Math.ceil((node._expiresAt - nowSec * 1000) / 1000)) : (node.phase_remaining_s || 10);
      return { phase: 'AMBER_FLUSHING', rem, preempted: true };
    }
    const cycle = Math.max(10, Number(node.spat_cycle_s || 24));
    const offset = Number(node._spatOffset || 0);
    const redDur = Math.round(cycle * 0.62);
    const pos = Math.floor(nowSec + offset) % cycle;
    if (pos < redDur) return { phase: 'RED', rem: Math.max(1, redDur - pos), preempted: false };
    return { phase: 'GREEN', rem: Math.max(1, cycle - pos), preempted: false };
  }

  function recordLocalTransition(node, fromState, toState, trigger, ambulanceId = null, priority = null) {
    if (fromState === toState && !['AGENT_ALERT', 'PREEMPT_TAKEOVER', 'RECOVER'].includes(trigger)) return;
    if (!Array.isArray(node.recent_transitions)) node.recent_transitions = [];
    node.recent_transitions.unshift({
      timestamp: utcTimeStr(),
      from_state: fromState,
      to_state: toState,
      trigger,
      ambulance_id: ambulanceId,
      priority,
    });
    if (node.recent_transitions.length > 12) node.recent_transitions.length = 12;
  }

  function applyLocalCommand(node, rawCmd, ambulanceId = 'SAMU-1', priority = 1) {
    const cmd = String(rawCmd).trim().toUpperCase();
    if (!['NORMAL', 'FLUSHING', 'GREEN_WAVE'].includes(cmd)) {
      return { accepted: false, reason: 'invalid_command' };
    }
    if (node.status === 'CRASHED') {
      return { accepted: false, reason: 'node_crashed' };
    }
    const prev = node.light_state;
    const nowMs = Date.now();
    state.commandsTotal += 1;

    // Rond-point non signalisé : reste STRICTEMENT PASSIVE_RADAR
    if (node.node_type === 'UNSIGNALIZED_ROUNDABOUT') {
      node.light_state = 'PASSIVE_RADAR';
      if (cmd === 'GREEN_WAVE' || cmd === 'FLUSHING') {
        if (node.agent_alert && node.lock_owner && node.lock_owner !== ambulanceId && node.lock_priority != null && node.lock_priority < priority) {
          return { accepted: false, reason: `protected_by_higher_priority:${node.lock_owner}` };
        }
        const isNew = !node.agent_alert || node.lock_owner !== ambulanceId;
        node.agent_alert = true;
        node.lock_owner = ambulanceId;
        node.lock_priority = priority;
        node._expiresAt = nowMs + COMMAND_EXPIRY_MS;
        if (isNew) {
          state.agentAlertsTotal += 1;
          recordLocalTransition(node, prev, 'PASSIVE_RADAR', 'AGENT_ALERT', ambulanceId, priority);
          addEvent({
            queue: 'corridor.commands',
            type: 'AGENT_ALERT',
            severity: 'warning',
            node_id: node.id,
            ambulance_id: ambulanceId,
            message: `Alerte Agent de Circulation au ${node.name} (rond-point passif, ${ambulanceId})`,
          });
        }
        return { accepted: true, changed: isNew, event_type: isNew ? 'AGENT_ALERT' : null, reason: 'roundabout_passive_radar' };
      }
      if (!ambulanceId || ambulanceId === 'SYSTEM' || ambulanceId === 'OPERATOR' || ambulanceId === node.lock_owner) {
        node.agent_alert = false;
        node.lock_owner = null;
        node.lock_priority = null;
        node._expiresAt = null;
        return { accepted: true, changed: true, reason: 'roundabout_cleared' };
      }
      return { accepted: false, reason: 'not_owner' };
    }

    // Feu tricolore intelligent
    if (cmd === 'GREEN_WAVE' || cmd === 'FLUSHING') {
      if (node.lock_owner && node.lock_owner !== ambulanceId && node.lock_priority != null && node.lock_priority < priority) {
        return { accepted: false, reason: `protected_by_higher_priority:${node.lock_owner}` };
      }
      if (cmd === 'FLUSHING' && node.light_state === 'GREEN_WAVE' && (node.lock_priority == null || node.lock_priority <= priority)) {
        return { accepted: false, reason: 'prevent_green_wave_downgrade' };
      }
      const prevOwner = node.lock_owner;
      const changed = prev !== cmd || prevOwner !== ambulanceId;
      node.light_state = cmd;
      node.lock_owner = ambulanceId;
      node.lock_priority = priority;
      node.agent_alert = false;
      node._expiresAt = nowMs + COMMAND_EXPIRY_MS;
      const sp = computeLocalSpat(node, nowMs / 1000);
      node.spat_phase = sp.phase;
      node.spatPhase = sp.phase;
      node.phase_remaining_s = sp.rem;
      node.preempted = sp.preempted;

      if (changed) {
        const trigger = prev === cmd && prevOwner !== ambulanceId ? 'PREEMPT_TAKEOVER' : cmd;
        recordLocalTransition(node, prev, cmd, trigger, ambulanceId, priority);
        const label = cmd === 'GREEN_WAVE' ? 'Onde Verte (Feu Vert forcé)' : 'Pré-vidage (Orange 2 sauts)';
        addEvent({
          queue: 'corridor.commands',
          type: trigger,
          severity: cmd === 'GREEN_WAVE' ? 'success' : 'info',
          node_id: node.id,
          ambulance_id: ambulanceId,
          message: `${label} sur ${node.name} pour ${ambulanceId} (P${priority})`,
        });
      }
      return { accepted: true, changed, event_type: changed ? cmd : null, reason: 'state_updated' };
    }

    // NORMAL
    if (node.lock_owner && ambulanceId && !['SYSTEM', 'OPERATOR', node.lock_owner].includes(ambulanceId) && node.lock_priority != null && node.lock_priority <= priority) {
      return { accepted: false, reason: 'lock_owned_by_other' };
    }
    const changed = prev !== 'NORMAL';
    node.light_state = 'NORMAL';
    node.lock_owner = null;
    node.lock_priority = null;
    node.agent_alert = false;
    node._expiresAt = null;
    const sp = computeLocalSpat(node, nowMs / 1000);
    node.spat_phase = sp.phase;
    node.spatPhase = sp.phase;
    node.phase_remaining_s = sp.rem;
    node.preempted = false;
    if (changed) {
      recordLocalTransition(node, prev, 'NORMAL', 'NORMAL', ambulanceId, priority);
    }
    return { accepted: true, changed, reason: 'normalized' };
  }

  // --------------------------------------------------------------------------
  // Événements RabbitMQ
  // --------------------------------------------------------------------------
  function addEvent(ev) {
    const ts = ev.ts || utcTimeStr();
    const queue = ev.queue || inferQueue(ev.type);
    const dedupKey = ev.epoch
      ? `${ev.epoch}|${ev.type}|${ev.node_id}|${ev.message}`
      : `${Date.now()}|${Math.random()}`;
    if (ev.epoch && state.eventIds.has(dedupKey)) return;
    if (ev.epoch) state.eventIds.add(dedupKey);
    if (state.eventIds.size > 500) state.eventIds.clear();

    const item = {
      ts,
      queue,
      type: ev.type || 'EVENT',
      severity: ev.severity || 'info',
      node_id: ev.node_id || 'SYSTEM',
      ambulance_id: ev.ambulance_id || null,
      message: ev.message || '',
    };

    if (state.queueCounts[queue] !== undefined) state.queueCounts[queue] += 1;
    else state.queueCounts['system.events'] += 1;

    if (state.eventsPaused) return;
    state.events.unshift(item);
    if (state.events.length > MAX_EVENTS) state.events.length = MAX_EVENTS;
  }

  function inferQueue(type) {
    if (['GREEN_WAVE', 'FLUSHING', 'AGENT_ALERT', 'PREEMPT_TAKEOVER', 'NORMAL'].includes(type)) return 'corridor.commands';
    if (['GPS_UPDATE', 'DISPATCH', 'ARRIVED'].includes(type)) return 'iot.gps';
    if (['TRAFFIC_SURGE', 'TRAFFIC_TICK', 'MATCH_DAY'].includes(type)) return 'iot.traffic';
    return 'system.events';
  }

  // --------------------------------------------------------------------------
  // API Client (Junction Service :8001 + optionnel Routing :8000)
  // --------------------------------------------------------------------------
  async function apiFetch(url, options = {}, timeoutMs = 2400) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const t0 = performance.now();
    try {
      const resp = await fetch(url, { ...options, signal: ctrl.signal });
      const rtt = performance.now() - t0;
      return { resp, rtt };
    } finally {
      clearTimeout(timer);
    }
  }

  function setConnectionStatus(mode, label) {
    state.connMode = mode;
    const pill = $('btn-conn-config');
    const lbl = $('conn-label');
    const st = $('cfg-status');
    if (pill) {
      pill.classList.remove('live', 'sim');
      if (mode === 'live') pill.classList.add('live');
      if (mode === 'sim') pill.classList.add('sim');
    }
    if (lbl) lbl.textContent = label;
    if (st) {
      st.textContent = mode === 'live'
        ? `Connecté à ${state.config.junctionUrl} (${state.backendModeLabel})`
        : state.integrationEndpoints
          ? 'Service de carrefours injoignable'
          : 'Mode simulation autonome actif (backend :8001 hors ligne)';
    }
  }

  async function pollJunctionNodes() {
    try {
      const { resp, rtt } = await apiFetch(`${state.config.junctionUrl}/nodes`, {}, 1800);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      pushCapped(state.apiLatencies, rtt, 80);

      state.backendModeLabel = data.backend_mode || 'live';
      if (state.connMode !== 'live') {
        setConnectionStatus('live', `LIVE · ${state.backendModeLabel.toUpperCase()}`);
        addEvent({
          queue: 'system.events',
          type: 'SERVICE_LINK',
          severity: 'success',
          node_id: 'SYSTEM',
          message: `Connexion établie avec junction-service (${state.config.junctionUrl}, mode=${state.backendModeLabel})`,
        });
      }

      mergeBackendSnapshot(data);
      if (state.integrationEndpoints) refreshUI();
      return true;
    } catch {
      if (state.integrationEndpoints) {
        setConnectionStatus('offline', 'HORS LIGNE');
        return false;
      }
      if (state.connMode !== 'sim') {
        setConnectionStatus('sim', 'SIMULATION');
      }
      return false;
    }
  }

  async function pollJunctionEvents() {
    if (state.connMode !== 'live') return;
    try {
      const { resp } = await apiFetch(`${state.config.junctionUrl}/events?limit=50`, {}, 1800);
      if (!resp.ok) return;
      const data = await resp.json();
      const list = Array.isArray(data.events) ? [...data.events].reverse() : [];
      for (const ev of list) addEvent(ev);
    } catch { /* silent */ }
  }

  async function pollPrometheusMetrics() {
    if (state.connMode === 'live') {
      try {
        const { resp } = await apiFetch(`${state.config.junctionUrl}/metrics`, {}, 1800);
        if (resp.ok) {
          state.lastPromText = await resp.text();
          if (state.activeTab === 'supervision') $('prom-output').textContent = state.lastPromText;
          return;
        }
      } catch { /* fallback to synthetic */ }
    }
    state.lastPromText = buildSyntheticPrometheus();
    if (state.activeTab === 'supervision') $('prom-output').textContent = state.lastPromText;
  }

  function mergeBackendSnapshot(snap) {
    if (state.integrationEndpoints && !state.nodes.length) {
      state.nodes = snap.nodes.map((node) => ({ ...node, spatPhase: node.spat_phase }));
      state.nodesMap = new Map(state.nodes.map((node) => [node.id, node]));
      state.edges = snap.edges;
      state.edgeByKey = new Map(state.edges.map((edge) => [`${edge.from}->${edge.to}`, edge]));
      buildRoadLayers();
      buildNodeMarkers();
      fitAgadirBounds();
    }
    const crashedChanged = [];
    for (const rn of snap.nodes || []) {
      const existing = state.nodesMap.get(rn.id);
      if (existing) {
        if (existing.status !== 'CRASHED' && rn.status === 'CRASHED') crashedChanged.push(rn.id);
        Object.assign(existing, rn, {
          spatPhase: rn.spat_phase,
          _spatOffset: existing._spatOffset ?? 0,
        });
      } else {
        const obj = { ...rn, spatPhase: rn.spat_phase, _spatOffset: 0 };
        state.nodes.push(obj);
        state.nodesMap.set(obj.id, obj);
      }
    }
    if (Array.isArray(snap.edges) && snap.edges.length) {
      for (const re of snap.edges) {
        const key = `${re.from}->${re.to}`;
        const existing = state.edgeByKey.get(key);
        const surgeBoost = state.surgeMode ? getSurgeBonus(re.from, re.to) : 0;
        if (existing) {
          const baseC = Number(re.congestion ?? 22);
          existing.congestion = state.surgeMode
            ? Math.min(95, Math.round((baseC + surgeBoost) * 10) / 10)
            : baseC;
          existing.bhns_busy = Boolean(re.bhns_busy) || Boolean(existing._simBhns);
        }
      }
    }
    state.agentAlertsTotal = Math.max(state.agentAlertsTotal, Number(snap.agent_alerts_count || 0));
    if (!state.integrationEndpoints && crashedChanged.length) checkRerouteAllAmbulances(crashedChanged[0]);
  }

  function getSurgeBonus(u, v) {
    const hot = new Set(['N01_STADE_ADRAR', 'N06_RP_HAY_MOHAMMADI', 'N10_RP_JET_SAKAN', 'N02_DAKHLA', 'N15_CHU_SOUSS_MASSA', 'N08_RP_SALAM']);
    if (hot.has(u) && hot.has(v)) return 48;
    if (hot.has(u) || hot.has(v)) return 30;
    return 18;
  }

  // Actions opérateur (REST si LIVE, miroir local instantané si SIM)
  async function executeNodeCommand(nodeId, command, ambulanceId = 'OPERATOR', priority = 1, silent = false) {
    const node = state.nodesMap.get(nodeId);
    if (!node) return null;
    const t0 = performance.now();

    if (state.connMode === 'live' && (!silent || state.config.relayCommands)) {
      try {
        const { resp, rtt } = await apiFetch(
          `${state.config.junctionUrl}/nodes/${encodeURIComponent(nodeId)}/command`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': state.config.apiKey },
            body: JSON.stringify({ command, ambulance_id: ambulanceId, priority }),
          },
          2200
        );
        if (resp.status === 401) {
          if (!silent) toast('Accès refusé (401) — vérifiez X-API-Key', 'error');
          return null;
        }
        const payload = await resp.json();
        pushCapped(state.preemptLatencies, rtt, 80);
        state.commandsTotal += 1;
        if (payload.node) {
          Object.assign(node, payload.node, { spatPhase: payload.node.spat_phase });
        }
        if (!silent) {
          const res = payload.result || {};
          if (!res.accepted) {
            toast(`Commande refusée (${res.reason || 'protégé'})`, 'warning');
          } else if (res.reason === 'roundabout_passive_radar') {
            toast(`Rond-point passif : alerte AGENT envoyée (${shortName(nodeId)})`, 'warning');
          } else {
            toast(`${shortName(nodeId)} → ${node.light_state}`, 'success');
          }
        }
        refreshUI();
        return payload.result;
      } catch {
        if (state.integrationEndpoints) {
          toast('Commande non transmise au service de carrefours', 'error');
          return null;
        }
        if (!silent) toast('Service indisponible — commande appliquée en local', 'warning');
      }
    }

    if (state.integrationEndpoints) {
      toast('Service de carrefours injoignable', 'error');
      return null;
    }
    const res = applyLocalCommand(node, command, ambulanceId, priority);
    const localMs = Math.max(4.2, (performance.now() - t0) + 11 + Math.random() * 14);
    pushCapped(state.preemptLatencies, localMs, 80);
    if (!silent) {
      if (!res.accepted) toast(`Refus FSM : ${res.reason}`, 'warning');
      else if (res.reason === 'roundabout_passive_radar') toast(`Rond-point passif : alerte AGENT déclenchée (${shortName(nodeId)})`, 'warning');
      else toast(`${shortName(nodeId)} → ${node.light_state}`, 'success');
    }
    refreshUI();
    return res;
  }

  async function postIntegratedJunction(path, payload) {
    try {
      const { resp } = await apiFetch(`${state.config.junctionUrl}${path}`, {
        method: 'POST',
        headers: { 'X-API-Key': state.config.apiKey, 'Content-Type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      const result = await resp.json();
      if (!resp.ok) throw new Error(result.detail || `HTTP ${resp.status}`);
      await Promise.all([pollJunctionNodes(), pollCoordinator()]);
      toast(result.message, 'success');
    } catch (error) {
      toast(`Action indisponible (${error.message})`, 'error');
    }
  }

  async function executeCrashNode(nodeId) {
    if (state.integrationEndpoints) {
      return postIntegratedJunction(`/nodes/${encodeURIComponent(nodeId)}/crash`);
    }
    const node = state.nodesMap.get(nodeId);
    if (!node) return;
    const t0 = performance.now();

    if (state.connMode === 'live') {
      try {
        const { resp } = await apiFetch(
          `${state.config.junctionUrl}/nodes/${encodeURIComponent(nodeId)}/crash`,
          { method: 'POST', headers: { 'X-API-Key': state.config.apiKey } },
          2400
        );
        if (resp.status === 401) {
          toast('401 — Clé X-API-Key invalide', 'error');
          return;
        }
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      } catch {
        toast('Échec REST /crash — simulation locale', 'warning');
      }
    }

    const prev = node.light_state;
    node.status = 'CRASHED';
    node.light_state = 'CRASHED';
    node.spat_phase = 'CRASHED';
    node.spatPhase = 'CRASHED';
    node.phase_remaining_s = 0;
    node.heartbeat_alive = false;
    node.heartbeat_ttl = 0;
    node.lock_owner = null;
    node.lock_priority = null;
    node.agent_alert = false;
    node.preempted = false;
    node._expiresAt = null;
    state.crashTotal += 1;
    recordLocalTransition(node, prev, 'CRASHED', 'FAULT_CRASH');
    addEvent({
      queue: 'system.events',
      type: 'NODE_CRASH',
      severity: 'error',
      node_id: nodeId,
      message: `PANNE CONTRÔLEUR sur ${node.name} — heartbeat Redis supprimé (TTL 0s)`,
    });

    const rerouted = checkRerouteAllAmbulances(nodeId);
    const recMs = Math.max(18, (performance.now() - t0) + (state.connMode === 'live' ? 140 : 175) + Math.random() * 55);
    pushCapped(state.recoveryLatencies, recMs, 40);

    toast(
      rerouted > 0
        ? `Panne ${shortName(nodeId)} — ${rerouted} ambulance(s) reroutée(s) (${recMs.toFixed(0)} ms)`
        : `Panne injectée sur ${shortName(nodeId)} (heartbeat coupé)`,
      'error'
    );
    refreshUI();
  }

  async function executeRecoverNode(nodeId) {
    if (state.integrationEndpoints) {
      return postIntegratedJunction(`/nodes/${encodeURIComponent(nodeId)}/recover`);
    }
    const node = state.nodesMap.get(nodeId);
    if (!node) return;

    if (state.connMode === 'live') {
      try {
        const { resp } = await apiFetch(
          `${state.config.junctionUrl}/nodes/${encodeURIComponent(nodeId)}/recover`,
          { method: 'POST', headers: { 'X-API-Key': state.config.apiKey } },
          2400
        );
        if (resp.status === 401) {
          toast('401 — Clé X-API-Key invalide', 'error');
          return;
        }
      } catch { /* fallback local */ }
    }

    const target = node.node_type === 'UNSIGNALIZED_ROUNDABOUT' ? 'PASSIVE_RADAR' : 'NORMAL';
    node.status = 'ONLINE';
    node.light_state = target;
    node.heartbeat_alive = true;
    node.heartbeat_ttl = 3;
    const sp = computeLocalSpat(node, Date.now() / 1000);
    node.spat_phase = sp.phase;
    node.spatPhase = sp.phase;
    node.phase_remaining_s = sp.rem;
    recordLocalTransition(node, 'CRASHED', target, 'RECOVER');
    addEvent({
      queue: 'system.events',
      type: 'NODE_RECOVER',
      severity: 'success',
      node_id: nodeId,
      message: `Contrôleur restauré sur ${node.name} — heartbeat Redis actif (TTL 3s)`,
    });
    toast(`${shortName(nodeId)} restauré (ONLINE)`, 'success');
    refreshUI();
  }

  async function executeBlackout(zone) {
    if (state.integrationEndpoints) return postIntegratedJunction('/chaos/blackout', { zone });
    const targets = BLACKOUT_ZONES[zone];
    if (!targets) return;
    const t0 = performance.now();

    if (state.connMode === 'live') {
      try {
        const { resp } = await apiFetch(
          `${state.config.junctionUrl}/chaos/blackout`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-API-Key': state.config.apiKey },
            body: JSON.stringify({ zone }),
          },
          2400
        );
        if (resp.status === 401) {
          toast('401 — Clé X-API-Key invalide', 'error');
          return;
        }
      } catch { /* local fallback */ }
    }

    for (const nid of targets) {
      const node = state.nodesMap.get(nid);
      if (!node) continue;
      const prev = node.light_state;
      node.status = 'CRASHED';
      node.light_state = 'CRASHED';
      node.spat_phase = 'CRASHED';
      node.spatPhase = 'CRASHED';
      node.phase_remaining_s = 0;
      node.heartbeat_alive = false;
      node.heartbeat_ttl = 0;
      node.lock_owner = null;
      node.lock_priority = null;
      node.agent_alert = false;
      node.preempted = false;
      recordLocalTransition(node, prev, 'CRASHED', 'FAULT_CRASH');
    }
    state.crashTotal += targets.length;
    addEvent({
      queue: 'system.events',
      type: 'SECTOR_BLACKOUT',
      severity: 'error',
      node_id: targets[0],
      message: `BLACKOUT SECTEUR '${zone.toUpperCase()}' (${targets.length} nœuds coupés) : ${targets.map(shortName).join(', ')}`,
    });

    const rerouted = checkRerouteAllAmbulances(`BLACKOUT_${zone.toUpperCase()}`);
    const recMs = Math.max(25, (performance.now() - t0) + 195 + Math.random() * 60);
    pushCapped(state.recoveryLatencies, recMs, 40);
    toast(`Blackout ${zone.toUpperCase()} : 3 carrefours coupés${rerouted ? ` · ${rerouted} reroutage(s)` : ''}`, 'error');
    refreshUI();
  }

  async function executeResetAll() {
    if (state.integrationEndpoints) return postIntegratedJunction('/reset');
    if (state.connMode === 'live') {
      try {
        const { resp } = await apiFetch(
          `${state.config.junctionUrl}/reset`,
          { method: 'POST', headers: { 'X-API-Key': state.config.apiKey } },
          2400
        );
        if (resp.status === 401) {
          toast('401 — Clé X-API-Key invalide', 'error');
          return;
        }
      } catch { /* local fallback */ }
    }

    const nowSec = Date.now() / 1000;
    for (const node of state.nodes) {
      const target = node.node_type === 'UNSIGNALIZED_ROUNDABOUT' ? 'PASSIVE_RADAR' : 'NORMAL';
      node.status = 'ONLINE';
      node.light_state = target;
      node.heartbeat_alive = true;
      node.heartbeat_ttl = 3;
      node.lock_owner = null;
      node.lock_priority = null;
      node.agent_alert = false;
      node.preempted = false;
      node._expiresAt = null;
      const sp = computeLocalSpat(node, nowSec);
      node.spat_phase = sp.phase;
      node.spatPhase = sp.phase;
      node.phase_remaining_s = sp.rem;
    }
    state.lastSentPreempt.clear();
    addEvent({
      queue: 'system.events',
      type: 'JUNCTION_RESET',
      severity: 'info',
      node_id: 'SYSTEM',
      message: 'Tous les 15 contrôleurs d\'Agadir restaurés (15/15 ONLINE, verrous Mutex libérés).',
    });
    toast('15/15 intersections restaurées (ONLINE)', 'success');
    refreshUI();
  }

  function toggleMatchDay() {
    state.surgeMode = !state.surgeMode;
    $('btn-matchday-top')?.classList.toggle('active', state.surgeMode);
    $('btn-matchday-dock')?.classList.toggle('active', state.surgeMode);
    if ($('matchday-toggle-pill')) $('matchday-toggle-pill').textContent = state.surgeMode ? 'ON' : 'OFF';
    if ($('matchday-top-label')) $('matchday-top-label').textContent = state.surgeMode ? 'Match-Day ACTIF' : 'Match-Day';

    for (const e of state.edges) {
      const bonus = getSurgeBonus(e.from, e.to);
      if (state.surgeMode) {
        e._baseCong = e.congestion;
        e.congestion = Math.min(95, Math.round((e.congestion + bonus) * 10) / 10);
      } else {
        e.congestion = Math.max(12, Math.round(((e._baseCong ?? (e.congestion - bonus))) * 10) / 10);
      }
    }
    recomputeIncomingCongestion();

    addEvent({
      queue: 'iot.traffic',
      type: 'MATCH_DAY',
      severity: state.surgeMode ? 'warning' : 'info',
      node_id: 'N01_STADE_ADRAR',
      message: state.surgeMode
        ? 'Pic Match-Day activé autour du Grand Stade Adrar (congestion +48% axes Est).'
        : 'Fin du scénario Match-Day — retour progressif au trafic nominal.',
    });
    toast(
      state.surgeMode ? 'Match-Day Stade Adrar ACTIVÉ — pic de trafic Est' : 'Match-Day désactivé — trafic normal',
      state.surgeMode ? 'warning' : 'info'
    );
    // Réoptimise les itinéraires si forte congestion
    for (const amb of state.ambulances) {
      if (amb.status === 'EN_ROUTE') rerouteAmbulance(amb, 'MATCH_DAY', false);
    }
    refreshUI();
  }

  // --------------------------------------------------------------------------
  // Gestion des ambulances SAMU & bus BHNS Amalway
  // --------------------------------------------------------------------------
  function dispatchAmbulance(ambId, priority, customOrigin = null, customDest = null) {
    if (state.integrationEndpoints) {
      return dispatchCoordinatorRoute(ambId, priority, customOrigin, customDest);
    }
    const key = priority === 1 ? 'p1' : 'p2';
    const presets = MISSION_PRESETS[key];
    const [o, d] = customOrigin && customDest
      ? [customOrigin, customDest]
      : presets[state.presetIdx[key]++ % presets.length];

    const res = computeDijkstra(o, d, priority);
    if (!res.path || res.path.length < 2) {
      toast(`Impossible de calculer un itinéraire ${shortName(o)} → ${shortName(d)} (trop de pannes)`, 'error');
      return;
    }

    const startNode = state.nodesMap.get(o);
    const existingIdx = state.ambulances.findIndex((a) => a.id === ambId);
    const amb = {
      id: ambId,
      priority,
      origin: o,
      destination: d,
      path: res.path,
      current_index: 0,
      hop_progress: 0.02,
      renderProgress: 0.02,
      lat: startNode.lat,
      lng: startNode.lng,
      status: 'EN_ROUTE',
      reroutes: 0,
      eta_s: Math.round(res.cost),
      arrivedAt: null,
      speedFactor: priority === 1 ? 0.145 : 0.118,
    };
    if (existingIdx >= 0) state.ambulances[existingIdx] = amb;
    else state.ambulances.push(amb);

    addEvent({
      queue: 'iot.gps',
      type: 'DISPATCH',
      severity: priority === 1 ? 'error' : 'info',
      node_id: o,
      ambulance_id: ambId,
      message: `Départ ${ambId} (P${priority}) : ${shortName(o)} → ${shortName(d)} (${res.path.length - 1} tronçons, Dijkstra ${res.ms.toFixed(2)} ms)`,
    });
    triggerCorridorPreemption(amb);
    renderAmbulanceRoutes();
    refreshUI();
  }

  async function pollCoordinator(planned = null) {
    if (!state.nodes.length) return;
    const poll = ++state.routingPoll;
    try {
      const { resp } = await apiFetch(`${state.config.routingUrl}/ambulances`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const ambulances = await resp.json();
      if (poll !== state.routingPoll) return;
      state.coordinatorUnits = ambulances;
      const previous = new Map(state.ambulances.map((unit) => [unit.id, unit]));
      state.ambulances = ambulances.flatMap(({ ambulance_id: id, position, route }) => {
        if (!route?.path?.length || !state.nodesMap.has(route.current_carrefour)) return [];
        const node = state.nodesMap.get(route.current_carrefour);
        const prior = previous.get(id);
        const currentIndex = route.path.indexOf(route.current_carrefour);
        return [{
          id,
          priority: route.priority === 'P1' ? 1 : 2,
          origin: route.path[0],
          destination: route.destination_id,
          path: route.path,
          status: route.status === 'WAITING' ? 'NO_ROUTE' : 'EN_ROUTE',
          current_index: currentIndex,
          renderProgress: 0,
          lat: position?.lat ?? node.lat,
          lng: position?.lon ?? node.lng,
          eta_s: planned?.ambulance_id === id && planned.path.join() === route.path.join()
            ? planned.eta_s
            : prior?.path.join() === route.path.join() && prior.current_index === currentIndex
              ? prior.eta_s
              : null,
        }];
      });
      const ids = new Set(state.ambulances.map((unit) => unit.id));
      for (const [id, marker] of ambMarkers) {
        if (!ids.has(id)) {
          marker.remove();
          ambMarkers.delete(id);
        }
      }
      renderAmbulanceRoutes();
      refreshUI();
      for (const unit of state.ambulances) {
        ambMarkers.get(unit.id)?.setLatLng([unit.lat, unit.lng]);
        if (state.followingAmbId === unit.id && state.activeTab === 'map') {
          map.panTo([unit.lat, unit.lng], { animate: false });
        }
      }
    } catch {
      // Keep the last coordinator snapshot while the next poll retries.
    }
  }

  async function dispatchCoordinatorRoute(ambId, priority, origin, destination) {
    const telemetry = priority === 1
      ? state.coordinatorUnits.find((unit) => unit.position?.priority === 'P1')
      : null;
    const id = telemetry?.ambulance_id ?? ambId;
    const target = destination || 'N15_CHU_SOUSS_MASSA';
    const current = telemetry?.position?.nearest_carrefour;
    const fallback = priority === 1 ? 'N03_SOUK_EL_HAD' : 'N04_TALBORJT';
    const start = origin || (current && current !== target ? current : fallback);
    if (!state.nodesMap.has(start) || !state.nodesMap.has(target)) {
      toast('Topologie du coordinateur indisponible', 'warning');
      return;
    }
    try {
      const { resp } = await apiFetch(`${state.config.routingUrl}/route`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ambulance_id: id, priority: `P${priority}`, origin_id: start, destination_id: target,
        }),
      }, 5000);
      const result = await resp.json();
      if (!resp.ok) throw new Error(typeof result.detail === 'string' ? result.detail : `HTTP ${resp.status}`);
      await pollCoordinator(result);
      toast(`Itinéraire calculé pour ${id}`, 'success');
    } catch (error) {
      toast(`Itinéraire indisponible (${error.message})`, 'error');
    }
  }

  function rerouteAmbulance(amb, cause, countAsFault = true) {
    if (!amb || amb.status !== 'EN_ROUTE') return false;
    const fromIdx = Math.min(amb.path.length - 1, amb.current_index + (amb.hop_progress > 0.65 ? 1 : 0));
    const currentFrom = amb.path[amb.current_index];
    const nextNode = amb.path[Math.min(amb.path.length - 1, amb.current_index + 1)];
    const startNode = state.nodesMap.get(nextNode)?.status === 'CRASHED' ? currentFrom : amb.path[fromIdx];

    const res = computeDijkstra(startNode, amb.destination, amb.priority);
    if (!res.path || res.path.length < 2) {
      amb.status = 'NO_ROUTE';
      addEvent({
        queue: 'system.events',
        type: 'NO_ROUTE',
        severity: 'error',
        node_id: startNode,
        ambulance_id: amb.id,
        message: `Aucun chemin sain vers ${shortName(amb.destination)} pour ${amb.id} — restaurez un carrefour !`,
      });
      return false;
    }

    amb.path = res.path;
    amb.current_index = 0;
    amb.hop_progress = startNode === currentFrom ? Math.min(0.15, amb.hop_progress) : 0.02;
    amb.renderProgress = amb.hop_progress;
    amb.eta_s = Math.round(res.cost);

    if (countAsFault) {
      amb.reroutes += 1;
      state.reroutesTotal += 1;
      addEvent({
        queue: 'system.events',
        type: 'REROUTE',
        severity: 'warning',
        node_id: cause.startsWith('N') ? cause : startNode,
        ambulance_id: amb.id,
        message: `Reroutage ${amb.id} suite à panne (${cause}) en ${res.ms.toFixed(2)} ms → ${res.path.map(shortName).join(' → ')}`,
      });
    }
    triggerCorridorPreemption(amb);
    renderAmbulanceRoutes();
    return true;
  }

  function checkRerouteAllAmbulances(causeNodeId) {
    let count = 0;
    for (const amb of state.ambulances) {
      if (amb.status !== 'EN_ROUTE') continue;
      const remaining = amb.path.slice(amb.current_index + 1);
      const impacted = remaining.some((nid) => state.nodesMap.get(nid)?.status === 'CRASHED' && nid !== amb.destination);
      if (impacted && rerouteAmbulance(amb, causeNodeId, true)) {
        count += 1;
      }
    }
    return count;
  }

  function triggerCorridorPreemption(amb) {
    if (!amb || amb.status !== 'EN_ROUTE') return;
    const idx = amb.current_index;
    const hop1 = amb.path[idx + 1];
    const hop2 = amb.path[idx + 2];
    const prev = idx > 0 ? amb.path[idx - 1] : null;

    const sendIfNew = (nid, cmd) => {
      if (!nid) return;
      const n = state.nodesMap.get(nid);
      if (!n || n.status === 'CRASHED') return;
      const key = `${amb.id}:${nid}`;
      if (state.lastSentPreempt.get(key) === cmd) return;
      state.lastSentPreempt.set(key, cmd);
      executeNodeCommand(nid, cmd, amb.id, amb.priority, true);
    };

    if (hop1) sendIfNew(hop1, 'GREEN_WAVE');
    if (hop2) sendIfNew(hop2, 'FLUSHING');
    if (prev) {
      const heldByOther = state.ambulances.some(
        (other) => other.id !== amb.id && other.status === 'EN_ROUTE' &&
          (other.path[other.current_index + 1] === prev || other.path[other.current_index + 2] === prev)
      );
      if (!heldByOther) sendIfNew(prev, 'NORMAL');
    }
  }

  function seedBHNSBuses() {
    const bhnsEdges = state.edges.filter((e) => e.is_bhns_corridor);
    if (!bhnsEdges.length) return;
    const e1 = bhnsEdges[0];
    const e2 = bhnsEdges[Math.floor(bhnsEdges.length / 2)];
    state.buses = [
      { id: 'BHNS-01', u: e1.from, v: e1.to, progress: 0.2, speed: 0.055 },
      { id: 'BHNS-02', u: e2.from, v: e2.to, progress: 0.65, speed: 0.048 },
    ];
  }

  function stepSimulation(nowMs) {
    if (!state.lastTickTs) state.lastTickTs = nowMs;
    const dt = Math.min(0.08, (nowMs - state.lastTickTs) / 1000);
    state.lastTickTs = nowMs;

    const nowSec = Date.now() / 1000;
    const speed = state.simPaused ? 0 : state.simSpeed;

    // Mise à jour SPaT temps réel + TTL heartbeat simulé en mode autonome
    if (state.connMode !== 'live') {
      const hbElapsed = (Date.now() - state.lastHbResetTs) / 1000;
      if (hbElapsed >= 1.0) state.lastHbResetTs = Date.now();
      for (const n of state.nodes) {
        if (n._expiresAt && Date.now() >= n._expiresAt && n.status !== 'CRASHED') {
          const prev = n.light_state;
          const target = n.node_type === 'UNSIGNALIZED_ROUNDABOUT' ? 'PASSIVE_RADAR' : 'NORMAL';
          n.light_state = target;
          n.lock_owner = null;
          n.lock_priority = null;
          n.agent_alert = false;
          n._expiresAt = null;
          recordLocalTransition(n, prev, target, 'TTL_EXPIRED');
        }
        const sp = computeLocalSpat(n, nowSec);
        n.spat_phase = sp.phase;
        n.spatPhase = sp.phase;
        n.phase_remaining_s = sp.rem;
        n.preempted = sp.preempted;
        n.heartbeat_ttl = n.status === 'CRASHED' ? 0 : Math.max(1, 3 - Math.floor(hbElapsed));
        n.heartbeat_alive = n.status !== 'CRASHED';
      }
    }

    // Avancement fluide des ambulances SAMU (60fps)
    for (const amb of state.ambulances) {
      if (amb.status === 'ARRIVED') {
        if (!state.simPaused && amb.arrivedAt && Date.now() - amb.arrivedAt > 4200) {
          dispatchAmbulance(amb.id, amb.priority);
        }
        continue;
      }
      if (amb.status === 'NO_ROUTE') {
        // Réessaye dès que des nœuds sont restaurés
        const retry = computeDijkstra(amb.path[0] || amb.origin, amb.destination, amb.priority);
        if (retry.path && retry.path.length >= 2) {
          amb.path = retry.path;
          amb.current_index = 0;
          amb.hop_progress = 0.02;
          amb.status = 'EN_ROUTE';
          renderAmbulanceRoutes();
        }
        continue;
      }
      if (amb.status !== 'EN_ROUTE') continue;

      const u = amb.path[amb.current_index];
      const v = amb.path[amb.current_index + 1];
      if (!u || !v) {
        amb.status = 'ARRIVED';
        amb.arrivedAt = Date.now();
        continue;
      }

      const edge = state.edgeByKey.get(`${u}->${v}`);
      const lenScale = edge ? Math.max(0.55, Math.min(1.5, 950 / Math.max(300, edge.distance_m))) : 1.0;
      const congSlow = edge ? Math.max(0.58, 1 - (edge.congestion || 0) / 190) : 1.0;
      const targetNode = state.nodesMap.get(v);

      // Si P2 approche un nœud verrouillé par P1, ralentit en YIELDING_MUTEX
      const yielding = amb.priority === 2 && targetNode && targetNode.lock_owner === 'SAMU-1' && amb.hop_progress > 0.72;
      if (!yielding) {
        amb.hop_progress += amb.speedFactor * lenScale * congSlow * speed * dt;
      }
      amb.renderProgress = Math.min(1, amb.hop_progress);

      if (amb.hop_progress >= 1.0) {
        amb.current_index += 1;
        amb.hop_progress = 0.0;
        amb.renderProgress = 0.0;
        if (amb.current_index >= amb.path.length - 1) {
          amb.status = 'ARRIVED';
          amb.arrivedAt = Date.now();
          const last = amb.path[amb.path.length - 1];
          const prev = amb.path[amb.path.length - 2];
          executeNodeCommand(last, 'NORMAL', amb.id, amb.priority, true);
          if (prev) executeNodeCommand(prev, 'NORMAL', amb.id, amb.priority, true);
          addEvent({
            queue: 'iot.gps',
            type: 'ARRIVED',
            severity: 'success',
            node_id: last,
            ambulance_id: amb.id,
            message: `${amb.id} arrivée à ${shortName(last)} — corridor Onde Verte libéré.`,
          });
          renderAmbulanceRoutes();
        } else {
          triggerCorridorPreemption(amb);
          renderAmbulanceRoutes();
        }
      }

      // Position GPS interpolée le long de la polyligne OSM
      const cu = amb.path[Math.min(amb.current_index, amb.path.length - 1)];
      const cv = amb.path[Math.min(amb.current_index + 1, amb.path.length - 1)];
      const coords = getOrientedEdgeCoords(cu, cv);
      const pos = coords ? samplePolyline(coords, amb.renderProgress) : AGADIR_CENTER;
      amb.lat = pos[0];
      amb.lng = pos[1];

      // Estimation ETA restante
      let eta = 0;
      for (let i = amb.current_index; i < amb.path.length - 1; i++) {
        const seg = state.edgeByKey.get(`${amb.path[i]}->${amb.path[i + 1]}`);
        const base = seg ? seg.base_time_s * (1 + (seg.congestion || 0) / 90) : 35;
        eta += i === amb.current_index ? base * (1 - amb.renderProgress) : base;
      }
      amb.eta_s = Math.max(0, Math.round(eta));

      const mk = ambMarkers.get(amb.id);
      if (mk) mk.setLatLng(pos);
      if (state.followingAmbId === amb.id && map && state.activeTab === 'map') {
        map.panTo(pos, { animate: false });
      }
    }

    // Bus BHNS Amalway le long du couloir dédié
    for (const e of state.edges) e._simBhns = false;
    const bhnsEdges = state.edges.filter((e) => e.is_bhns_corridor);
    for (const bus of state.buses) {
      bus.progress += bus.speed * speed * dt;
      if (bus.progress >= 1.0) {
        const nexts = bhnsEdges.filter((e) => e.from === bus.v && e.to !== bus.u);
        const pick = nexts.length ? nexts[Math.floor(Math.random() * nexts.length)] : bhnsEdges.find((e) => e.from === bus.v) || bhnsEdges[0];
        if (pick) {
          bus.u = pick.from;
          bus.v = pick.to;
          bus.progress = 0.02;
        }
      }
      const ed = state.edgeByKey.get(`${bus.u}->${bus.v}`);
      if (ed) {
        ed._simBhns = true;
        ed.bhns_busy = true;
      }
      const coords = getOrientedEdgeCoords(bus.u, bus.v);
      const pos = coords ? samplePolyline(coords, bus.progress) : AGADIR_CENTER;
      const mk = busMarkers.get(bus.id);
      if (mk) {
        mk.setLatLng(pos);
        mk.setOpacity(state.layers.bhns ? 1 : 0);
      }
    }

    // Ticks périodiques iot.gps & iot.traffic pour le flux RabbitMQ
    if (!state.simPaused && nowMs - state.lastGpsLogTs > 3200) {
      state.lastGpsLogTs = nowMs;
      const activeAmb = state.ambulances.find((a) => a.status === 'EN_ROUTE');
      if (activeAmb) {
        addEvent({
          queue: 'iot.gps',
          type: 'GPS_UPDATE',
          severity: 'info',
          node_id: activeAmb.path[activeAmb.current_index + 1] || activeAmb.destination,
          ambulance_id: activeAmb.id,
          message: `Télémétrie GPS (${activeAmb.lat.toFixed(4)}, ${activeAmb.lng.toFixed(4)}) · ETA ${activeAmb.eta_s}s`,
        });
      }
    }

    if (!state.simPaused && nowMs - state.lastTrafficLogTs > 4500) {
      state.lastTrafficLogTs = nowMs;
      if (state.connMode !== 'live') {
        for (const e of state.edges) {
          const drift = (Math.random() - 0.5) * 6;
          const minC = state.surgeMode ? 32 : 12;
          const maxC = state.surgeMode ? 95 : 64;
          e.congestion = Math.round(Math.max(minC, Math.min(maxC, e.congestion + drift)) * 10) / 10;
        }
        recomputeIncomingCongestion();
        for (const n of state.nodes) {
          if (n.status === 'CRASHED') { n.queue_vehicles = 0; continue; }
          if (n.spatPhase === 'PREEMPT_GREEN' || n.spatPhase === 'AMBER_FLUSHING') n.queue_vehicles = Math.max(0, n.queue_vehicles - 3);
          else if (n.spatPhase === 'RED') n.queue_vehicles = Math.min(26, n.queue_vehicles + Math.floor(Math.random() * 2) + 1);
          else n.queue_vehicles = Math.max(1, n.queue_vehicles - 1);
        }
      }
      const avgC = computeAvgCongestion();
      addEvent({
        queue: 'iot.traffic',
        type: 'TRAFFIC_TICK',
        severity: avgC > 62 ? 'warning' : 'info',
        node_id: 'SYSTEM',
        message: `Capteurs radar 56 arêtes : congestion moy. ${avgC.toFixed(1)}%${state.surgeMode ? ' (Match-Day)' : ''}`,
      });
    }

    // Échantillonnage historique télémétrie toutes les 1.5s
    if (nowMs - state.lastTelemetrySampleTs > 1500) {
      state.lastTelemetrySampleTs = nowMs;
      sampleTelemetryPoint();
    }

    // Rafraîchissement DOM à ~3 Hz (fluide & zéro surcharge CPU)
    if (nowMs - state.lastUiRenderTs > 350) {
      state.lastUiRenderTs = nowMs;
      refreshUI();
    }

    requestAnimationFrame(stepSimulation);
  }

  function recomputeIncomingCongestion() {
    const byNode = new Map();
    for (const n of state.nodes) byNode.set(n.id, []);
    for (const e of state.edges) {
      const list = byNode.get(e.to);
      if (list) list.push(e.congestion || 0);
    }
    for (const n of state.nodes) {
      const list = byNode.get(n.id);
      n.incoming_congestion = list && list.length ? Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 10) / 10 : 0;
    }
  }

  function computeAvgCongestion(onlyBhns = false) {
    const list = onlyBhns ? state.edges.filter((e) => e.is_bhns_corridor) : state.edges;
    if (!list.length) return 0;
    return list.reduce((s, e) => s + (e.congestion || 0), 0) / list.length;
  }

  function sampleTelemetryPoint() {
    const apiMs = state.connMode === 'live'
      ? (state.apiLatencies[state.apiLatencies.length - 1] ?? 12)
      : Number((6.5 + Math.random() * 6.5).toFixed(1));
    if (state.connMode !== 'live') pushCapped(state.apiLatencies, apiMs, 80);

    const preMs = state.preemptLatencies[state.preemptLatencies.length - 1] ?? Number((18 + Math.random() * 14).toFixed(1));
    const avgC = Number(computeAvgCongestion(false).toFixed(1));
    const bhnsC = Number(computeAvgCongestion(true).toFixed(1));
    const online = state.nodes.filter((n) => n.status !== 'CRASHED').length;
    const gw = state.nodes.filter((n) => n.light_state === 'GREEN_WAVE').length;
    const fl = state.nodes.filter((n) => n.light_state === 'FLUSHING').length;

    state.telemetryHistory.push({
      ts: utcTimeStr(),
      apiMs: Number(apiMs.toFixed(2)),
      preemptMs: Number(preMs.toFixed(2)),
      dijkstraMs: Number((avg(state.dijkstraLatencies) ?? 0.35).toFixed(2)),
      recoveryMs: Number((avg(state.recoveryLatencies) ?? 0).toFixed(1)),
      avgCong: avgC,
      bhnsCong: bhnsC,
      online,
      crashed: state.nodes.length - online,
      greenWave: gw,
      flushing: fl,
      agentAlerts: state.agentAlertsTotal,
      matchDay: state.surgeMode ? 1 : 0,
    });
    if (state.telemetryHistory.length > MAX_HISTORY_POINTS) state.telemetryHistory.shift();
  }

  // --------------------------------------------------------------------------
  // Initialisation Leaflet (100% fonds sans clé API — ZÉRO CARTO !)
  // --------------------------------------------------------------------------
  function initMap() {
    map = L.map('map', {
      center: AGADIR_CENTER,
      zoom: 13.25,
      zoomSnap: 0.25,
      zoomDelta: 0.5,
      minZoom: 11,
      maxZoom: 18,
      zoomControl: false,
      preferCanvas: true,
    });

    map.createPane('roadsPane').style.zIndex = '410';
    map.createPane('routesPane').style.zIndex = '425';
    map.createPane('nodesPane').style.zIndex = '455';
    map.createPane('vehiclesPane').style.zIndex = '480';

    // Repli hors-ligne local prêt sous la carte
    offlineUnderlay = L.imageOverlay('assets/agadir-basemap.webp', LOCAL_BOUNDS, {
      opacity: 0.72,
      interactive: false,
    });

    const attachTileGuard = (layer) => {
      layer.on('tileerror', () => {
        state.tileErrorCount += 1;
        if (state.tileErrorCount >= 5 && !state.offlineFallbackActive) {
          state.offlineFallbackActive = true;
          offlineUnderlay.addTo(map);
          toast('Tuiles réseau indisponibles — fond local Agadir activé', 'info');
        }
      });
      return layer;
    };

    basemapLayers = {
      dark: L.layerGroup([
        attachTileGuard(L.tileLayer(
          'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
          { maxNativeZoom: 16, maxZoom: 18, attribution: '© Esri, HERE, Garmin, OSM' }
        )),
        attachTileGuard(L.tileLayer(
          'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
          { maxNativeZoom: 16, maxZoom: 18, opacity: 0.85 }
        )),
      ]),
      osm: attachTileGuard(L.tileLayer(
        'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        { maxNativeZoom: 19, maxZoom: 18, attribution: '© OpenStreetMap contributors' }
      )),
      light: attachTileGuard(L.tileLayer(
        'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
        { maxNativeZoom: 18, maxZoom: 18, attribution: '© Esri, OpenStreetMap' }
      )),
      sat: L.layerGroup([
        attachTileGuard(L.tileLayer(
          'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
          { maxNativeZoom: 18, maxZoom: 18, attribution: '© Esri, Maxar, Earthstar' }
        )),
        attachTileGuard(L.tileLayer(
          'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
          { maxNativeZoom: 18, maxZoom: 18, opacity: 0.72 }
        )),
      ]),
      offline: L.imageOverlay('assets/agadir-basemap.webp', LOCAL_BOUNDS, {
        opacity: 0.92,
        attribution: 'Fond local Agadir (hors-ligne)',
      }),
    };

    switchBasemap('dark');

    // Moteur trafic civil 60fps + chevrons Onde Verte (HTML5 Canvas)
    if (typeof window.LivingTrafficOverlay === 'function') {
      trafficOverlay = new window.LivingTrafficOverlay(map, () => ({
        edgesList: state.edges,
        nodesMap: state.nodesMap,
        ambulances: state.ambulances,
        getOrientedEdgeCoords,
        simPaused: state.simPaused,
        simSpeed: state.simSpeed,
        surgeMode: state.surgeMode,
        isDarkBasemap: ['dark', 'sat', 'offline'].includes(state.currentBasemap),
      }));
    }
  }

  function switchBasemap(key) {
    if (!basemapLayers[key] || !map) return;
    if (activeBasemapGroup) map.removeLayer(activeBasemapGroup);
    state.currentBasemap = key;
    state.tileErrorCount = 0;
    activeBasemapGroup = basemapLayers[key];
    activeBasemapGroup.addTo(map);
    if (key === 'offline' && state.offlineFallbackActive) {
      map.removeLayer(offlineUnderlay);
      state.offlineFallbackActive = false;
    }
    document.querySelectorAll('.bm-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.basemap === key);
    });
  }

  function fitAgadirBounds() {
    if (!map || !state.nodes.length) return;
    const pts = state.nodes.map((n) => [n.lat, n.lng]);
    const dockOpen = !$('view-map').querySelector('.map-stage').classList.contains('dock-collapsed');
    const drawerOpen = $('view-map').querySelector('.map-stage').classList.contains('drawer-open');
    map.fitBounds(pts, {
      paddingTopLeft: [dockOpen ? 316 : 44, 68],
      paddingBottomRight: [drawerOpen ? 372 : 54, 72],
      maxZoom: 14,
    });
  }

  // --------------------------------------------------------------------------
  // Rendu couches Leaflet : corridors routiers, itinéraires, 15 marqueurs
  // --------------------------------------------------------------------------
  function buildRoadLayers() {
    const seen = new Set();
    for (const e of state.edges) {
      const axisKey = [e.from, e.to].sort().join('__');
      if (seen.has(axisKey)) continue;
      seen.add(axisKey);

      const coords = getOrientedEdgeCoords(e.from, e.to);
      if (!coords || coords.length < 2) continue;

      const casing = L.polyline(coords, {
        pane: 'roadsPane',
        color: '#04080f',
        weight: e.is_bhns_corridor ? 10 : 8,
        opacity: 0.85,
        lineCap: 'round',
        lineJoin: 'round',
      }).addTo(map);

      const inner = L.polyline(coords, {
        pane: 'roadsPane',
        color: '#10b981',
        weight: e.is_bhns_corridor ? 4.8 : 3.6,
        opacity: 0.72,
        lineCap: 'round',
        lineJoin: 'round',
      }).addTo(map);

      inner.bindTooltip(
        `<strong>${esc(e.street_name)}</strong><br>${e.distance_m} m · ${e.is_bhns_corridor ? 'Corridor BHNS Amalway' : 'Artère urbaine'}`,
        { sticky: true, className: 'node-lbl-tip' }
      );

      let bhns = null;
      if (e.is_bhns_corridor) {
        bhns = L.polyline(coords, {
          pane: 'roadsPane',
          color: '#a78bfa',
          weight: 2,
          opacity: 0.78,
          dashArray: '6 9',
          interactive: false,
        }).addTo(map);
      }

      edgeLayers.set(axisKey, { u: e.from, v: e.to, casing, inner, bhns });
    }
  }

  function updateRoadStyles() {
    const showCong = state.layers.congestion;
    const showBhns = state.layers.bhns;
    for (const item of edgeLayers.values()) {
      const e1 = state.edgeByKey.get(`${item.u}->${item.v}`);
      const e2 = state.edgeByKey.get(`${item.v}->${item.u}`);
      const maxCong = Math.max(e1?.congestion || 0, e2?.congestion || 0);
      const crashed = state.nodesMap.get(item.u)?.status === 'CRASHED' || state.nodesMap.get(item.v)?.status === 'CRASHED';

      if (crashed) {
        item.inner.setStyle({ color: '#475569', opacity: 0.45, dashArray: '4 6' });
      } else if (showCong) {
        item.inner.setStyle({ color: congestionColor(maxCong), opacity: maxCong > 65 ? 0.88 : 0.66, dashArray: null });
      } else {
        item.inner.setStyle({ color: '#334155', opacity: 0.55, dashArray: null });
      }

      if (item.bhns) {
        item.bhns.setStyle({ opacity: showBhns ? 0.82 : 0 });
      }
    }
  }

  function renderAmbulanceRoutes() {
    for (const pair of routeLayers.values()) {
      map.removeLayer(pair.glow);
      map.removeLayer(pair.line);
    }
    routeLayers.clear();

    for (const amb of state.ambulances) {
      if (amb.status !== 'EN_ROUTE' || !amb.path || amb.path.length < 2) continue;
      const pts = [];
      for (let i = amb.current_index; i < amb.path.length - 1; i++) {
        const seg = getOrientedEdgeCoords(amb.path[i], amb.path[i + 1]);
        if (!seg) continue;
        if (pts.length) pts.push(...seg.slice(1));
        else pts.push(...seg);
      }
      if (pts.length < 2) continue;
      const color = amb.priority === 1 ? '#f43f5e' : '#38bdf8';
      const glow = L.polyline(pts, {
        pane: 'routesPane',
        color,
        weight: 12,
        opacity: 0.22,
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false,
      }).addTo(map);
      const line = L.polyline(pts, {
        pane: 'routesPane',
        color,
        weight: 4,
        opacity: 0.92,
        dashArray: amb.priority === 1 ? null : '8 6',
        lineCap: 'round',
        lineJoin: 'round',
        interactive: false,
      }).addTo(map);
      routeLayers.set(amb.id, { glow, line });
    }
  }

  function buildNodeMarkerHtml(node) {
    const sel = state.selectedNodeId === node.id ? 'selected' : '';
    const isCrashed = node.status === 'CRASHED';

    if (node.node_type === 'UNSIGNALIZED_ROUNDABOUT') {
      const cls = isCrashed ? 'crashed' : node.agent_alert ? 'alert' : '';
      return `
        <div class="node-marker-wrap ${sel}">
          <div class="rb-badge ${cls}">
            <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
              <path d="M15 10a5 5 0 1 1-1.6-3.7"/>
              <path d="M13.6 3.5v3.2h-3.2"/>
            </svg>
            ${isCrashed ? '<span class="crash-x">✕</span>' : ''}
          </div>
          ${node.agent_alert && !isCrashed ? '<span class="agent-tag">AGENT</span>' : ''}
        </div>`;
    }

    const phase = node.spat_phase || 'RED';
    const rOn = phase === 'RED' ? 'on' : '';
    const aOn = phase === 'AMBER_FLUSHING' ? 'on' : '';
    const gOn = (phase === 'GREEN' || phase === 'PREEMPT_GREEN') ? 'on' : '';
    const hCls = isCrashed ? 'crashed' : phase === 'PREEMPT_GREEN' ? 'preempt-green' : phase === 'AMBER_FLUSHING' ? 'preempt-amber' : '';
    const tCls = phase === 'RED' ? 'red' : phase === 'AMBER_FLUSHING' ? 'amber' : (phase === 'GREEN' || phase === 'PREEMPT_GREEN') ? 'green' : '';

    let facBadge = '';
    if (node.role === 'HOSPITAL') facBadge = '<span class="fac-badge hospital">H</span>';
    else if (node.role === 'STADIUM') facBadge = '<span class="fac-badge stadium">★</span>';

    return `
      <div class="node-marker-wrap ${sel}">
        <div class="signal-housing ${hCls}">
          ${facBadge}
          <span class="lamp r ${rOn}"></span>
          <span class="lamp a ${aOn}"></span>
          <span class="lamp g ${gOn}"></span>
          ${isCrashed ? '<span class="crash-x">✕</span>' : ''}
        </div>
        <span class="signal-timer ${tCls}">${isCrashed ? 'OFF' : `${node.phase_remaining_s || 0}s`}</span>
      </div>`;
  }

  function buildNodeMarkers() {
    for (const node of state.nodes) {
      const isRb = node.node_type === 'UNSIGNALIZED_ROUNDABOUT';
      const icon = L.divIcon({
        className: 'agadir-div-icon',
        html: buildNodeMarkerHtml(node),
        iconSize: isRb ? [34, 38] : [26, 44],
        iconAnchor: isRb ? [17, 13] : [13, 18],
      });
      const mk = L.marker([node.lat, node.lng], {
        icon,
        pane: 'nodesPane',
        zIndexOffset: node.role === 'HOSPITAL' || node.role === 'STADIUM' ? 120 : 20,
      }).addTo(map);

      const lbl = SHORT_LABELS[node.id] || { text: node.name, dir: 'top', offset: [0, -16] };
      mk.bindTooltip(esc(lbl.text), {
        permanent: true,
        direction: lbl.dir,
        offset: lbl.offset,
        className: 'node-lbl-tip',
      });
      mk.on('click', () => openFsmDrawer(node.id));
      nodeMarkers.set(node.id, mk);
    }
  }

  function updateNodeMarkers() {
    for (const node of state.nodes) {
      const mk = nodeMarkers.get(node.id);
      if (!mk) continue;
      const html = buildNodeMarkerHtml(node);
      if (mk._lastHtml === html) continue;
      mk._lastHtml = html;
      const el = mk.getElement();
      if (el) el.innerHTML = html;
    }
  }

  function syncVehicleMarkers() {
    for (const amb of state.ambulances) {
      if (!ambMarkers.has(amb.id)) {
        const pCls = amb.priority === 1 ? 'p1' : 'p2';
        const icon = L.divIcon({
          className: 'agadir-amb-icon',
          html: `
            <div class="amb-marker">
              <span class="amb-halo ${pCls}"></span>
              <span class="amb-core ${pCls}">+</span>
              <span class="amb-tag">${esc(amb.id)} · P${amb.priority}</span>
            </div>`,
          iconSize: [68, 42],
          iconAnchor: [34, 14],
        });
        const mk = L.marker([amb.lat, amb.lng], {
          icon,
          pane: 'vehiclesPane',
          interactive: false,
          zIndexOffset: amb.priority === 1 ? 500 : 400,
        }).addTo(map);
        ambMarkers.set(amb.id, mk);
      }
    }

    for (const bus of state.buses) {
      if (!busMarkers.has(bus.id)) {
        const icon = L.divIcon({
          className: 'agadir-bus-icon',
          html: `<div class="bus-core">BHNS</div>`,
          iconSize: [22, 14],
          iconAnchor: [11, 7],
        });
        const mk = L.marker(AGADIR_CENTER, {
          icon,
          pane: 'vehiclesPane',
          interactive: false,
          zIndexOffset: 250,
        }).addTo(map);
        busMarkers.set(bus.id, mk);
      }
    }
  }

  // --------------------------------------------------------------------------
  // Inspecteur Machine à États (Slide-Out SVG live)
  // --------------------------------------------------------------------------
  function openFsmDrawer(nodeId) {
    if (!state.nodesMap.has(nodeId)) return;
    state.selectedNodeId = nodeId;
    const stage = $('view-map').querySelector('.map-stage');
    stage.classList.add('drawer-open');
    $('btn-open-inspector')?.classList.add('active');
    renderFsmDrawer();
    updateNodeMarkers();
  }

  function closeFsmDrawer() {
    const stage = $('view-map').querySelector('.map-stage');
    stage.classList.remove('drawer-open');
    $('btn-open-inspector')?.classList.remove('active');
    state.selectedNodeId = null;
    updateNodeMarkers();
  }

  function buildFsmSvg(node) {
    const st = node.status === 'CRASHED' ? 'CRASHED' : node.light_state;

    if (node.node_type === 'UNSIGNALIZED_ROUNDABOUT') {
      const passiveActive = st === 'PASSIVE_RADAR' && !node.agent_alert;
      const alertActive = st === 'PASSIVE_RADAR' && node.agent_alert;
      const crashActive = st === 'CRASHED';
      return `
        <svg viewBox="0 0 300 132" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <marker id="arr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
              <path d="M0 1L7 4L0 7Z" fill="#64748b"/>
            </marker>
          </defs>
          <line x1="112" y1="36" x2="178" y2="36" stroke="${alertActive ? '#fbbf24' : '#475569'}" stroke-width="1.8" marker-end="url(#arr)"/>
          <line x1="178" y1="50" x2="112" y2="50" stroke="#475569" stroke-width="1.4" stroke-dasharray="3 3" marker-end="url(#arr)"/>
          <line x1="65" y1="62" x2="120" y2="96" stroke="${crashActive ? '#f43f5e' : '#334155'}" stroke-width="1.5" marker-end="url(#arr)"/>
          <line x1="230" y1="62" x2="175" y2="96" stroke="${crashActive ? '#f43f5e' : '#334155'}" stroke-width="1.5" marker-end="url(#arr)"/>
          <text x="145" y="29" text-anchor="middle" fill="#94a3b8" font-size="7.5" font-family="monospace">approche SAMU</text>
          <text x="145" y="61" text-anchor="middle" fill="#64748b" font-size="7.2" font-family="monospace">libération / TTL</text>

          <rect x="12" y="20" width="98" height="40" rx="8"
            fill="${passiveActive ? 'rgba(56,189,248,0.22)' : '#0f172a'}"
            stroke="${passiveActive ? '#38bdf8' : '#334155'}" stroke-width="${passiveActive ? 2.2 : 1.2}"/>
          <text x="61" y="38" text-anchor="middle" fill="${passiveActive ? '#e0f2fe' : '#94a3b8'}" font-size="9" font-weight="700" font-family="monospace">PASSIVE_RADAR</text>
          <text x="61" y="50" text-anchor="middle" fill="#64748b" font-size="7.2">Radar trafic</text>

          <rect x="182" y="20" width="106" height="40" rx="8"
            fill="${alertActive ? 'rgba(245,158,11,0.25)' : '#0f172a'}"
            stroke="${alertActive ? '#fbbf24' : '#334155'}" stroke-width="${alertActive ? 2.2 : 1.2}"/>
          <text x="235" y="38" text-anchor="middle" fill="${alertActive ? '#fde68a' : '#94a3b8'}" font-size="9" font-weight="700" font-family="monospace">AGENT_ALERT</text>
          <text x="235" y="50" text-anchor="middle" fill="#94a3b8" font-size="7.2">Alerte agent</text>

          <rect x="102" y="88" width="96" height="34" rx="8"
            fill="${crashActive ? 'rgba(244,63,94,0.26)' : '#0f172a'}"
            stroke="${crashActive ? '#f43f5e' : '#334155'}" stroke-width="${crashActive ? 2.2 : 1.2}"/>
          <text x="150" y="109" text-anchor="middle" fill="${crashActive ? '#fecdd3' : '#94a3b8'}" font-size="9" font-weight="700" font-family="monospace">CRASHED</text>
        </svg>`;
    }

    const box = (x, y, w, h, id, sub, active, stroke, fill, textCol) => `
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="8"
        fill="${active ? fill : '#0f172a'}"
        stroke="${active ? stroke : '#334155'}" stroke-width="${active ? 2.3 : 1.2}"/>
      <text x="${x + w / 2}" y="${y + 16}" text-anchor="middle" fill="${active ? textCol : '#94a3b8'}" font-size="8.6" font-weight="700" font-family="monospace">${id}</text>
      <text x="${x + w / 2}" y="${y + 28}" text-anchor="middle" fill="#64748b" font-size="7">${sub}</text>`;

    return `
      <svg viewBox="0 0 320 148" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <marker id="arr2" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse">
            <path d="M0 1L7 4L0 7Z" fill="#64748b"/>
          </marker>
        </defs>
        <text x="160" y="11" text-anchor="middle" fill="#64748b" font-size="7.2" font-family="monospace">NORMAL / TTL 20s</text>
        <path d="M274 34 C274 17, 46 17, 46 32" fill="none" stroke="#475569" stroke-width="1.3" stroke-dasharray="3 3" marker-end="url(#arr2)"/>

        <line x1="86" y1="53" x2="117" y2="53" stroke="${st === 'FLUSHING' ? '#fbbf24' : '#475569'}" stroke-width="1.8" marker-end="url(#arr2)"/>
        <line x1="201" y1="53" x2="232" y2="53" stroke="${st === 'GREEN_WAVE' ? '#34d399' : '#475569'}" stroke-width="1.8" marker-end="url(#arr2)"/>
        <text x="102" y="45" text-anchor="middle" fill="#94a3b8" font-size="6.4">2 sauts</text>
        <text x="216" y="45" text-anchor="middle" fill="#94a3b8" font-size="6.4">1 saut</text>

        <line x1="46" y1="73" x2="128" y2="105" stroke="${st === 'CRASHED' ? '#f43f5e' : '#334155'}" stroke-width="1.3" marker-end="url(#arr2)"/>
        <line x1="160" y1="73" x2="160" y2="101" stroke="${st === 'CRASHED' ? '#f43f5e' : '#334155'}" stroke-width="1.3" marker-end="url(#arr2)"/>
        <line x1="274" y1="73" x2="192" y2="105" stroke="${st === 'CRASHED' ? '#f43f5e' : '#334155'}" stroke-width="1.3" marker-end="url(#arr2)"/>

        ${box(6, 34, 80, 38, 'NORMAL', 'Cycle SPaT', st === 'NORMAL', '#94a3b8', 'rgba(148,163,184,0.18)', '#f1f5f9')}
        ${box(120, 34, 80, 38, 'FLUSHING', 'Pré-vidage', st === 'FLUSHING', '#fbbf24', 'rgba(245,158,11,0.24)', '#fde68a')}
        ${box(234, 34, 80, 38, 'GREEN_WAVE', 'Vert forcé', st === 'GREEN_WAVE', '#34d399', 'rgba(16,185,129,0.24)', '#a7f3d0')}
        ${box(114, 104, 92, 35, 'CRASHED', 'HB expiré', st === 'CRASHED', '#f43f5e', 'rgba(244,63,94,0.26)', '#fecdd3')}
      </svg>`;
  }

  function renderFsmDrawer() {
    if (!state.selectedNodeId) return;
    const node = state.nodesMap.get(state.selectedNodeId);
    if (!node) return;

    const isRb = node.node_type === 'UNSIGNALIZED_ROUNDABOUT';
    const isCrashed = node.status === 'CRASHED';

    $('fsm-node-id').textContent = node.id;
    $('fsm-node-name').textContent = node.name;
    $('fsm-node-meta').textContent = `${node.district || 'Agadir'} · ${isRb ? 'Rond-point non signalisé' : 'Feu tricolore intelligent'} · ${node.role}`;

    const badge = $('fsm-state-badge');
    const displayState = isRb && node.agent_alert && !isCrashed ? 'AGENT_ALERT' : node.light_state;
    badge.textContent = displayState;
    badge.className = `state-pill ${displayState}`;

    $('fsm-svg-wrap').innerHTML = buildFsmSvg(node);
    $('fsm-explain').textContent = isRb
      ? 'Rond-point marocain sans feux : ne peut jamais passer au vert. En cas d\'approche SAMU, l\'état reste PASSIVE_RADAR et déclenche une alerte Agent de Circulation.'
      : isCrashed
        ? 'Contrôleur hors ligne : le heartbeat Redis est supprimé (TTL = 0s). Dijkstra exclut ce nœud (W = +∞) jusqu\'à restauration.'
        : 'Protection anti-régression active : FLUSHING ne rétrograde jamais GREEN_WAVE, et un verrou P1 protège contre toute préemption P2.';

    const ttl = isCrashed ? 0 : Math.min(3, Math.max(0, Number(node.heartbeat_ttl || 0)));
    $('fsm-hb-label').textContent = isCrashed ? 'EXPIRÉ (0s / 3s)' : `ALIVE · TTL ${ttl}s / 3s`;
    const bar = $('fsm-ttl-bar');
    bar.style.width = `${(ttl / 3) * 100}%`;
    bar.className = `ttl-bar-fill ${isCrashed ? 'dead' : ttl <= 1 ? 'warn' : ''}`;

    $('fsm-spat-phase').textContent = node.spat_phase || 'NORMAL';
    $('fsm-spat-rem').textContent = isCrashed || isRb ? '—' : `${node.phase_remaining_s || 0} s`;
    $('fsm-queue').textContent = `${node.queue_vehicles || 0} véh.`;
    $('fsm-cong').textContent = `${(node.incoming_congestion || 0).toFixed(1)}%`;
    $('fsm-mutex').textContent = node.lock_owner ? `${node.lock_owner} (P${node.lock_priority || '?'})` : 'Libre';

    const faultBtn = $('btn-fsm-toggle-fault');
    if (isCrashed) {
      faultBtn.textContent = '↺ Restaurer le contrôleur (Réémettre Heartbeat)';
      faultBtn.className = 'btn btn-emerald btn-full';
    } else {
      faultBtn.textContent = '⚡ Simuler une panne (Stop Heartbeat Redis)';
      faultBtn.className = 'btn btn-danger btn-full';
    }

    document.querySelectorAll('[data-node-cmd]').forEach((b) => {
      b.disabled = isCrashed;
    });

    const list = node.recent_transitions || [];
    $('fsm-trans-count').textContent = `${list.length}`;
    $('fsm-trans-list').innerHTML = list.length
      ? list.map((tr) => `
          <div class="trans-row">
            <span class="mono-xs">${esc(tr.timestamp)}</span>
            <span class="trans-states">${esc(tr.from_state)} → ${esc(tr.to_state)}</span>
            <span class="trans-trigger">${esc(tr.trigger)}${tr.ambulance_id ? ` · ${esc(tr.ambulance_id)}` : ''}</span>
          </div>`).join('')
      : '<div class="empty-hint">Aucune transition récente. Envoyez une commande ci-dessus.</div>';
  }

  // --------------------------------------------------------------------------
  // Rendu global UI (KPIs, dock, tableau, supervision, RabbitMQ)
  // --------------------------------------------------------------------------
  function refreshUI() {
    $('utc-clock').textContent = `${utcTimeStr()} UTC`;

    const total = state.nodes.length;
    const online = state.nodes.filter((n) => n.status !== 'CRASHED').length;
    const crashed = total - online;
    const preempted = state.nodes.filter((n) => n.status !== 'CRASHED' && (n.light_state === 'GREEN_WAVE' || n.light_state === 'FLUSHING')).length;
    const activeAlerts = state.nodes.filter((n) => n.status !== 'CRASHED' && n.agent_alert).length;
    const avgCong = computeAvgCongestion(false);
    const latAvg = avg(state.apiLatencies);

    // KPI Ribbon
    const elOnline = $('kpi-online');
    elOnline.textContent = `${online}/${total}`;
    elOnline.className = `kpi-chip-val ${crashed === 0 ? 'emerald' : crashed <= 2 ? 'amber' : 'rose'}`;
    $('kpi-preempt').textContent = String(preempted);
    $('kpi-alerts').textContent = String(activeAlerts);
    const elCong = $('kpi-cong');
    elCong.textContent = `${avgCong.toFixed(0)}%`;
    elCong.className = `kpi-chip-val ${avgCong >= 65 ? 'rose' : avgCong >= 42 ? 'amber' : 'emerald'}`;
    $('kpi-latency').textContent = latAvg != null ? `${latAvg.toFixed(1)} ms` : '-- ms';

    $('nav-badge-nodes').textContent = crashed > 0 ? `${online}/${total}` : `${total}`;
    $('nav-badge-events').textContent = String(state.events.length);

    const cp = $('crashed-counter-pill');
    cp.textContent = crashed === 0 ? '0 panne' : `${crashed} panne${crashed > 1 ? 's' : ''}`;
    cp.className = `chip-muted ${crashed > 0 ? 'danger' : ''}`;

    // Carte & marqueurs
    if (map) {
      updateRoadStyles();
      updateNodeMarkers();
      syncVehicleMarkers();
    }

    // Dock ambulances + mini flux
    renderAmbulanceCards();
    renderMiniEvents();

    // Inspecteur si ouvert
    if (state.selectedNodeId) renderFsmDrawer();

    // Onglet actif uniquement
    if (state.activeTab === 'junctions') renderJunctionsTable();
    else if (state.activeTab === 'supervision') renderSupervision();
    else if (state.activeTab === 'events') renderEventsTable();
  }

  function renderAmbulanceCards() {
    const wrap = $('amb-list');
    if (!wrap) return;
    wrap.innerHTML = state.ambulances.map((amb) => {
      const pCls = amb.priority === 1 ? 'p1' : 'p2';
      const segs = Math.max(1, (amb.path?.length || 2) - 1);
      const pct = amb.status === 'ARRIVED'
        ? 100
        : Math.min(99, Math.round(((amb.current_index + amb.renderProgress) / segs) * 100));
      const nextLbl = amb.status === 'ARRIVED'
        ? 'Arrivée ✓'
        : amb.status === 'NO_ROUTE'
          ? 'Bloquée (pannes)'
          : `Prochain : ${shortName(amb.path[amb.current_index + 1] || amb.destination)}`;
      const isFol = state.followingAmbId === amb.id;
      return `
        <div class="amb-card ${pCls} ${isFol ? 'following' : ''}">
          <div class="amb-row">
            <span class="amb-id">
              ${esc(amb.id)}
              <span class="amb-prio ${pCls}">P${amb.priority}</span>
              ${amb.reroutes > 0 ? `<span class="mono-xs amber">↻${amb.reroutes}</span>` : ''}
            </span>
            <button class="follow-btn ${isFol ? 'active' : ''}" data-follow="${esc(amb.id)}">${isFol ? 'Suivi ON' : 'Suivre'}</button>
          </div>
          <div class="amb-route">${esc(shortName(amb.origin))} → ${esc(shortName(amb.destination))}</div>
          <div class="amb-prog-track"><div class="amb-prog-fill ${pCls}" style="width:${pct}%"></div></div>
          <div class="amb-meta">
            <span>${esc(nextLbl)}</span>
            <span>${amb.status === 'EN_ROUTE' && amb.eta_s != null ? `ETA ${Math.round(amb.eta_s)}s` : `${pct}%`}</span>
          </div>
        </div>`;
    }).join('');
  }

  function renderMiniEvents() {
    const wrap = $('mini-events');
    if (!wrap) return;
    const recent = state.events.slice(0, 7);
    if (!recent.length) {
      wrap.innerHTML = '<div class="empty-hint">En attente d\'événements…</div>';
      return;
    }
    wrap.innerHTML = recent.map((ev) => `
      <div class="mini-ev ${esc(ev.severity)}" data-focus-node="${esc(ev.node_id)}">
        <div class="mini-ev-top">
          <span class="mini-ev-type">${esc(ev.type)}</span>
          <span>${esc(ev.ts)}</span>
        </div>
        <div class="mini-ev-msg">${esc(ev.message)}</div>
      </div>`).join('');
  }

  function renderJunctionsTable() {
    const sig = state.nodes.filter((n) => n.node_type === 'SIGNALIZED_LIGHT').length;
    const rb = state.nodes.length - sig;
    const pre = state.nodes.filter((n) => n.status !== 'CRASHED' && (n.light_state === 'GREEN_WAVE' || n.light_state === 'FLUSHING' || n.agent_alert)).length;
    const cr = state.nodes.filter((n) => n.status === 'CRASHED').length;

    $('cnt-all').textContent = state.nodes.length;
    $('cnt-sig').textContent = sig;
    $('cnt-rb').textContent = rb;
    $('cnt-pre').textContent = pre;
    $('cnt-crash').textContent = cr;

    const q = state.nodeSearch.trim().toLowerCase();
    const filtered = state.nodes.filter((n) => {
      if (state.nodeFilter === 'SIGNALIZED_LIGHT' && n.node_type !== 'SIGNALIZED_LIGHT') return false;
      if (state.nodeFilter === 'UNSIGNALIZED_ROUNDABOUT' && n.node_type !== 'UNSIGNALIZED_ROUNDABOUT') return false;
      if (state.nodeFilter === 'preempted' && !(n.status !== 'CRASHED' && (n.light_state === 'GREEN_WAVE' || n.light_state === 'FLUSHING' || n.agent_alert))) return false;
      if (state.nodeFilter === 'crashed' && n.status !== 'CRASHED') return false;
      if (q && !`${n.id} ${n.name} ${n.district}`.toLowerCase().includes(q)) return false;
      return true;
    });

    $('nodes-table-body').innerHTML = filtered.map((n) => {
      const isRb = n.node_type === 'UNSIGNALIZED_ROUNDABOUT';
      const isCr = n.status === 'CRASHED';
      const ttl = isCr ? 0 : Math.min(3, Math.max(0, Number(n.heartbeat_ttl || 0)));
      const cong = Number(n.incoming_congestion || 0);
      const stLabel = isRb && n.agent_alert && !isCr ? 'AGENT_ALERT' : n.light_state;
      return `
        <tr class="${isCr ? 'row-crashed' : ''}">
          <td>
            <div class="node-cell">
              <span class="mini-lamp ${esc(n.spat_phase)}"></span>
              <div>
                <div class="node-cell-name">${esc(n.name)}</div>
                <div class="node-cell-sub">${esc(n.id)} · ${esc(n.district || 'Agadir')}</div>
              </div>
            </div>
          </td>
          <td><span class="mono-xs">${isRb ? 'Rond-point' : 'Feu intelligent'}</span></td>
          <td><span class="state-pill ${esc(stLabel)}">${esc(stLabel)}</span></td>
          <td><span class="mono-sm">${esc(n.spat_phase)}${!isCr && !isRb ? ` (${n.phase_remaining_s}s)` : ''}</span></td>
          <td>
            <div class="bar-inline">
              <span class="bar-mini"><i style="width:${(ttl / 3) * 100}%;background:${isCr ? '#f43f5e' : '#10b981'}"></i></span>
              <span class="${isCr ? 'rose' : 'emerald'}">${isCr ? '0s' : `${ttl}s`}</span>
            </div>
          </td>
          <td>
            <div class="bar-inline">
              <span class="bar-mini"><i style="width:${Math.min(100, cong)}%;background:${congestionColor(cong)}"></i></span>
              <span>${cong.toFixed(0)}%</span>
            </div>
          </td>
          <td class="mono-sm">${n.queue_vehicles || 0}</td>
          <td class="mono-xs">${n.lock_owner ? `${esc(n.lock_owner)} (P${n.lock_priority || '?'})` : '—'}</td>
          <td class="col-right">
            <div class="row-actions">
              <button class="btn btn-emerald btn-xs" data-tbl-cmd="GREEN_WAVE" data-id="${esc(n.id)}" ${isCr ? 'disabled' : ''}>Vert</button>
              <button class="btn btn-amber btn-xs" data-tbl-cmd="FLUSHING" data-id="${esc(n.id)}" ${isCr ? 'disabled' : ''}>Flush</button>
              <button class="btn btn-slate btn-xs" data-tbl-cmd="NORMAL" data-id="${esc(n.id)}" ${isCr ? 'disabled' : ''}>Norm</button>
              ${isCr
                ? `<button class="btn btn-emerald-outline btn-xs" data-tbl-recover="${esc(n.id)}">Restaurer</button>`
                : `<button class="btn btn-danger-outline btn-xs" data-tbl-crash="${esc(n.id)}">Panne</button>`}
              <button class="btn btn-ghost btn-xs" data-tbl-inspect="${esc(n.id)}">FSM</button>
            </div>
          </td>
        </tr>`;
    }).join('') || '<tr><td colspan="9" class="empty-hint">Aucun carrefour ne correspond au filtre.</td></tr>';
  }

  function renderSupervision() {
    const aAvg = avg(state.apiLatencies);
    const aP95 = p95(state.apiLatencies);
    const pAvg = avg(state.preemptLatencies);
    const dAvg = avg(state.dijkstraLatencies);
    const rAvg = avg(state.recoveryLatencies);

    $('sup-api-avg').textContent = aAvg != null ? `${aAvg.toFixed(1)} ms` : '-- ms';
    $('sup-api-p95').textContent = `p95 : ${aP95 != null ? `${aP95.toFixed(1)} ms` : '-- ms'}`;
    $('sup-preempt-avg').textContent = pAvg != null ? `${pAvg.toFixed(1)} ms` : '-- ms';
    $('sup-cmd-total').textContent = `${state.commandsTotal} commandes traitées`;
    $('sup-dijkstra-avg').textContent = dAvg != null ? `${dAvg.toFixed(2)} ms` : '-- ms';
    $('sup-reroutes').textContent = `${state.reroutesTotal} reroutage(s) panne`;
    $('sup-recovery-avg').textContent = rAvg != null ? `${rAvg.toFixed(0)} ms` : 'Prêt (0 panne)';
    $('sup-alerts-total').textContent = String(state.agentAlertsTotal);
    $('sup-uptime').textContent = `Mode : ${state.connMode === 'live' ? `LIVE (${state.backendModeLabel})` : 'SIMULATION'}`;

    $('chart-lat-samples').textContent = `${state.telemetryHistory.length} échantillons`;
    $('chart-cong-now').textContent = `${computeAvgCongestion(false).toFixed(1)}% moy.`;

    drawDualLineChart(
      $('canvas-latency'),
      state.telemetryHistory.map((p) => p.apiMs),
      state.telemetryHistory.map((p) => p.preemptMs),
      { colorA: '#38bdf8', labelA: 'API /nodes', colorB: '#10b981', labelB: 'Préemption E2E', unit: 'ms', minMax: 40 }
    );
    drawDualLineChart(
      $('canvas-congestion'),
      state.telemetryHistory.map((p) => p.avgCong),
      state.telemetryHistory.map((p) => p.bhnsCong),
      { colorA: '#f59e0b', labelA: 'Réseau global', colorB: '#a78bfa', labelB: 'Corridor BHNS', unit: '%', fixedMax: 100 }
    );

    const defs = [
      { key: 'NORMAL', label: 'NORMAL (Feux SPaT)', color: '#64748b' },
      { key: 'GREEN_WAVE', label: 'GREEN_WAVE (Vert forcé)', color: '#10b981' },
      { key: 'FLUSHING', label: 'FLUSHING (Pré-vidage)', color: '#f59e0b' },
      { key: 'PASSIVE_RADAR', label: 'PASSIVE_RADAR (Ronds-points)', color: '#38bdf8' },
      { key: 'CRASHED', label: 'CRASHED (En panne)', color: '#f43f5e' },
    ];
    const total = Math.max(1, state.nodes.length);
    $('state-bars').innerHTML = defs.map((d) => {
      const cnt = state.nodes.filter((n) => (n.status === 'CRASHED' ? 'CRASHED' : n.light_state) === d.key).length;
      const pct = (cnt / total) * 100;
      return `
        <div class="sbar-row">
          <div class="sbar-top"><span>${d.label}</span><strong>${cnt} / ${state.nodes.length}</strong></div>
          <div class="sbar-track"><div class="sbar-fill" style="width:${pct}%;background:${d.color}"></div></div>
        </div>`;
    }).join('');

    if (!state.lastPromText || state.connMode !== 'live') {
      state.lastPromText = buildSyntheticPrometheus();
    }
    $('prom-output').textContent = state.lastPromText;
  }

  function drawDualLineChart(canvas, seriesA, seriesB, opts) {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(260, Math.round(rect.width || 540));
    const h = 210;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    ctx.fillStyle = '#060b13';
    ctx.fillRect(0, 0, w, h);

    const pad = { top: 26, right: 16, bottom: 24, left: 42 };
    const cw = w - pad.left - pad.right;
    const ch = h - pad.top - pad.bottom;

    const peak = opts.fixedMax || Math.max(opts.minMax || 20, ...seriesA, ...seriesB) * 1.18;

    // Grid horizontal lines
    ctx.strokeStyle = 'rgba(148,163,184,0.12)';
    ctx.lineWidth = 1;
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillStyle = '#64748b';
    for (let i = 0; i <= 4; i++) {
      const y = pad.top + (ch * i) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + cw, y);
      ctx.stroke();
      const val = peak * (1 - i / 4);
      ctx.textAlign = 'right';
      ctx.fillText(`${val.toFixed(0)}${opts.unit}`, pad.left - 6, y + 3);
    }

    const plot = (data, color, fillAlpha) => {
      if (data.length < 2) return;
      const step = cw / Math.max(1, MAX_HISTORY_POINTS - 1);
      const startX = pad.left + (MAX_HISTORY_POINTS - data.length) * step;

      ctx.beginPath();
      data.forEach((v, idx) => {
        const x = startX + idx * step;
        const y = pad.top + ch - Math.min(1, Math.max(0, v / peak)) * ch;
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.stroke();

      // Subtle gradient area
      ctx.lineTo(startX + (data.length - 1) * step, pad.top + ch);
      ctx.lineTo(startX, pad.top + ch);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + ch);
      grad.addColorStop(0, fillAlpha);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grad;
      ctx.fill();
    };

    plot(seriesA, opts.colorA, opts.colorA + '28');
    plot(seriesB, opts.colorB, opts.colorB + '22');

    // Legend header inside canvas (useful for PNG export!)
    ctx.textAlign = 'left';
    const lastA = seriesA.length ? seriesA[seriesA.length - 1].toFixed(1) : '--';
    const lastB = seriesB.length ? seriesB[seriesB.length - 1].toFixed(1) : '--';
    ctx.fillStyle = opts.colorA;
    ctx.fillRect(pad.left, 9, 9, 3);
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(`${opts.labelA}: ${lastA} ${opts.unit}`, pad.left + 13, 13);
    ctx.fillStyle = opts.colorB;
    ctx.fillRect(pad.left + 175, 9, 9, 3);
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(`${opts.labelB}: ${lastB} ${opts.unit}`, pad.left + 188, 13);
  }

  function buildSyntheticPrometheus() {
    const online = state.nodes.filter((n) => n.status !== 'CRASHED').length;
    const total = state.nodes.length;
    const gw = state.nodes.filter((n) => n.light_state === 'GREEN_WAVE').length;
    const fl = state.nodes.filter((n) => n.light_state === 'FLUSHING').length;
    return [
      '# HELP junction_online_nodes Number of online Agadir junctions',
      '# TYPE junction_online_nodes gauge',
      `junction_online_nodes ${online}`,
      '# HELP junction_total_nodes Total configured Agadir junctions',
      '# TYPE junction_total_nodes gauge',
      `junction_total_nodes ${total}`,
      '# HELP junction_crashed_nodes Number of crashed Agadir junctions',
      '# TYPE junction_crashed_nodes gauge',
      `junction_crashed_nodes ${total - online}`,
      '# HELP junction_green_wave_nodes Active GREEN_WAVE junctions',
      '# TYPE junction_green_wave_nodes gauge',
      `junction_green_wave_nodes ${gw}`,
      '# HELP junction_flushing_nodes Active FLUSHING junctions',
      '# TYPE junction_flushing_nodes gauge',
      `junction_flushing_nodes ${fl}`,
      '# HELP agadir_junction_commands_total Total corridor commands processed',
      '# TYPE agadir_junction_commands_total counter',
      `agadir_junction_commands_total{service="junction-service"} ${state.commandsTotal}`,
      '# HELP agadir_junction_crash_events_total Total fault injection events',
      '# TYPE agadir_junction_crash_events_total counter',
      `agadir_junction_crash_events_total{service="junction-service"} ${state.crashTotal}`,
      '# HELP agadir_junction_agent_alerts_total Total roundabout agent alerts emitted',
      '# TYPE agadir_junction_agent_alerts_total counter',
      `agadir_junction_agent_alerts_total{service="junction-service"} ${state.agentAlertsTotal}`,
    ].join('\n');
  }

  function renderEventsTable() {
    $('q-cnt-cmd').textContent = state.queueCounts['corridor.commands'];
    $('q-cnt-gps').textContent = state.queueCounts['iot.gps'];
    $('q-cnt-traffic').textContent = state.queueCounts['iot.traffic'];
    $('q-cnt-sys').textContent = state.queueCounts['system.events'];

    const q = state.evSearch.trim().toLowerCase();
    const list = state.events.filter((ev) => {
      if (state.evQueueFilter !== 'all' && ev.queue !== state.evQueueFilter) return false;
      if (state.evSevFilter !== 'all' && ev.severity !== state.evSevFilter) return false;
      if (q && !`${ev.type} ${ev.node_id} ${ev.ambulance_id || ''} ${ev.message}`.toLowerCase().includes(q)) return false;
      return true;
    });

    const qCls = (qn) => qn === 'corridor.commands' ? 'cmd' : qn === 'iot.gps' ? 'gps' : qn === 'iot.traffic' ? 'traffic' : 'sys';

    $('events-table-body').innerHTML = list.map((ev) => `
      <tr>
        <td class="mono-xs">${esc(ev.ts)}</td>
        <td><span class="q-badge ${qCls(ev.queue)}">${esc(ev.queue)}</span></td>
        <td><span class="state-pill ${esc(ev.type === 'NODE_CRASH' || ev.type === 'SECTOR_BLACKOUT' || ev.type === 'NO_ROUTE' ? 'CRASHED' : ev.type === 'GREEN_WAVE' || ev.type === 'NODE_RECOVER' || ev.type === 'ARRIVED' ? 'GREEN_WAVE' : ev.type === 'FLUSHING' || ev.type === 'AGENT_ALERT' || ev.type === 'REROUTE' || ev.type === 'MATCH_DAY' ? 'FLUSHING' : 'PASSIVE_RADAR')}">${esc(ev.type)}</span></td>
        <td>${ev.node_id && ev.node_id.startsWith('N') ? `<button class="link-btn mono-xs" data-focus-node="${esc(ev.node_id)}">${esc(ev.node_id)}</button>` : '<span class="mono-xs">SYSTEM</span>'}</td>
        <td class="mono-xs">${ev.ambulance_id ? esc(ev.ambulance_id) : '—'}</td>
        <td>${esc(ev.message)}</td>
      </tr>`).join('') || '<tr><td colspan="6" class="empty-hint">Aucun événement pour ce filtre.</td></tr>';
  }

  // --------------------------------------------------------------------------
  // Exports CSV & PNG pour le rapport académique (Section D)
  // --------------------------------------------------------------------------
  function exportMetricsCsv() {
    const header = 'timestamp,api_latency_ms,preempt_latency_ms,dijkstra_ms,recovery_ms,avg_congestion_pct,bhns_congestion_pct,online_nodes,crashed_nodes,green_wave_nodes,flushing_nodes,agent_alerts,match_day';
    const rows = state.telemetryHistory.map((p) =>
      [p.ts, p.apiMs, p.preemptMs, p.dijkstraMs, p.recoveryMs, p.avgCong, p.bhnsCong, p.online, p.crashed, p.greenWave, p.flushing, p.agentAlerts, p.matchDay].join(',')
    );
    const blob = new Blob(['\uFEFF' + [header, ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `agadir_onde_verte_metrics_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast(`CSV exporté (${rows.length} échantillons)`, 'success');
  }

  function exportLatencyPng() {
    const canvas = $('canvas-latency');
    if (!canvas) return;
    renderSupervision();
    const url = canvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = url;
    a.download = `agadir_latency_chart_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`;
    a.click();
    toast('Graphique de latence exporté en PNG', 'success');
  }

  // --------------------------------------------------------------------------
  // Navigation & écouteurs d'événements DOM
  // --------------------------------------------------------------------------
  function switchTab(tabKey) {
    state.activeTab = tabKey;
    document.querySelectorAll('.nav-tab').forEach((b) => {
      const act = b.dataset.tab === tabKey;
      b.classList.toggle('active', act);
      b.setAttribute('aria-selected', String(act));
    });
    document.querySelectorAll('.tab-view').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `view-${tabKey}`);
    });
    if (tabKey === 'map' && map) {
      setTimeout(() => map.invalidateSize(), 60);
    } else if (tabKey === 'supervision') {
      pollPrometheusMetrics();
      setTimeout(renderSupervision, 40);
    } else {
      refreshUI();
    }
  }

  function bindUIEvents() {
    document.querySelectorAll('.nav-tab').forEach((b) => {
      b.addEventListener('click', () => switchTab(b.dataset.tab));
    });
    $('btn-goto-events')?.addEventListener('click', () => switchTab('events'));

    // Match-Day (header + dock)
    $('btn-matchday-top')?.addEventListener('click', toggleMatchDay);
    $('btn-matchday-dock')?.addEventListener('click', toggleMatchDay);

    // Config popover
    const pop = $('config-popover');
    $('btn-conn-config')?.addEventListener('click', () => {
      $('cfg-junction-url').value = state.config.junctionUrl;
      $('cfg-routing-url').value = state.config.routingUrl;
      $('cfg-api-key').value = state.config.apiKey;
      $('cfg-send-commands').checked = state.config.relayCommands;
      pop.classList.toggle('hidden');
    });
    $('btn-close-config')?.addEventListener('click', () => pop.classList.add('hidden'));
    $('btn-cfg-reset')?.addEventListener('click', () => {
      $('cfg-junction-url').value = state.integrationEndpoints?.junction || 'http://localhost:8001';
      $('cfg-routing-url').value = state.integrationEndpoints?.routing || 'http://localhost:8000';
      $('cfg-api-key').value = DEFAULT_API_KEY;
      $('cfg-send-commands').checked = true;
    });
    $('btn-cfg-save')?.addEventListener('click', async () => {
      saveConfig({
        junctionUrl: $('cfg-junction-url').value,
        routingUrl: $('cfg-routing-url').value,
        apiKey: $('cfg-api-key').value,
        relayCommands: $('cfg-send-commands').checked,
      });
      const ok = await pollJunctionNodes();
      if (state.integrationEndpoints) await pollCoordinator();
      const offlineMessage = state.integrationEndpoints
        ? 'Service de carrefours injoignable'
        : 'Backend injoignable — mode simulation actif';
      toast(ok ? 'Connecté à junction-service !' : offlineMessage, ok ? 'success' : 'info');
      pop.classList.add('hidden');
    });

    // Outils carte
    const stage = $('view-map').querySelector('.map-stage');
    $('btn-toggle-dock')?.addEventListener('click', (ev) => {
      const collapsed = stage.classList.toggle('dock-collapsed');
      ev.currentTarget.classList.toggle('active', !collapsed);
    });
    $('btn-fit-map')?.addEventListener('click', () => {
      state.followingAmbId = null;
      fitAgadirBounds();
    });
    $('btn-zoom-in')?.addEventListener('click', () => map?.zoomIn());
    $('btn-zoom-out')?.addEventListener('click', () => map?.zoomOut());
    $('btn-open-inspector')?.addEventListener('click', () => {
      if (stage.classList.contains('drawer-open')) closeFsmDrawer();
      else openFsmDrawer(state.selectedNodeId || (
        state.integrationEndpoints ? state.nodes[0]?.id : 'N07_AV_HASSAN_II'
      ));
    });
    $('btn-close-fsm')?.addEventListener('click', closeFsmDrawer);

    // Fonds de carte
    document.querySelectorAll('.bm-btn').forEach((b) => {
      b.addEventListener('click', () => switchBasemap(b.dataset.basemap));
    });

    // Couches
    $('lyr-traffic')?.addEventListener('change', (ev) => {
      state.layers.traffic = ev.target.checked;
      trafficOverlay?.setEnabled(state.layers.traffic);
    });
    $('lyr-congestion')?.addEventListener('change', (ev) => {
      state.layers.congestion = ev.target.checked;
      updateRoadStyles();
    });
    $('lyr-bhns')?.addEventListener('change', (ev) => {
      state.layers.bhns = ev.target.checked;
      updateRoadStyles();
    });
    $('lyr-labels')?.addEventListener('change', (ev) => {
      state.layers.labels = ev.target.checked;
      $('map').classList.toggle('labels-hidden', !state.layers.labels);
    });

    // Vitesse & pause simulation
    $('btn-sim-pause')?.addEventListener('click', (ev) => {
      state.simPaused = !state.simPaused;
      ev.currentTarget.textContent = state.simPaused ? '▶' : '⏸';
      ev.currentTarget.classList.toggle('active', state.simPaused);
    });
    document.querySelectorAll('[data-speed]').forEach((b) => {
      b.addEventListener('click', () => {
        state.simSpeed = Number(b.dataset.speed) || 1;
        document.querySelectorAll('[data-speed]').forEach((x) => x.classList.toggle('active', x === b));
      });
    });

    // Dispatch ambulances
    $('btn-dispatch-p1')?.addEventListener('click', () => dispatchAmbulance('SAMU-1', 1));
    $('btn-dispatch-p2')?.addEventListener('click', () => dispatchAmbulance('SAMU-2', 2));

    // Suivre ambulance (délégation)
    $('amb-list')?.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-follow]');
      if (!btn) return;
      const id = btn.dataset.follow;
      state.followingAmbId = state.followingAmbId === id ? null : id;
      refreshUI();
    });

    // Blackout & Reset
    document.querySelectorAll('[data-blackout]').forEach((b) => {
      b.addEventListener('click', () => executeBlackout(b.dataset.blackout));
    });
    $('btn-reset-all')?.addEventListener('click', executeResetAll);
    $('btn-reset-table')?.addEventListener('click', executeResetAll);

    // Commandes inspecteur FSM
    document.querySelectorAll('[data-node-cmd]').forEach((b) => {
      b.addEventListener('click', () => {
        if (state.selectedNodeId) executeNodeCommand(state.selectedNodeId, b.dataset.nodeCmd, 'OPERATOR', 1, false);
      });
    });
    $('btn-fsm-toggle-fault')?.addEventListener('click', () => {
      if (!state.selectedNodeId) return;
      const node = state.nodesMap.get(state.selectedNodeId);
      if (node?.status === 'CRASHED') executeRecoverNode(node.id);
      else executeCrashNode(node.id);
    });

    // Filtres tableau carrefours
    $('node-filter-pills')?.addEventListener('click', (ev) => {
      const pill = ev.target.closest('[data-nfilter]');
      if (!pill) return;
      state.nodeFilter = pill.dataset.nfilter;
      $('node-filter-pills').querySelectorAll('.pill').forEach((p) => p.classList.toggle('active', p === pill));
      renderJunctionsTable();
    });
    $('node-search')?.addEventListener('input', (ev) => {
      state.nodeSearch = ev.target.value;
      renderJunctionsTable();
    });
    $('nodes-table-body')?.addEventListener('click', (ev) => {
      const cmdBtn = ev.target.closest('[data-tbl-cmd]');
      if (cmdBtn) {
        executeNodeCommand(cmdBtn.dataset.id, cmdBtn.dataset.tblCmd, 'OPERATOR', 1, false);
        return;
      }
      const crBtn = ev.target.closest('[data-tbl-crash]');
      if (crBtn) { executeCrashNode(crBtn.dataset.tblCrash); return; }
      const rcBtn = ev.target.closest('[data-tbl-recover]');
      if (rcBtn) { executeRecoverNode(rcBtn.dataset.tblRecover); return; }
      const insBtn = ev.target.closest('[data-tbl-inspect]');
      if (insBtn) {
        switchTab('map');
        const node = state.nodesMap.get(insBtn.dataset.tblInspect);
        if (node && map) map.panTo([node.lat, node.lng]);
        openFsmDrawer(insBtn.dataset.tblInspect);
      }
    });

    // Cliquer sur un nœud dans les événements
    const handleNodeFocus = (ev) => {
      const el = ev.target.closest('[data-focus-node]');
      if (!el) return;
      const nid = el.dataset.focusNode;
      if (!nid || !state.nodesMap.has(nid)) return;
      switchTab('map');
      const node = state.nodesMap.get(nid);
      if (map) map.panTo([node.lat, node.lng]);
      openFsmDrawer(nid);
    };
    $('mini-events')?.addEventListener('click', handleNodeFocus);
    $('events-table-body')?.addEventListener('click', handleNodeFocus);

    // Supervision exports
    $('btn-export-csv')?.addEventListener('click', exportMetricsCsv);
    $('btn-export-png')?.addEventListener('click', exportLatencyPng);
    $('btn-refresh-prom')?.addEventListener('click', pollPrometheusMetrics);

    // Filtres RabbitMQ
    $('ev-queue-pills')?.addEventListener('click', (ev) => {
      const pill = ev.target.closest('[data-qfilter]');
      if (!pill) return;
      state.evQueueFilter = pill.dataset.qfilter;
      $('ev-queue-pills').querySelectorAll('.pill').forEach((p) => p.classList.toggle('active', p === pill));
      renderEventsTable();
    });
    $('ev-sev-filter')?.addEventListener('change', (ev) => {
      state.evSevFilter = ev.target.value;
      renderEventsTable();
    });
    $('ev-search')?.addEventListener('input', (ev) => {
      state.evSearch = ev.target.value;
      renderEventsTable();
    });
    $('btn-events-pause')?.addEventListener('click', (ev) => {
      state.eventsPaused = !state.eventsPaused;
      ev.currentTarget.textContent = state.eventsPaused ? '▶ Reprendre flux' : '⏸ Pause flux';
    });
    $('btn-events-clear')?.addEventListener('click', () => {
      state.events = [];
      renderEventsTable();
      renderMiniEvents();
    });

    // Touche Escape ferme le tiroir / popover
    window.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        pop.classList.add('hidden');
        closeFsmDrawer();
      }
    });
    window.addEventListener('resize', () => {
      if (state.activeTab === 'supervision') renderSupervision();
    });
  }

  // --------------------------------------------------------------------------
  // Amorçage
  // --------------------------------------------------------------------------
  async function bootstrap() {
    bindUIEvents();
    initMap();
    const loadRoadGeometries = fetch('assets/road_geometries.json')
      .then((resp) => resp.json())
      .catch(() => null);
    try {
      const { resp } = await apiFetch('integration-mode', {}, 1200);
      if (resp.ok && resp.headers.get('content-type')?.includes('application/json')) {
        const endpoints = await resp.json();
        if (endpoints.junction && endpoints.routing) state.integrationEndpoints = endpoints;
      }
    } catch { /* Standalone deployment */ }

    const roadGeometries = await loadRoadGeometries;
    if (roadGeometries?.edges) state.roadGeoms = roadGeometries;

    if (state.integrationEndpoints) {
      state.config.junctionUrl = state.integrationEndpoints.junction;
      state.config.routingUrl = state.integrationEndpoints.routing;
      $('btn-dispatch-p1').textContent = '+ Départ P1';
      for (const control of document.querySelectorAll('[data-simulation-only]')) {
        control.classList.add('hidden');
      }
      await pollJunctionNodes();
      await Promise.all([pollCoordinator(), pollJunctionEvents()]);
      setInterval(pollJunctionNodes, 1100);
      setInterval(pollCoordinator, 1300);
      setInterval(pollJunctionEvents, 2000);
      setInterval(pollPrometheusMetrics, 3200);
      return;
    }

    const baseNet = await fetch('assets/network_fallback.json')
      .then((resp) => resp.json())
      .catch(() => ({ nodes: [], edges: [] }));
    const nowSec = Date.now() / 1000;

    state.nodes = (baseNet.nodes || []).map((n) => {
      const isRb = n.node_type === 'UNSIGNALIZED_ROUNDABOUT';
      const obj = {
        ...n,
        status: 'ONLINE',
        light_state: isRb ? 'PASSIVE_RADAR' : 'NORMAL',
        spat_phase: isRb ? 'PASSIVE_RADAR' : 'RED',
        spatPhase: isRb ? 'PASSIVE_RADAR' : 'RED',
        phase_remaining_s: 12,
        preempted: false,
        queue_vehicles: Math.floor(3 + Math.random() * 7),
        heartbeat_alive: true,
        heartbeat_ttl: 3,
        lock_owner: null,
        lock_priority: null,
        agent_alert: false,
        incoming_congestion: 26,
        recent_transitions: [],
        _spatOffset: n.spat_offset_s || 0,
        _expiresAt: null,
      };
      const sp = computeLocalSpat(obj, nowSec);
      obj.spat_phase = sp.phase;
      obj.spatPhase = sp.phase;
      obj.phase_remaining_s = sp.rem;
      return obj;
    });
    state.nodesMap = new Map(state.nodes.map((n) => [n.id, n]));

    state.edges = (baseNet.edges || []).map((e) => ({
      ...e,
      congestion: Math.round((18 + Math.random() * 24) * 10) / 10,
      bhns_busy: false,
      _simBhns: false,
    }));
    state.edgeByKey = new Map(state.edges.map((e) => [`${e.from}->${e.to}`, e]));
    recomputeIncomingCongestion();

    buildRoadLayers();
    buildNodeMarkers();
    fitAgadirBounds();

    // Tente connexion immédiate au Junction Service (:8001)
    const liveOk = await pollJunctionNodes();
    if (liveOk) await pollJunctionEvents();
    else {
      addEvent({
        queue: 'system.events',
        type: 'STANDALONE_SIM',
        severity: 'info',
        node_id: 'SYSTEM',
        message: 'Mode simulation autonome actif (15 intersections + Dijkstra + trafic 60fps).',
      });
    }

    // Lance les bus BHNS et 2 ambulances SAMU actives dès l'ouverture
    seedBHNSBuses();
    dispatchAmbulance('SAMU-1', 1);
    dispatchAmbulance('SAMU-2', 2);
    syncVehicleMarkers();
    sampleTelemetryPoint();
    refreshUI();

    // Boucles de synchronisation backend
    setInterval(pollJunctionNodes, 1100);
    setInterval(pollJunctionEvents, 2000);
    setInterval(() => {
      if (state.activeTab === 'supervision') pollPrometheusMetrics();
    }, 3200);

    requestAnimationFrame(stepSimulation);
  }

  document.addEventListener('DOMContentLoaded', bootstrap);
})();
