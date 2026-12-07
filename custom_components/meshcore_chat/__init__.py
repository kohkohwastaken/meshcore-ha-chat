"""MeshCore Chat companion integration for Home Assistant.

Two responsibilities at runtime:

  1. Per-entry message-store backend. Subscribes to events fired by the
     upstream ``meshcore`` integration (``meshcore_message``,
     ``meshcore_delivery_update``, ``meshcore_connected``,
     ``meshcore_disconnected``) and persists each chat message to a
     per-conversation store. Exposes the ``meshcore_chat/*`` WebSocket
     command namespace and an UnreadTracker singleton.

  2. Process-global sidebar panel registration. The Lit/TypeScript
     panel (under ``frontend/``) is served from this integration and
     registered once per HA process; entries beyond the first re-use
     the existing registration. The panel reads message history through
     the WS commands above and *sends* new messages via the upstream
     ``meshcore.send_*`` services — never via this integration.

The hard manifest dependency on ``meshcore`` (since 4e65769) plus the
config-flow abort (since 594c9aa) guarantee the upstream integration is
present whenever ``async_setup_entry`` runs here.
"""
from __future__ import annotations

import hashlib
import logging
import time
from collections import OrderedDict
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.exceptions import ConfigEntryNotReady
from homeassistant.helpers import issue_registry as ir

from .channel_scopes import ChannelScopeStore
from .const import (
    DEFAULT_MAX_MESSAGES_PER_CONVERSATION,
    DOMAIN,
    EVENT_MESHCORE_CONNECTED,
    EVENT_MESHCORE_DELIVERY_UPDATE,
    EVENT_MESHCORE_DISCONNECTED,
    EVENT_MESHCORE_MESSAGE,
    JSON_MAX_MESSAGES,
    MESHCORE_DOMAIN,
    OPT_MAX_MESSAGES_PER_CONVERSATION,
    OPT_STORAGE,
    STORAGE_JSON,
    STORAGE_SQLITE,
)
from .message_store import MessageStore
from .panel import async_register_panel, async_remove_panel
from .unread_tracking import EVENT_UNREAD_UPDATED, UnreadTracker
from .utils import (
    enrich_rx_log_entries,
    hoist_flood_scope,
    message_sender,
    wildcard_global_allowlisted,
)

_LOGGER = logging.getLogger(__name__)


@dataclass
class MeshCoreChatRuntimeData:
    """Per-entry runtime state for the MeshCore Chat companion.

    Stored on ``entry.runtime_data`` (HA Bronze convention, post-2024.6).
    Process-global state (panel registration, WS commands, unread tracker)
    continues to live on ``hass.data[DOMAIN]`` because it is shared across
    config entries — though the companion's config flow is single-instance,
    so in practice there is at most one entry per HA process.
    """

    store: MessageStore


# Type alias for ConfigEntry parameterized with our runtime data shape.
# Lets typecheckers verify ``entry.runtime_data`` is the expected type.
type MeshCoreChatConfigEntry = ConfigEntry[MeshCoreChatRuntimeData]


# ─── Upstream-presence helpers ───────────────────────────────────────────
#
# ``_upstream_meshcore_present`` and ``_sync_upstream_repair_issue`` are
# the canonical readiness/repair surface for the upstream ``meshcore``
# integration. They are intentionally module-level (not nested inside
# ``async_setup_entry``) so that ``ws_api.py`` can back-import
# ``_sync_upstream_repair_issue`` and drive the repair issue from the
# WS-command path (i.e. reactively whenever the chat panel discovers
# upstream is missing or has returned at runtime, not just at HA boot).
#
# The helpers MUST be defined above the ``from .ws_api import ...`` line
# below so the symbol exists on the partially-initialized package when
# ``ws_api.py`` executes its top-level imports during package load.


