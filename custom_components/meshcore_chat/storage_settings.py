"""How long messages are kept: defaults per kind of chat, a total size
limit, spam clean-up and per-chat exceptions.

Shared by all users (admins change it) and saved in one Home Assistant
Store. Earlier versions had a single "max messages" and "retention days"
in the integration's options; the first load carries those over to every
kind of chat, so nothing changes until someone changes it.
"""
from __future__ import annotations

import re
from typing import Any

import voluptuous as vol

from .const import SQLITE_MAX_MESSAGES

STORE_KEY = "meshcore_chat.storage_settings"
KINDS = ("channel", "dm", "room")
MAX_DAYS = 3650
MAX_CAP_MB = 100_000
MAX_CHATS = 2000

# Fresh installs.
DEFAULTS: dict[str, dict[str, int]] = {
    "channel": {"count": 10000, "days": 365},
    "dm": {"count": 0, "days": 0},
    "room": {"count": 10000, "days": 365},
}
FRESH_CAP_MB = 1024
FRESH_SPAM = {"mode": "days", "days": 7}

_CHANNEL_RE = re.compile(r"_ch_(\d+)_messages$")
_CONTACT_RE = re.compile(r"_([0-9a-f]{6,12})_messages$")


def default_settings(old_count: int | None = None, old_days: int | None = None) -> dict[str, Any]:
    """New settings; with old option values, every kind starts from those.

    Upgrades keep behaving as before (no size limit, spam kept). Fresh
    installs get the recommended defaults, a 1 GB ceiling and weekly
    spam clean-up.
    """
    if old_count is not None or old_days is not None:
        keep = {"count": _count(old_count or 0), "days": _days(old_days or 0)}
        defaults = {k: dict(keep) for k in KINDS}
        return {"defaults": defaults, "cap_mb": 0, "spam": {"mode": "keep", "days": 7}, "chats": {}, "rev": 0}
    defaults = {k: dict(v) for k, v in DEFAULTS.items()}
    return {"defaults": defaults, "cap_mb": FRESH_CAP_MB, "spam": dict(FRESH_SPAM), "chats": {}, "rev": 0}


def _count(v: Any) -> int:
    v = int(v)
    if v == 0:
        return 0
    if not 50 <= v <= SQLITE_MAX_MESSAGES:
        raise vol.Invalid(f"messages must be 0 (no limit) or 50–{SQLITE_MAX_MESSAGES:,}")
    return v


def _days(v: Any) -> int:
    v = int(v)
    if not 0 <= v <= MAX_DAYS:
        raise vol.Invalid(f"days must be 0 (forever) or 1–{MAX_DAYS}")
    return v


def _keep(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise vol.Invalid("expected a setting")
    if raw.get("forever"):
        return {"forever": True}
    return {"count": _count(raw.get("count", 0)), "days": _days(raw.get("days", 0))}


def validate(raw: Any) -> dict[str, Any]:
    """Check settings from the panel; raises vol.Invalid with a readable reason."""
    if not isinstance(raw, dict):
        raise vol.Invalid("expected settings")
    try:
        defaults = {k: _keep(raw.get("defaults", {}).get(k, DEFAULTS[k])) for k in KINDS}
        for k, v in defaults.items():
            if v.get("forever"):
                defaults[k] = {"count": 0, "days": 0}
        cap = int(raw.get("cap_mb", 0))
        if cap and not 10 <= cap <= MAX_CAP_MB:
            raise vol.Invalid(f"size limit must be off or 10–{MAX_CAP_MB:,} MB")
        spam_raw = raw.get("spam") or {}
        mode = spam_raw.get("mode", "keep")
        if mode not in ("keep", "days"):
            raise vol.Invalid("spam must be kept or deleted after some days")
        sdays = int(spam_raw.get("days", 7))
        if not 1 <= sdays <= 365:
            raise vol.Invalid("spam days must be 1–365")
        chats_raw = raw.get("chats") or {}
        if not isinstance(chats_raw, dict) or len(chats_raw) > MAX_CHATS:
            raise vol.Invalid("too many chat settings")
        chats = {}
        for eid, v in chats_raw.items():
            if not isinstance(eid, str) or not eid.startswith("binary_sensor.") or len(eid) > 255:
                raise vol.Invalid("bad chat id")
            chats[eid] = _keep(v)
    except (TypeError, ValueError) as ex:
        raise vol.Invalid("settings contain a value that isn't a number") from ex
    return {"defaults": defaults, "cap_mb": cap, "spam": {"mode": mode, "days": sdays}, "chats": chats, "rev": int(raw.get("rev", 0))}


def load(data: Any, old_count: int | None, old_days: int | None) -> dict[str, Any]:
    if not isinstance(data, dict):
        return default_settings(old_count, old_days)
    try:
        return validate(data)
    except vol.Invalid:
        return default_settings(old_count, old_days)


def chat_kind(entity_id: str, room_prefixes: set[str] | frozenset[str] = frozenset()) -> str:
    """channel, room or dm, from the chat's entity id (rooms by their key prefix)."""
    if _CHANNEL_RE.search(entity_id):
        return "channel"
    m = _CONTACT_RE.search(entity_id)
    if m and any(p.startswith(m.group(1)) or m.group(1).startswith(p) for p in room_prefixes):
        return "room"
    return "dm"


def chat_ref(entity_id: str) -> str:
    """The id the spam filter uses for a chat: channel index, or key prefix."""
    m = _CHANNEL_RE.search(entity_id)
    if m:
        return m.group(1)
    m = _CONTACT_RE.search(entity_id)
    return m.group(1) if m else entity_id


def rule_for(settings: dict[str, Any], entity_id: str, kind: str) -> dict[str, Any]:
    """{'forever': True} or {'count': n, 'days': d} (0 = no limit) for one chat."""
    own = settings.get("chats", {}).get(entity_id)
    if own:
        return own
    return settings.get("defaults", {}).get(kind) or DEFAULTS[kind]
