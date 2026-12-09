"""
Machine à états finis (Finite State Machine) des 15 intersections d'Agadir.

Modélise rigoureusement la différence entre les deux catégories de nœuds :
  1. Feu tricolore intelligent (`SIGNALIZED_LIGHT`) :
     - États : NORMAL -> FLUSHING -> GREEN_WAVE -> NORMAL (+ CRASHED sur panne)
     - En état NORMAL : suit un cycle SPaT automatique (RED / GREEN avec compte à rebours).
     - En état FLUSHING (2 sauts avant l'ambulance) : pré-vidage orange (AMBER_FLUSHING).
     - En état GREEN_WAVE (1 saut avant / passage) : feu vert forcé (PREEMPT_GREEN).
     - Protection anti-régression : un ordre FLUSHING ne rétrograde jamais un GREEN_WAVE
       actif de priorité égale ou supérieure.
  2. Rond-point marocain non signalisé (`UNSIGNALIZED_ROUNDABOUT`) :
     - Ne peut JAMAIS devenir vert (`light_state` reste strictement `PASSIVE_RADAR`).
     - Mesure la congestion radar et déclenche `agent_alert=True` (alerte Agent de
       Circulation) lorsqu'une ambulance prioritaire doit le traverser.
"""

from __future__ import annotations

import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Deque, Dict, List, Optional, Tuple

from models import NodeType, SpatPhase, StateTransitionRecord, TrafficLightState

COMMAND_EXPIRY_S = 20.0
MAX_TRANSITION_HISTORY = 12