def _upstream_meshcore_present(hass: HomeAssistant) -> bool:
    """Return True if the upstream meshcore integration has at least one coordinator.

    The companion uses ``hass.data[MESHCORE_DOMAIN]`` as the readiness
    signal — upstream populates that dict on a successful coordinator
    init. Empty dict counts as "not present" (covers the removed-at-
    runtime case where upstream cleaned up its key on unload, as well
    as the never-configured case).
    """
    return bool(hass.data.get(MESHCORE_DOMAIN))


@callback
def _sync_upstream_repair_issue(hass: HomeAssistant) -> None:
    """Create or delete the upstream_meshcore_unavailable repair issue based on state.

    Idempotent — HA dedupes by (domain, issue_id), and async_delete_issue
    on a non-existent issue is a no-op. Safe to call from any code path
    that has just observed the upstream's presence/absence (setup-time
    block in ``async_setup_entry``, WS-command discovery in ``ws_api``).
    """
    if _upstream_meshcore_present(hass):
        ir.async_delete_issue(hass, DOMAIN, "upstream_meshcore_unavailable")
    else:
        ir.async_create_issue(
            hass,
            DOMAIN,
            "upstream_meshcore_unavailable",
            is_fixable=True,
            severity=ir.IssueSeverity.ERROR,
            translation_key="upstream_meshcore_unavailable",
        )


# NOTE: ws_api.py imports ``MeshCoreChatRuntimeData`` and
# ``_sync_upstream_repair_issue`` from this module. Keep this import
# below the dataclass + helper definitions so the symbols exist on the
# partially-initialized package when ws_api.py executes its top-level
# imports during package load. The deliberate-ordering noqa silences the
# E402 module-level-import-not-at-top warning.
from .ws_api import async_register_ws_commands


