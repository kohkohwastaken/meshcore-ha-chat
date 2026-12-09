"""Direct hops: which nodes were heard passing messages straight to each other.

Built from the routes stored with received messages. A route names each
repeater by a short prefix of its public key (often one byte), so a prefix
can match several known repeaters. A hop counts as *exact* when its prefix
matches one repeater; when it matches several, the one nearest a
neighbouring placed hop is used, but only when it is clearly the nearest
(a *guess*). Hops that can't be placed break the chain.

The last hop of every route passed the message to our own radio, so it
also gives a hop to ``self``.
"""

from __future__ import annotations

import itertools
import math
from collections.abc import Iterable
from datetime import datetime
from typing import Any

SELF = "self"
# Repeaters not heard for this long are ignored when matching prefixes.
ACTIVE_S = 90 * 86400
# A guess must be within this distance of its neighbour...
GUESS_MAX_KM = 50.0
# ...and the next candidate this much further away (ratio, plus a margin).
GUESS_RATIO = 2.0
GUESS_MARGIN_KM = 5.0
MAX_PATHS_PER_MESSAGE = 32


def _km(a: tuple[float, float], b: tuple[float, float]) -> float:
    r = math.pi / 180
    x = (math.sin((b[0] - a[0]) * r / 2) ** 2
         + math.cos(a[0] * r) * math.cos(b[0] * r) * math.sin((b[1] - a[1]) * r / 2) ** 2)
    return 12742 * math.asin(math.sqrt(min(1.0, x)))


def _pos(c: dict) -> tuple[float, float] | None:
    try:
        lat, lon = float(c.get("adv_lat")), float(c.get("adv_lon"))
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(lat) and math.isfinite(lon)) or (lat == 0 and lon == 0):
        return None
    if abs(lat) > 85 or abs(lon) > 180:
        return None
    return (lat, lon)


def _ts(value: Any) -> float | None:
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value).timestamp()
        except ValueError:
            return None
    return None


class _Nodes:
    """Known nodes with a position, by key prefix and by name."""

    def __init__(self, contacts: Iterable[dict], now: float) -> None:
        self.pos: dict[str, tuple[float, float]] = {}
        self.repeaters: list[tuple[str, str]] = []  # (lower-case public key, prefix id)
        self.by_name: dict[str, str | None] = {}
        for c in contacts:
            key = str(c.get("public_key") or "").lower()
            p = _pos(c)
            if not key or p is None:
                continue
            nid = key[:12]
            self.pos[nid] = p
            name = c.get("adv_name")
            if isinstance(name, str) and name:
                # A name used by two nodes can't identify a sender.
                self.by_name[name] = None if name in self.by_name else nid
            heard = c.get("last_advert") or 0
            if c.get("type") in (2, 3) and isinstance(heard, (int, float)) and heard > now - ACTIVE_S:
                self.repeaters.append((key, nid))
        self._cache: dict[str, list[str]] = {}

    def candidates(self, prefix: str) -> list[str]:
        prefix = prefix.lower()
        if prefix not in self._cache:
            self._cache[prefix] = [nid for key, nid in self.repeaters if key.startswith(prefix)] if prefix else []
        return self._cache[prefix]


def _resolve(path: list[str], sender: str | None, nodes: _Nodes) -> list[tuple[str | None, bool]]:
    """Each hop → (node id or None, guessed)."""
    cands = [nodes.candidates(str(p)) for p in path]
    ids: list[str | None] = [c[0] if len(c) == 1 else None for c in cands]
    guessed = [False] * len(path)
    for _ in range(3):
        for i, c in enumerate(cands):
            if ids[i] or len(c) < 2:
                continue
            near = [x for x in ((sender if i == 0 else ids[i - 1]), (ids[i + 1] if i + 1 < len(ids) else None)) if x]
            pts = [nodes.pos[x] for x in near if x in nodes.pos]
            if not pts:
                continue
            scored = sorted((min(_km(nodes.pos[n], p) for p in pts), n) for n in c)
            best, second = scored[0], scored[1]
            if best[0] < GUESS_MAX_KM and second[0] > GUESS_RATIO * best[0] + GUESS_MARGIN_KM:
                ids[i] = best[1]
                guessed[i] = True
    return list(zip(ids, guessed, strict=True))


