/* ==========================================================================
   AGADIR LIVING TRAFFIC & GREEN-WAVE CORRIDOR ENGINE v3.0 (60fps HTML5 Canvas)
   - Dual-carriageway right-hand lane civilian traffic (~96 vehicles incl.
     authentic orange Agadir Petit Taxis) scaling dynamically with map zoom
   - Realistic queue formation with glowing red brake lights at RED SPaT signals
   - Rapid corridor flushing on AMBER_FLUSHING / PREEMPT_GREEN
   - Emergency "Couloir de Secours" pull-over + blinking hazards when an
     ambulance overtakes on the same street
   - Live animated directional Green-Wave (emerald) & Pre-Clear (amber) chevrons
   ========================================================================== */

(() => {
  'use strict';

  class LivingTrafficOverlay {
    constructor(map, stateProvider) {
      this.map = map;
      this.getState = stateProvider;
      this.enabled = true;
      this.vehicles = [];
      this.canvas = null;
      this.ctx = null;
      this.rafId = null;
      this.lastFrameTs = 0;
      this.wavePhase = 0;
      this._edgeLengthsCache = new Map();

      this._initCanvasLayer();
    }

    _initCanvasLayer() {
      const pane = this.map.createPane('trafficParticlesPane');
      pane.style.zIndex = '436';
      pane.style.pointerEvents = 'none';

      this.canvas = document.createElement('canvas');
      this.canvas.style.position = 'absolute';
      this.canvas.style.top = '0';
      this.canvas.style.left = '0';
      this.canvas.style.pointerEvents = 'none';
      pane.appendChild(this.canvas);
      this.ctx = this.canvas.getContext('2d');

      const syncSize = () => this._resizeCanvas();
      this.map.on('resize move zoom viewreset zoomend moveend', syncSize);
      this._resizeCanvas();
      this._startLoop();
    }

    _resizeCanvas() {
      if (!this.canvas || !this.map) return;
      const size = this.map.getSize();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const topLeft = this.map.containerPointToLayerPoint([0, 0]);
      L.DomUtil.setPosition(this.canvas, topLeft);
      const targetW = Math.max(1, Math.round(size.x * dpr));
      const targetH = Math.max(1, Math.round(size.y * dpr));
      if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
        this.canvas.width = targetW;
        this.canvas.height = targetH;
        this.canvas.style.width = `${size.x}px`;
        this.canvas.style.height = `${size.y}px`;
      }
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    setEnabled(flag) {
      const next = Boolean(flag);
      if (this.enabled === next) return;
      this.enabled = next;
      if (this.enabled) {
        this.lastFrameTs = 0;
        if (!this.rafId) this._startLoop();
      } else if (this.ctx && this.canvas) {
        if (this.rafId) cancelAnimationFrame(this.rafId);
        this.rafId = null;
        const size = this.map.getSize();
        this.ctx.clearRect(0, 0, size.x, size.y);
      }
    }

    seedVehicles(edgesList) {
      if (!Array.isArray(edgesList) || edgesList.length === 0) return;
      const targetCount = 96;
      if (this.vehicles.length >= targetCount) return;

      // Urban Agadir vehicle palette (includes authentic coral-orange Agadir Petit Taxis!)
      const palette = [
        { body: '#f8fafc', roof: '#cbd5e1', taxi: false }, // Pearl white
        { body: '#e2e8f0', roof: '#94a3b8', taxi: false }, // Silver
        { body: '#ea580c', roof: '#ffffff', taxi: true },  // Petit Taxi Agadir (orange + white roof!)
        { body: '#38bdf8', roof: '#0284c7', taxi: false }, // Atlantic blue
        { body: '#cbd5e1', roof: '#64748b', taxi: false }, // Metallic grey
        { body: '#fbbf24', roof: '#b45309', taxi: false }, // Sand gold
        { body: '#f1f5f9', roof: '#94a3b8', taxi: false }, // Crisp white
      ];

      while (this.vehicles.length < targetCount) {
        const edge = edgesList[Math.floor(Math.random() * edgesList.length)];
        const style = palette[Math.floor(Math.random() * palette.length)];
        this.vehicles.push({
          u: edge.from,
          v: edge.to,
          progress: Math.random() * 0.88,
          baseSpeed: 0.048 + Math.random() * 0.036,
          bodyColor: style.body,
          roofColor: style.roof,
          isTaxi: style.taxi,
          stopped: false,
          yielding: false,
          lateralPull: 0,
        });
      }
    }

    _getCumulativePoly(u, v, coords) {
      if (!coords || coords.length < 2) return null;
      const key = `${u}->${v}:${coords.length}`;
      let cached = this._edgeLengthsCache.get(key);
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
        this._edgeLengthsCache.set(key, cached);
      }
      return cached;
    }

    _sampleAlongArc(u, v, coords, t) {
      const poly = this._getCumulativePoly(u, v, coords);
      if (!poly) return null;
      const clamped = Math.max(0, Math.min(1, t));
      const targetDist = clamped * poly.total;
      const { cum } = poly;

      let lo = 0;
      let hi = cum.length - 2;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (cum[mid] <= targetDist) lo = mid;
        else hi = mid - 1;
      }
      const span = Math.max(0.001, cum[lo + 1] - cum[lo]);
      const frac = Math.max(0, Math.min(1, (targetDist - cum[lo]) / span));
      const p0 = coords[lo];
      const p1 = coords[lo + 1];
      return {
        lat: p0[0] + (p1[0] - p0[0]) * frac,
        lng: p0[1] + (p1[1] - p0[1]) * frac,
        p0,
        p1,
        totalM: poly.total,
      };
    }

    _pickNextEdge(currNodeId, prevNodeId, edgesList) {
      const outgoing = edgesList.filter((e) => e.from === currNodeId && e.to !== prevNodeId);
      const pool = outgoing.length > 0 ? outgoing : edgesList.filter((e) => e.from === currNodeId);
      if (!pool.length) return null;
      return pool[Math.floor(Math.random() * pool.length)];
    }

    _drawCorridorChevrons(ctx, size, st, nowSec) {
      if (!Array.isArray(st.ambulances)) return;
      const zoom = this.map.getZoom();
      const chevScale = Math.max(0.75, Math.min(1.5, (zoom - 12.2) * 0.28 + 0.78));

      for (const amb of st.ambulances) {
        if (!amb || !['EN_ROUTE', 'YIELDING_MUTEX'].includes(amb.status)) continue;
        const path = amb.path || [];
        const idx = Number(amb.current_index || 0);
        if (path.length < 2 || idx >= path.length - 1) continue;

        // Hop 1: GREEN_WAVE active segment (from ambulance's current position -> next_node)
        const hop1From = path[idx];
        const hop1To = path[idx + 1];
        const startT = Math.max(0, Math.min(0.92, Number(amb.renderProgress ?? amb.hop_progress ?? 0)));
        this._strokeFlowChevrons(
          ctx,
          size,
          hop1From,
          hop1To,
          st.getOrientedEdgeCoords(hop1From, hop1To),
          startT,
          1.0,
          amb.status === 'YIELDING_MUTEX' ? 'rgba(251, 191, 36, 0.92)' : 'rgba(16, 185, 129, 0.95)',
          chevScale,
          nowSec * 0.42
        );

        // Hop 2: AMBER_FLUSHING pre-clearing segment (next_node -> +2)
        if (idx + 2 < path.length) {
          const hop2From = path[idx + 1];
          const hop2To = path[idx + 2];
          this._strokeFlowChevrons(
            ctx,
            size,
            hop2From,
            hop2To,
            st.getOrientedEdgeCoords(hop2From, hop2To),
            0.04,
            0.96,
            'rgba(245, 158, 11, 0.90)',
            chevScale * 0.92,
            nowSec * 0.34
          );
        }
      }
    }

    _strokeFlowChevrons(ctx, size, u, v, coords, tStart, tEnd, color, scale, phaseShift) {
      if (!coords || coords.length < 2 || tEnd - tStart < 0.08) return;
      const poly = this._getCumulativePoly(u, v, coords);
      if (!poly) return;

      const spacingM = 135;
      const count = Math.max(2, Math.min(14, Math.floor(poly.total / spacingM)));
      const step = 1 / count;
      const offset = (phaseShift % 1) * step;

      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.2 * scale;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';

      for (let t = offset; t <= tEnd; t += step) {
        if (t < tStart + 0.03) continue;
        const s = this._sampleAlongArc(u, v, coords, t);
        if (!s) continue;
        const pt = this.map.latLngToContainerPoint([s.lat, s.lng]);
        if (pt.x < -20 || pt.y < -20 || pt.x > size.x + 20 || pt.y > size.y + 20) continue;

        const a = this.map.latLngToContainerPoint(s.p0);
        const b = this.map.latLngToContainerPoint(s.p1);
        const ang = Math.atan2(b.y - a.y, b.x - a.x);

        ctx.save();
        ctx.translate(pt.x, pt.y);
        ctx.rotate(ang);
        const arm = 4.6 * scale;
        ctx.beginPath();
        ctx.moveTo(-arm, -arm * 0.78);
        ctx.lineTo(arm * 0.55, 0);
        ctx.lineTo(-arm, arm * 0.78);
        ctx.stroke();
        ctx.restore();
      }
      ctx.restore();
    }

    _startLoop() {
      const tick = (now) => {
        if (!this.enabled) {
          this.rafId = null;
          return;
        }
        this.rafId = requestAnimationFrame(tick);
        if (!this.lastFrameTs) this.lastFrameTs = now;
        const dt = Math.min(0.075, (now - this.lastFrameTs) / 1000);
        this.lastFrameTs = now;
        const nowSec = now / 1000;

        if (!this.ctx || !this.map) return;
        const st = this.getState();
        if (!st || !st.edgesList || !st.edgesList.length) return;

        if (this.vehicles.length === 0) {
          this.seedVehicles(st.edgesList);
        }

        const size = this.map.getSize();
        const topLeft = this.map.containerPointToLayerPoint([0, 0]);
        L.DomUtil.setPosition(this.canvas, topLeft);
        this.ctx.clearRect(0, 0, size.x, size.y);

        // 1. Draw live animated Green-Wave & Pre-Clearing corridor chevrons first
        this._drawCorridorChevrons(this.ctx, size, st, nowSec);

        const zoom = this.map.getZoom();
        const carScale = Math.max(0.68, Math.min(1.85, Math.pow(1.24, zoom - 13.6)));
        const laneOffsetPx = Math.max(2.6, Math.min(7.5, 3.8 * carScale));
        const speedMult = st.simPaused ? 0 : Math.max(0.25, Math.min(2.5, st.simSpeed || 1));

        // Build lookup of active ambulances by directed edge `(u->v)` for pull-over physics
        const ambByEdge = new Map();
        if (Array.isArray(st.ambulances)) {
          for (const amb of st.ambulances) {
            if (!amb || amb.status !== 'EN_ROUTE') continue;
            const path = amb.path || [];
            const idx = Number(amb.current_index || 0);
            if (idx < path.length - 1) {
              const ek = `${path[idx]}->${path[idx + 1]}`;
              ambByEdge.set(ek, Number(amb.renderProgress ?? amb.hop_progress ?? 0));
            }
          }
        }

        // Group civilian vehicles by directed edge for non-overlapping queue physics
        const byEdge = new Map();
        for (const car of this.vehicles) {
          const ek = `${car.u}->${car.v}`;
          if (!byEdge.has(ek)) byEdge.set(ek, []);
          byEdge.get(ek).push(car);
        }

        const blinkHazard = Math.floor(now / 240) % 2 === 0;

        for (const [ek, cars] of byEdge.entries()) {
          cars.sort((a, b) => b.progress - a.progress);
          const targetNode = st.nodesMap.get(cars[0].v);
          const spat = targetNode ? targetNode.spatPhase : 'GREEN';
          const isRedStop = spat === 'RED' || spat === 'CRASHED';
          const isFlushing = spat === 'AMBER_FLUSHING' || spat === 'PREEMPT_GREEN';
          const ambProg = ambByEdge.get(ek);

          const coords = st.getOrientedEdgeCoords(cars[0].u, cars[0].v);
          const poly = this._getCumulativePoly(cars[0].u, cars[0].v, coords);
          const edgeLenM = poly ? poly.total : 900;
          // Realistic ~18m spacing per queued car, clamped cleanly
          const minGap = Math.max(0.025, Math.min(0.085, 22 / edgeLenM));
          const stopLine = Math.max(0.78, 1 - 28 / edgeLenM);

          for (let i = 0; i < cars.length; i++) {
            const car = cars[i];
            const queueSlot = Math.max(0.35, stopLine - i * minGap);

            let blockedByLeader = false;
            if (i > 0 && cars[i - 1].progress - car.progress < minGap) {
              blockedByLeader = true;
            }

            // Check if an ambulance is approaching from behind on this exact road
            const ambApproaching =
              ambProg !== undefined &&
              car.progress >= ambProg - 0.04 &&
              car.progress <= ambProg + 0.28;
            car.yielding = ambApproaching;
            const targetPull = ambApproaching ? 3.4 * carScale : 0;
            car.lateralPull += (targetPull - car.lateralPull) * Math.min(1, dt * 8);

            if (isRedStop && car.progress >= queueSlot && car.progress <= stopLine + 0.03) {
              car.stopped = true;
            } else if (blockedByLeader && cars[i - 1].stopped) {
              car.stopped = true;
            } else {
              car.stopped = false;
              // Normalize speed by real road length (~42-55 km/h urban speed!)
              const lengthFactor = Math.max(0.45, Math.min(1.65, 950 / edgeLenM));
              const boost = isFlushing ? 2.15 : ambApproaching ? 0.45 : st.surgeMode ? 0.52 : 1.0;
              const gapThrottle = blockedByLeader ? 0.3 : 1.0;
              car.progress += car.baseSpeed * lengthFactor * boost * gapThrottle * speedMult * dt;
            }

            if (car.progress >= 1.0) {
              const nextEdge = this._pickNextEdge(car.v, car.u, st.edgesList);
              if (nextEdge) {
                car.u = nextEdge.from;
                car.v = nextEdge.to;
                car.progress = 0.02;
                car.stopped = false;
              } else {
                car.progress = 0.02;
              }
            }

            const sample = this._sampleAlongArc(car.u, car.v, coords, car.progress);
            if (!sample) continue;

            const pt = this.map.latLngToContainerPoint([sample.lat, sample.lng]);
            if (pt.x < -24 || pt.y < -24 || pt.x > size.x + 24 || pt.y > size.y + 24) continue;

            const a = this.map.latLngToContainerPoint(sample.p0);
            const b = this.map.latLngToContainerPoint(sample.p1);
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const segPix = Math.hypot(dx, dy) || 1;
            const ux = dx / segPix;
            const uy = dy / segPix;
            const angle = Math.atan2(dy, dx);

            // Offset to RIGHT-HAND lane: clockwise 90 deg in screen space is (-uy, ux)
            const rightShift = laneOffsetPx + car.lateralPull;
            const drawX = pt.x - uy * rightShift;
            const drawY = pt.y + ux * rightShift;

            const ctx = this.ctx;
            ctx.save();
            ctx.translate(drawX, drawY);
            ctx.rotate(angle);

            const halfL = 4.4 * carScale;
            const halfW = 2.05 * carScale;

            // Subtle headlight cone on dark/satellite map layers
            if (st.isDarkBasemap && !car.stopped) {
              const grad = ctx.createLinearGradient(halfL, 0, halfL + 11 * carScale, 0);
              grad.addColorStop(0, 'rgba(254, 249, 195, 0.34)');
              grad.addColorStop(1, 'rgba(254, 249, 195, 0)');
              ctx.fillStyle = grad;
              ctx.beginPath();
              ctx.moveTo(halfL, -halfW * 0.7);
              ctx.lineTo(halfL + 11 * carScale, -halfW * 2.0);
              ctx.lineTo(halfL + 11 * carScale, halfW * 2.0);
              ctx.lineTo(halfL, halfW * 0.7);
              ctx.closePath();
              ctx.fill();
            }

            // Soft drop shadow
            ctx.fillStyle = 'rgba(9, 18, 28, 0.42)';
            ctx.beginPath();
            ctx.roundRect(-halfL + 0.6, -halfW + 0.8, halfL * 2, halfW * 2, 1.4 * carScale);
            ctx.fill();

            // Car chassis
            ctx.fillStyle = car.bodyColor;
            ctx.strokeStyle = 'rgba(15, 23, 42, 0.65)';
            ctx.lineWidth = 0.65;
            ctx.beginPath();
            ctx.roundRect(-halfL, -halfW, halfL * 2, halfW * 2, 1.4 * carScale);
            ctx.fill();
            ctx.stroke();

            // Roof & dark windshield
            ctx.fillStyle = '#1e293b';
            ctx.fillRect(-halfL * 0.45, -halfW * 0.74, halfL * 1.1, halfW * 1.48);
            ctx.fillStyle = car.roofColor;
            ctx.fillRect(-halfL * 0.32, -halfW * 0.66, halfL * 0.62, halfW * 1.32);

            // Glowing RED brake lights when queued at RED SPaT signal!
            if (car.stopped) {
              ctx.fillStyle = '#ff2e4c';
              ctx.shadowColor = '#ff2e4c';
              ctx.shadowBlur = 5 * carScale;
              ctx.fillRect(-halfL - 0.5, -halfW * 0.85, 1.3 * carScale, 0.8 * carScale);
              ctx.fillRect(-halfL - 0.5, halfW * 0.85 - 0.8 * carScale, 1.3 * carScale, 0.8 * carScale);
              ctx.shadowBlur = 0;
            }

            // Blinking amber hazard lights when pulling over for SAMU!
            if (car.yielding && blinkHazard) {
              ctx.fillStyle = '#fbbf24';
              ctx.fillRect(halfL - 1.1 * carScale, halfW * 0.65, 1.2 * carScale, 0.85 * carScale);
              ctx.fillRect(-halfL, halfW * 0.65, 1.2 * carScale, 0.85 * carScale);
            }

            ctx.restore();
          }
        }
      };

      this.rafId = requestAnimationFrame(tick);
    }
  }

  window.LivingTrafficOverlay = LivingTrafficOverlay;
})();