async def async_setup_entry(
    hass: HomeAssistant, entry: MeshCoreChatConfigEntry
) -> bool:
    """Set up MeshCore Chat from a config entry."""
    # Test-before-setup: refuse setup until the upstream meshcore
    # integration has at least one coordinator. The chat companion is
    # useless without it, and HA will retry async_setup_entry
    # automatically when the dependency becomes ready.
    #
    # ConfigEntryNotReady alone is invisible to non-developers — HA
    # surfaces it as a generic "Setup retry" badge with no remediation
    # text. Pair it with a Repairs issue so the user gets a clickable
    # explanation of what to do (install/configure meshcore, or remove
    # meshcore_chat) on the Settings → System → Repairs page.
    if not _upstream_meshcore_present(hass):
        _sync_upstream_repair_issue(hass)
        raise ConfigEntryNotReady(
            "Upstream meshcore integration has no active config entries — "
            "set one up via Settings → Devices & Services."
        )

    # Upstream is back (or never went away) — clear any stale repair
    # issue so the Repairs panel doesn't show a fixed problem.
    _sync_upstream_repair_issue(hass)

    # Initialize the per-entry message store and load its lightweight index.
    store = await _async_open_store(hass, entry)

    # Per-entry runtime state lives on entry.runtime_data (Bronze pattern,
    # post-2024.6). Process-global singletons (panel registration, WS
    # commands, unread tracker) continue to live on hass.data[DOMAIN].
    entry.runtime_data = MeshCoreChatRuntimeData(store=store)

    # Best-effort retention pass at startup. Failures here must not block
    # setup — they are logged and we continue.
    try:
        await store.cleanup_old_messages()
    except Exception as ex:  # pragma: no cover - defensive
        _LOGGER.warning(
            "MessageStore retention cleanup failed at startup: %s", ex
        )

    # Process-global state container — singleton flags + unread tracker.
    bucket = hass.data.setdefault(DOMAIN, {})

    # Process-global: register the sidebar panel exactly once. The panel
    # is not per-entry — the config-flow is single-instance, so in practice
    # this is also one-per-config-entry, but the guard protects against
    # accidental re-registration if that invariant ever changes.
    if not bucket.get("_panel_registered"):
        await async_register_panel(hass)
        bucket["_panel_registered"] = True
        _LOGGER.debug("MeshCore Chat panel registered")

    # Unread tracker is a process-wide singleton (not per-entry) — the
    # frontend identifies conversations by entity_id, which is globally
    # unique across config entries. Stash it on the domain bucket where the
    # WS handlers expect to find it (hass.data[DOMAIN]["unread_tracker"]).
    #
    # ``entry_id`` is wired through so the tracker's persistent
    # ``last_read`` Store key is parametrised. The Store is hydrated
    # synchronously here so handlers reading the cursor map (``get_all_last_read``,
    # ``get_last_read``) on first connect see the persisted state, not
    # an empty dict.
    if "unread_tracker" not in bucket:
        tracker = UnreadTracker(hass, entry.entry_id)
        await tracker.async_load()
        bucket["unread_tracker"] = tracker

    # Per-channel region-scope store is likewise a process-wide singleton.
    # Scopes are keyed inside the store by (upstream meshcore entry_id,
    # channel index), so one instance serves every upstream coordinator on
    # multi-entry setups. Hydrated here so ws_get_channels sees persisted
    # scopes on first connect.
    if "channel_scopes" not in bucket:
        scopes = ChannelScopeStore(hass)
        await scopes.async_load()
        bucket["channel_scopes"] = scopes

    # Register WS commands once (idempotent registration would be ideal but
    # HA's websocket_api raises on duplicate types — guard with a flag on the
    # domain bucket so multiple config entries don't collide).
    if not bucket.get("_ws_registered"):
        async_register_ws_commands(hass)
        bucket["_ws_registered"] = True

    # One-shot detection of the upstream meshcore service surface this
    # companion depends on. Surfaces an INFO line per-process so support
    # requests on degraded behavior (older meshcore) are diagnosable from
    # the HA log without re-running anything.
    if not bucket.get("_service_surface_logged"):
        bucket["_service_surface_logged"] = True
        _LOGGER.info(
            "MeshCore Chat startup — companion-integration services available: "
            "get_contacts=%s get_channels=%s trace=%s",
            hass.services.has_service(MESHCORE_DOMAIN, "get_contacts"),
            hass.services.has_service(MESHCORE_DOMAIN, "get_channels"),
            hass.services.has_service(MESHCORE_DOMAIN, "trace"),
        )

    # Subscribe to upstream meshcore events. ``entry.async_on_unload``
    # tracks each unsub callback and invokes it on unload — no manual
    # listener-list bookkeeping needed.
    sender_times = SenderTimestamps()
    entry.async_on_unload(hass.bus.async_listen(
        f"{MESHCORE_DOMAIN}_raw_event",
        sender_times.on_raw_event,
    ))
    entry.async_on_unload(hass.bus.async_listen(
        EVENT_MESHCORE_MESSAGE,
        _make_message_handler(hass, entry.entry_id, sender_times),
    ))

    async def _verify_manual_contacts(event: Event) -> None:
        # Imported here: ws_api back-imports this module at load time.
        from .ws_api import async_clear_unverified_from_event
        await async_clear_unverified_from_event(hass, event)

    entry.async_on_unload(hass.bus.async_listen(
        f"{MESHCORE_DOMAIN}_raw_event",
        _verify_manual_contacts,
    ))
    entry.async_on_unload(hass.bus.async_listen(
        EVENT_MESHCORE_DELIVERY_UPDATE,
        _make_delivery_update_handler(hass, entry.entry_id),
    ))
    entry.async_on_unload(hass.bus.async_listen(
        EVENT_MESHCORE_CONNECTED,
        _make_connection_state_handler(hass, entry.entry_id, connected=True),
    ))
    entry.async_on_unload(hass.bus.async_listen(
        EVENT_MESHCORE_DISCONNECTED,
        _make_connection_state_handler(hass, entry.entry_id, connected=False),
    ))

    # Re-run retention cleanup when options change (per-conversation cap
    # is read lazily on each save and needs no listener; retention days
    # do because the prune pass only runs at startup otherwise).
    entry.async_on_unload(entry.add_update_listener(_async_options_updated))

    _LOGGER.info(
        "MeshCore Chat configured for entry %s (%d conversations indexed)",
        entry.entry_id,
        len(store.get_message_index()),
    )
    return True