def direct_hops(messages: Iterable[dict], contacts: Iterable[dict], *, since: float = 0, now: float | None = None) -> dict:
    """Count direct hops in the routes of received messages heard after ``since``."""
    now = now if now is not None else datetime.now().timestamp()
    nodes = _Nodes(contacts, now)
    hops: dict[tuple[str, str], dict] = {}
    stats = {"routes": 0, "hops": 0, "exact": 0, "guessed": 0, "unplaced": 0}

    def add(a: str, b: str, guess: bool) -> None:
        if a == b:
            return
        k = (a, b) if a < b else (b, a)
        h = hops.setdefault(k, {"a": k[0], "b": k[1], "count": 0, "guessed": 0})
        h["count"] += 1
        if guess:
            h["guessed"] += 1

    for m in messages:
        if m.get("outgoing"):
            continue
        t = _ts(m.get("timestamp"))
        if t is None or t < since:
            continue
        sender = nodes.by_name.get(m.get("sender") or "")
        seen: set[tuple[str, ...]] = set()
        for e in (m.get("rx_log_data") or [])[:MAX_PATHS_PER_MESSAGE]:
            if not isinstance(e, dict) or e.get("synthesized"):
                continue
            path = e.get("path_nodes")
            if not isinstance(path, list) or not path or not all(isinstance(p, str) for p in path):
                continue
            key = tuple(path)
            if key in seen:
                continue
            seen.add(key)
            stats["routes"] += 1
            resolved = _resolve(path, sender, nodes)
            chain: list[tuple[str | None, bool]] = [(sender, False), *resolved, (SELF, False)]
            for nid, g in resolved:
                stats["hops"] += 1
                stats["unplaced" if nid is None else "guessed" if g else "exact"] += 1
            for (a, ga), (b, gb) in itertools.pairwise(chain):
                if a and b:
                    add(a, b, ga or gb)
    return {"hops": sorted(hops.values(), key=lambda h: -h["count"]), "stats": stats}


def route_events(messages_by_chat: dict[str, Iterable[dict]], contacts: Iterable[dict], *, since: float = 0,
                 now: float | None = None, until: float | None = None,
                 self_pos: tuple[float, float] | None = None) -> dict:
    """Every heard route with its time, chat and sender, hops resolved to nodes.

    For replaying traffic. Each event: ``[t, chat, sender, sender_id, hops]``
    where ``hops`` is a list of ``[node_id, guessed]`` or ``None`` for a hop
    that couldn't be placed, in order from the sender towards us.
    """
    now = now if now is not None else datetime.now().timestamp()
    nodes = _Nodes(contacts, now)
    if self_pos:
        nodes.pos[SELF] = self_pos  # helps place the first hop of our own messages
    events: list[list] = []
    for chat, messages in messages_by_chat.items():
        for m in messages:
            t = _ts(m.get("timestamp"))
            if t is None or t < since or (until is not None and t > until):
                continue
            # Our own messages: the echoes we heard back trace their way out from our radio.
            mine = bool(m.get("outgoing"))
            sender_name = (m.get("sender") or "You") if mine else (m.get("sender") or "")
            sender = SELF if mine else nodes.by_name.get(sender_name)
            seen: set[tuple[str, ...]] = set()
            for e in (m.get("rx_log_data") or [])[:MAX_PATHS_PER_MESSAGE]:
                if not isinstance(e, dict) or e.get("synthesized"):
                    continue
                path = e.get("path_nodes")
                if not isinstance(path, list) or not path or not all(isinstance(p, str) for p in path):
                    continue
                key = tuple(path)
                if key in seen:
                    continue
                seen.add(key)
                hops = [[nid, g] if nid else None for nid, g in _resolve(path, sender, nodes)]
                events.append([round(t, 1), chat, sender_name, sender, hops])
    events.sort(key=lambda ev: ev[0])
    return {"events": events, "truncated": False}
