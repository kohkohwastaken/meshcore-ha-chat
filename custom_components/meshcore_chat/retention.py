"""Applies the message keep settings: on startup, every hour, and after a change."""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers.event import async_track_time_interval
from homeassistant.helpers.storage import Store

from . import storage_settings as ss
from .const import (
    DEFAULT_MAX_MESSAGES_PER_CONVERSATION,
    DEFAULT_MESSAGE_RETENTION_DAYS,
    OPT_MAX_MESSAGES_PER_CONVERSATION,
    OPT_MESSAGE_RETENTION_DAYS,
)
from .spam_filter import is_spam

_LOGGER = logging.getLogger(__name__)
CLEANUP_EVERY = timedelta(hours=1)


class Retention:
    """Keep settings for one message store, and the clean-up that applies them."""

    def __init__(self, hass: HomeAssistant, entry: Any, store: Any) -> None:
        self.hass = hass
        self.entry = entry
        self.store = store
        self._store = Store(hass, 1, ss.STORE_KEY)
        self.settings: dict[str, Any] = ss.default_settings()
        self._rooms: set[str] = set()
        self._keys: dict[str, str] = {}
        self._lock = asyncio.Lock()
        self._unsub = None

    async def async_load(self) -> None:
        data = await self._store.async_load()
        if data is None:
            # First run: carry over the old integration options, if any were set.
            opts = self.entry.options
            had = OPT_MAX_MESSAGES_PER_CONVERSATION in opts or OPT_MESSAGE_RETENTION_DAYS in opts
            self.settings = ss.default_settings(
                int(opts.get(OPT_MAX_MESSAGES_PER_CONVERSATION, DEFAULT_MAX_MESSAGES_PER_CONVERSATION)) if had else None,
                int(opts.get(OPT_MESSAGE_RETENTION_DAYS, DEFAULT_MESSAGE_RETENTION_DAYS)) if had else None,
            )
            await self._store.async_save(self.settings)
        else:
            self.settings = ss.load(data, None, None)
        self.store.rule_for = self.rule_for
        self._unsub = async_track_time_interval(self.hass, self._tick, CLEANUP_EVERY)

    def async_unload(self) -> None:
        if self._unsub:
            self._unsub()
            self._unsub = None

    async def async_save(self, new: dict[str, Any]) -> dict[str, Any]:
        """Save validated settings (``rev`` must match) and apply them now."""
        if int(new.get("rev", -1)) != int(self.settings.get("rev", 0)):
            raise ValueError("changed_elsewhere")
        new["rev"] = int(self.settings.get("rev", 0)) + 1
        self.settings = new
        await self._store.async_save(new)
        self.hass.async_create_background_task(self.async_cleanup(), "meshcore_chat apply keep settings")
        return new

    # ── kinds and keys ─────────────────────────────────────────────────────

    async def _refresh_contacts(self) -> None:
        from .ws_api import _get_contacts_via_service

        try:
            contacts = await _get_contacts_via_service(self.hass) or []
        except Exception:  # pragma: no cover - defensive
            return
        rooms, keys = set(), {}
        for c in contacts:
            key = str(c.get("public_key") or "").lower()
            if len(key) < 12:
                continue
            keys[key[:6]] = key[:12]
            if c.get("type") == 3:
                rooms.add(key[:12])
        self._rooms, self._keys = rooms, keys

    def kind(self, entity_id: str, message: dict | None = None) -> str:
        if message and message.get("room_author") is not None and "_ch_" not in entity_id:
            return "room"
        return ss.chat_kind(entity_id, self._rooms)

    def rule_for(self, entity_id: str, message: dict | None = None) -> dict:
        return ss.rule_for(self.settings, entity_id, self.kind(entity_id, message))

    def _spam_target(self, entity_id: str, m: dict) -> dict:
        kind = self.kind(entity_id, m)
        ref = ss.chat_ref(entity_id)
        if kind != "channel":
            ref = self._keys.get(ref[:6], ref)
        key = ref if kind == "dm" else m.get("room_author") if kind == "room" else None
        return {"id": m.get("id"), "chat_id": ref, "kind": kind, "text": m.get("text") or "",
                "sender": m.get("sender") or "", "key": key, "outgoing": bool(m.get("outgoing"))}

    # ── clean-up ───────────────────────────────────────────────────────────

    async def _tick(self, _now: Any) -> None:
        await self.async_cleanup()

    async def async_cleanup(self) -> dict[str, int]:
        async with self._lock:
            await self._refresh_contacts()
            chats = set(self.store.get_message_index()) | set((await self.store.usage()).keys())
            rules = {eid: self.rule_for(eid) for eid in chats}
            spam_before = check = None
            spam = self.settings.get("spam") or {}
            if spam.get("mode") == "days":
                from .ws_api import _spam_store

                _s, spam_settings = await _spam_store(self.hass)
                if spam_settings.get("mode") != "off" and spam_settings.get("rules"):
                    spam_before = (datetime.now(timezone.utc) - timedelta(days=int(spam.get("days", 7)))).isoformat()
                    check = lambda eid, m: is_spam(spam_settings, self._spam_target(eid, m))  # noqa: E731
            cap = int(self.settings.get("cap_mb") or 0) * 1024 * 1024
            try:
                return await self.store.apply_limits(rules, cap_bytes=cap, spam_before=spam_before, is_spam=check)
            except Exception:  # pragma: no cover - defensive
                _LOGGER.exception("MeshCore Chat message clean-up failed")
                return {}

    async def overview(self) -> dict[str, Any]:
        """Per-chat counts and sizes, with each chat's kind and rule."""
        await self._refresh_contacts()
        usage = await self.store.usage()
        index = self.store.get_message_index()
        chats = []
        for eid in sorted(set(index) | set(usage)):
            u = usage.get(eid, {"count": 0, "bytes": 0})
            state = self.hass.states.get(eid)
            chats.append({
                "entity_id": eid,
                "name": _chat_name(state.attributes.get("friendly_name") if state else None, eid),
                "kind": self.kind(eid),
                "count": u["count"],
                "bytes": u["bytes"],
            })
        return {
            "settings": self.settings,
            "chats": chats,
            "total": {"count": sum(c["count"] for c in chats), "bytes": sum(c["bytes"] for c in chats),
                      "file_bytes": await self.store.file_bytes()},
        }


def _chat_name(friendly: str | None, entity_id: str) -> str:
    """'MeshCore wiki (58e107) #kent Messages' → '#kent'."""
    if not friendly:
        return entity_id.split(".", 1)[-1]
    name = friendly
    if name.endswith(" Messages"):
        name = name[: -len(" Messages")]
    if ") " in name and name.startswith("MeshCore"):
        name = name.split(") ", 1)[1]
    return name or friendly