async def async_unload_entry(
    hass: HomeAssistant, entry: MeshCoreChatConfigEntry
) -> bool:
    """Tear down a config entry.

    Event-bus subscriptions and the options-update listener registered in
    ``async_setup_entry`` were attached via ``entry.async_on_unload`` —
    HA invokes their unsub callbacks itself as part of the unload pipeline,
    so no manual listener loop is required here.
    """
    runtime = entry.runtime_data
    if isinstance(runtime, MeshCoreChatRuntimeData):
        await runtime.store.async_unload()

    # Flush any pending debounced last-read save before tearing down
    # process-global state. The tracker is a singleton across entries,
    # so flushing here covers the multi-entry case as well — a no-op
    # when no debounce is pending. Without this, a `mark_read` followed
    # immediately by HA stop could lose the cursor snapshot inside the
    # 2 s debounce window.
    bucket = hass.data.get(DOMAIN, {})
    tracker = bucket.get("unread_tracker")
    if tracker is not None:
        await tracker._flush()

    # If this was the last config entry, drop the process-global state
    # too (panel registration, UnreadTracker counts). hass.config_entries
    # still includes the entry being unloaded at this point, so exclude
    # it explicitly when checking for siblings.
    other_entries = [
        e for e in hass.config_entries.async_entries(DOMAIN)
        if e.entry_id != entry.entry_id
    ]
    if not other_entries:
        if bucket.get("_panel_registered"):
            await async_remove_panel(hass)
            bucket.pop("_panel_registered", None)
            _LOGGER.debug("MeshCore Chat panel removed (last entry unloaded)")
        # WS commands live for the lifetime of the HA process — there's
        # no public unregister API. _ws_registered stays so a subsequent
        # async_setup_entry doesn't try to re-register and trip HA's
        # duplicate-registration error.
        #
        # UnreadTracker stays as the same instance (its closures may be
        # referenced by live WS handlers and the bus subscription) but
        # its in-memory counts are cleared so a re-added entry starts
        # fresh rather than inheriting stale counts from the previous
        # entry. ``clear()`` deliberately preserves the persistent
        # ``_last_read`` map — cursors survive reload so the user doesn't
        # lose read positions on routine integration restarts.
        if tracker is not None:
            tracker.clear()

    return True


# ─── event handlers ─────────────────────────────────────────────────────


def _store_message_id(payload: dict) -> str | None:
    """Best-effort extraction of a stable message id from the event payload.

    Upstream events use the ``id`` field once a message has been written
    via the SDK helper; older paths use ``send_id`` (outgoing) or rely on
    the receiver computing the deterministic SHA-256 id (timestamp|sender|text).
    We accept either explicit field if present; we deliberately do NOT
    recompute the deterministic id here because it requires the upstream
    helper and we want to avoid duplicating that surface in the companion.
    """
    msg_id = payload.get("id") or payload.get("message_id") or payload.get("send_id")
    return str(msg_id) if msg_id else None