@dataclass
class NodeMachine:
    """Instance de machine à états attachée à un carrefour ou rond-point d'Agadir."""

    node_id: str
    name: str
    node_type: NodeType
    spat_cycle_s: int = 24
    spat_offset_s: int = 0

    state: TrafficLightState = TrafficLightState.NORMAL
    owner_ambulance: Optional[str] = None
    owner_priority: Optional[int] = None
    agent_alert: bool = False
    expires_at: Optional[float] = None
    crashed_at: Optional[float] = None
    transitions: Deque[StateTransitionRecord] = field(
        default_factory=lambda: deque(maxlen=MAX_TRANSITION_HISTORY)
    )

    def __post_init__(self) -> None:
        if self.node_type == NodeType.UNSIGNALIZED_ROUNDABOUT:
            self.state = TrafficLightState.PASSIVE_RADAR
        else:
            self.state = TrafficLightState.NORMAL

    @property
    def is_crashed(self) -> bool:
        return self.state == TrafficLightState.CRASHED

    @property
    def is_signalized(self) -> bool:
        return self.node_type == NodeType.SIGNALIZED_LIGHT

    def _default_online_state(self) -> TrafficLightState:
        return (
            TrafficLightState.NORMAL
            if self.is_signalized
            else TrafficLightState.PASSIVE_RADAR
        )

    def _record(
        self,
        from_state: TrafficLightState,
        to_state: TrafficLightState,
        trigger: str,
        ambulance_id: Optional[str] = None,
        priority: Optional[int] = None,
    ) -> None:
        if from_state == to_state and trigger not in (
            "AGENT_ALERT",
            "PREEMPT_TAKEOVER",
            "RECOVER",
        ):
            return
        self.transitions.appendleft(
            StateTransitionRecord(
                timestamp=datetime.now(timezone.utc).strftime("%H:%M:%S"),
                from_state=from_state.value,
                to_state=to_state.value,
                trigger=trigger,
                ambulance_id=ambulance_id,
                priority=priority,
            )
        )

    def compute_spat(self, now: Optional[float] = None) -> Tuple[SpatPhase, int, bool]:
        """Calcule la phase SPaT temps réel `(phase, secondes_restantes, preempted)`."""
        t = time.time() if now is None else now

        if self.is_crashed:
            return (SpatPhase.CRASHED, 0, False)

        if not self.is_signalized:
            return (SpatPhase.PASSIVE_RADAR, 0, False)

        if self.state == TrafficLightState.GREEN_WAVE:
            rem = max(1, int((self.expires_at or (t + 10.0)) - t))
            return (SpatPhase.PREEMPT_GREEN, rem, True)

        if self.state == TrafficLightState.FLUSHING:
            rem = max(1, int((self.expires_at or (t + 10.0)) - t))
            return (SpatPhase.AMBER_FLUSHING, rem, True)

        # Cycle SPaT urbain réaliste en état NORMAL (~62% Rouge, ~38% Vert)
        cycle = max(10, int(self.spat_cycle_s))
        red_dur = int(round(cycle * 0.62))
        pos = int(t + self.spat_offset_s) % cycle
        if pos < red_dur:
            return (SpatPhase.RED, max(1, red_dur - pos), False)
        return (SpatPhase.GREEN, max(1, cycle - pos), False)

    def apply_command(
        self,
        raw_command: str,
        ambulance_id: Optional[str] = None,
        priority: int = 2,
        now: Optional[float] = None,
        *,
        hold_s: Optional[float] = None,
    ) -> Dict[str, object]:
        """
        Applique une commande (`GREEN_WAVE`, `FLUSHING`, `NORMAL`) sur la machine à états.
        Retourne un dictionnaire décrivant le résultat (`accepted`, `changed`, `event_type`, `reason`).
        """
        t = time.time() if now is None else now
        command_expiry_s = COMMAND_EXPIRY_S if hold_s is None else hold_s
        cmd = str(raw_command).strip().upper()
        if cmd not in ("GREEN_WAVE", "FLUSHING", "NORMAL"):
            return {"accepted": False, "changed": False, "reason": f"invalid_command:{cmd}"}

        if self.is_crashed:
            return {"accepted": False, "changed": False, "reason": "node_crashed"}

        prev_state = self.state

        # --- Cas 1 : Rond-point non signalisé (ne peut JAMAIS passer au vert) ---
        if not self.is_signalized:
            self.state = TrafficLightState.PASSIVE_RADAR
            if cmd in ("GREEN_WAVE", "FLUSHING"):
                if (
                    self.agent_alert
                    and self.owner_ambulance
                    and self.owner_ambulance != ambulance_id
                    and self.owner_priority is not None
                    and self.owner_priority < priority
                ):
                    return {
                        "accepted": False,
                        "changed": False,
                        "reason": f"protected_by_higher_priority:{self.owner_ambulance}",
                    }
                was_alerted = self.agent_alert
                prev_amb = self.owner_ambulance
                self.agent_alert = True
                self.owner_ambulance = ambulance_id
                self.owner_priority = priority
                self.expires_at = t + command_expiry_s
                triggered_new = (not was_alerted) or (prev_amb != ambulance_id)
                if triggered_new:
                    self._record(
                        prev_state,
                        TrafficLightState.PASSIVE_RADAR,
                        "AGENT_ALERT",
                        ambulance_id=ambulance_id,
                        priority=priority,
                    )
                return {
                    "accepted": True,
                    "changed": triggered_new,
                    "event_type": "AGENT_ALERT" if triggered_new else None,
                    "reason": "roundabout_passive_radar",
                }

            # Commande NORMAL -> lève l'alerte si émise par le propriétaire ou SYSTEM
            if ambulance_id in (None, "SYSTEM", self.owner_ambulance):
                changed = self.agent_alert
                self.agent_alert = False
                self.owner_ambulance = None
                self.owner_priority = None
                self.expires_at = None
                return {
                    "accepted": True,
                    "changed": changed,
                    "event_type": None,
                    "reason": "roundabout_cleared",
                }
            return {"accepted": False, "changed": False, "reason": "not_owner"}

        # --- Cas 2 : Feu tricolore intelligent (SIGNALIZED_LIGHT) ---
        if cmd in ("GREEN_WAVE", "FLUSHING"):
            # Protection de priorité P1 > P2
            if (
                self.owner_ambulance
                and self.owner_ambulance != ambulance_id
                and self.owner_priority is not None
                and self.owner_priority < priority
            ):
                return {
                    "accepted": False,
                    "changed": False,
                    "reason": f"protected_by_higher_priority:{self.owner_ambulance}",
                }

            # Protection anti-régression : FLUSHING ne rétrograde pas GREEN_WAVE à priorité <=
            if (
                cmd == "FLUSHING"
                and self.state == TrafficLightState.GREEN_WAVE
                and (self.owner_priority is None or self.owner_priority <= priority)
            ):
                return {
                    "accepted": False,
                    "changed": False,
                    "reason": "prevent_green_wave_downgrade",
                }

            prev_owner = self.owner_ambulance
            target_state = (
                TrafficLightState.GREEN_WAVE
                if cmd == "GREEN_WAVE"
                else TrafficLightState.FLUSHING
            )
            changed = (prev_state != target_state) or (prev_owner != ambulance_id)
            self.state = target_state
            self.owner_ambulance = ambulance_id
            self.owner_priority = priority
            self.agent_alert = False
            self.expires_at = t + command_expiry_s
            if changed:
                trigger = (
                    "PREEMPT_TAKEOVER"
                    if prev_state == target_state and prev_owner != ambulance_id
                    else cmd
                )
                self._record(
                    prev_state,
                    target_state,
                    trigger,
                    ambulance_id=ambulance_id,
                    priority=priority,
                )
            return {
                "accepted": True,
                "changed": changed,
                "event_type": cmd if changed else None,
                "reason": "state_updated",
            }

        # Commande NORMAL : retour au cycle SPaT standard
        if (
            self.owner_ambulance
            and ambulance_id not in (None, "SYSTEM", self.owner_ambulance)
            and self.owner_priority is not None
            and self.owner_priority <= priority
        ):
            return {"accepted": False, "changed": False, "reason": "lock_owned_by_other"}

        changed = prev_state != TrafficLightState.NORMAL
        self.state = TrafficLightState.NORMAL
        self.owner_ambulance = None
        self.owner_priority = None
        self.agent_alert = False
        self.expires_at = None
        if changed:
            self._record(
                prev_state,
                TrafficLightState.NORMAL,
                "NORMAL",
                ambulance_id=ambulance_id,
                priority=priority,
            )
        return {
            "accepted": True,
            "changed": changed,
            "event_type": None,
            "reason": "normalized",
        }

    def mark_crashed(self, now: Optional[float] = None) -> bool:
        """Bascule le contrôleur en état CRASHED et vide ses verrous locaux."""
        if self.is_crashed:
            return False
        t = time.time() if now is None else now
        prev = self.state
        self.state = TrafficLightState.CRASHED
        self.owner_ambulance = None
        self.owner_priority = None
        self.agent_alert = False
        self.expires_at = None
        self.crashed_at = t
        self._record(prev, TrafficLightState.CRASHED, "FAULT_CRASH")
        return True

    def mark_recovered(self) -> bool:
        """Restaure un contrôleur en panne vers son état sain par défaut."""
        if not self.is_crashed:
            return False
        prev = self.state
        target = self._default_online_state()
        self.state = target
        self.owner_ambulance = None
        self.owner_priority = None
        self.agent_alert = False
        self.expires_at = None
        self.crashed_at = None
        self._record(prev, target, "RECOVER")
        return True

    def reset(self) -> None:
        """Remet la machine à états à zéro (état nominal sain)."""
        self.state = self._default_online_state()
        self.owner_ambulance = None
        self.owner_priority = None
        self.agent_alert = False
        self.expires_at = None
        self.crashed_at = None

    def expire_if_needed(self, now: Optional[float] = None) -> bool:
        """Retourne automatiquement à NORMAL / PASSIVE_RADAR si la préemption a expiré (anti-blocage)."""
        if self.is_crashed or self.expires_at is None:
            return False
        t = time.time() if now is None else now
        if t < self.expires_at:
            return False
        prev = self.state
        target = self._default_online_state()
        self.state = target
        self.owner_ambulance = None
        self.owner_priority = None
        self.agent_alert = False
        self.expires_at = None
        self._record(prev, target, "TTL_EXPIRED")
        return True

    def get_recent_transitions(self, limit: int = 8) -> List[StateTransitionRecord]:
        return list(self.transitions)[:limit]