class SenderTimestamps:
    """Recent received messages' sender timestamps, by message text.

    The upstream ``meshcore_message`` event only carries the time Home
    Assistant received a message. Reactions from the MeshCore apps identify
    a message by its text plus the *sender's* timestamp, which the radio
    passes up in the raw ``CHANNEL_MSG_RECV`` / ``CONTACT_MSG_RECV`` events
    (fired just before the message event), so remember it from there.
    """

    MAX = 256

    def __init__(self) -> None:
        self._times: OrderedDict[str, int] = OrderedDict()
        # Room-server posts (TXT_TYPE_SIGNED_PLAIN, txt_type 2) carry the
        # original author's 4-byte key prefix in ``signature``.
        self._authors: OrderedDict[str, str] = OrderedDict()

    @callback
    def on_raw_event(self, event: Event) -> None:
        data = event.data or {}
        kind = str(data.get("event_type") or "")
        if "CHANNEL_MSG_RECV" not in kind and "CONTACT_MSG_RECV" not in kind:
            return
        payload = data.get("payload") or {}
        if not isinstance(payload, dict):
            return
        ts = payload.get("sender_timestamp")
        text = payload.get("text")
        if not isinstance(ts, (int, float)) or not isinstance(text, str):
            return
        keys = [text]
        if "CHANNEL_MSG_RECV" in kind and ": " in text:
            keys.append(text.split(": ", 1)[1])
        for key in keys:
            self._times[key] = int(ts)
            self._times.move_to_end(key)
        author = payload.get("signature")
        if "CONTACT_MSG_RECV" in kind and payload.get("txt_type") == 2 and isinstance(author, str):
            self._authors[text] = author.lower()[:8]
            self._authors.move_to_end(text)
        while len(self._times) > self.MAX:
            self._times.popitem(last=False)
        while len(self._authors) > self.MAX:
            self._authors.popitem(last=False)

    def lookup(self, text: str) -> int | None:
        return self._times.get(text)

    def room_author(self, text: str) -> str | None:
        """The author prefix of a room post with this text, if one was just received."""
        return self._authors.get(text)


def _author_name(hass: HomeAssistant, entry_id: str | None, prefix: str) -> str | None:
    """Name of the node whose public key starts with ``prefix``, from contacts or discovered nodes."""
    for coordinator in _coordinators(hass, entry_id):
        for source in (getattr(coordinator, "_contacts", None), getattr(coordinator, "_discovered_contacts", None)):
            if not isinstance(source, dict):
                continue
            for contact in source.values():
                if not isinstance(contact, dict):
                    continue
                key = str(contact.get("public_key") or "").lower()
                if key.startswith(prefix) and contact.get("adv_name"):
                    return str(contact["adv_name"])
    return None


def _coordinators(hass: HomeAssistant, entry_id: str | None) -> list:
    bucket = hass.data.get(MESHCORE_DOMAIN) or {}
    found = [v for k, v in bucket.items() if hasattr(v, "api") and (not entry_id or k == entry_id)]
    return found or [v for v in bucket.values() if hasattr(v, "api")]


def _make_message_handler(hass: HomeAssistant, entry_id: str, sender_times: SenderTimestamps | None = None):
    """Return a listener that persists incoming/outgoing meshcore_message events."""

    async def _handle(event: Event) -> None:
        store = _resolve_store(hass, entry_id)
        if store is None:
            return

        data = event.data or {}
        entity_id = data.get("entity_id")
        if not entity_id:
            # Without an entity_id we don't know which conversation to write
            # to. The upstream meshcore integration always sets this; bail
            # quietly rather than scanning.
            return

        msg_id = _store_message_id(data)
        if not msg_id:
            # Fall back to a synthetic id from the event tuple, hashed the
            # same way the frontend's generateId() in message-parser.ts
            # does — sha256(f"{timestamp}|{sender}|{message}")[:12]. This
            # matters for live-bubble dedup: the panel renders an "rt_"
            # bubble immediately on the meshcore_message event using its
            # own hash, and reconciles against stored ids on the next
            # fetch. If the stored id is anything other than that exact
            # 12-hex digest, the rt_ bubble cannot be matched and stays
            # alongside the fetched copy → duplicate bubbles until the
            # message-store is rebuilt (e.g. on conversation switch).
            ts = data.get("timestamp", "")
            sender = message_sender(data)
            text = data.get("message") or data.get("text") or ""
            raw = f"{ts}|{sender}|{text}"
            msg_id = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:12]

        # Build the stored record from whatever fields the event carries.
        # Missing fields like hop_count and snr are simply not present in
        # the dict.
        record: dict[str, Any] = {
            "id": msg_id,
            "sender": message_sender(data),
            "text": data.get("message") or data.get("text") or "",
            "timestamp": data.get("timestamp", ""),
            "message_type": data.get("message_type", ""),
            "outgoing": bool(data.get("outgoing", False)),
        }
        if sender_times is not None and not record["outgoing"]:
            sender_ts = sender_times.lookup(record["text"])
            if sender_ts is not None:
                record["sender_timestamp"] = sender_ts
            # MeshCore integration 3.0.6+ puts the room post's author on the
            # event itself (signature = key prefix, author = name); older
            # versions don't, so fall back to the raw packet we remembered.
            up_sig = data.get("signature")
            author = (up_sig.lower()[:8] if isinstance(up_sig, str) and up_sig else None) or sender_times.room_author(record["text"])
            if author:
                # A room-server post: show its real author, date it by when it
                # was posted (it may be a catch-up of an older post), and drop
                # repeats the room sends when it didn't hear our acknowledgement.
                record["room_author"] = author
                record["room_sender"] = record["sender"]
                up_name = data.get("author") if isinstance(data.get("author"), str) and data.get("author") else None
                record["sender"] = up_name or _author_name(hass, data.get("entry_id"), author) or author
                if sender_ts and 1577836800 < sender_ts < time.time() + 300:
                    record["timestamp"] = datetime.fromtimestamp(sender_ts, tz=timezone.utc).isoformat()
                if await store.note_room_repeat(entity_id, author, sender_ts, record["text"]):
                    return
        # Optional metadata — copy through only if present.
        for k in (
            "channel",
            "channel_idx",
            "pubkey_prefix",
            "receiver_name",
            "rx_log_data",
            "repeater_count",
            "hop_count",
            "snr",
            "ack_received",
            "send_id",
            "delivery_status",
            "entry_id",
            "repeats_observable",
            "collecting",
        ):
            if k in data:
                record[k] = data[k]

        # Backfill path_nodes/hop_count on rx_log entries — the upstream
        # coordinator this companion consumes emits `path` + `path_len` but
        # not the convenience fields the frontend reads.
        if record.get("rx_log_data"):
            enrich_rx_log_entries(record["rx_log_data"])
            # Mirror the store's scope hoist so a channel message that
            # already carries rx_log_data at fire time shows its inbound
            # region scope immediately (the late RX_LOG correlation patch
            # re-hoists via MessageStore.update_message_rx_data).
            hoist_flood_scope(record, wildcard_global_allowlisted(hass, data.get("entry_id")))

        # Route-popup synth for DMs. Channel messages get per-repeater rx_log_data
        # arrays via the upstream RX_LOG correlation pass; DMs don't — they
        # carry hop_count + snr at the top level of the event payload (added
        # by upstream PR #215). The frontend's
        # message-bubble route popup keys off rx_log_data, so synthesize a
        # single-entry array from the top-level fields when only those are
        # present. The frontend then renders the popup as if it were a 1-entry
        # rx_log; no frontend changes needed.
        if record.get("hop_count") is not None and not record.get("rx_log_data"):
            synth: dict[str, Any] = {"hop_count": record["hop_count"], "synthesized": True}
            # Skip None values — the upstream event payload sometimes carries
            # snr/rssi as None rather than omitting them, and the frontend
            # renders "RSSI: null" if we pass them through unconditionally.
            if record.get("snr") is not None:
                synth["snr"] = record["snr"]
            if record.get("rssi") is not None:
                synth["rssi"] = record["rssi"]
            record["rx_log_data"] = [synth]

        # Transmission and repeat observation are separate states.
        if record["outgoing"]:
            ack = data.get("ack_received")
            record.setdefault(
                "delivery_status",
                "delivered" if ack is True else "sent",
            )
        else:
            record.setdefault("delivery_status", "sent")

        await store.store_message(entity_id, record)

        # Inbound (non-outgoing) messages may have advanced the unread
        # count for this conversation. Compute the new derived count
        # from the store + persistent cursor and fire
        # EVENT_UNREAD_UPDATED with the new count attached so the
        # panel's `_loadUnreadCounts` round-trip sees the updated value
        # on refetch. This replaces the prior
        # `tracker.mark_unread(entity_id)` call. The derivation reads
        # from `store` (which has just been written to via
        # `store.store_message` above) so the count reflects the post-
        # write state. Eliminates the desync class where the in-memory
        # counter reset on HA restart while the persistent cursor
        # survived.
        if not record["outgoing"]:
            tracker = hass.data.get(DOMAIN, {}).get("unread_tracker")
            if tracker is not None:
                cursor = tracker.get_last_read(entity_id)
                new_count = await store.count_unread_after(entity_id, cursor)
                hass.bus.async_fire(
                    EVENT_UNREAD_UPDATED,
                    {"entity_id": entity_id, "unread_count": new_count},
                )

    return _handle


def _make_delivery_update_handler(hass: HomeAssistant, entry_id: str):
    """Return a listener that applies meshcore_delivery_update to a stored message.

    If ``entity_id`` is missing on the event (older event format), fall
    back to an all-conversations scan to locate the message by id.
    """

    async def _handle(event: Event) -> None:
        store = _resolve_store(hass, entry_id)
        if store is None:
            return

        data = event.data or {}
        msg_id = _store_message_id(data)
        if not msg_id:
            return

        # Progressive updates are intermediate enrichment fired from
        # handle_outgoing_message's collection passes — they carry rx_log
        # data accumulated so far but never carry an authoritative
        # delivery_status. If we computed a status from a progressive
        # event we'd downgrade an already-"sent" message back to "pending"
        # and the bubble would flip to "Waiting…" mid-flight. So for
        # progressive events, only the rx_log/repeater_count fields are
        # written; delivery_status is left to whatever the final
        # EVENT_MESHCORE_MESSAGE established.
        progressive = bool(data.get("progressive"))

        explicit_status = data.get("delivery_status")
        if explicit_status:
            status = explicit_status
        elif progressive:
            status = None  # don't touch
        else:
            status = "delivered" if data.get("ack_received") is True else ("sent" if data.get("message_type") in ("channel", "direct", "dm") else None)

        kwargs: dict[str, Any] = {}
        for k in ("rx_log_data", "repeater_count", "ack_received", "repeats_observable", "collecting"):
            if k in data:
                kwargs[k] = data[k]

        if "progressive" in data:
            kwargs["collecting"] = progressive

        # Enrich rx_log entries (path_nodes/hop_count derived from path/path_len)
        # before any persistence so updates and the rx_log mirror stay aligned
        # with what _make_message_handler writes.
        if kwargs.get("rx_log_data"):
            enrich_rx_log_entries(kwargs["rx_log_data"])

        entity_id = data.get("entity_id")
        if entity_id:
            await store.update_message_delivery(entity_id, msg_id, status, **kwargs)
        else:
            await store.update_message_delivery_any(msg_id, status, **kwargs)

    return _handle


def _make_connection_state_handler(
    hass: HomeAssistant, entry_id: str, *, connected: bool
):
    """Return a listener for meshcore_connected / meshcore_disconnected.

    The store does not currently persist node connection state — the panel
    surfaces it from binary_sensor entity state. This handler is a hook
    point for future use (e.g. inserting system messages into a
    conversation timeline). For now it is a no-op stub that exists so the
    subscription is in place and any future behavior change does not
    require an integration restart.
    """

    @callback
    def _handle(event: Event) -> None:
        _LOGGER.debug(
            "meshcore_%sconnected received (entry %s); no action taken",
            "" if connected else "dis",
            entry_id,
        )

    return _handle


def _resolve_store(hass: HomeAssistant, entry_id: str) -> MessageStore | None:
    """Look up the MessageStore for an entry, defensively."""
    entry = hass.config_entries.async_get_entry(entry_id)
    if entry is None or not isinstance(entry.runtime_data, MeshCoreChatRuntimeData):
        return None
    return entry.runtime_data.store


async def _async_open_store(hass: HomeAssistant, entry: MeshCoreChatConfigEntry) -> MessageStore:
    """Open the message store the options ask for, moving messages across when it changed.

    JSON → SQLite: the JSON chats are copied into the database in the
    background, keeping the JSON files as a backup. Messages arriving
    meanwhile are stored straight into the database; the copy skips any
    already there, so none are lost or doubled.

    SQLite → JSON: the newest messages of each chat (up to the JSON limit)
    are written back to JSON before the store opens. The database is kept.
    """
    from .sqlite_store import SqliteMessageStore, db_path

    want_sqlite = entry.options.get(OPT_STORAGE, STORAGE_JSON) == STORAGE_SQLITE
    if want_sqlite:
        store: MessageStore = SqliteMessageStore(hass, entry)
        await store.async_load_index()
        if await store.get_meta("active") != "1":
            json_store = MessageStore(hass, entry)
            await json_store.async_load_index()

            async def _copy_in() -> None:
                try:
                    added = await store.import_json(json_store)
                    await store.set_meta("active", "1")
                    _LOGGER.info("MeshCore Chat: copied %d messages into the SQLite store (JSON files kept)", added)
                except Exception:  # pragma: no cover - defensive
                    _LOGGER.exception("MeshCore Chat: copying messages into SQLite failed; it will retry on next start")

            entry.async_create_background_task(hass, _copy_in(), "meshcore_chat copy messages into SQLite")
        return store

    store = MessageStore(hass, entry)
    await store.async_load_index()
    path = db_path(hass, entry.entry_id)
    if await hass.async_add_executor_job(path.exists):
        db = SqliteMessageStore(hass, entry, path)
        try:
            if await db.get_meta("active") == "1":
                limit = min(
                    int(entry.options.get(OPT_MAX_MESSAGES_PER_CONVERSATION, DEFAULT_MAX_MESSAGES_PER_CONVERSATION)),
                    JSON_MAX_MESSAGES,
                )
                chats = await db.export_json(store, limit)
                await db.set_meta("active", "0")
                _LOGGER.info("MeshCore Chat: copied %d chats back from SQLite to JSON (database kept)", chats)
        finally:
            await db.async_unload()
    return store


async def _async_options_updated(
    hass: HomeAssistant, entry: MeshCoreChatConfigEntry
) -> None:
    """Handle options-flow updates without requiring an HA restart.

    Retention values are read lazily from ``entry.options`` on each
    MessageStore call, so per-conversation caps take effect immediately
    on the next save. The retention-window threshold, however, is only
    applied during ``cleanup_old_messages`` — re-run it now so a tighter
    retention window prunes immediately rather than at next HA startup.
    """
    store = _resolve_store(hass, entry.entry_id)
    if store is None:
        return
    from .sqlite_store import SqliteMessageStore

    # A different storage choice needs the store re-opened (and messages moved).
    if isinstance(store, SqliteMessageStore) != (entry.options.get(OPT_STORAGE, STORAGE_JSON) == STORAGE_SQLITE):
        hass.config_entries.async_schedule_reload(entry.entry_id)
        return
    try:
        await store.cleanup_old_messages()
    except Exception as ex:  # pragma: no cover - defensive
        _LOGGER.warning("Options-update retention pass failed: %s", ex)
