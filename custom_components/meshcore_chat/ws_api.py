"""MeshCore Chat WebSocket API.

Lifted from the upstream meshcore integration's ws_api.py for the
companion integration. All type strings are namespaced under
meshcore_chat/* to avoid collision with upstream meshcore/* commands.
Coordinator state lookups go via hass.data[MESHCORE_DOMAIN] because the
chat panel acts as a consumer of the upstream meshcore integration's
coordinator.
"""
from __future__ import annotations

import asyncio
import re
import hashlib
import inspect
import json
import logging
import os
import time
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import voluptuous as vol
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers import issue_registry as ir

from . import MeshCoreChatRuntimeData, _sync_upstream_repair_issue
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from .const import (
    CONF_NAME_UPSTREAM,
    DOMAIN,
    ENTITY_DOMAIN_BINARY_SENSOR,
    MESHCORE_DOMAIN,
)
from .message_store import MessageStore
from .utils import entry_flood_scopes, format_entity_id, sanitize_name

_LOGGER = logging.getLogger(__name__)


# ─── Exception translations ──────────────────────────────────────────────
#
# `strings.json` and `translations/en.json` carry the canonical user-facing
# exception messages keyed under the top-level ``exceptions`` block. The
# WS error path looks them up via ``_t(translation_key)``.
#
# Today the lookup resolves against the bundled ``translations/en.json``
# at module import — single locale, no per-user resolution. The hard-
# coded fallback dict (``_EXCEPTION_FALLBACKS``) keeps the call path
# resilient if the JSON shape changes or the file is missing in some
# distribution scenarios.
#
# Future direction: when Home Assistant's translation API gains stable
# Python-side support for non-entity contexts (WS handlers, in
# particular), replace ``_t(key)`` with the API call and feed it the
# active user's language. The translation keys used by ``_WS_ERROR_MAP``
# are deliberately stable so the future swap touches only the helper
# body — not the call sites or the ``strings.json`` schema.
#
# Reference: https://developers.home-assistant.io/docs/internationalization/core
# (the ``async_get_exception_message`` helper covers entity / device
# contexts but is not yet a clean fit for ad-hoc WS-handler errors).

_EXCEPTION_FALLBACKS: dict[str, str] = {
    "operation_failed": "Operation failed",
    "device_not_connected": "Device not connected",
    "operation_timed_out": "Operation timed out",
    "invalid_request": "Invalid request parameters",
    "no_meshcore_coordinator": "No active MeshCore coordinator",
}


def _load_bundled_exception_messages() -> dict[str, str]:
    """Load ``exceptions.<key>.message`` from the bundled en translations.

    Falls back to ``_EXCEPTION_FALLBACKS`` if the file is missing,
    malformed, or a key is absent. This keeps the WS error path
    resilient — a missing translation never raises, it just degrades to
    the hard-coded English string.
    """
    path = Path(__file__).parent / "translations" / "en.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        block = data.get("exceptions") or {}
    except (OSError, ValueError):  # pragma: no cover - defensive
        return dict(_EXCEPTION_FALLBACKS)

    resolved = dict(_EXCEPTION_FALLBACKS)
    for key, entry in block.items():
        if isinstance(entry, dict):
            message = entry.get("message")
            if isinstance(message, str) and message:
                resolved[key] = message
    return resolved


_EXCEPTION_MESSAGES: dict[str, str] = _load_bundled_exception_messages()


def _t(key: str) -> str:
    """Look up a translated exception message.

    Today: returns the en-locale literal from the bundled
    ``translations/en.json`` (loaded once at import). Falls back to the
    hard-coded English string in ``_EXCEPTION_FALLBACKS`` if the key is
    absent. Never raises.

    Future: integrate with HA's translation infrastructure for per-user
    locale resolution. See the module-level comment above.
    """
    return _EXCEPTION_MESSAGES.get(key) or _EXCEPTION_FALLBACKS.get(key) or key


def _resolve_coordinator(hass: HomeAssistant, entry_id: str | None = None):
    """Discovery-only: locate the upstream meshcore coordinator.

    Pure lookup — no side effects. The wrapper ``_get_coordinator`` is
    the public-ish entry point that adds the repair-issue sync; this
    inner helper is what callers use when they need the discovery result
    without triggering the issue create/delete (currently only the
    wrapper itself).

    Behavior:
      - ``entry_id`` supplied and matches a registered coordinator → return it.
      - ``entry_id`` supplied but no match → log WARNING and return None.
        This is a frontend bug (wrong field passed as entry_id, stale
        entry_id after an upstream entry was removed, etc.) and should
        surface as a ``not_found`` WS error, not silently masquerade as
        the first coordinator.
      - ``entry_id`` omitted (None) → fall back to first coordinator.
        This is the legitimate "I don't care which one" path used by
        commands that operate on singleton state.

    Note on scope: this hardening only protects code paths that actually
    call ``_get_coordinator(...)`` / ``_resolve_coordinator(...)``. Handlers
    that accept ``entry_id`` in their schema but ignore it at the body
    level (SILENT-IGNORE — caught by
    ``tests/components/meshcore_chat/test_ws_api_entry_id_audit.py``)
    or route through a different resolver (e.g., ``_get_store`` — see
    its symmetric hardening for the chat-companion lookup) need their
    own coverage.
    """
    if MESHCORE_DOMAIN not in hass.data:
        return None

    if entry_id is not None:
        coord = hass.data[MESHCORE_DOMAIN].get(entry_id)
        if coord is None:
            _LOGGER.warning(
                "ws_api received unknown entry_id %r; valid: %s",
                entry_id, list(hass.data[MESHCORE_DOMAIN]),
            )
            return None
        return coord if hasattr(coord, "api") else None

    # entry_id explicitly omitted — fall back to first coordinator.
    for value in hass.data[MESHCORE_DOMAIN].values():
        if hasattr(value, "api"):
            return value
    return None


def _resolve_all_coordinators(hass: HomeAssistant) -> list:
    """Discovery-only: enumerate all active upstream coordinators.

    Pure lookup — no side effects. See ``_resolve_coordinator`` doc for
    the inner-vs-wrapper split.
    """
    if MESHCORE_DOMAIN not in hass.data:
        return []
    return [
        (entry_id, coord)
        for entry_id, coord in hass.data[MESHCORE_DOMAIN].items()
        if hasattr(coord, "api")
    ]


def _get_coordinator(hass: HomeAssistant, entry_id: str | None = None):
    """Get the upstream meshcore coordinator for ``entry_id``, or first available.

    The companion does not own a coordinator — it consumes the upstream
    integration's coordinator via ``hass.data[MESHCORE_DOMAIN][meshcore_entry_id]``.
    The ``entry_id`` argument here, when supplied by the frontend, is the
    *upstream* meshcore config-entry id (the chat panel discovers it via the
    ``meshcore_chat/get_devices`` command, which in turn reads upstream's
    coordinator registry). When omitted, the first registered upstream
    coordinator is used.

    Side effect: synchronizes the ``upstream_meshcore_unavailable`` repair
    issue based on what discovery just observed. Idempotent (HA dedupes
    by (domain, issue_id); delete-on-non-existent is a no-op), so the
    panel-polling rate is safe.
    """
    coord = _resolve_coordinator(hass, entry_id)
    _sync_upstream_repair_issue(hass)
    return coord


def _get_all_coordinators(hass: HomeAssistant) -> list:
    """Get all active upstream coordinators.

    Side effect: synchronizes the ``upstream_meshcore_unavailable`` repair
    issue based on what discovery just observed (see ``_get_coordinator``
    for the rationale).
    """
    coords = _resolve_all_coordinators(hass)
    _sync_upstream_repair_issue(hass)
    return coords


def _integration_supports_routed_contact_cleanup(hass: HomeAssistant) -> bool:
    """True when the installed meshcore integration owns the routed contact
    cleanup — i.e. its ``remove_contact`` handler also removes the per-contact
    ``binary_sensor`` (and discards the pubkey) on large-mesh installs.

    Probed via the presence of the ``meshcore.get_discovered_contact``
    service, which is registered by the same integration build that carries
    the routed cleanup. When the probe is false, callers fall back to their
    own inlined SDK mutation + coordinator sync, which is correct on
    integrations without the large-mesh entity lifecycle (no per-contact
    ``binary_sensor`` exists there to orphan).
    """
    return hass.services.has_service(MESHCORE_DOMAIN, "get_discovered_contact")


# Maps Python exception types to WS error codes + translation keys.
# Order matters — first match wins. Add new entries above the catch-all
# in ``_ws_send_error_safe`` to surface specific failures before they
# fall through to "error".
#
# The third tuple element is a translation key from ``strings.json``'s
# ``exceptions`` block, not a literal message. ``_ws_send_error_safe``
# resolves it via ``_t(key)`` so the user-facing text lives in
# ``strings.json`` / ``translations/en.json`` rather than scattered
# across the code. The WS error *codes* (the second
# tuple element) are unchanged — clients keying on ``timeout`` /
# ``not_connected`` / ``invalid`` continue to work.
_WS_ERROR_MAP: list[tuple[type[BaseException], str, str]] = [
    (asyncio.TimeoutError, "timeout", "operation_timed_out"),
    (ConnectionError, "not_connected", "device_not_connected"),
    (vol.Invalid, "invalid", "invalid_request"),
]


def _ws_send_error_safe(
    connection: websocket_api.ActiveConnection,
    msg_id: int,
    ex: Exception,
    *,
    handler: str,
    default_code: str = "error",
    default_translation_key: str = "operation_failed",
) -> None:
    """Log a WS handler exception with context and send a generic error.

    Logs the full traceback at ERROR level for diagnosis. Sends a generic
    user-facing message to the client — internal exception strings (which
    may include path info, SDK details, or stack-trace fragments) are
    deliberately not echoed.

    User-facing messages are resolved via ``_t(translation_key)`` so the
    canonical text lives in ``strings.json`` / ``translations/en.json``
    rather than literal strings inline.
    """
    _LOGGER.exception("%s failed: %s", handler, ex)
    for exc_type, code, translation_key in _WS_ERROR_MAP:
        if isinstance(ex, exc_type):
            connection.send_error(msg_id, code, _t(translation_key))
            return
    connection.send_error(msg_id, default_code, _t(default_translation_key))


# One-shot guard so the legacy-fallback warning fires at most once per
# process — without this, a busy panel that polls contacts every few
# seconds against an old meshcore install would flood the log.
_LEGACY_CONTACTS_FALLBACK_LOGGED = False


async def _get_contacts_via_service(
    hass: HomeAssistant, entry_id: str | None = None
) -> list | None:
    """Fetch contacts via the documented meshcore.get_contacts service.

    Returns the contacts list on success, an empty list when the service
    reports an error envelope (no_coordinator / coordinator_error), or
    None when there is no MeshCore coordinator at all (caller maps to
    "not_found"). Callers that need to distinguish "no coordinator" from
    "service-side error" should inspect the legacy direct-coordinator
    path instead — but in practice the chat panel just shows a generic
    "no coordinator" toast in either case.

    Falls back to ``coordinator.get_all_contacts()`` on installs running
    meshcore<2.6.0 (no service registered), so existing users don't lose
    contact-list functionality during the version-floor announcement
    window. The fallback warning is logged at most once per process.
    """
    if not hass.services.has_service(MESHCORE_DOMAIN, "get_contacts"):
        global _LEGACY_CONTACTS_FALLBACK_LOGGED
        if not _LEGACY_CONTACTS_FALLBACK_LOGGED:
            _LOGGER.warning(
                "meshcore.get_contacts service not registered — falling back "
                "to coordinator.get_all_contacts(). Upgrade to meshcore>=2.6.0 "
                "for the documented public surface."
            )
            _LEGACY_CONTACTS_FALLBACK_LOGGED = True
        coordinator = _get_coordinator(hass, entry_id)
        if not coordinator:
            return None
        return list(coordinator.get_all_contacts() or [])

    service_data: dict = {}
    if entry_id:
        service_data["entry_id"] = entry_id

    try:
        result = await hass.services.async_call(
            MESHCORE_DOMAIN,
            "get_contacts",
            service_data,
            blocking=True,
            return_response=True,
        )
    except Exception as ex:
        _LOGGER.error("meshcore.get_contacts service call failed: %s", ex)
        return None

    if not result:
        return None
    # Service returns {"contacts": [...]} on success and
    # {"contacts": [], "error": "..."} on error envelopes. Treat either
    # as "no usable data" by checking for a non-empty list before the
    # presence-of-error flag — the chat doesn't surface the upstream
    # error string today, so collapse to the existing "not_found" UX.
    if "error" in result and not result.get("contacts"):
        return None
    return list(result.get("contacts") or [])


def _get_store(
    hass: HomeAssistant, entry_id: str | None = None
) -> MessageStore | None:
    """Return the companion's per-entry MessageStore.

    Per-entry state lives on ``entry.runtime_data`` (Bronze convention,
    post-2024.6). ``entry_id`` here is the *companion's* config-entry id
    (typically a singleton per HA instance because the panel is installed
    once). When omitted, falls back to the first companion config entry
    that has a runtime_data store.

    Defensive ``getattr`` shields the isinstance check from entries
    belonging to other integrations: HA's ``ConfigEntry`` only
    materialises ``runtime_data`` on the entry whose setup populated it,
    so a direct attribute read on a non-companion entry raises
    AttributeError. Frontend call sites occasionally pass the parent
    ``meshcore`` integration's entry_id (rather than the chat
    companion's) — bringing that down the same code path was the source
    of a runtime crash; ``getattr`` collapses the miss to a clean None.

    Behavior:
      - ``entry_id`` supplied and resolves to a chat-companion entry
        → return its store.
      - ``entry_id`` supplied but does NOT resolve to a chat-companion
        entry → log WARNING and return None. Mirrors the
        ``_resolve_coordinator`` hardening for the parallel chat-
        companion lookup path. This branch previously returned None
        silently, masking wrong-shape entry_ids.
      - ``entry_id`` omitted (``None``) → fall back to first companion
        entry with a store. This is the legitimate path used by
        ``ws_mark_read`` / ``ws_get_messages_around`` and the three
        handlers (``ws_get_stored_messages``,
        ``ws_get_stored_message_count``, ``ws_search_stored_messages``)
        whose documented-ignore conversion forces the
        ``None``-fallback explicitly.
    """
    if entry_id is not None:
        entry = hass.config_entries.async_get_entry(entry_id)
        if entry is None or not isinstance(
            getattr(entry, "runtime_data", None), MeshCoreChatRuntimeData
        ):
            _LOGGER.warning(
                "ws_api _get_store received entry_id %r that is not a chat companion entry",
                entry_id,
            )
            return None
        return entry.runtime_data.store

    # Fallback: first companion entry with a store.
    for entry in hass.config_entries.async_entries(DOMAIN):
        if isinstance(
            getattr(entry, "runtime_data", None), MeshCoreChatRuntimeData
        ):
            return entry.runtime_data.store
    return None


def _get_channel_scopes(hass: HomeAssistant):
    """Return the process-wide ChannelScopeStore (None before setup).

    The store is created and hydrated by ``async_setup_entry``; handlers
    tolerate ``None`` so a WS call racing entry setup degrades to
    "no scopes" instead of raising.
    """
    return hass.data.get(DOMAIN, {}).get("channel_scopes")


def async_register_ws_commands(hass: HomeAssistant) -> None:
    """Register all MeshCore Chat WebSocket commands."""
    # Device / contact / channel read commands
    websocket_api.async_register_command(hass, ws_get_devices)
    websocket_api.async_register_command(hass, ws_get_contacts)
    websocket_api.async_register_command(hass, ws_get_channels)
    websocket_api.async_register_command(hass, ws_get_flood_scopes)

    # Device config and command-execution commands
    websocket_api.async_register_command(hass, ws_get_managed_devices)
    websocket_api.async_register_command(hass, ws_get_device_config)
    websocket_api.async_register_command(hass, ws_set_device_config)
    websocket_api.async_register_command(hass, ws_execute_local)
    websocket_api.async_register_command(hass, ws_execute_remote)
    websocket_api.async_register_command(hass, ws_set_channel)
    websocket_api.async_register_command(hass, ws_remove_channel)

    # Neighbor management commands
    websocket_api.async_register_command(hass, ws_get_neighbors)
    websocket_api.async_register_command(hass, ws_remove_neighbor)
    websocket_api.async_register_command(hass, ws_cleanup_stale_neighbors)

    # Unread, identity, location, and contact commands
    websocket_api.async_register_command(hass, ws_get_unread_counts)
    websocket_api.async_register_command(hass, ws_get_conversation_previews)
    websocket_api.async_register_command(hass, ws_delete_conversation)
    websocket_api.async_register_command(hass, ws_delete_message)
    websocket_api.async_register_command(hass, ws_mark_read)
    websocket_api.async_register_command(hass, ws_regenerate_identity)
    websocket_api.async_register_command(hass, ws_import_identity)
    websocket_api.async_register_command(hass, ws_export_identity)
    websocket_api.async_register_command(hass, ws_repeater_settings)
    websocket_api.async_register_command(hass, ws_repeater_get)
    websocket_api.async_register_command(hass, ws_repeater_set)
    websocket_api.async_register_command(hass, ws_repeater_action)
    websocket_api.async_register_command(hass, ws_repeater_users)
    websocket_api.async_register_command(hass, ws_spam_filter_get)
    websocket_api.async_register_command(hass, ws_spam_filter_set)
    websocket_api.async_register_command(hass, ws_spam_filter_recent)
    websocket_api.async_register_command(hass, ws_favourites_get)
    websocket_api.async_register_command(hass, ws_favourites_set)
    websocket_api.async_register_command(hass, ws_repeater_link)
    websocket_api.async_register_command(hass, ws_repeater_log)
    websocket_api.async_register_command(hass, ws_set_location_source)
    websocket_api.async_register_command(hass, ws_add_contact)
    websocket_api.async_register_command(hass, ws_add_contact_manual)
    websocket_api.async_register_command(hass, ws_get_unverified_contacts)
    websocket_api.async_register_command(hass, ws_clear_stale_nodes)
    websocket_api.async_register_command(hass, ws_room_login)
    websocket_api.async_register_command(hass, ws_radio_limits)
    websocket_api.async_register_command(hass, ws_room_status)
    websocket_api.async_register_command(hass, ws_room_forget_password)
    websocket_api.async_register_command(hass, ws_remove_contact)
    websocket_api.async_register_command(hass, ws_trace)
    websocket_api.async_register_command(hass, ws_get_blocked_contacts)
    websocket_api.async_register_command(hass, ws_set_contact_blocked)

    # Paginated contacts & counts
    websocket_api.async_register_command(hass, ws_get_contacts_paginated)
    websocket_api.async_register_command(hass, ws_get_node_counts)
    websocket_api.async_register_command(hass, ws_clear_discovered_contacts)

    # Message store commands
    websocket_api.async_register_command(hass, ws_get_stored_messages)
    websocket_api.async_register_command(hass, ws_get_stored_message_count)
    websocket_api.async_register_command(hass, ws_search_stored_messages)
    websocket_api.async_register_command(hass, ws_get_messages_around)
    websocket_api.async_register_command(hass, ws_direct_hops)
    websocket_api.async_register_command(hass, ws_route_events)
    websocket_api.async_register_command(hass, ws_firmware_source)
    websocket_api.async_register_command(hass, ws_firmware_source_set)
    websocket_api.async_register_command(hass, ws_storage_get)
    websocket_api.async_register_command(hass, ws_storage_set)
    websocket_api.async_register_command(hass, ws_storage_clear_chat)

    _LOGGER.debug("Registered MeshCore Chat WebSocket API commands")


# ─── meshcore/get_devices ────────────────────────────────────────────
# Returns list of configured MeshCore companion devices (config entries)
# so the panel can populate the device switcher dropdown.


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_devices",
    }
)
@callback
def ws_get_devices(hass, connection, msg):
    """Return all configured MeshCore companion devices."""
    devices = []
    for entry_id, coordinator in _get_all_coordinators(hass):
        devices.append(
            {
                "entry_id": entry_id,
                "name": coordinator.name or "Unknown",
                "pubkey": coordinator.pubkey or "",
                "pubkey_prefix": (coordinator.pubkey or "")[:12],
                "firmware": coordinator.device_info.get("sw_version", ""),
                "connected": coordinator.api.connected,
            }
        )
    connection.send_result(msg["id"], {"devices": devices})


# ─── meshcore/get_contacts ───────────────────────────────────────────
# Returns all contacts (saved + discovered) with full attributes.


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_contacts",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_get_contacts(hass, connection, msg):
    """Return all contacts for the specified (or first) config entry.

    Delegates to the upstream meshcore.get_contacts service (PR #216,
    meshcore>=2.6.0), with a legacy fallback to
    coordinator.get_all_contacts() for users on older meshcore — see
    _get_contacts_via_service.
    """
    contacts = await _get_contacts_via_service(hass, msg.get("entry_id"))
    if contacts is None:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return
    connection.send_result(msg["id"], {"contacts": contacts})


# ─── meshcore/get_contacts_paginated ─────────────────────────────────
# Returns paginated, filtered contacts with type counts.


def _compute_type_counts(contacts: list) -> dict:
    """Compute per-type counts for a list of contacts.

    Inlined from the upstream meshcore coordinator
    (`_compute_type_counts` static method). The upstream coordinator this
    companion consumes deliberately omits `get_contacts_paginated` /
    `get_node_counts`, so the companion duplicates the small amount of
    logic that operates on the public `get_all_contacts()` payload.
    TODO: refactor into a single `coordinator_facade` module.
    """
    counts = {"clients": 0, "repeaters": 0, "room_servers": 0, "sensors": 0}
    for c in contacts:
        t = c.get("type", 0)
        if t in (0, 1):
            counts["clients"] += 1
        elif t == 2:
            counts["repeaters"] += 1
        elif t == 3:
            counts["room_servers"] += 1
        elif t == 4:
            counts["sensors"] += 1
    return counts


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_contacts_paginated",
        vol.Optional("entry_id"): str,
        vol.Optional("category", default="all"): vol.In(
            ["all", "added", "discovered"]
        ),
        vol.Optional("node_type"): int,
        vol.Optional("node_types"): [int],
        vol.Optional("search"): str,
        vol.Optional("limit", default=50): int,
        vol.Optional("offset", default=0): int,
        vol.Optional("sort_by", default="last_heard"): vol.In(
            ["last_heard", "name", "prefix"]
        ),
        vol.Optional("reverse", default=False): bool,
    }
)
@websocket_api.async_response
async def ws_get_contacts_paginated(hass, connection, msg):
    """Return paginated contacts with filtering and type counts.

    Filters/sorts/paginates the contact list returned by upstream's
    meshcore.get_contacts service (PR #216, meshcore>=2.6.0). The
    upstream service deliberately doesn't ship a paginated/filtered
    variant — companions own this layer.
    """
    all_contacts = await _get_contacts_via_service(hass, msg.get("entry_id"))
    if all_contacts is None:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    category = msg["category"]
    node_type = msg.get("node_type")
    search = msg.get("search")
    limit = msg["limit"]
    offset = msg["offset"]
    sort_by = msg["sort_by"]

    # Category filter (added vs discovered)
    if category == "added":
        filtered = [c for c in all_contacts if c.get("added_to_node")]
    elif category == "discovered":
        filtered = [c for c in all_contacts if not c.get("added_to_node")]
    else:
        filtered = list(all_contacts)

    # Type counts BEFORE search filter (but after category filter), so the
    # category badges remain stable as the user types in the search box.
    type_counts = _compute_type_counts(filtered)

    # Search filter (substring match against adv_name and pubkey_prefix)
    if search:
        search_lower = search.lower()
        filtered = [
            c for c in filtered
            if search_lower in (c.get("adv_name") or "").lower()
            or search_lower in (c.get("pubkey_prefix") or "").lower()
        ]

    # Type filter — clients are 0 OR 1 (firmware-emitted ambiguity).
    if node_type is not None:
        if node_type <= 1:
            filtered = [c for c in filtered if c.get("type", 0) in (0, 1)]
        else:
            filtered = [c for c in filtered if c.get("type") == node_type]
    # Several types at once (clients are 0 or 1, as above).
    node_types = msg.get("node_types")
    if node_types:
        wanted = {1 if t <= 1 else t for t in node_types}
        filtered = [c for c in filtered if (1 if (c.get("type") or 0) <= 1 else c.get("type")) in wanted]

    # Sort BEFORE pagination so the visible page reflects the true top-N.
    if sort_by == "name":
        # Strip leading whitespace before lowering — some firmware emits
        # adv_name with a leading space which would otherwise sort below all
        # printable chars.
        filtered.sort(key=lambda c: (c.get("adv_name") or "").strip().lower())
    elif sort_by == "prefix":
        filtered.sort(key=lambda c: c.get("pubkey_prefix") or "")
    else:
        # "last_heard" default — keyed on the node's own last advert, so the
        # Contacts and Discovered tabs agree. Some firmware stamps adverts
        # decades ahead (year 2081+); anything more than a day in the future
        # counts as unknown and sorts last instead of pinning to the top.
        horizon = time.time() + 86400

        def heard(c):
            t = c.get("last_advert") or 0
            return t if 0 < t <= horizon else 0

        filtered.sort(key=heard, reverse=True)

    # Flip the chosen order (Z–A, or longest ago first). Nodes with no known
    # last advert stay at the bottom either way.
    if msg.get("reverse"):
        if sort_by == "last_heard":
            known = [c for c in filtered if heard(c)]
            filtered = known[::-1] + [c for c in filtered if not heard(c)]
        else:
            filtered.reverse()

    total = len(filtered)
    page = filtered[offset : offset + limit]

    connection.send_result(
        msg["id"],
        {"contacts": page, "total": total, "counts": type_counts},
    )


# ─── meshcore/get_node_counts ────────────────────────────────────────
# Returns counts for each primary category (Level 1 filters).


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_node_counts",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_get_node_counts(hass, connection, msg):
    """Return node counts for each primary filter category.

    Counts are derived from the contact list returned by upstream's
    meshcore.get_contacts service (PR #216, meshcore>=2.6.0). Like
    paginated, this filtering layer is owned by the companion.
    """
    all_contacts = await _get_contacts_via_service(hass, msg.get("entry_id"))
    if all_contacts is None:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    added = sum(1 for c in all_contacts if c.get("added_to_node"))
    discovered = sum(1 for c in all_contacts if not c.get("added_to_node"))
    connection.send_result(
        msg["id"],
        {
            "all": added + discovered,
            "added": added,
            "discovered": discovered,
        },
    )


# ─── meshcore/clear_discovered_contacts ─────────────────────────────
# Clears discovered contacts. If days_threshold is provided, only
# contacts whose lastmod exceeds that age are removed; otherwise all
# discovered contacts are removed.


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/clear_discovered_contacts",
        vol.Optional("days_threshold"): vol.All(int, vol.Range(min=1, max=365)),
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_clear_discovered_contacts(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Clear discovered contacts, optionally only those older than N days."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No active MeshCore coordinator")
        return

    days_threshold = msg.get("days_threshold")
    if days_threshold is not None:
        removed = await coordinator._cleanup_stale_discovered_contacts(days_threshold)
    else:
        # Clear all discovered contacts
        from homeassistant.helpers import entity_registry as er
        entity_registry = er.async_get(hass)
        removed = len(coordinator._discovered_contacts)

        for public_key in list(coordinator._discovered_contacts.keys()):
            _drop_discovered_contact_entities(coordinator, entity_registry, public_key)

        coordinator._discovered_contacts.clear()
        invalidate = getattr(coordinator, "invalidate_contacts", None)
        if callable(invalidate):
            invalidate()

        try:
            await coordinator._store.async_save(coordinator._discovered_contacts)
        except Exception as ex:
            _LOGGER.error("Error saving discovered contacts: %s", ex)

        updated_data = dict(coordinator.data) if coordinator.data else {}
        updated_data["contacts"] = coordinator.get_all_contacts()
        coordinator.async_set_updated_data(updated_data)

    connection.send_result(msg["id"], {"removed": removed})



def _drop_discovered_contact_entities(coordinator, entity_registry, public_key: str) -> None:
    """Remove a dropped discovered contact's entities, the way meshcore-ha does.

    meshcore-ha 3.0.8+ keeps the entities when the contact is on the node (its
    sensor is shared with the discovered record) or the node's contact list
    has not been read yet, and forgets the sensor so the node gets it back
    when heard again. Older versions get the plain removal.
    """
    may_remove = getattr(coordinator, "may_remove_discovered_entities", None)
    remove = getattr(coordinator, "_remove_discovered_contact_entities", None)
    if callable(may_remove) and callable(remove):
        if may_remove(public_key):
            remove(public_key)
            forget = getattr(coordinator, "forget_contact_sensor", None)
            if callable(forget):
                forget(public_key[:12])
        else:
            coordinator.defer_discovered_teardown(public_key)
        return
    contact = coordinator._discovered_contacts.get(public_key) or {}
    if contact.get("added_to_node"):
        return
    tracked = getattr(coordinator, "tracked_diagnostic_binary_contacts", None)
    if tracked is not None:
        tracked.discard(public_key)
    entity_id = entity_registry.async_get_entity_id(
        "binary_sensor", MESHCORE_DOMAIN,
        f"{coordinator.config_entry.entry_id}_contact_{public_key[:12]}",
    )
    if entity_id:
        entity_registry.async_remove(entity_id)

# ─── meshcore/get_channels ──────────────────────────────────────────
# Returns channel list with names and settings.


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_channels",
        vol.Optional("entry_id"): str,
    }
)
@callback
def ws_get_channels(hass, connection, msg):
    """Return channel information for the specified (or first) config entry."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    scope_store = _get_channel_scopes(hass)
    upstream_entry_id = coordinator.config_entry.entry_id
    # Channel keys let anyone read and post on a private channel from their
    # own radio. Only admins can edit channels (the only place the panel
    # shows a key), so other users get the channels without their keys.
    include_secrets = bool(getattr(connection.user, "is_admin", False))

    channels = []
    for idx in range(coordinator.max_channels):
        info = coordinator._channel_info.get(idx, {})
        channel_name = info.get("channel_name", "")
        # Skip unused/unconfigured channel slots
        if not channel_name or channel_name == "(unused)":
            continue
        # Sanitize settings: convert bytes to hex strings for JSON serialization
        sanitized = {}
        for k, v in info.items():
            if not include_secrets and "secret" in k.lower():
                continue
            if isinstance(v, bytes):
                sanitized[k] = v.hex()
            elif isinstance(v, dict):
                sanitized[k] = {
                    sk: sv.hex() if isinstance(sv, bytes) else sv
                    for sk, sv in v.items()
                }
            else:
                sanitized[k] = v
        channel_entry = {
            "channel_idx": idx,
            "name": channel_name,
            "settings": sanitized,
        }
        # Merge the persisted per-channel region scope. The device-side
        # channel slot carries no scope field — the chat owns this record
        # (see channel_scopes.py) and the frontend threads it into
        # meshcore.send_channel_message's scope argument on each send.
        scope = scope_store.get(upstream_entry_id, idx) if scope_store else None
        if scope:
            channel_entry["scope"] = scope
        channels.append(channel_entry)
    connection.send_result(msg["id"], {"channels": channels})


# ─── meshcore/get_flood_scopes ──────────────────────────────────────────
# Region-scope allowlist from the upstream integration's Global Settings


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_flood_scopes",
        vol.Optional("entry_id"): str,
    }
)
@callback
def ws_get_flood_scopes(hass, connection, msg):
    """Return the upstream integration's configured region-scope names.

    Reads the comma-separated allowlist the user maintains in the
    meshcore integration's Global Settings (``flood_scopes`` in current
    options, with a data fallback for older entries). Returns
    ``{"scopes": [...named regions...], "global": <bool>}``. The
    ``global`` flag is true when the allowlist contains the ``*``
    wildcard, which the firmware treats as "all regions / global flood";
    the dialog renders it as one explicit "All regions" choice rather
    than mixing the sentinel into the named-region list. ``scopes`` is
    empty (and ``global`` false) when the allowlist is unconfigured or
    when the installed meshcore predates the feature — the channel dialog
    renders its setup guidance in that case, which also prevents
    configuring scoped sends against an integration whose
    send_channel_message would reject the scope argument.
    """
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    # Shared parser (utils.parse_flood_scope_allowlist) so this picker and
    # the inbound-label self-derive can't drift on '*'/'#' handling: '#'
    # and blanks are dropped, '*' becomes the distinct "all regions /
    # global flood" flag (kept out of the named-region list) so the dialog
    # renders one canonical global option.
    scopes, has_global = entry_flood_scopes(coordinator.config_entry)
    connection.send_result(msg["id"], {"scopes": scopes, "global": has_global})


# ─── meshcore/get_managed_devices ───────────────────────────────────────
# Returns tracked repeaters and clients with entity IDs


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_managed_devices",
        vol.Optional("entry_id"): str,
    }
)
@callback
def ws_get_managed_devices(hass, connection, msg):
    """Return managed repeaters and clients."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    repeaters = []
    clients = []
    dev_reg = dr.async_get(hass)
    entry_id = coordinator.config_entry.entry_id
    now = time.time()

    def _device_status(pubkey_prefix: str, update_interval: int) -> str:
        """Derive per-device online status from poll history.

        Returns 'online' if the last successful request was within
        2.5x the update interval, 'offline' if it was longer ago,
        or 'unknown' if no request has been made yet.  Also requires
        the companion BLE/serial link to be up.
        """
        if not coordinator.api.connected:
            return "offline"
        last_success = coordinator._last_successful_request.get(pubkey_prefix)
        if last_success is None:
            return "unknown"
        staleness_window = max(update_interval, 300) * 2.5
        return "online" if (now - last_success) < staleness_window else "offline"

    # Process tracked repeaters
    for repeater_config in coordinator._tracked_repeaters:
        pubkey_prefix = repeater_config.get("pubkey_prefix", "")
        repeater_name = repeater_config.get("name", "")
        stats = {} if _modern_parent(coordinator.api) else coordinator._repeater_stats.get(pubkey_prefix, {})
        update_interval = repeater_config.get("update_interval", 0)

        # Look up firmware version from HA device registry
        fw_version = stats.get("firmware_version")
        if not fw_version:
            identifier = (MESHCORE_DOMAIN, f"{entry_id}_repeater_{pubkey_prefix}")
            lookup = getattr(dev_reg, "async_get_device_by_identifier", None)
            if callable(lookup):
                device = lookup(identifier, entry_id)
            else:
                matches = [d for d in dr.async_entries_for_config_entry(dev_reg, entry_id) if identifier in d.identifiers]
                device = matches[0] if len(matches) == 1 else None
            if device:
                fw_version = device.sw_version

        repeaters.append(
            {
                "name": repeater_name,
                "pubkey_prefix": pubkey_prefix,
                "password": "***" if repeater_config.get("password") else "",
                "update_interval": update_interval,
                "telemetry_enabled": repeater_config.get("telemetry_enabled", False),
                "neighbors_enabled": repeater_config.get("neighbors_enabled", False),
                "disable_path_reset": repeater_config.get("disable_path_reset", False),
                "connected": coordinator.api.connected,
                "status": _device_status(pubkey_prefix, update_interval),
                "status_entity_id": format_entity_id(
                    ENTITY_DOMAIN_BINARY_SENSOR,
                    pubkey_prefix[:10],
                    "online",
                    sanitize_name(repeater_name),
                ),
                "firmware_version": fw_version,
                "stats": stats,
            }
        )

    # Process tracked clients
    for client_config in coordinator._tracked_clients:
        pubkey_prefix = client_config.get("pubkey_prefix", "")
        client_name = client_config.get("name", "")
        update_interval = client_config.get("update_interval", 0)

        clients.append(
            {
                "name": client_name,
                "pubkey_prefix": pubkey_prefix,
                "update_interval": update_interval,
                "disable_path_reset": client_config.get("disable_path_reset", False),
                "connected": coordinator.api.connected,
                "status": _device_status(pubkey_prefix, update_interval),
                "status_entity_id": format_entity_id(
                    ENTITY_DOMAIN_BINARY_SENSOR,
                    pubkey_prefix[:10],
                    "online",
                    sanitize_name(client_name),
                ),
            }
        )

    connection.send_result(
        msg["id"], {"repeaters": repeaters, "clients": clients}
    )


# ─── meshcore/get_device_config ─────────────────────────────────────────
# Read companion device settings


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_device_config",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_get_device_config(hass, connection, msg):
    """Return companion device config."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    # Gather device config from coordinator
    config = {
        "name": coordinator.name or "",
        "pubkey": coordinator.pubkey or "",
        "firmware_version": coordinator.device_info.get("sw_version", ""),
        "hardware_model": coordinator.device_info.get("model", ""),
        "max_channels": coordinator.max_channels,
    }

    # Radio settings from self_info cache
    self_info = getattr(coordinator.api, 'self_info', {}) or {}
    config["frequency"] = self_info.get("radio_freq")
    config["bandwidth"] = self_info.get("radio_bw")
    config["spreading_factor"] = self_info.get("radio_sf")
    config["coding_rate"] = self_info.get("radio_cr")
    config["tx_power"] = self_info.get("tx_power")

    # Location from self_info
    config["latitude"] = self_info.get("adv_lat")
    config["longitude"] = self_info.get("adv_lon")
    config["altitude"] = None  # Not available in SDK - set_coords() hardcodes altitude to 0

    # Copy only the validated mode, never the DEVICE_INFO payload.
    config["path_hash_mode"] = None
    try:
        if connection.user.is_admin:
            result = await _parent_command(
                hass, connection, msg, coordinator, "send_device_query", _service_only=True
            )
            payload = result.payload
            mode = payload.get("path_hash_mode")
            if type(mode) is int and mode in (0, 1, 2):
                config["path_hash_mode"] = mode
    except Exception:
        # Unsupported services, unavailable radios and permission failures must
        # not prevent reading cached settings. Never log the response.
        pass

    # Location source
    config["location_source"] = getattr(coordinator, "location_source", "manual")
    # The last manual coordinates, kept on the server: the radio only stores
    # one position, so switching to GPS would otherwise lose them.
    if config["location_source"] == "manual":
        await _remember_manual_location(hass, coordinator, config.get("latitude"), config.get("longitude"))
    _mstore, saved = await _manual_locations(hass)
    config["manual_location"] = saved.get(_radio_key(coordinator))

    # Connection info
    entry_data = coordinator.config_entry.data if coordinator.config_entry else {}
    config["connection_type"] = entry_data.get("connection_type", "unknown")
    conn_type = config["connection_type"]
    if conn_type == "usb":
        config["connection_address"] = entry_data.get("usb_path", "")
    elif conn_type == "ble":
        config["connection_address"] = entry_data.get("ble_address", "")
    elif conn_type == "tcp":
        host = entry_data.get("tcp_host", "")
        port = entry_data.get("tcp_port", "")
        config["connection_address"] = f"{host}:{port}" if host else ""
    else:
        config["connection_address"] = ""

    connection.send_result(msg["id"], config)


# ─── meshcore/set_device_config ─────────────────────────────────────────
# Write companion device settings


class RenameError(Exception):
    """Raised when the device firmware rejects a ``set_name`` command.

    Mirrors :class:`IdentityImportError` but for the rename path. Carries
    the firmware-reported error code (e.g. ``firmware rejected new name:
    ERR_CODE_ILLEGAL_ARG``). Surfaced via
    ``connection.send_error(..., "rename_rejected", str(ex))`` so the
    frontend gets the actual rejection reason instead of a generic
    "Operation failed" via ``_ws_send_error_safe``'s default mapping.

    The direct-SDK + ``EventType.ERROR``-check pattern used by the
    identity-change path is mirrored here on the rename path so the same
    silent-success-on-firmware-error issue cannot recur.
    """


def _migrate_entity_ids_name_suffix(
    hass: HomeAssistant,
    meshcore_entry_id: str,
    old_suffix: str,
    new_suffix: str,
) -> list[tuple[str, str]]:
    """Rewrite entity_ids ending in ``_{old_suffix}`` to end in ``_{new_suffix}``.

    Walks the HA entity registry, filters by the meshcore
    ``config_entry_id``, and rewrites ``entity_id`` via
    ``entity_registry.async_update_entity``. Returns a list of
    ``(old_entity_id, new_entity_id)`` pairs for every successful
    rewrite — caller uses this to populate the ``entity_list``
    placeholder of the ``name_changed`` repair issue so the user can
    see exactly which entity_ids changed.

    Companion to PR #169's ``_migrate_entity_ids`` in ``meshcore-ha`` —
    same pattern, but operates on the trailing **name suffix** (where
    ``set_name`` impacts entity_ids per ``utils.py:format_entity_id``)
    instead of the leading **pubkey prefix** (where
    ``import_private_key`` impacts entity_ids). The two migrations are
    independent and never conflict.

    Idempotent on identical or empty suffixes (no mutations, returns
    empty list). Errors on individual entities are logged and
    swallowed — one bad entity should not abort the whole migration.
    """
    if not old_suffix or not new_suffix or old_suffix == new_suffix:
        return []
    registry = er.async_get(hass)
    old_tail = f"_{old_suffix}"
    new_tail = f"_{new_suffix}"
    migrated: list[tuple[str, str]] = []
    for entity in list(registry.entities.values()):
        if entity.config_entry_id != meshcore_entry_id:
            continue
        if not entity.entity_id.endswith(old_tail):
            continue
        old_entity_id = entity.entity_id
        new_entity_id = old_entity_id[: -len(old_tail)] + new_tail
        try:
            registry.async_update_entity(
                old_entity_id, new_entity_id=new_entity_id
            )
            _LOGGER.info(
                "Migrated entity_id: %s -> %s",
                old_entity_id, new_entity_id,
            )
            migrated.append((old_entity_id, new_entity_id))
        except Exception as ex:  # pragma: no cover - defensive
            _LOGGER.error(
                "Failed to migrate entity %s: %s", old_entity_id, ex
            )
    _LOGGER.info(
        "Migrated %d entity_id(s): _%s -> _%s",
        len(migrated), old_suffix, new_suffix,
    )
    return migrated


def _device_config_failure_reason(result):
    """Return a failure reason for a device-config command, or None if OK.

    The meshcore SDK's ``send()`` never raises on a failed command — it
    returns ``None`` when nothing responded and ``Event(EventType.ERROR,
    …)`` on a timeout or NACK — so a setter that "succeeds" at the await
    must still have its result inspected. ``EventType`` is imported lazily
    so a test env without the SDK doesn't trip on import when the result
    is ``None``.

    The reason is read from the SDK-level ERROR payload keys
    (``reason``/``error``) first — the dominant device-config failure mode
    is an offline radio, which surfaces as ``{"reason": "timeout"}`` at the
    ``send()`` level — then the firmware-NACK keys
    (``code_string``/``error_code``) the rename path uses.
    """
    if result is None:
        return "no response"
    from meshcore.events import EventType
    if getattr(result, "type", None) == EventType.ERROR:
        payload = getattr(result, "payload", None) or {}
        return (
            payload.get("reason")
            or payload.get("error")
            or payload.get("code_string")
            or payload.get("error_code")
            or "unknown"
        )
    return None


def _send_device_config_failure(connection, msg_id, field, reason, changed):
    """Report a rejected device-config setting (abort-on-first-failure).

    Names the setting that failed and the firmware/SDK reason, and lists
    the settings already applied this call so the user knows what stuck.
    Keeps the existing single-error WS contract — the panel's existing
    error toast renders the message.
    """
    applied = ", ".join(changed) if changed else "none"
    connection.send_error(
        msg_id,
        "command_failed",
        f"Failed to set {field}: {reason} (already applied: {applied})",
    )


async def _manual_locations(hass) -> tuple[Store, dict]:
    """Last manual coordinates per radio: {radio key prefix: [lat, lon]}."""
    bucket = hass.data.setdefault(DOMAIN, {})
    cached = bucket.get("_manual_locations")
    if cached is None:
        store = Store(hass, 1, "meshcore_chat.manual_locations")
        data = await store.async_load() or {}
        cached = bucket["_manual_locations"] = (store, data if isinstance(data, dict) else {})
    return cached


def _radio_key(coordinator) -> str:
    return str(getattr(coordinator, "pubkey", "") or coordinator.config_entry.entry_id)[:12].lower()


async def _remember_manual_location(hass, coordinator, lat, lon) -> None:
    try:
        lat, lon = float(lat), float(lon)
    except (TypeError, ValueError):
        return
    if (lat == 0 and lon == 0) or not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return
    store, saved = await _manual_locations(hass)
    key = _radio_key(coordinator)
    if saved.get(key) != [lat, lon]:
        saved[key] = [lat, lon]
        await store.async_save(saved)


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/set_device_config",
        vol.Optional("entry_id"): str,
        vol.Required("settings"): dict,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_set_device_config(hass, connection, msg):
    """Set companion device config."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    settings = msg.get("settings", {})
    changed = []

    try:
        # Handle name setting (with entity_id migration).
        if "name" in settings:
            new_name = settings["name"]
            old_name = coordinator.name or ""
            meshcore_entry = hass.config_entries.async_get_entry(
                coordinator.config_entry.entry_id
            )

            # Parent services coordinate modern radios; older SDK results
            # still need the firmware error check below.
            result = await _parent_command(hass, connection, msg, coordinator, 'set_name', new_name)
            # Short-circuit None first so we don't need the meshcore.events
            # import on the never-responded path (defensive: lets tests
            # exercise the no-Event case without the patched_event_type
            # fixture).
            if result is None:
                raise RenameError("firmware rejected new name: unknown")
            from meshcore.events import EventType
            if getattr(result, "type", None) == EventType.ERROR:
                payload = getattr(result, "payload", None) or {}
                code = (
                    payload.get("code_string")
                    or payload.get("error_code")
                    or "unknown"
                )
                raise RenameError(f"firmware rejected new name: {code}")
            changed.append("name")

            # Run the migration only if the name actually changed and we
            # resolved the upstream meshcore config entry. The reload at
            # the end re-inits the coordinator with the new CONF_NAME —
            # `coordinator.name` (set-once at construction per
            # `coordinator.py:104`) ends up correct after the reload.
            if new_name != old_name and meshcore_entry:
                # Order: registry rewrite → entry-data update → repair
                # issue → reload. Reverse order would silently no-op the
                # migration: HA matches by unique_id during entity
                # re-registration on reload, finds the OLD entity_id in
                # the registry, and preserves it.
                old_suffix = sanitize_name(old_name)
                new_suffix = sanitize_name(new_name)
                migrated_pairs = _migrate_entity_ids_name_suffix(
                    hass,
                    meshcore_entry.entry_id,
                    old_suffix,
                    new_suffix,
                )
                hass.config_entries.async_update_entry(
                    meshcore_entry,
                    data={**meshcore_entry.data, CONF_NAME_UPSTREAM: new_name},
                )
                if migrated_pairs:
                    # Markdown bullet list of every (old_id → new_id)
                    # pair so the repair issue surfaces a complete
                    # search-replace target list to the user.
                    entity_list = "\n".join(
                        f"- `{old_id}` → `{new_id}`"
                        for old_id, new_id in migrated_pairs
                    )
                    # Unique issue_id per rename event so each rename
                    # becomes its own audit-trail entry. An earlier
                    # design (issue_id keyed only on entry_id) was
                    # idempotent on
                    # ``(domain, issue_id)`` — but HA's
                    # ``async_create_issue`` preserves the
                    # ``dismissed_version`` flag across overwrites,
                    # so once the user dismissed any rename's issue
                    # all subsequent renames silently wrote into a
                    # dismissed shell. With a timestamped
                    # issue_id, every rename surfaces a fresh,
                    # un-dismissed event the user can act on or
                    # dismiss individually.
                    rename_ts = int(time.time())
                    issue_id = (
                        f"name_changed_{meshcore_entry.entry_id}_{rename_ts}"
                    )
                    ir.async_create_issue(
                        hass,
                        DOMAIN,
                        issue_id,
                        is_fixable=False,
                        is_persistent=True,
                        severity=ir.IssueSeverity.WARNING,
                        translation_key="name_changed",
                        translation_placeholders={
                            # Raw human-readable names for the prose.
                            "old_name": old_name,
                            "new_name": new_name,
                            # Sanitized suffixes — what actually
                            # appears in entity_ids. An earlier bug
                            # used `_{old_name}` /
                            # `_{new_name}` which rendered as
                            # `_MattDub` / `_Test Rename` instead of
                            # the real `_mattdub` / `_test_rename`.
                            "old_suffix": old_suffix,
                            "new_suffix": new_suffix,
                            "count": str(len(migrated_pairs)),
                            "entity_list": entity_list,
                        },
                    )
                # Reload triggers meshcore's `async_setup_entry` which
                # reconstructs `coordinator.name` and `device_info` from
                # the updated entry data.
                #
                # meshcore-ha registers an
                # `entry.add_update_listener(async_update_options)` at
                # `__init__.py:473` that also calls `async_reload` on
                # data changes. HA's per-entry `setup_lock` serializes
                # the listener-driven reload behind ours; net effect is
                # one redundant reload per rename (~1s extra latency,
                # idempotent). Acceptable for an infrequent rename op.
                await hass.config_entries.async_reload(meshcore_entry.entry_id)
                # The reload reconstructed the coordinator + entities;
                # the post-loop self_info refresh below would run
                # against the soon-to-be-discarded coord. Skip it.
                #
                # The `rename` block carries the migration summary back
                # to the panel so it can render the post-rename
                # persistent dialog (matches the repair-issue text
                # minus the bullet list — that's already in
                # Settings → Repairs and would dwarf the dialog).
                # Toast alone was too easy to miss for an op that
                # rewrites 12+ entity_ids and triggers an integration
                # reload.
                connection.send_result(
                    msg["id"],
                    {
                        "success": True,
                        "changed": changed,
                        "rename": {
                            "old_name": old_name,
                            "new_name": new_name,
                            "old_suffix": old_suffix,
                            "new_suffix": new_suffix,
                            "count": len(migrated_pairs),
                        },
                    },
                )
                return

        # Handle tx_power setting
        if "tx_power" in settings:
            result = await _parent_command(hass, connection, msg, coordinator, 'set_tx_power', settings['tx_power'])
            reason = _device_config_failure_reason(result)
            if reason is not None:
                _send_device_config_failure(
                    connection, msg["id"], "tx_power", reason, changed
                )
                return
            changed.append("tx_power")

        # Handle coordinates setting
        if "latitude" in settings and "longitude" in settings:
            result = await _parent_command(hass, connection, msg, coordinator, 'set_coords', settings['latitude'], settings['longitude'])
            reason = _device_config_failure_reason(result)
            if reason is not None:
                _send_device_config_failure(
                    connection, msg["id"], "coords", reason, changed
                )
                return
            changed.append("coords")
            await _remember_manual_location(hass, coordinator, settings["latitude"], settings["longitude"])

        # Handle radio settings - all four must be provided together
        radio_keys = {"frequency", "bandwidth", "spreading_factor", "coding_rate"}
        if radio_keys & set(settings.keys()):
            # Read current values for any params not being changed
            self_info = getattr(coordinator.api, 'self_info', {}) or {}
            freq = settings.get("frequency", self_info.get("radio_freq"))
            bw = settings.get("bandwidth", self_info.get("radio_bw"))
            sf = settings.get("spreading_factor", self_info.get("radio_sf"))
            cr = settings.get("coding_rate", self_info.get("radio_cr"))

            if all(v is not None for v in [freq, bw, sf, cr]):
                result = await _parent_command(hass, connection, msg, coordinator, 'set_radio', freq, bw, sf, cr)
                reason = _device_config_failure_reason(result)
                if reason is not None:
                    _send_device_config_failure(
                        connection, msg["id"], "radio", reason, changed
                    )
                    return
                changed.extend([k for k in radio_keys if k in settings])
            else:
                _LOGGER.warning("Cannot set radio: missing current values for unset params")

        # Handle path_hash_mode
        if "path_hash_mode" in settings:
            result = await _parent_command(hass, connection, msg, coordinator, 'set_path_hash_mode', settings['path_hash_mode'])
            reason = _device_config_failure_reason(result)
            if reason is not None:
                _send_device_config_failure(
                    connection, msg["id"], "path_hash_mode", reason, changed
                )
                return
            changed.append("path_hash_mode")

        # Modern parent setters refresh their own cache; older parents need this.
        if changed and not _modern_parent(coordinator.api):
            try:
                appstart_result = await _parent_command(hass, connection, msg, coordinator, 'send_appstart')
                coordinator.api._cache_self_info_event(appstart_result)
            except Exception:
                _LOGGER.warning("Failed to refresh self_info after set_device_config")

        connection.send_result(msg["id"], {"success": True, "changed": changed})
    except RenameError as ex:
        # Surface the firmware-reported rejection text directly so the
        # user sees the actual reason (mirrors the `import_rejected`
        # surface for `IdentityImportError`).
        connection.send_error(msg["id"], "rename_rejected", str(ex))
    except Exception as ex:
        _ws_send_error_safe(
            connection, msg["id"], ex, handler="ws_set_device_config"
        )


def _json_safe(obj):
    """json.dumps ``default=`` hook: render bytes as hex (mirroring the
    integration's execute_command service) and fall back to str() for any other
    non-JSON-serializable value, so one odd field can't fail the whole response.
    Without this, a CHANNEL_INFO payload (whose channel_secret is raw 16-byte
    bytes) raises TypeError and the command surfaces as an opaque error."""
    if isinstance(obj, (bytes, bytearray)):
        return obj.hex()
    return str(obj)


def _format_event_response(result) -> str:
    """Extract a user-friendly response string from an Event or raw value."""
    if result is None:
        return "OK"

    if not hasattr(result, 'payload'):
        return str(result) if result else "OK"

    payload = result.payload
    if not payload:
        return "OK"

    # Detect MSG_SENT ack payloads (have 'type' + 'expected_ack' keys)
    # These are just send confirmations, not actual device responses
    if isinstance(payload, dict) and 'expected_ack' in payload:
        return "Command sent"

    if isinstance(payload, dict):
        return json.dumps(payload, default=_json_safe)
    return str(payload)


def _modern_parent(api) -> bool:
    """Detect the supported radio interface without invoking deprecated shims."""
    return inspect.getattr_static(api, "exchange", None) is not None


def _command_failure(result) -> str | None:
    if result is None:
        return "No response from device"
    payload = getattr(result, "payload", result)
    event_type = getattr(result, "type", None)
    if getattr(event_type, "name", event_type) == "ERROR":
        return "Device rejected command"
    if isinstance(payload, dict):
        for key in ("error", "error_code", "reason"):
            if key in payload:
                return str(payload[key])
    return None


async def _parent_command(hass, connection, msg, coordinator, command, *args, _service_only=False, **kwargs):
    """Use the parent's authorization and radio coordination on modern parents."""
    if not command.isidentifier() or command.startswith("_"):
        raise HomeAssistantError("Invalid command name")
    if _service_only or _modern_parent(coordinator.api):
        if not hass.services.has_service(MESHCORE_DOMAIN, "execute_command"):
            raise HomeAssistantError("Parent command service is unavailable")
        if any(not key.isidentifier() for key in kwargs):
            raise HomeAssistantError("Invalid command argument")
        def argument(value):
            if isinstance(value, dict) and value.get("public_key"):
                return repr(value["public_key"])
            return repr(value)
        values = [argument(v) for v in args] + [f"{k}={argument(v)}" for k, v in kwargs.items()]
        response = await hass.services.async_call(
            MESHCORE_DOMAIN, "execute_command",
            {"command": f"{command}({', '.join(values)})", "entry_id": coordinator.config_entry.entry_id},
            blocking=True, return_response=True, context=connection.context(msg),
        )
        failure = _command_failure(response)
        if failure:
            raise HomeAssistantError(f"Command failed: {failure}")
        if not isinstance(response, dict):
            raise HomeAssistantError("Unexpected parent command response")
        return SimpleNamespace(type="OK", payload=response)
    method = getattr(coordinator.api.mesh_core.commands, command, None)
    if method is None:
        raise HomeAssistantError("Unsupported command")
    return await method(*args, **kwargs)


# ─── meshcore/execute_local ─────────────────────────────────────────────
# Execute a Python library command on the companion


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/execute_local",
        vol.Optional("entry_id"): str,
        vol.Required("command"): str,
        vol.Optional("args"): dict,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_execute_local(hass, connection, msg):
    """Execute a local mesh_core command."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    command = msg.get("command")
    args = dict(msg.get("args", {}))

    # Defense-in-depth against dunder-method invocation via getattr. The
    # frontend's commands/local-commands.ts catalogue is an *implicit*
    # allowlist; the WS surface itself accepts any method name. Without
    # this guard, an admin (or a future non-admin if require_admin is
    # ever loosened) could invoke methods like __init__ or any future
    # _internal_* SDK helper that becomes reachable through getattr.
    if not command or command.startswith("_"):
        connection.send_error(
            msg["id"], "invalid", f"Invalid command name: {command!r}"
        )
        return

    try:
        binary_arguments = {"sign": "data", "sign_data": "chunk", "import_contact": "card_data", "send_control_data": "payload", "send_trace": "path"}
        binary_key = binary_arguments.get(command)
        if binary_key and isinstance(args.get(binary_key), str):
            args[binary_key] = bytes.fromhex(args[binary_key])
        if not _modern_parent(coordinator.api) and getattr(coordinator.api.mesh_core.commands, command, None) is None:
            connection.send_error(msg["id"], "not_found", f"Command not found: {command}")
            return
        response = await _parent_command(hass, connection, msg, coordinator, command, **args)
        failure = _command_failure(response)
        if failure:
            connection.send_result(msg["id"], {"response": failure, "success": False, "timestamp": datetime.now().isoformat()})
            return
        timestamp = datetime.now().isoformat()

        # Extract meaningful text from Event objects
        resp_text = _format_event_response(response)

        connection.send_result(
            msg["id"],
            {"response": resp_text, "success": True, "timestamp": timestamp},
        )
    except Exception as ex:
        _ws_send_error_safe(
            connection, msg["id"], ex, handler=f"ws_execute_local({command!r})"
        )


# ─── meshcore/execute_remote ────────────────────────────────────────────
# Execute a CLI command on a managed device with auto-login


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/execute_remote",
        vol.Optional("source"): vol.All(str, vol.Length(max=60)),
        vol.Optional("entry_id"): str,
        vol.Required("target_prefix"): str,
        vol.Required("command"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_execute_remote(hass, connection, msg):
    """Execute a remote command on a managed device."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    target_prefix = msg.get("target_prefix")
    command = msg.get("command")

    try:
        # Find the device by pubkey_prefix in tracked repeaters and clients
        device = None
        password = None

        for repeater in coordinator._tracked_repeaters:
            if repeater.get("pubkey_prefix") == target_prefix:
                device = repeater
                password = repeater.get("password")
                break

        if not device:
            for client in coordinator._tracked_clients:
                if client.get("pubkey_prefix") == target_prefix:
                    device = client
                    break

        if not device:
            connection.send_error(
                msg["id"],
                "not_found",
                f"Device not found: {target_prefix}",
            )
            return

        # Get the contact for this device
        contact = coordinator.api.contact_by_prefix(target_prefix) if _modern_parent(coordinator.api) else coordinator.api.mesh_core.get_contact_by_key_prefix(target_prefix)
        if not contact:
            connection.send_error(
                msg["id"],
                "not_found",
                f"Contact not found for device: {target_prefix}",
            )
            return

        # Send login if password is available. send_login_sync blocks
        # until the node confirms login (LOGIN_SUCCESS) or the request
        # times out. A None return means login was not confirmed —
        # on the simple_repeater firmware a wrong password and a
        # transient timeout are indistinguishable on the wire (the
        # node silently ignores a bad login rather than emitting
        # LOGIN_FAILED), so we proceed with the command and annotate
        # the response so the user knows the login wasn't confirmed.
        login_unconfirmed = False
        if password:
            login_result = await _parent_command(hass, connection, msg, coordinator, 'send_login_sync', contact, password)
            login_unconfirmed = login_result is None

        # Send the command in turn with everything else going to this node,
        # and keep its turn until the reply arrives (the dialog shows replies
        # from its own event subscription), so nothing else can take it.
        link = _link(hass, target_prefix)
        link.queued += 1
        try:
            await asyncio.wait_for(link.lock.acquire(), REPEATER_QUEUE_WAIT_S)
        except TimeoutError as ex:
            raise HomeAssistantError("Another command to this device is still waiting for its reply. Try again shortly.") from ex
        finally:
            link.queued -= 1
        unsub = None
        handed_off = False
        try:
            settle = link.settle_until - time.time()
            if settle > 0:
                await asyncio.sleep(settle)
            got = asyncio.get_running_loop().create_future()

            def _on_cmd_reply(event) -> None:
                if got.done():
                    return
                payload = getattr(event, "payload", None) or {}
                text = payload.get("text") if isinstance(payload, dict) else None
                got.set_result(text if isinstance(text, str) else "")

            unsub = _subscribe_replies(coordinator, target_prefix, _on_cmd_reply)
            link.command, link.since = command, time.time()
            cmd_result = await _parent_command(hass, connection, msg, coordinator, 'send_cmd', contact, command)
            failure = _command_failure(cmd_result)
            if failure:
                raise HomeAssistantError(failure)

            async def _hold_until_reply(unsub=unsub) -> None:
                try:
                    text = await asyncio.wait_for(got, REPEATER_REPLY_TIMEOUT_S)
                    _cli_log(hass, target_prefix, "ok", command, text, {"source": msg.get("source") or "Command box"}, connection)
                except TimeoutError:
                    link.unsettle()
                    _cli_log(hass, target_prefix, "warn", command, "no reply", {"source": msg.get("source") or "Command box"}, connection)
                    _log_late_replies(hass, coordinator, target_prefix)
                finally:
                    try:
                        unsub()
                    except Exception:  # noqa: BLE001
                        pass
                    link.command = None
                    link.lock.release()

            hass.async_create_background_task(_hold_until_reply(), "meshcore_chat command reply")
            handed_off = True
        finally:
            if not handed_off:
                if unsub:
                    try:
                        unsub()
                    except Exception:  # noqa: BLE001
                        pass
                link.command = None
                link.lock.release()

        timestamp = datetime.now().isoformat()

        # Extract meaningful text from Event objects
        resp_text = _format_event_response(cmd_result)
        if login_unconfirmed:
            resp_text = f"Login not confirmed — {resp_text}"

        connection.send_result(
            msg["id"],
            {"response": resp_text, "success": True, "timestamp": timestamp},
        )
    except Exception as ex:
        _ws_send_error_safe(
            connection,
            msg["id"],
            ex,
            handler=f"ws_execute_remote({target_prefix!r})",
        )


# ─── meshcore/set_channel ───────────────────────────────────────────────
# Add or update a channel


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/set_channel",
        vol.Optional("entry_id"): str,
        vol.Required("channel_idx"): int,
        vol.Required("name"): str,
        vol.Optional("key"): str,
        vol.Optional("scope"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_set_channel(hass, connection, msg):
    """Set or update a channel."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    channel_idx = msg.get("channel_idx")
    name = msg.get("name")
    key = msg.get("key")

    try:
        # The SDK's set_channel expects channel_secret as None (to auto-derive
        # from the channel name) or exactly 16 raw bytes.  Passing a hex string
        # causes a ValueError because len(hex_str) != 16.
        if key:
            # Custom key from UI is a 32-char hex string (16 bytes, AES-128).
            # No truncation: if the user supplies the wrong length, let the SDK
            # raise ValueError so the error surfaces instead of being masked.
            channel_secret = bytes.fromhex(key)
        else:
            # Let the SDK auto-derive the key from the channel name
            channel_secret = None

        # Call set_channel command
        result = await _parent_command(hass, connection, msg, coordinator, 'set_channel', channel_idx, name, channel_secret)
        reason = _device_config_failure_reason(result)
        if reason:
            raise HomeAssistantError(f"Radio rejected the channel change: {reason}")

        # Persist the per-channel region scope alongside the device-side
        # save. The radio's channel slot has no scope field — scope is a
        # per-send argument on meshcore.send_channel_message (upstream
        # meshcore-ha#250) — so the chat keeps the user's choice in its
        # own store (channel_scopes.py) and threads it into each send.
        # Present-but-empty clears the record; an absent key leaves any
        # existing scope untouched (callers that predate the field).
        if "scope" in msg:
            scope_store = _get_channel_scopes(hass)
            if scope_store:
                await scope_store.async_set(
                    coordinator.config_entry.entry_id, channel_idx, msg["scope"]
                )

        # Re-fetch channel info so coordinator state matches the device
        await coordinator.fetch_all_channel_info()
        coordinator.async_set_updated_data(coordinator.data)

        # Notify listeners (frontend subscribes to refresh its channel list).
        # Without this, a panel on another tab/client stays stale until its
        # next manual reload.
        hass.bus.async_fire(
            f"{MESHCORE_DOMAIN}_channels_updated",
            {"entry_id": coordinator.config_entry.entry_id, "channel_idx": channel_idx},
        )

        connection.send_result(msg["id"], {"success": True})
    except Exception as ex:
        _ws_send_error_safe(
            connection,
            msg["id"],
            ex,
            handler=f"ws_set_channel(idx={channel_idx})",
        )


# ─── meshcore/remove_channel ────────────────────────────────────────────
# Clear a channel slot


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/remove_channel",
        vol.Optional("entry_id"): str,
        vol.Required("channel_idx"): int,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_remove_channel(hass, connection, msg):
    """Remove a channel."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    channel_idx = msg.get("channel_idx")

    try:
        # Clear the channel by setting empty name; pass None for key so the
        # SDK auto-derives it (passing "" causes ValueError — SDK expects
        # None or 16 raw bytes, not an empty string).
        result = await _parent_command(hass, connection, msg, coordinator, 'set_channel', channel_idx, '', None)
        reason = _device_config_failure_reason(result)
        if reason:
            raise HomeAssistantError(f"Radio rejected the channel change: {reason}")

        # Drop the persisted region scope with the channel — a future
        # channel created in this slot starts unscoped.
        scope_store = _get_channel_scopes(hass)
        if scope_store:
            await scope_store.async_set(
                coordinator.config_entry.entry_id, channel_idx, None
            )

        # Re-fetch channel info so coordinator state matches the device
        await coordinator.fetch_all_channel_info()
        coordinator.async_set_updated_data(coordinator.data)

        # Notify listeners (frontend subscribes to refresh its channel list).
        hass.bus.async_fire(
            f"{MESHCORE_DOMAIN}_channel_removed",
            {"entry_id": coordinator.config_entry.entry_id, "channel_idx": channel_idx},
        )

        connection.send_result(msg["id"], {"success": True})
    except Exception as ex:
        _ws_send_error_safe(
            connection,
            msg["id"],
            ex,
            handler=f"ws_remove_channel(idx={channel_idx})",
        )


# ─── meshcore/get_neighbors ─────────────────────────────────────────────
# Get neighbor data for a repeater


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_neighbors",
        vol.Optional("entry_id"): str,
        vol.Required("target_prefix"): str,
    }
)
@callback
def ws_get_neighbors(hass, connection, msg):
    """Get neighbor data for a repeater."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    target_prefix = msg.get("target_prefix")

    neighbors = []
    neighbor_data = getattr(coordinator, '_repeater_neighbors', {}).get(target_prefix, {})
    now = time.time()
    cutoff_48h = now - 48 * 3600

    for key, data in neighbor_data.items():
        if data is None:
            continue
        # Always re-resolve live — stored resolved_name may be stale hex prefix
        # from before the contact was discovered
        resolved_name = coordinator.resolve_neighbor_name(key)
        # Compute actual last-heard time: last_updated is when HA polled,
        # secs_ago is how long before that the repeater heard the neighbor
        last_updated = data.get("last_updated", 0)
        secs_ago = data.get("secs_ago", 0)
        last_heard = last_updated - secs_ago if last_updated > 0 else 0
        if isinstance(last_heard, (int, float)) and last_heard > 0:
            last_seen_iso = datetime.fromtimestamp(last_heard).isoformat()
        else:
            last_seen_iso = ""
        # Prune seen_timestamps at read time — the write-time pruning only
        # runs during active polling, so stale entries can persist
        seen_timestamps = data.get("seen_timestamps", [])
        seen_48h = len([t for t in seen_timestamps if t > cutoff_48h])
        neighbors.append({
            "name": resolved_name,
            "pubkey_prefix": key,
            "snr": data.get("snr"),
            "last_seen": last_seen_iso,
            "secs_ago": data.get("secs_ago"),
            "seen_48h": seen_48h,
        })

    # Sort by SNR descending (strongest signal first)
    neighbors.sort(key=lambda n: n.get("snr") or -999, reverse=True)

    connection.send_result(msg["id"], {"neighbors": neighbors})


# ─── meshcore/remove_neighbor ────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/remove_neighbor",
        vol.Optional("entry_id"): str,
        vol.Required("target_prefix"): str,
        vol.Required("neighbor_pubkey"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_remove_neighbor(hass, connection, msg):
    """Remove a neighbor from a repeater and clean up HA entities."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    target_prefix = msg.get("target_prefix")
    neighbor_pubkey = msg.get("neighbor_pubkey")

    try:
        # Find the repeater and its password
        device = None
        password = None

        for repeater in coordinator._tracked_repeaters:
            if repeater.get("pubkey_prefix") == target_prefix:
                device = repeater
                password = repeater.get("password")
                break

        if not device:
            connection.send_error(
                msg["id"],
                "not_found",
                f"Repeater not found: {target_prefix}",
            )
            return

        # Get the contact for this repeater
        contact = coordinator.api.contact_by_prefix(target_prefix) if _modern_parent(coordinator.api) else coordinator.api.mesh_core.get_contact_by_key_prefix(target_prefix)
        if not contact:
            connection.send_error(
                msg["id"],
                "not_found",
                f"Contact not found for repeater: {target_prefix}",
            )
            return

        # Send login if password is available. send_login_sync blocks
        # until the node confirms login (LOGIN_SUCCESS) or the request
        # times out. A None return means login was not confirmed —
        # on the simple_repeater firmware a wrong password and a
        # transient timeout are indistinguishable on the wire (the
        # node silently ignores a bad login rather than emitting
        # LOGIN_FAILED), so we proceed with the command and annotate
        # the response so the user knows the login wasn't confirmed.
        login_unconfirmed = False
        if password:
            login_result = await _parent_command(hass, connection, msg, coordinator, 'send_login_sync', contact, password)
            login_unconfirmed = login_result is None

        # Send neighbor.remove command to the repeater
        cmd_result = await _parent_command(hass, connection, msg, coordinator, 'send_cmd', contact, f'neighbor.remove {neighbor_pubkey}')
        failure = _command_failure(cmd_result)
        if failure:
            raise HomeAssistantError(failure)

        resp_text = _format_event_response(cmd_result)
        if login_unconfirmed:
            resp_text = f"Login not confirmed — {resp_text}"

        # Remove neighbor entities and tracking from HA.
        #
        # Inlined from the upstream meshcore integration's
        # `coordinator.remove_single_neighbor` — that method was deliberately
        # removed from upstream main in an earlier change and is therefore
        # absent from the upstream coordinator this companion consumes. The
        # companion still exposes a remove-neighbor flow via
        # meshcore_chat/remove_neighbor, so we duplicate the small
        # entity-cleanup + persistence sequence here.
        # TODO: hoist into `coordinator_facade`.
        removed = 0
        try:
            from homeassistant.helpers import entity_registry as er
            entity_registry = er.async_get(hass)
            unique_id_prefix = (
                f"{coordinator.config_entry.entry_id}_repeater_{target_prefix}"
                f"_neighbor_{neighbor_pubkey[:12]}"
            )
            # meshcore-ha 3.0.8+ also clears the removed sensors' long-term
            # statistics in its own helper; use it when it is there.
            remove_neighbor = getattr(coordinator, "_remove_neighbor_entities", None)
            if callable(remove_neighbor):
                removed = len(remove_neighbor(entity_registry, unique_id_prefix))
            else:
                for entity in list(entity_registry.entities.values()):
                    if entity.platform == MESHCORE_DOMAIN and (
                        entity.unique_id or ""
                    ).startswith(unique_id_prefix):
                        _LOGGER.info(
                            "Removing neighbor entity: %s", entity.entity_id
                        )
                        entity_registry.async_remove(entity.entity_id)
                        removed += 1

            # In-memory bookkeeping mirroring the upstream method.
            repeater_neighbors = coordinator._repeater_neighbors.get(
                target_prefix, {}
            )
            if neighbor_pubkey in repeater_neighbors:
                del repeater_neighbors[neighbor_pubkey]

            sensor_key = f"{target_prefix}:{neighbor_pubkey}"
            coordinator._created_neighbor_sensors.discard(sensor_key)

            # Newer parents queue a debounced save synchronously.
            save = coordinator._save_neighbor_data()
            if inspect.isawaitable(save):
                await save
        except Exception as cleanup_ex:
            _LOGGER.warning(
                "Inlined remove_single_neighbor cleanup failed for %s/%s: %s",
                target_prefix[:6], neighbor_pubkey[:6], cleanup_ex,
            )

        connection.send_result(
            msg["id"],
            {
                "response": resp_text,
                "success": True,
                "entities_removed": removed,
            },
        )
    except Exception as ex:
        _ws_send_error_safe(
            connection,
            msg["id"],
            ex,
            handler=(
                f"ws_remove_neighbor(neighbor={neighbor_pubkey[:6]}, "
                f"repeater={target_prefix[:6]})"
            ),
        )


# ─── meshcore/cleanup_stale_neighbors ────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/cleanup_stale_neighbors",
        vol.Optional("entry_id"): str,
        vol.Optional("days_threshold"): vol.All(
            vol.Coerce(int), vol.Range(min=1, max=90)
        ),
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_cleanup_stale_neighbors(hass, connection, msg):
    """Manually trigger cleanup of stale neighbor entries."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    from .const import DEFAULT_STALE_NEIGHBOR_DAYS

    days = msg.get("days_threshold", coordinator._stale_neighbor_days or DEFAULT_STALE_NEIGHBOR_DAYS)

    try:
        removed = await coordinator._cleanup_stale_neighbors(days)
        connection.send_result(
            msg["id"],
            {
                "removed": removed,
                "days_threshold": days,
                "success": True,
            },
        )
    except Exception as ex:
        _ws_send_error_safe(
            connection,
            msg["id"],
            ex,
            handler="ws_cleanup_stale_neighbors",
        )


# ─── Conversation previews ───────────────────────────────────────────────


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_conversation_previews",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_get_conversation_previews(hass, connection, msg):
    """Return the last message of every stored conversation.

    Read straight from the message store's in-memory index, so it costs
    nothing to call. Keyed by entity_id, like ``get_unread_counts``, and
    filtered to one radio when ``entry_id`` is given.
    """
    store = _get_store(hass, None)
    previews: dict[str, dict] = {}
    if store is not None:
        for entity_id, info in store.get_message_index().items():
            previews[entity_id] = {
                "ts": info.get("last_message_ts", ""),
                "sender": info.get("last_sender", ""),
                "text": info.get("last_preview", ""),
                "outgoing": bool(info.get("last_outgoing", False)),
            }
    entry_id = msg.get("entry_id")
    if entry_id is not None:
        coord = _resolve_coordinator(hass, entry_id)
        prefix = (getattr(coord, "pubkey", "") or "")[:6] if coord else ""
        if coord is None:
            previews = {}
        elif prefix:
            needle = f".meshcore_{prefix}_"
            previews = {k: v for k, v in previews.items() if needle in k}
    connection.send_result(msg["id"], {"previews": previews})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/delete_conversation",
        vol.Required("entity_id"): str,
    }
)
@websocket_api.async_response
async def ws_delete_conversation(hass, connection, msg):
    """Delete a conversation's stored history (the contact or channel stays)."""
    entity_id = msg["entity_id"]
    if not entity_id.endswith("_messages") or ".meshcore_" not in entity_id:
        connection.send_error(msg["id"], "invalid_format", "Not a MeshCore conversation")
        return
    store = _get_store(hass, None)
    if store is None:
        connection.send_error(msg["id"], "not_found", "Message store not available")
        return
    deleted = await store.delete_conversation(entity_id)
    tracker = hass.data.get(DOMAIN, {}).get("unread_tracker")
    if tracker is not None and hasattr(tracker, "forget"):
        tracker.forget(entity_id)
    connection.send_result(msg["id"], {"success": True, "deleted": deleted})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/delete_message",
        vol.Required("entity_id"): str,
        vol.Required("message_id"): str,
    }
)
@websocket_api.async_response
async def ws_delete_message(hass, connection, msg):
    """Delete one stored message (e.g. one of yours that was never heard)."""
    entity_id = msg["entity_id"]
    if not entity_id.endswith("_messages") or ".meshcore_" not in entity_id:
        connection.send_error(msg["id"], "invalid_format", "Not a MeshCore conversation")
        return
    store = _get_store(hass, None)
    if store is None:
        connection.send_error(msg["id"], "not_found", "Message store not available")
        return
    deleted = await store.delete_message(entity_id, msg["message_id"])
    connection.send_result(msg["id"], {"success": True, "deleted": deleted})


# ─── Unread Tracking ─────────────────────────────────────────────────────


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_unread_counts",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_get_unread_counts(hass, connection, msg):
    """Return unread counts and last-read cursors, optionally scoped to one entry.

    The payload includes a ``last_read`` map alongside ``unread`` so the
    panel can populate both badge counts and per-conversation anchors in
    a single round-trip on connect. Older clients that only read
    ``unread`` continue to work — the field is additive.

    When ``entry_id`` is supplied and resolves to a known upstream
    coordinator (via the tightened ``_resolve_coordinator``), the
    returned maps are filtered to entity_ids that belong to that
    coordinator (matched by the ``.meshcore_<pubkey-prefix>_`` segment).
    Unknown ``entry_id`` triggers the resolver's warning + None and we
    return empty maps so the panel surfaces a clean empty state instead
    of cross-contaminated counts from other entries. Omitted ``entry_id``
    returns the full process-wide map (legacy / cross-entry rollup
    callers).

    The ``unread`` map is derived from the persistent cursor + the
    message store rather than read from a
    separate in-memory counter. The wire shape
    (``{"unread": ..., "last_read": ...}``) is unchanged — entries
    with derived count > 0 are emitted, count == 0 is omitted, exactly
    matching the legacy behavior of ``get_all_unread()`` (which
    filtered ``v > 0``). Eliminates the desync class where the badge
    reset on HA restart while the cursor survived.
    """
    tracker = hass.data.get(DOMAIN, {}).get("unread_tracker")
    if not tracker:
        # Empty maps for both fields keeps the wire shape stable for
        # frontends written against the new schema, regardless of
        # whether the tracker is initialised.
        connection.send_result(msg["id"], {"unread": {}, "last_read": {}})
        return
    last_read = tracker.get_all_last_read()
    store = _get_store(hass, None)
    unread: dict[str, int] = {}
    if store is not None:
        # Walk every conversation the store knows about — the index
        # surfaces entity_ids without forcing a full conversation load.
        # ``count_unread_after`` lazy-loads the per-conversation file on
        # first count, but each conversation is loaded at most once per
        # round and cached for subsequent calls within this handler.
        for entity_id in list(store.get_message_index().keys()):
            cursor = last_read.get(entity_id)
            count = await store.count_unread_after(entity_id, cursor)
            if count > 0:
                unread[entity_id] = count
    entry_id = msg.get("entry_id")
    if entry_id is not None:
        coord = _resolve_coordinator(hass, entry_id)
        if coord is None:
            # The resolver already logged the warning; respond with empty.
            connection.send_result(msg["id"], {"unread": {}, "last_read": {}})
            return
        prefix = (getattr(coord, "pubkey", "") or "")[:6]
        if prefix:
            # Match the domain-boundary segment ".meshcore_<prefix>_"
            # against entity_ids of the form
            # "<domain>.meshcore_<prefix>_..._messages".
            # NOTE: a "_meshcore_<prefix>_" pattern would never match
            # because the character preceding "meshcore" in real
            # entity_ids is the domain separator ".", not "_".
            needle = f".meshcore_{prefix}_"
            unread = {k: v for k, v in unread.items() if needle in k}
            last_read = {k: v for k, v in last_read.items() if needle in k}
    connection.send_result(msg["id"], {"unread": unread, "last_read": last_read})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/mark_conversation_read",
        vol.Optional("entry_id"): str,
        vol.Required("entity_id"): str,
    }
)
@websocket_api.async_response
async def ws_mark_read(hass, connection, msg):
    """Mark a conversation as read and snapshot the last-read cursor.

    In addition to clearing the in-memory unread count, snapshot the
    newest stored message id at this moment as the persistent read
    cursor. The cursor is what the ``get_messages_around`` endpoint
    anchors on.

    ``get_messages(limit=1)`` returns ``messages[-1:]`` from the
    chronologically-sorted store (ordering is kept reliable
    via ``bisect.insort``). If the conversation has no stored messages
    yet (``recent`` empty), the cursor is left untouched — defensive
    no-op so the ``ack``-style success response still fires.

    The prior two-call sequence
    (``tracker.mark_read(entity_id)`` to clear the in-memory counter
    + ``tracker.set_last_read(entity_id, msg_id)`` to advance the
    cursor) collapses into a single ``mark_read(entity_id, msg_id)``
    call. The in-memory counter is gone — counts are derived from the
    cursor + store on demand. The single call advances the cursor,
    fires ``EVENT_UNREAD_UPDATED`` with ``unread_count=0``, and
    schedules the debounced disk save.

    The ``entry_id`` field on the inbound WS message is intentionally
    NOT forwarded to ``_get_store``: the chat panel's frontend often
    populates that field with the parent ``meshcore`` integration's
    entry id (the panel was originally configured against that), but
    this handler needs the chat companion's store. The chat companion
    is single-instance per its config flow, so the ``None``-fallback
    branch in ``_get_store`` deterministically resolves to the right
    store. Accepting the field keeps the WS schema backwards-
    compatible.
    """
    tracker = hass.data.get(DOMAIN, {}).get("unread_tracker")
    # Always use the fallback — see the docstring for the rationale.
    store = _get_store(hass, None)
    if tracker:
        # Resolve the new cursor from the store's chronologically-newest
        # stored message. ``None`` (no messages yet) leaves the cursor
        # untouched inside ``mark_read`` — defensive no-op.
        new_cursor: str | None = None
        if store is not None:
            recent = await store.get_messages(msg["entity_id"], limit=1)
            if recent:
                new_cursor = recent[0]["id"]
        await tracker.mark_read(msg["entity_id"], new_cursor)
    connection.send_result(msg["id"], {"success": True})


# ─── Identity Management ─────────────────────────────────────────────────
#
# Identity commands intentionally use the parent radio coordinator rather than
# its generic command service, which excludes private-key operations. The
# administrator-only handlers retain the panel's explicit confirmation flow.
# Import and reboot own both the mesh-request lease and command transaction;
# reconnect and entry reload run after releasing those resources.


_IDENTITY_TIMEOUT = 45


class IdentityImportError(Exception):
    """Raised when an identity import does not take effect on the device.

    Carries a human-readable message describing the firmware-reported
    failure (e.g. ``firmware rejected key: ERR_CODE_ILLEGAL_ARG``) or
    the verify-after-reload mismatch. The WS handler surfaces this via
    ``connection.send_error(..., "import_rejected", str(ex))`` so the
    frontend modal can render the actual error text instead of a
    generic "failed" toast.
    """


def _seed_to_meshcore_priv(seed: bytes) -> bytes:
    """Expand a 32-byte Ed25519 seed into MeshCore's 64-byte private-key form.

    MeshCore firmware (``Identity.cpp:51`` ``validatePrivateKey``) calls
    ``ed25519_derive_pub`` on the 64-byte input — this only succeeds
    when the bytes are the Ed25519 *expanded clamped secret* form:
    SHA-512(seed) with byte[0] cleared in the lowest 3 bits, byte[31]
    cleared in the top bit and set in bit 6 (RFC 8032 §5.1.5).

    Verified live against firmware v1.14.1:
    scalar-mult of ``expanded[:32]`` by the Ed25519 base point yields
    the device's stored public key; ``expanded[0] & 7 == 0``;
    ``expanded[31]`` satisfies the clamping inequality.

    The PyNaCl / libsodium ``crypto_sign_seed_keypair`` "secret key" is
    ``seed || public_key``, NOT this expanded form — pushing that to
    ``import_private_key`` is rejected with ``ERR_CODE_ILLEGAL_ARG``.
    """
    if len(seed) != 32:
        raise ValueError(f"Ed25519 seed must be 32 bytes, got {len(seed)}")
    h = bytearray(hashlib.sha512(seed).digest())
    h[0] &= 0xF8
    h[31] &= 0x7F
    h[31] |= 0x40
    return bytes(h)


async def _do_identity_change(hass, connection, msg_id, coord, meshcore_entry_id, old_pubkey, seed_bytes):
    """Allow only one Chat identity change per entry through verification."""
    locks = hass.data.setdefault(DOMAIN, {}).setdefault("identity_change_locks", {})
    lock = locks.setdefault(meshcore_entry_id, asyncio.Lock())
    if lock.locked():
        raise IdentityImportError("An identity change is already in progress")
    async with lock:
        try:
            await _change_identity(hass, connection, msg_id, coord, meshcore_entry_id, old_pubkey, seed_bytes)
        except IdentityImportError:
            raise
        except Exception:
            # SDK exceptions may include command arguments, including keys.
            raise IdentityImportError("Identity change failed; device state is unverified") from None


async def _modern_identity_import(api, seed_bytes, connection, msg_id):
    """Serialize the sensitive commands, then await a validated reconnect."""
    from custom_components.meshcore.radio import RadioUnavailable

    reconnected = asyncio.Event()
    remove_hook = api.add_connect_hook(reconnected.set)
    try:
        async with asyncio.timeout(_IDENTITY_TIMEOUT):
            async with api.mesh_lease():
                async with api.transaction():
                    result = await api.exchange("import_private_key", seed_bytes)
                    _check_identity_import(result)
                    connection.send_message(websocket_api.event_message(msg_id, {"step": "rebooting"}))
                    # Discard any reconnect that preceded this reboot attempt.
                    reconnected.clear()
                    try:
                        result = await api.exchange("reboot")
                    except RadioUnavailable:
                        # A reboot may close the link before exchange returns.
                        # Only a fresh validated connection and exact identity
                        # verification can complete this uncertain write.
                        if api.connected:
                            raise
                    else:
                        if _command_failure(result):
                            raise IdentityImportError("Device rejected reboot")
            connection.send_message(websocket_api.event_message(msg_id, {"step": "reconnecting"}))
            await reconnected.wait()
            if not api.connected:
                raise IdentityImportError("Device disconnected during reconnection")
    except TimeoutError as ex:
        raise IdentityImportError("Identity change timed out; device state is unverified") from ex
    finally:
        remove_hook()


def _check_identity_import(result):
    """Only an explicit firmware OK permits a subsequent reboot."""
    from meshcore.events import EventType

    if getattr(result, "type", None) != EventType.OK:
        payload = getattr(result, "payload", {})
        code = payload.get("code_string") if isinstance(payload, dict) else None
        safe_code = code if isinstance(code, str) and code.startswith("ERR_CODE_") and all(c.isupper() or c == "_" for c in code) else "unknown"
        raise IdentityImportError(f"Firmware did not accept the identity key: {safe_code}")


async def _change_identity(
    hass,
    connection,
    msg_id,
    coord,
    meshcore_entry_id,
    old_pubkey,
    seed_bytes,
):
    """Streaming-progress identity change.

    Emits one ``websocket_api.event_message`` per step; on terminal
    success calls ``connection.send_result``; on terminal failure
    raises ``IdentityImportError`` (caller surfaces via
    ``connection.send_error``). Caller is responsible for the initial
    ``{"step": "generating"}`` event — the source of seed bytes differs
    between regenerate (host-generate via ``os.urandom``) and import
    (user-supplied 64- or 128-char hex).

    ``seed_bytes`` is the firmware-native 64-byte expanded clamped
    secret. For 32-byte raw seeds use ``_seed_to_meshcore_priv``; for
    user-supplied 128-hex input pass ``bytes.fromhex(raw)`` directly
    (already firmware-native, matches ``export_private_key`` output).
    """
    from nacl.bindings import crypto_scalarmult_ed25519_base_noclamp

    try:
        expected_pubkey = crypto_scalarmult_ed25519_base_noclamp(seed_bytes[:32]).hex()
    except (ValueError, RuntimeError) as ex:
        raise IdentityImportError("Invalid identity key") from ex

    connection.send_message(websocket_api.event_message(msg_id, {"step": "importing"}))
    if _modern_parent(coord.api):
        await _modern_identity_import(coord.api, seed_bytes, connection, msg_id)
    else:
        result = await coord.api.mesh_core.commands.import_private_key(seed_bytes)
        _check_identity_import(result)
        try:
            appstart = await coord.api.mesh_core.commands.send_appstart()
            coord.api._cache_self_info_event(appstart)
        except Exception:
            # Legacy parents refresh their identity again during entry setup.
            pass
        connection.send_message(websocket_api.event_message(msg_id, {"step": "rebooting"}))
        await coord.api.mesh_core.commands.reboot()
        connection.send_message(websocket_api.event_message(msg_id, {"step": "reconnecting"}))
        await asyncio.sleep(3.0)

    # Step 5 — reload the config entry. PR #169's async_setup_entry hook
    # detects the new pubkey and migrates entity IDs automatically.
    connection.send_message(
        websocket_api.event_message(msg_id, {"step": "reloading"})
    )
    async with asyncio.timeout(_IDENTITY_TIMEOUT):
        if not await hass.config_entries.async_reload(meshcore_entry_id):
            raise IdentityImportError("Parent entry reload failed; device state is unverified")

    # The selected entry must own exactly the requested public identity.
    connection.send_message(
        websocket_api.event_message(msg_id, {"step": "verifying"})
    )
    new_coord = _get_coordinator(hass, meshcore_entry_id)
    new_pubkey = new_coord.pubkey if new_coord else None
    if not isinstance(new_pubkey, str) or new_pubkey.lower() != expected_pubkey:
        raise IdentityImportError(
            "Device identity after reload does not match the requested key"
        )

    # Terminal success — the data ride on a final ``done`` event_message
    # because ``home-assistant-js-websocket``'s ``subscribeMessage``
    # promise-resolves with the unsubscribe handle only and discards the
    # ``send_result`` payload (verified against
    # ``home-assistant-js-websocket/lib/connection.ts`` 2026-05). The
    # frontend wrapper unpacks the ``done`` event into the typed
    # ``IdentityFlowResult``.
    connection.send_message(
        websocket_api.event_message(
            msg_id,
            {
                "step": "done",
                "success": True,
                "old_pubkey": old_pubkey,
                "new_pubkey": new_pubkey,
                "warning": (
                    "Device rebooted with new identity. Entity IDs migrated. "
                    "All contacts must re-add this device."
                ),
            },
        )
    )
    connection.send_result(msg_id, {"success": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/regenerate_identity",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_regenerate_identity(hass, connection, msg):
    """Regenerate identity by host-generating a fresh seed and importing it.

    Streaming handler — emits one ``event_message`` per step
    (generating → importing → rebooting → reconnecting → reloading →
    verifying), then terminates with ``send_result`` (success) or
    ``send_error`` (failure). See ``_do_identity_change`` for the body.
    """
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", _t("no_meshcore_coordinator"))
        return

    meshcore_entry_id = coordinator.config_entry.entry_id
    old_pubkey = coordinator.pubkey

    try:
        # Step 1 — generate. Host-side fresh entropy via os.urandom →
        # /dev/urandom on Linux (PyNaCl no longer used here; the
        # SHA-512 + clamping happens in _seed_to_meshcore_priv).
        connection.send_message(
            websocket_api.event_message(msg["id"], {"step": "generating"})
        )
        seed_bytes = _seed_to_meshcore_priv(os.urandom(32))

        await _do_identity_change(
            hass,
            connection,
            msg["id"],
            coordinator,
            meshcore_entry_id,
            old_pubkey,
            seed_bytes,
        )
    except IdentityImportError as ex:
        connection.send_error(msg["id"], "import_rejected", str(ex))
    except Exception as ex:
        _ws_send_error_safe(
            connection, msg["id"], ex, handler="ws_regenerate_identity"
        )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/import_identity",
        vol.Optional("entry_id"): str,
        vol.Required("private_key"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_import_identity(hass, connection, msg):
    """Import a hex-encoded private key, reboot device, reload config entry.

    Streaming handler — see ``ws_regenerate_identity`` doc for the
    event-message contract.

    Accepts both 64-char (raw 32-byte Ed25519 seed; expanded host-side
    via ``_seed_to_meshcore_priv``) and 128-char (already firmware-
    native 64-byte expanded form, matches ``export_private_key`` output)
    inputs.
    """
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", _t("no_meshcore_coordinator"))
        return

    # Strip whitespace anywhere in the input — paste-friendly.
    raw = msg["private_key"].strip().replace(" ", "").replace("\n", "")
    if len(raw) not in (64, 128) or len(raw) % 2 != 0:
        connection.send_error(msg["id"], "invalid", _t("invalid_key_length"))
        return
    try:
        raw_bytes = bytes.fromhex(raw)
    except ValueError:
        connection.send_error(msg["id"], "invalid", _t("invalid_key_hex"))
        return

    meshcore_entry_id = coordinator.config_entry.entry_id
    old_pubkey = coordinator.pubkey

    try:
        # Step 1 — generate (or expand). 32-byte input is treated as the
        # raw Ed25519 seed and expanded into the firmware-native 64-byte
        # form; 64-byte input is passed through unchanged (already in
        # the firmware native format that ``export_private_key``
        # returns).
        connection.send_message(
            websocket_api.event_message(msg["id"], {"step": "generating"})
        )
        if len(raw_bytes) == 32:
            seed_bytes = _seed_to_meshcore_priv(raw_bytes)
        else:
            seed_bytes = raw_bytes

        await _do_identity_change(
            hass,
            connection,
            msg["id"],
            coordinator,
            meshcore_entry_id,
            old_pubkey,
            seed_bytes,
        )
    except IdentityImportError as ex:
        connection.send_error(msg["id"], "import_rejected", str(ex))
    except Exception as ex:
        _ws_send_error_safe(
            connection, msg["id"], ex, handler="ws_import_identity"
        )


# ─── Location Source ──────────────────────────────────────────────────────


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/set_location_source",
        vol.Optional("entry_id"): str,
        vol.Required("source"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_set_location_source(hass, connection, msg):
    """Set the location source for the device."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return

    source = msg["source"]
    valid_sources = ("none", "manual", "gps", "ha_location")
    if source not in valid_sources:
        connection.send_error(msg["id"], "invalid", f"Source must be one of: {valid_sources}")
        return

    coordinator.location_source = source
    connection.send_result(msg["id"], {"success": True})


# ─── Contact Management ──────────────────────────────────────────────────


_MANUAL_STORE_KEY = "meshcore_chat.manual_contacts"


async def _manual_contacts(hass) -> tuple[Store, dict]:
    """Contacts added by hand and not yet heard from: {public_key: added_epoch}."""
    data = hass.data.setdefault(DOMAIN, {})
    store = data.get("_manual_store")
    if store is None:
        store = Store(hass, 1, _MANUAL_STORE_KEY)
        data["_manual_store"] = store
        data["_manual_contacts"] = await store.async_load() or {}
    return store, data["_manual_contacts"]


def _to_epoch(value) -> float:
    """A stored message timestamp (ISO text or seconds) as epoch seconds; 0 if unknown."""
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str) and value:
        parsed = dt_util.parse_datetime(value)
        if parsed is not None:
            return dt_util.as_utc(parsed).timestamp()
    return 0.0


async def _verified_since(hass, coordinator, public_key: str, added: float) -> bool:
    """Heard from this key since it was added: an advert, or a direct message.

    Adverts are signed and direct messages only decrypt for the key's owner,
    so either proves the contact really is that key. Channel messages don't.
    """
    contact = (getattr(coordinator, "_contacts", {}) or {}).get(public_key[:12]) or {}
    advert = contact.get("last_advert") or 0
    if added < advert <= time.time() + 86400:
        return True
    store = _get_store(hass, None)
    if store is None:
        return False
    suffix = f"_{public_key[:6]}_messages"
    for entity_id in list(store.get_message_index().keys()):
        if not entity_id.endswith(suffix):
            continue
        for m in await store.load_all(entity_id):
            if not m.get("outgoing") and _to_epoch(m.get("timestamp")) > added:
                return True
    return False


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_unverified_contacts",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_get_unverified_contacts(hass, connection, msg):
    """Manually added contacts not yet heard from, with when they were added.

    Each is checked on the way: one heard from since (advert or direct
    message) is verified and dropped from the list for good.
    """
    store, manual = await _manual_contacts(hass)
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    still: dict[str, float] = {}
    changed = False
    for public_key, added in list(manual.items()):
        if coordinator is not None and await _verified_since(hass, coordinator, public_key, float(added)):
            manual.pop(public_key, None)
            changed = True
        else:
            still[public_key] = float(added)
    if changed:
        await store.async_save(manual)
    connection.send_result(msg["id"], {"unverified": still})


EVENT_UNVERIFIED_CHANGED = f"{DOMAIN}_unverified_changed"


async def async_clear_unverified_from_event(hass, event) -> None:
    """Verify a manually added contact the moment it's heard from.

    Listens to the MeshCore integration's raw radio events: an advert (or new
    contact) carries the full public key, a received direct message its key
    prefix. Either proves the key's owner, so the contact is verified at once
    and the panel is told to refresh its badges.
    """
    data = event.data or {}
    kind = str(data.get("event_type") or "").upper()
    if not any(k in kind for k in ("ADVERTISEMENT", "NEW_CONTACT", "ADVERT_PATH", "CONTACT_MSG_RECV")):
        return
    if not hass.data.get(DOMAIN, {}).get("_manual_contacts"):
        return  # nothing waiting (and don't load the store for every advert)
    payload = data.get("payload") or {}
    if not isinstance(payload, dict):
        return
    key = str(payload.get("public_key") or payload.get("pubkey_prefix") or "").lower()
    if len(key) < 6:
        return
    store, manual = await _manual_contacts(hass)
    hits = [pk for pk in manual if pk.startswith(key) or key.startswith(pk)]
    if not hits:
        return
    for pk in hits:
        manual.pop(pk, None)
    await store.async_save(manual)
    hass.bus.async_fire(EVENT_UNVERIFIED_CHANGED, {"public_keys": hits})


def _unwrap_ws(handler):
    """The plain coroutine under websocket decorators (require_admin, async_response)."""
    inner = handler
    seen: set[int] = set()
    while hasattr(inner, "__wrapped__") and id(inner) not in seen:
        seen.add(id(inner))
        inner = inner.__wrapped__
    return inner


class _OutcomeConnection:
    """Wraps a connection to catch a handler's result or error instead of sending it."""

    def __init__(self, connection) -> None:
        self._connection = connection
        self.result = None
        self.error: tuple[str, str] | None = None

    def send_result(self, _msg_id, result=None) -> None:
        self.result = result

    def send_error(self, _msg_id, code, message, *args, **kwargs) -> None:
        self.error = (code, message)

    def __getattr__(self, name):
        return getattr(self._connection, name)


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/clear_stale_nodes",
        vol.Required("days"): vol.All(vol.Coerce(float), vol.Range(min=0)),
        vol.Optional("types", default=[1, 2, 3, 4]): [vol.All(int, vol.Range(min=0, max=4))],
        vol.Optional("discovered", default=True): bool,
        vol.Optional("manual", default=False): bool,
        vol.Optional("dry_run", default=False): bool,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_clear_stale_nodes(hass, connection, msg):
    """Remove nodes not heard for ``days``, filtered by type and by source.

    ``discovered``: nodes your radio has heard but you haven't added; aged on
    ``lastmod`` (when your radio last heard them, by its own clock).
    ``manual``: contacts you added by hand that have never been heard from
    (still unverified); aged on when you added them. They are removed from
    the radio. Contacts you added from the mesh are never touched.
    ``dry_run`` only counts.
    """
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No active MeshCore coordinator")
        return
    now = time.time()
    threshold = msg["days"] * 86400
    types = {1 if t == 0 else t for t in msg["types"]}

    def type_ok(c) -> bool:
        t = c.get("type") or 1
        return (1 if t == 0 else t) in types

    stale_discovered: list[str] = []
    if msg["discovered"]:
        for public_key, c in coordinator._discovered_contacts.items():
            if c.get("added_to_node") or not type_ok(c):
                continue
            lastmod = c.get("lastmod") or 0
            if not lastmod or now - lastmod > threshold:
                stale_discovered.append(public_key)

    stale_manual: list[str] = []
    if msg["manual"]:
        _mstore, manual = await _manual_contacts(hass)
        contacts = getattr(coordinator, "_contacts", {}) or {}
        for public_key, added in manual.items():
            c = contacts.get(public_key[:12]) or {"type": 1}
            if type_ok(c) and now - float(added) > threshold:
                stale_manual.append(public_key)

    if msg["dry_run"]:
        connection.send_result(msg["id"], {
            "discovered": len(stale_discovered), "manual": len(stale_manual),
        })
        return

    entity_registry = er.async_get(hass)
    for i, public_key in enumerate(stale_discovered):
        coordinator._discovered_contacts.pop(public_key, None)
        _drop_discovered_contact_entities(coordinator, entity_registry, public_key)
        if (i + 1) % 10 == 0:
            await asyncio.sleep(0)
    if stale_discovered:
        for name in ("_save_discovered_contacts", "_publish_contacts", "invalidate_contacts"):
            fn = getattr(coordinator, name, None)
            if callable(fn):
                fn()

    removed_manual = 0
    if stale_manual:
        mstore, manual = await _manual_contacts(hass)
        remove = _unwrap_ws(ws_remove_contact)
        for public_key in stale_manual:
            outcome = _OutcomeConnection(connection)
            try:
                await remove(hass, outcome, {
                    "id": msg["id"], "type": "meshcore_chat/remove_contact", "public_key": public_key,
                    **({"entry_id": msg["entry_id"]} if "entry_id" in msg else {}),
                })
            except Exception as ex:  # noqa: BLE001 - counted as not removed
                outcome.error = ("command_failed", str(ex))
            if outcome.error is None:
                manual.pop(public_key, None)
                removed_manual += 1
        await mstore.async_save(manual)

    connection.send_result(msg["id"], {
        "discovered": len(stale_discovered), "manual": removed_manual,
    })


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/radio_limits",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_radio_limits(hass, connection, msg):
    """Contact-list size limits, for the Companion card.

    ``max_contacts`` comes from asking the radio (a local query over its
    connection; no airtime), cached for the session. Discovered nodes are
    kept by the core integration, not the radio, so their only limit is its
    optional "limit discovered contacts" setting.
    """
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return
    bucket = hass.data.setdefault(DOMAIN, {}).setdefault("_radio_limits", {})
    key = coordinator.config_entry.entry_id
    max_contacts = bucket.get(key)
    if max_contacts is None:
        try:
            result = await _parent_command(hass, connection, msg, coordinator, "send_device_query")
            value = _find_payload_value(getattr(result, "payload", result), "max_contacts")
            if isinstance(value, int) and value > 0:
                max_contacts = bucket[key] = value
        except Exception as ex:  # noqa: BLE001 - the card just omits the limit
            _LOGGER.debug("Couldn't read the radio's contact limit: %s", ex)
    settings = getattr(coordinator, "settings", None)
    limited = bool(getattr(settings, "limit_discovered_contacts", False))
    discovered = getattr(coordinator, "_discovered_contacts", None)
    contacts = getattr(coordinator, "_contacts", None)
    connection.send_result(msg["id"], {
        "contacts": len(contacts) if isinstance(contacts, dict) else None,
        "max_contacts": max_contacts,
        "discovered": len(discovered) if isinstance(discovered, dict) else None,
        "discovered_limit": int(getattr(settings, "max_discovered_contacts", 0)) if limited else None,
    })


# ─── Room servers ───────────────────────────────────────────────────────
# A room server only pushes posts to clients that have logged in. Logging in
# with a blank password works while the room still has us in its client list
# (until it restarts or runs out of room); otherwise it needs the room's
# password. Nothing here runs in the background: the panel logs in when a
# room is opened or the user checks for new posts.

ROOM_PASSWORD_MAX = 15  # the firmware sends at most 15 characters


async def _room_store(hass) -> tuple[Store, dict]:
    """Per-room state: remembered password (never sent to the panel), access, last login, failures."""
    bucket = hass.data.setdefault(DOMAIN, {})
    cached = bucket.get("_rooms")
    if cached is None:
        store = Store(hass, 1, "meshcore_chat.rooms")
        data = await store.async_load() or {}
        if not isinstance(data, dict):
            data = {}
        cached = bucket["_rooms"] = (store, data)
    return cached


def _find_payload_value(obj, key):
    if isinstance(obj, dict):
        if key in obj:
            return obj[key]
        for v in obj.values():
            found = _find_payload_value(v, key)
            if found is not None:
                return found
    return None


def _room_access(result) -> str | None:
    """Access level from a LOGIN_SUCCESS result, or None if the login wasn't confirmed."""
    if result is None:
        return None
    payload = getattr(result, "payload", result)
    if getattr(result, "type", None) is not None and "LOGIN_SUCCESS" not in str(getattr(result, "type", "")) and str(getattr(result, "type", "")) != "OK":
        return None
    acl = _find_payload_value(payload, "acl_permissions")
    if isinstance(acl, int):
        role = acl & 3
        return "admin" if role == 3 else "read_write" if role == 2 else "read_only"
    perms = _find_payload_value(payload, "permissions")
    if isinstance(perms, int):
        # Older reply: 1 = admin, 2 = read-only guest, 0 = normal member.
        return "admin" if perms & 1 else "read_only" if perms == 2 else "read_write"
    if _find_payload_value(payload, "is_admin") is not None or _find_payload_value(payload, "pubkey_prefix"):
        return "read_write"
    return None


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/room_login",
        vol.Required("public_key"): vol.All(str, vol.Match(r"^[0-9a-fA-F]{12,64}$")),
        vol.Optional("password"): vol.All(str, vol.Length(max=ROOM_PASSWORD_MAX)),
        vol.Optional("remember", default=True): bool,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_room_login(hass, connection, msg):
    """Log in to a room server so it sends the posts we've missed.

    Without ``password``: the saved password if there is one (it works
    whether or not the room still knows us), otherwise a blank one (works
    while the room still knows us). With ``password``: just that, saved once
    it works if ``remember``. Logins always go by flood. If the
    parent integration refuses to send (its traffic limit), we stop and say
    so. ``tried`` reports each attempt.
    """
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return
    key = msg["public_key"].lower()
    prefix = key[:12]
    api = coordinator.api
    contact = api.contact_by_prefix(prefix) if _modern_parent(api) else api.mesh_core.get_contact_by_key_prefix(prefix)
    if not contact:
        connection.send_error(msg["id"], "not_found", "That room isn't in your radio's contacts")
        return
    full_key = str((contact.get("public_key") if isinstance(contact, dict) else "") or key).lower()
    store, rooms = await _room_store(hass)
    state = rooms.setdefault(full_key, {})

    if "password" in msg:
        attempts = [("given", msg["password"])]
    elif state.get("password"):
        # A saved password works whether or not the room still knows us,
        # so one login is enough.
        attempts = [("saved", state["password"])]
    else:
        attempts = [("blank", "")]

    tried: list[dict] = []

    async def attempt(label: str, pwd: str, route: str):
        """One login. Returns (access, stop): stop when the radio refused to send."""
        try:
            result = await _parent_command(hass, connection, msg, coordinator, "send_login_sync", contact, pwd)
        except Exception as ex:  # noqa: BLE001 - reported to the panel
            text = str(ex) or type(ex).__name__
            limited = "lane is empty" in text or "try again in" in text
            no_reply = "no_response" in text or "timeout" in text.lower()
            tried.append({"password": label, "route": route,
                          "result": "rate_limited" if limited else "no_reply" if no_reply else "error",
                          "detail": "" if no_reply else text})
            return None, limited
        access = _room_access(result)
        tried.append({"password": label, "route": route, "result": "ok" if access else "no_reply", "detail": ""})
        return access, False

    # Always log in by flood: a stored direct route may be stale, and the
    # room's reply tells the radio a fresh route back.
    has_route = isinstance(contact, dict) and (contact.get("out_path_len") if contact.get("out_path_len") is not None else -1) >= 0
    if has_route:
        try:
            await _parent_command(hass, connection, msg, coordinator, "reset_path", contact)
        except Exception as ex:  # noqa: BLE001 - the login still goes out, by the old route
            _LOGGER.debug("Couldn't clear the route to room %s: %s", prefix, ex)
    access = None
    used = None
    stopped = False
    for label, pwd in attempts:
        access, stopped = await attempt(label, pwd, "flood")
        if access:
            used = label
            break
        if stopped:
            break

    now = int(time.time())
    if access:
        state.update({"access": access, "last_login": now, "fails": 0})
        if used == "given" and msg["remember"] and access != "read_only":
            state["password"] = msg["password"]
    elif not stopped:
        state["fails"] = int(state.get("fails", 0)) + 1
        state["last_fail"] = now
    await store.async_save(rooms)
    connection.send_result(msg["id"], {
        "ok": bool(access),
        "access": access,
        "used": used,
        "tried": tried,
        "remembered": bool(state.get("password")),
        "fails": state.get("fails", 0),
    })


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/room_status",
    }
)
@websocket_api.async_response
async def ws_room_status(hass, connection, msg):
    """What we know about each room, by public key. Never includes passwords."""
    _store, rooms = await _room_store(hass)
    connection.send_result(msg["id"], {"rooms": {
        k: {
            "access": v.get("access"),
            "last_login": v.get("last_login"),
            "fails": v.get("fails", 0),
            "remembered": bool(v.get("password")),
        }
        for k, v in rooms.items()
    }})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/room_forget_password",
        vol.Required("public_key"): vol.All(str, vol.Match(r"^[0-9a-fA-F]{64}$")),
    }
)
@websocket_api.async_response
async def ws_room_forget_password(hass, connection, msg):
    store, rooms = await _room_store(hass)
    state = rooms.get(msg["public_key"].lower())
    if state and state.pop("password", None) is not None:
        await store.async_save(rooms)
    connection.send_result(msg["id"], {"remembered": False})


_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_HEX_ADVERT = re.compile(r"^[0-9a-f]{196,342}$")


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/add_contact_manual",
        vol.Optional("public_key"): str,
        vol.Optional("name"): str,
        vol.Optional("node_type", default=1): vol.All(int, vol.Range(min=1, max=4)),
        vol.Optional("advert"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_add_contact_manual(hass, connection, msg):
    """Add a contact your radio hasn't heard, from a pasted code.

    ``advert``: a signed advert (the hex after ``meshcore://``), imported by
    the radio itself. Otherwise ``public_key`` + ``name`` + ``node_type``
    (from a contact code or link): registered as a discovered node, then added
    through the same path as the Add button, so the integration makes its
    contact entity as usual.
    """
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Coordinator not found")
        return
    api = coordinator.api
    if not api.connected:
        connection.send_error(msg["id"], "not_connected", "Device not connected")
        return

    advert = (msg.get("advert") or "").strip().lower()
    if advert:
        if not _HEX_ADVERT.match(advert):
            connection.send_error(msg["id"], "invalid_format", "That doesn't look like a MeshCore advert")
            return
        response = None
        try:
            if hass.services.has_service(MESHCORE_DOMAIN, "execute_command"):
                response = await hass.services.async_call(
                    MESHCORE_DOMAIN, "execute_command",
                    {"command": f"import_contact {advert}", "entry_id": coordinator.config_entry.entry_id},
                    blocking=True, return_response=True, context=connection.context(msg),
                )
            elif not _modern_parent(api) and api.mesh_core:
                result = await api.mesh_core.commands.import_contact(bytes.fromhex(advert))
                response = {"error": str(result.payload)} if _command_failure(result) else {}
            else:
                connection.send_error(msg["id"], "service_unavailable", "Parent command service is unavailable")
                return
        except Exception as ex:  # noqa: BLE001 - reported to the user
            # A bodyless OK reaches us as HA's "invalid response" error.
            if getattr(ex, "translation_key", None) not in ("service_reponse_invalid", "service_response_invalid"):
                _ws_send_error_safe(connection, msg["id"], ex, handler="ws_add_contact_manual")
                return
            response = {}
        if isinstance(response, dict) and any(k in response for k in ("reason", "error_code", "error")):
            connection.send_error(msg["id"], "command_failed", f"The radio didn't accept the advert: {response}")
            return
        connection.send_result(msg["id"], {"success": True, "method": "advert"})
        return

    public_key = (msg.get("public_key") or "").strip().lower()
    name = (msg.get("name") or "").strip()[:31]
    if not _HEX64.match(public_key):
        connection.send_error(msg["id"], "invalid_format", "A public key is 64 hex characters")
        return
    if not name:
        connection.send_error(msg["id"], "invalid_format", "A name is needed")
        return
    if public_key[:12] in coordinator._contacts:
        connection.send_error(msg["id"], "already_added", "That contact is already on your radio")
        return
    inserted = public_key not in coordinator._discovered_contacts
    if inserted:
        coordinator._discovered_contacts[public_key] = {
            "public_key": public_key,
            "adv_name": name,
            "type": msg["node_type"],
            "flags": 0,
            "out_path_len": -1,
            "out_path": "",
            "out_path_hash_mode": 0,
            "last_advert": 0,
            "adv_lat": 0.0,
            "adv_lon": 0.0,
            "lastmod": 0,
            "added_to_node": False,
        }
    # Same path as the Add button from here; watch how it ends so a failed
    # add doesn't leave our stand-in entry in the integration's discovered list.
    outcome = _OutcomeConnection(connection)
    inner = _unwrap_ws(ws_add_contact)
    add_msg = {
        "id": msg["id"], "type": "meshcore_chat/add_contact",
        "public_key": public_key, "name": name,
        **({"entry_id": msg["entry_id"]} if "entry_id" in msg else {}),
    }
    try:
        await inner(hass, outcome, add_msg)
    except Exception as ex:  # noqa: BLE001 - reported to the user below
        outcome.error = ("command_failed", str(ex))
    if outcome.error is not None:
        if inserted:
            coordinator._discovered_contacts.pop(public_key, None)
        connection.send_error(msg["id"], *outcome.error)
        return
    # Unverified until heard from (an advert or a direct message).
    mstore, manual = await _manual_contacts(hass)
    manual[public_key] = time.time()
    await mstore.async_save(manual)
    connection.send_result(msg["id"], outcome.result if outcome.result is not None else {"success": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/add_contact",
        vol.Required("public_key"): str,
        vol.Optional("name"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_add_contact(hass, connection, msg):
    """Add a discovered contact to the node's contact list."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Coordinator not found")
        return

    public_key = msg["public_key"]

    # Look up contact in discovered contacts
    contact_data = None
    for full_pk, disc in coordinator._discovered_contacts.items():
        if full_pk.startswith(public_key) or public_key.startswith(full_pk[:12]):
            contact_data = dict(disc)
            contact_data.setdefault("public_key", full_pk)
            break

    if not contact_data:
        # Try contacts dict as fallback
        prefix = public_key[:12]
        if prefix in coordinator._contacts:
            connection.send_error(msg["id"], "already_added", "Contact is already added to node")
            return
        connection.send_error(msg["id"], "not_found", f"Contact {public_key[:12]} not found in discovered contacts")
        return

    # Execute the SDK add_contact command
    try:
        api = coordinator.api
        if not api.connected or (not _modern_parent(api) and not api.mesh_core):
            connection.send_error(msg["id"], "not_connected", "Device not connected")
            return

        # Route the node mutation + coordinator sync through the meshcore
        # integration WHEN it owns the routed contact handling; otherwise fall
        # back to the existing inlined block below. Entity creation for the new
        # contact lives in the integration's NEW_CONTACT handler on both paths.
        if _integration_supports_routed_contact_cleanup(hass):
            prefix = (contact_data.get("public_key") or public_key)[:12]
            try:
                response = await hass.services.async_call(
                    MESHCORE_DOMAIN,
                    "execute_command",
                    {
                        "command": f"add_contact {prefix}",
                        "entry_id": coordinator.config_entry.entry_id,
                    },
                    blocking=True,
                    return_response=True,
                    context=connection.context(msg),
                )
            except Exception as ex:
                # execute_command returns None for a bodyless-OK SDK result (an
                # Event with empty payload). HA's return_response=True path then
                # rejects that None with a "service_reponse_invalid" error before
                # it reaches us. That rejection means the command succeeded with
                # no payload — the integration's add_contact handler already did
                # the node + coordinator + entity work — so map it to an empty
                # response and fall through to the success path. Any other
                # exception is a real failure. (translation_key is HA-internal;
                # if HA renames it the worst case is the pre-workaround error
                # resurfaces, never a hidden real failure.)
                if getattr(ex, "translation_key", None) in (
                    "service_reponse_invalid",
                    "service_response_invalid",
                ):
                    response = {}
                else:
                    _ws_send_error_safe(
                        connection, msg["id"], ex, handler="ws_add_contact"
                    )
                    return
            # On the success path execute_command returns the SDK result payload
            # (or {} for a bodyless OK, normalized in the except above). A radio-
            # side failure surfaces as a dict carrying a failure marker: "reason"
            # (timeout / no_event_received), "error_code" (device-reported
            # error), or "error" (exception string). Map those to the same
            # command_failed the inlined path returns. A marker-less payload
            # (including {}) is treated as success.
            if isinstance(response, dict) and (
                "reason" in response
                or "error_code" in response
                or "error" in response
            ):
                connection.send_error(
                    msg["id"],
                    "command_failed",
                    f"add_contact failed: {response}",
                )
                return
            connection.send_result(msg["id"], {"success": True})
            return

        # Fallback — inlined SDK add + manual coordinator sync. Correct on
        # integrations without the routed contact handling.
        if _modern_parent(api):
            connection.send_error(msg["id"], "service_unavailable", "Parent contact management service is unavailable")
            return
        result = await api.mesh_core.commands.add_contact(contact_data)

        from meshcore.events import EventType
        if result.type == EventType.ERROR:
            connection.send_error(msg["id"], "command_failed", f"add_contact failed: {result.payload}")
            return

        # Post-command: sync coordinator state (same logic as services.py)
        api.mesh_core._contacts_dirty = True
        pubkey = contact_data.get("public_key", "")
        if pubkey:
            contact_data["added_to_node"] = True
            prefix = pubkey[:12]
            if prefix not in coordinator._contacts:
                coordinator._contacts[prefix] = contact_data

            coordinator.mark_contact_dirty(prefix)

            # Note: companion does not directly create the binary_sensor
            # entity for the new contact. The upstream meshcore integration
            # has a NEW_CONTACT event handler that creates the entity when
            # the SDK fires NEW_CONTACT after add_contact succeeds.

            # Trigger immediate update
            updated_data = dict(coordinator.data) if coordinator.data else {}
            updated_data["contacts"] = coordinator.get_all_contacts()
            coordinator.async_set_updated_data(updated_data)

        connection.send_result(msg["id"], {"success": True})

    except Exception as ex:
        _ws_send_error_safe(
            connection, msg["id"], ex, handler="ws_add_contact"
        )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/remove_contact",
        vol.Required("public_key"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_remove_contact(hass, connection, msg):
    """Remove a contact from the node's contact list."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "Coordinator not found")
        return

    public_key = msg["public_key"]
    prefix = public_key[:12]

    # Look up contact in coordinator's contacts
    contact_data = coordinator._contacts.get(prefix)
    if not contact_data:
        # Try matching by longer key
        for pk, c in coordinator._contacts.items():
            full_pk = c.get("public_key", "")
            if full_pk.startswith(public_key) or public_key.startswith(full_pk[:12]):
                contact_data = c
                prefix = pk
                break

    if not contact_data:
        connection.send_error(msg["id"], "not_found", f"Contact {public_key[:12]} not found in added contacts")
        return

    # Execute the SDK remove_contact command
    try:
        api = coordinator.api
        if not api.connected or (not _modern_parent(api) and not api.mesh_core):
            connection.send_error(msg["id"], "not_connected", "Device not connected")
            return

        # Route the node mutation + coordinator sync + (large-mesh) entity
        # cleanup through the meshcore integration WHEN it owns the routed
        # cleanup; otherwise fall back to the existing inlined block below
        # (correct for integrations without large-mesh — no entity to orphan).
        if _integration_supports_routed_contact_cleanup(hass):
            try:
                response = await hass.services.async_call(
                    MESHCORE_DOMAIN,
                    "execute_command",
                    {
                        "command": f"remove_contact {prefix}",
                        "entry_id": coordinator.config_entry.entry_id,
                    },
                    blocking=True,
                    return_response=True,
                    context=connection.context(msg),
                )
            except Exception as ex:
                # execute_command returns None for a bodyless-OK SDK result (an
                # Event with empty payload). HA's return_response=True path then
                # rejects that None with a "service_reponse_invalid" error before
                # it reaches us. That rejection means the command succeeded with
                # no payload — the integration's remove_contact handler already
                # did the node + coordinator + entity work — so map it to an
                # empty response and fall through to the success path. Any other
                # exception is a real failure. (translation_key is HA-internal;
                # if HA renames it the worst case is the pre-workaround error
                # resurfaces, never a hidden real failure.)
                if getattr(ex, "translation_key", None) in (
                    "service_reponse_invalid",
                    "service_response_invalid",
                ):
                    response = {}
                else:
                    _ws_send_error_safe(
                        connection, msg["id"], ex, handler="ws_remove_contact"
                    )
                    return
            # On the success path execute_command returns the SDK result payload
            # (or {} for a bodyless OK, normalized in the except above). A radio-
            # side failure surfaces as a dict carrying a failure marker: "reason"
            # (timeout / no_event_received), "error_code" (device-reported
            # error), or "error" (exception string). Map those to the same
            # command_failed the inlined path returns. A marker-less payload
            # (including {}) is treated as success.
            if isinstance(response, dict) and (
                "reason" in response
                or "error_code" in response
                or "error" in response
            ):
                connection.send_error(
                    msg["id"],
                    "command_failed",
                    f"remove_contact failed: {response}",
                )
                return
            connection.send_result(msg["id"], {"success": True})
            return

        # Fallback — inlined SDK remove + manual coordinator sync. Correct on
        # integrations without the routed entity cleanup (no per-contact
        # binary_sensor exists there to orphan).
        if _modern_parent(api):
            connection.send_error(msg["id"], "service_unavailable", "Parent contact management service is unavailable")
            return
        result = await api.mesh_core.commands.remove_contact(contact_data)

        from meshcore.events import EventType
        if result.type == EventType.ERROR:
            connection.send_error(msg["id"], "command_failed", f"remove_contact failed: {result.payload}")
            return

        # Post-command: sync coordinator state (same logic as services.py)
        api.mesh_core._contacts_dirty = True
        pubkey = contact_data.get("public_key", "")
        if pubkey:
            # Remove from SDK internal dict
            if pubkey in api.mesh_core._contacts:
                del api.mesh_core._contacts[pubkey]

            # Remove from coordinator
            if prefix in coordinator._contacts:
                del coordinator._contacts[prefix]

            coordinator.mark_contact_dirty(prefix)

            # Trigger immediate update
            updated_data = dict(coordinator.data) if coordinator.data else {}
            updated_data["contacts"] = coordinator.get_all_contacts()
            coordinator.async_set_updated_data(updated_data)

        connection.send_result(msg["id"], {"success": True})

    except Exception as ex:
        _ws_send_error_safe(
            connection, msg["id"], ex, handler="ws_remove_contact"
        )


# ─── meshcore/trace ─────────────────────────────────────────────────
# Discovery-mode traces delegate to the upstream meshcore.trace service
# (PR #216, meshcore>=2.6.0). Explicit-path traces (when 'path' is
# provided) keep the original inlined SDK plumbing because the upstream
# service does not currently accept an explicit-path argument — see
# Session 53 / Session 55 Addendum 2 in the meshcore-ha workspace log
# for the production case the explicit-path branch protects.


def _trace_error_for(
    upstream_code: str, result: dict | None, msg: dict
) -> tuple[str, str]:
    """Translate an upstream meshcore.trace error envelope into the
    pre-migration ``(chat_code, message)`` pair the frontend has always
    seen.

    Plumbs through the upstream service's optional ``reason`` field so
    failures keep their diagnostic detail.
    """
    pubkey = msg.get("pubkey_prefix", "")
    reason = (result or {}).get("reason")

    if upstream_code == "no_coordinator":
        return "not_found", "No active MeshCore coordinator"
    if upstream_code == "not_connected":
        return "not_connected", "Device not connected"
    if upstream_code == "contact_not_found":
        return (
            "not_in_mesh",
            f"No mesh record for {pubkey} — the device must have seen "
            "this node's advertisement at least once to trace it.",
        )
    if upstream_code == "contact_not_on_device":
        return (
            "contact_not_on_device",
            "This contact isn't on your device yet — the device can only "
            "trace contacts it's stored. Add the contact to the device "
            "first, then try trace again.",
        )
    if upstream_code == "contact_missing_pubkey":
        return "error", "Contact has no public key; cannot construct trace target hash."
    if upstream_code == "path_discovery_failed":
        # Service may include reason="no_firmware_ack" for the no-ack
        # case; the malformed-PATH_RESPONSE case uses no reason.
        if reason == "no_firmware_ack":
            return (
                "path_discovery_failed",
                "Device did not acknowledge the path-discovery request.",
            )
        return (
            "path_discovery_failed",
            "Path discovery response was malformed (missing out_path_len).",
        )
    if upstream_code == "path_discovery_rejected":
        return (
            "path_discovery_rejected",
            f"Node rejected path-discovery request: {reason or 'unknown'}",
        )
    if upstream_code == "path_discovery_timeout":
        # Upstream service does not return the timeout duration used,
        # so the message drops the "within Xs" suffix the pre-migration
        # version included.
        return (
            "path_discovery_timeout",
            "No PATH_RESPONSE — the contact did not reply. Try again later.",
        )
    if upstream_code == "send_failed":
        return "send_failed", f"Device rejected trace: {reason or 'unknown'}"
    if upstream_code == "timeout":
        return "timeout", "Trace timed out — no response received"
    if upstream_code in ("await_failed", "internal_error"):
        return "error", f"Internal error during trace: {upstream_code}"
    # Unknown upstream code — likely a firmware-supplied passthrough
    # string (per PR #217 docs). Surface it raw so users can report it.
    return "error", str(upstream_code)


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/trace",
        vol.Required("pubkey_prefix"): str,
        vol.Optional("entry_id"): str,
        # Optional comma-separated hex hops, e.g. "86,AE".  When provided,
        # backend skips path discovery and calls send_trace() with this
        # path directly.  Absent/empty → upstream meshcore.trace service.
        vol.Optional("path"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_trace(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Run a trace against a contact and measure round-trip time.

    Discovery-mode traces (default) delegate to the upstream
    ``meshcore.trace`` service (PR #216, requires meshcore>=2.6.0). The
    upstream service was lifted from this exact code in PR #216, so
    behavior is identical: round-trip 1-byte-hash path construction
    (Mesh.cpp:41-66), pre-registered PATH_RESPONSE listener, 15 s
    flood-discovery floor, ``added_to_node`` gate, etc.

    Explicit-path traces (``msg["path"]`` supplied) retain their local
    reply correlation. Modern parents execute the send through the
    authorized command service; older parents use their SDK interface.

    The frontend's ``TraceResult`` shape (``frontend/src/api.ts:355``)
    is preserved unchanged across both branches — no frontend changes.
    """
    if msg.get("path"):
        await _ws_trace_explicit(hass, connection, msg)
        return

    if not hass.services.has_service(MESHCORE_DOMAIN, "trace"):
        connection.send_error(
            msg["id"],
            "service_unavailable",
            "Upstream meshcore.trace service not registered — "
            "requires meshcore>=2.6.0. Update the meshcore integration.",
        )
        return

    service_data: dict = {"pubkey_prefix": msg["pubkey_prefix"]}
    if msg.get("entry_id"):
        service_data["entry_id"] = msg["entry_id"]

    try:
        result = await hass.services.async_call(
            MESHCORE_DOMAIN,
            "trace",
            service_data,
            blocking=True,
            return_response=True,
            context=connection.context(msg),
        )
    except Exception as ex:
        _ws_send_error_safe(
            connection, msg["id"], ex, handler="ws_trace"
        )
        return

    trace = (result or {}).get("trace")
    if trace is None:
        # Service returned a structured error. Map back to the chat's
        # pre-migration error codes + message text so frontend toasts
        # read identically to today.
        upstream_code = (result or {}).get("error", "error")
        chat_code, message = _trace_error_for(upstream_code, result, msg)
        connection.send_error(msg["id"], chat_code, message)
        return

    # Reshape into the existing TraceResult shape (TS interface in
    # frontend/src/api.ts:355). Service returns hops/path/round_trip_ms/
    # final_snr/tag at trace.* — the WS contract is the same fields at
    # top level plus a formatted response_time string.
    rtt = int(trace.get("round_trip_ms", 0))
    connection.send_result(msg["id"], {
        "round_trip_ms": rtt,
        "response_time": f"{rtt}ms",
        "hops": trace.get("hops", 0),
        "final_snr": trace.get("final_snr"),
        "path": trace.get("path", []),
    })


async def _ws_trace_explicit(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Trace an explicit route when flood discovery cannot find one.

    Modern parents send through execute_command, retaining user context
    and radio coordination. Older parents keep the legacy SDK path.
    The raw reply feed is matched by tag and, on modern parents, entry.
    """

    import random

    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No active MeshCore coordinator")
        return

    api = coordinator.api
    if not api.connected or (not _modern_parent(api) and not api.mesh_core):
        connection.send_error(msg["id"], "not_connected", "Device not connected")
        return

    pubkey_prefix = msg["pubkey_prefix"]
    explicit_path = msg["path"]  # caller (ws_trace) guaranteed non-empty

    contact = coordinator.get_contact_by_prefix(pubkey_prefix)
    if not contact:
        connection.send_error(
            msg["id"],
            "not_in_mesh",
            f"No mesh record for {pubkey_prefix} — the device must have seen "
            "this node's advertisement at least once to trace it.",
        )
        return
    if not contact.get("added_to_node"):
        connection.send_error(
            msg["id"],
            "contact_not_on_device",
            "This contact isn't on your device yet — the device can only "
            "trace contacts it's stored. Add the contact to the device "
            "first, then try trace again.",
        )
        return

    try:
        tag = random.randint(0, 0xFFFFFFFF)

        # Pass the user's comma-hex string through unchanged — send_trace()
        # parses it internally and its debug log shows the exact input
        # verbatim, which aids diagnosis if a typo slips through.
        # Session 55 Addendum 2: pass flags=None so the SDK derives flags
        # from the user's per-hop hex width
        # (meshcore_py/messaging.py:249-268).
        trace_path_arg = explicit_path
        flags = None
        out_path_len = len([h for h in explicit_path.split(",") if h.strip()])
        _LOGGER.debug(
            "ws_trace: explicit path for %s: %s (%d hops)",
            pubkey_prefix, explicit_path, out_path_len,
        )

        start_time = time.monotonic()

        # TRACE_DATA correlation via the catch-all raw-event bus —
        # forward_all_events() in __init__.py re-fires every SDK event
        # as meshcore_raw_event with {event_type, payload, timestamp}.
        response_future: asyncio.Future = hass.loop.create_future()

        def _on_raw_event(event):
            data = event.data or {}
            if _modern_parent(api) and (data.get("entry_id") or data.get("device")) != coordinator.config_entry.entry_id:
                return
            if "TRACE_DATA" not in (data.get("event_type", "") or ""):
                return
            payload = data.get("payload") or {}
            if payload.get("tag") == tag and not response_future.done():
                response_future.set_result(payload)

        unsub = hass.bus.async_listen(f"{MESHCORE_DOMAIN}_raw_event", _on_raw_event)

        try:
            from meshcore.events import EventType as _EventType
            send_result = await _parent_command(hass, connection, msg, coordinator, "send_trace", 0, tag, flags, trace_path_arg)
            if send_result is None or getattr(send_result, "type", None) == _EventType.ERROR:
                reason = "no_response"
                if send_result is not None and isinstance(send_result.payload, dict):
                    reason = send_result.payload.get("reason", "unknown")
                _LOGGER.debug("ws_trace: send_trace rejected by SDK/firmware: %s", reason)
                connection.send_error(
                    msg["id"],
                    "send_failed",
                    f"Device rejected trace: {reason}",
                )
                return

            # Bound the TRACE_DATA wait using the device's suggested
            # timeout * 1.2, with sensible floor/ceiling.
            timeout_ms = (api.self_info or {}).get("suggested_timeout", 15000)
            timeout_s = min(max(timeout_ms / 1000.0 * 1.2, 5.0), 60.0)

            try:
                response_data = await asyncio.wait_for(response_future, timeout=timeout_s)
                round_trip_ms = int((time.monotonic() - start_time) * 1000)

                # Path is only populated when path_len > 0. The final
                # entry in path[] is the local device's SNR on receiving
                # the trace echo; earlier entries carry per-hop SNRs.
                path = response_data.get("path") or []
                final_snr = None
                if path and "snr" in path[-1]:
                    final_snr = path[-1]["snr"]

                connection.send_result(msg["id"], {
                    "round_trip_ms": round_trip_ms,
                    "response_time": f"{round_trip_ms}ms",
                    "hops": response_data.get("path_len", 0),
                    "final_snr": final_snr,
                    "path": path,
                })
            except asyncio.TimeoutError:
                connection.send_error(
                    msg["id"], "timeout",
                    "Trace timed out — no response received",
                )
        finally:
            unsub()

    except Exception as ex:
        _ws_send_error_safe(
            connection, msg["id"], ex, handler="ws_trace_explicit"
        )


# ─── meshcore/get_blocked_contacts ──────────────────────────────────
# Returns list of locally blocked contacts. Blocking is a client-side
# UI preference stored in coordinator, not a device-level operation.


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_blocked_contacts",
        vol.Optional("entry_id"): str,
    }
)
@callback
def ws_get_blocked_contacts(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Return list of contacts that have been blocked locally."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No active MeshCore coordinator")
        return

    # _blocked_contacts is a set of pubkey prefixes
    blocked_prefixes = getattr(coordinator, "_blocked_contacts", set())
    all_contacts = coordinator.get_all_contacts()

    blocked = [
        c for c in all_contacts
        if c.get("public_key", "")[:12] in blocked_prefixes
    ]

    connection.send_result(msg["id"], {"contacts": blocked})


# ─── meshcore/set_contact_blocked ───────────────────────────────────
# Toggles the blocked state of a contact. This is a local UI preference
# stored on the coordinator — no SDK call is made to the device.


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/set_contact_blocked",
        vol.Required("public_key"): str,
        vol.Required("blocked"): bool,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.require_admin
@callback
def ws_set_contact_blocked(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Set or clear the blocked flag on a contact (local UI preference)."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No active MeshCore coordinator")
        return

    public_key = msg["public_key"]
    blocked = msg["blocked"]

    # Initialize blocked set if not present
    if not hasattr(coordinator, "_blocked_contacts"):
        coordinator._blocked_contacts = set()

    prefix = public_key[:12]

    if blocked:
        coordinator._blocked_contacts.add(prefix)
    else:
        coordinator._blocked_contacts.discard(prefix)

    connection.send_result(msg["id"], {"success": True})


# ================================================================
# Message Store commands
# ================================================================


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_stored_messages",
        vol.Required("entity_id"): str,
        vol.Optional("limit", default=50): int,
        vol.Optional("before"): str,
        vol.Optional("after"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_get_stored_messages(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Get stored messages for a conversation with cursor pagination.

    Routes through the *companion's* MessageStore (per-entry; lives on
    hass.data[DOMAIN]), not the upstream coordinator.

    The inbound ``entry_id`` field is intentionally NOT forwarded to
    ``_get_store`` — it stays on the schema for backwards compatibility
    but the handler always uses the ``None``-fallback branch. Same
    reason as ``ws_mark_read`` / ``ws_get_messages_around``: the chat
    panel's frontend forwards ``this.config?.entry_id`` to every WS
    handler, and that resolves to the parent ``meshcore`` integration's
    entry id rather than the chat companion's. The chat companion is
    single-instance per its config flow, so the fallback resolves
    deterministically.
    """
    # Always use the fallback — see the docstring for the rationale.
    store = _get_store(hass, None)
    if store is None:
        connection.send_error(
            msg["id"], "not_found", "No MeshCore Chat message store found"
        )
        return

    limit = msg.get("limit", 50)
    messages = await store.get_messages(
        msg["entity_id"],
        limit=limit,
        before=msg.get("before"),
        after=msg.get("after"),
    )
    connection.send_result(
        msg["id"],
        {"messages": messages, "has_more": len(messages) == limit},
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_stored_message_count",
        vol.Required("entity_id"): str,
        vol.Optional("entry_id"): str,
    }
)
@callback
def ws_get_stored_message_count(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Get message count for a conversation from the in-memory index.

    Routes through the companion's MessageStore.

    The inbound ``entry_id`` field is intentionally NOT forwarded to
    ``_get_store`` — it stays on the schema for backwards compatibility
    but the handler always uses the ``None``-fallback branch. Same
    reason as ``ws_mark_read`` / ``ws_get_messages_around``: the chat
    panel's frontend forwards the parent ``meshcore`` integration's
    entry id, not the chat companion's. The chat companion is single-
    instance per its config flow, so the fallback resolves
    deterministically.
    """
    # Always use the fallback — see the docstring for the rationale.
    store = _get_store(hass, None)
    if store is None:
        connection.send_error(
            msg["id"], "not_found", "No MeshCore Chat message store found"
        )
        return

    index_entry = store.get_message_index().get(msg["entity_id"], {})
    connection.send_result(
        msg["id"], {"count": index_entry.get("message_count", 0)}
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/search_stored_messages",
        vol.Required("query"): str,
        vol.Optional("entity_id"): str,
        vol.Optional("from_date"): str,
        vol.Optional("to_date"): str,
        vol.Optional("limit", default=20): int,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_search_stored_messages(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Search stored messages by text or sender name.

    Uses _load_for_search() for non-caching disk reads — conversations
    loaded solely for search are not kept in memory after the call returns.

    The inbound ``entry_id`` field is intentionally NOT forwarded to
    ``_get_store`` — it stays on the schema for backwards compatibility
    but the handler always uses the ``None``-fallback branch. Same
    reason as ``ws_mark_read`` / ``ws_get_messages_around``: the chat
    panel's frontend forwards the parent ``meshcore`` integration's
    entry id, not the chat companion's. The chat companion is single-
    instance per its config flow, so the fallback resolves
    deterministically.
    """
    # Always use the fallback — see the docstring for the rationale.
    store = _get_store(hass, None)
    if store is None:
        connection.send_error(
            msg["id"], "not_found", "No MeshCore Chat message store found"
        )
        return

    query = msg["query"].lower()
    from_date = msg.get("from_date")
    to_date = msg.get("to_date")
    results = []
    limit = msg.get("limit", 20)

    entities = (
        [msg["entity_id"]] if msg.get("entity_id")
        else list(store.get_message_index().keys())
    )
    for eid in entities:
        messages = await store.load_all(eid)

        # Resolve conversation name from HA entity state
        state = hass.states.get(eid)
        conv_name = state.attributes.get("friendly_name", eid) if state else eid

        for m in reversed(messages):
            ts = m.get("timestamp", "")

            # Date range filtering
            if from_date and ts < from_date:
                continue
            if to_date and ts > to_date:
                continue

            if query in (m.get("text", "")).lower() or query in (m.get("sender", "")).lower():
                results.append({
                    **m,
                    "entity_id": eid,
                    "conversation_name": conv_name,
                })
                if len(results) >= limit:
                    break
        if len(results) >= limit:
            break

    connection.send_result(msg["id"], {"results": results})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/get_messages_around",
        vol.Required("entity_id"): str,
        vol.Required("anchor_id"): str,
        vol.Optional("before_limit", default=25): int,
        vol.Optional("after_limit", default=50): int,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_get_messages_around(
    hass: HomeAssistant,
    connection: websocket_api.ActiveConnection,
    msg: dict,
) -> None:
    """Return a window of messages anchored on a message id.

    The panel calls this once per conversation open with the cursor that
    ``ws_mark_read`` snapshotted, and gets back ``before_limit`` messages
    older than the anchor + ``after_limit`` messages newer than the
    anchor in a single round-trip. The anchor itself is included in the
    window; ``anchor_index`` tells the frontend where to put the unread
    divider.

    Wire shape: ``{messages, anchor_index, has_more_before,
    has_more_after, anchor_found}``. ``anchor_found`` is ``False`` when
    the anchor id is no longer present in the conversation (pruning,
    manual storage deletion, or future archive feature could orphan the
    cursor); the panel falls back to a
    no-divider view that matches a fresh-install open.

    The inbound ``entry_id`` field is intentionally NOT forwarded to
    ``_get_store`` — it stays on the schema for backwards compatibility
    but the handler always uses the ``None``-fallback branch. Same
    reason as ``ws_mark_read``: the chat panel's frontend forwards
    ``this.config?.entry_id`` to every WS handler, and that resolves to
    the parent ``meshcore`` integration's entry id rather than the chat
    companion's. The chat companion is single-instance per its config
    flow, so the fallback resolves deterministically.
    """
    # Always use the fallback — see the docstring for the rationale.
    store = _get_store(hass, None)
    if store is None:
        connection.send_error(
            msg["id"], "not_found", "No MeshCore Chat message store found"
        )
        return

    (
        window,
        anchor_index,
        has_more_before,
        has_more_after,
        anchor_found,
    ) = await store.get_messages_around(
        msg["entity_id"],
        msg["anchor_id"],
        before_limit=msg.get("before_limit", 25),
        after_limit=msg.get("after_limit", 50),
    )
    connection.send_result(
        msg["id"],
        {
            "messages": window,
            "anchor_index": anchor_index,
            "has_more_before": has_more_before,
            "has_more_after": has_more_after,
            "anchor_found": anchor_found,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/export_identity",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_export_identity(hass, connection, msg):
    """Read the radio's private key (admin only). Never stored or logged.

    Returns ``{private_key: <128 hex>, public_key}`` in the firmware-native
    64-byte form that ``import_identity`` accepts. Firmware built without
    key export answers DISABLED → ``export_disabled`` error.
    """
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    if not coordinator:
        connection.send_error(msg["id"], "not_found", _t("no_meshcore_coordinator"))
        return
    try:
        mesh = coordinator.api.mesh_core
        result = await mesh.commands.export_private_key()
    except Exception as ex:  # noqa: BLE001
        connection.send_error(msg["id"], "export_failed", type(ex).__name__)
        return
    etype = str(getattr(getattr(result, "type", None), "value", getattr(result, "type", "")))
    payload = getattr(result, "payload", None) or {}
    key = payload.get("private_key") if isinstance(payload, dict) else None
    if etype == "disabled":
        connection.send_error(
            msg["id"], "export_disabled",
            "This radio's firmware has private key export turned off.",
        )
        return
    if not isinstance(key, (bytes, bytearray)) or len(key) != 64:
        connection.send_error(msg["id"], "export_failed", "The radio did not return a key.")
        return
    connection.send_result(
        msg["id"],
        {"private_key": bytes(key).hex(), "public_key": str(getattr(coordinator, "pubkey", "") or "")},
    )


# ─── Managed repeaters: settings over the mesh ─────────────────────────
# One CLI command per setting; see repeater_settings.py for what is checked
# against the firmware. Reads and writes are admin-only; the cache of what
# was last read (with when) is shown to everyone.

from . import repeater_settings as rs  # noqa: E402
from . import spam_filter as sf  # noqa: E402

REPEATER_LOGIN_FRESH_S = 1800
REPEATER_REPLY_TIMEOUT_S = 30
# After a command gets no reply (or an unexpected one), wait this long before
# the next command to that repeater, so a late reply can't be taken as the
# answer to the next one. Nobody listens in between, so it's simply dropped.
REPEATER_SETTLE_S = 15
# How long a command waits for its turn behind others to the same repeater.
REPEATER_QUEUE_WAIT_S = 180


class _RepeaterLink:
    """One repeater's command line: one command at a time, for everyone.
    Replies carry nothing tying them to the command that caused them, so
    the only safe way to match them is to never have two outstanding."""

    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        self.command: str | None = None
        self.since = 0.0
        self.settle_until = 0.0
        self.queued = 0

    def snapshot(self) -> dict:
        now = time.time()
        if self.command:
            state = "waiting"
        elif self.settle_until > now:
            state = "settling"
        else:
            state = "ready"
        return {"state": state, "command": _redact(self.command) if self.command else None,
                "since": int(self.since) if self.command else None,
                "settle_s": max(0, int(self.settle_until - now + 0.999)) if state == "settling" else 0,
                "queued": self.queued}

    def unsettle(self) -> None:
        """Something went wrong mid-conversation: let stragglers pass."""
        self.settle_until = time.time() + REPEATER_SETTLE_S


def _redact(command: str) -> str:
    """Commands shown to other users never include secrets."""
    low = command.lower()
    if low.startswith(("password ", "set guest.password", "set prv.key")):
        return command.split(" ", 2)[0] + (" " + command.split(" ", 2)[1] if low.startswith("set ") else "") + " …"
    return command


REPEATER_LOG_MAX = 200


async def _log_store(hass):
    bucket = hass.data.setdefault(DOMAIN, {})
    cached = bucket.get("_repeater_log")
    if cached is None:
        store = Store(hass, 1, "meshcore_chat.repeater_log")
        data = await store.async_load()
        cached = bucket["_repeater_log"] = (store, data if isinstance(data, dict) else {})
    return cached


def _who(connection) -> str:
    user = getattr(connection, "user", None)
    name = getattr(user, "name", None)
    return name if isinstance(name, str) and name else "someone"


def _cli_log(hass, prefix12: str, kind: str, command: str, result: str, msg: dict | None = None,
             connection=None, extra: str = "") -> None:
    """One line in this repeater's command log (kept on the server, newest last).
    kind: ok | warn | err | drop. Secrets are never written."""
    async def _write() -> None:
        store, data = await _log_store(hass)
        lines = data.setdefault(prefix12.lower(), [])
        lines.append({
            "t": int(time.time()),
            "cmd": _redact(command)[:120],
            "res": (result or "")[:200] if not command.lower().startswith(("password ", "set guest.password", "set prv.key")) else ("OK" if kind == "ok" else kind),
            "k": kind,
            "src": str((msg or {}).get("source") or "")[:60],
            "who": _who(connection) if connection is not None else "",
            "x": extra[:80],
        })
        del lines[:-REPEATER_LOG_MAX]
        store.async_delay_save(lambda: data, 5)
    hass.async_create_task(_write())


def _link(hass, prefix12: str) -> _RepeaterLink:
    links = hass.data.setdefault(DOMAIN, {}).setdefault("_repeater_links", {})
    return links.setdefault(prefix12.lower(), _RepeaterLink())
_PREFIX12 = vol.All(str, vol.Match(r"^[0-9a-fA-F]{12}$"))


class _MeshPaused(Exception):
    """The core integration's message allowance is used up for now."""

    def __init__(self, seconds: int) -> None:
        super().__init__(seconds)
        self.seconds = seconds


async def _repeater_store(hass) -> tuple[Store, dict]:
    bucket = hass.data.setdefault(DOMAIN, {})
    cached = bucket.get("_repeater_settings")
    if cached is None:
        store = Store(hass, 1, "meshcore_chat.repeater_settings")
        data = await store.async_load() or {}
        cached = bucket["_repeater_settings"] = (store, data if isinstance(data, dict) else {})
    return cached


def _allowance(coordinator) -> dict | None:
    """The core integration's message allowance, as best we can read it."""
    budget = getattr(coordinator, "_rate_limiter", None)
    if budget is None:
        return None
    try:
        policy = str(getattr(budget, "policy", "legacy"))
        bucket = budget._bucket("messages")  # noqa: SLF001 - read-only peek
        tokens = bucket.get_tokens() if hasattr(bucket, "get_tokens") else getattr(bucket, "tokens", None)
        cap = getattr(bucket, "capacity", None)
        refill = getattr(bucket, "refill_rate", None)
        per_hour = round(3600 / refill) if refill else None
        return {"policy": policy, "available": int(tokens) if tokens is not None else None,
                "capacity": cap, "per_hour": per_hour}
    except Exception:  # noqa: BLE001 - internals of another integration
        return None


def _find_repeater(coordinator, prefix: str):
    for rep in getattr(coordinator, "_tracked_repeaters", []) or []:
        if str(rep.get("pubkey_prefix", "")).lower() == prefix.lower():
            return rep
    return None


def _contact_for(coordinator, prefix: str):
    api = coordinator.api
    return api.contact_by_prefix(prefix) if _modern_parent(api) else api.mesh_core.get_contact_by_key_prefix(prefix)


def _subscribe_replies(coordinator, prefix12: str, handler):
    from meshcore.events import EventType
    api = coordinator.api
    filters = {"pubkey_prefix": prefix12}
    if _modern_parent(api):
        return api.subscribe(EventType.CONTACT_MSG_RECV, handler, attribute_filters=filters)
    sub = api.mesh_core.subscribe(EventType.CONTACT_MSG_RECV, handler, attribute_filters=filters)
    return getattr(sub, "unsubscribe", lambda: None)


def _paused_seconds(ex: Exception) -> int | None:
    m = re.search(r"try again in (\d+) seconds", str(ex))
    return int(m.group(1)) if m else None


async def _repeater_login(hass, connection, msg, coordinator, rep, contact, entry: dict) -> str | None:
    """Log in with the saved password unless we did recently. Returns access."""
    now = time.time()
    if entry.get("access") and now - entry.get("login_at", 0) < REPEATER_LOGIN_FRESH_S:
        return entry["access"]
    password = rep.get("password")
    if not password:
        entry["access"] = "guest"
        return "guest"
    try:
        result = await _parent_command(hass, connection, msg, coordinator, "send_login_sync", contact, password)
    except HomeAssistantError as ex:
        wait = _paused_seconds(ex)
        if wait is not None:
            raise _MeshPaused(wait) from ex
        raise
    access = _room_access(result)
    if access is None:
        raise HomeAssistantError("The repeater didn't confirm the login")
    entry["access"] = "admin" if access == "admin" else "guest"
    entry["login_at"] = now
    return entry["access"]


async def _repeater_cli(hass, connection, msg, coordinator, contact, prefix12: str, command: str, expect_reply: bool = True) -> str | None:
    """Send one CLI command and wait for its reply, in turn with every other
    command to this repeater (see _RepeaterLink)."""
    link = _link(hass, prefix12)
    link.queued += 1
    asked = time.time()
    try:
        await asyncio.wait_for(link.lock.acquire(), REPEATER_QUEUE_WAIT_S)
    except TimeoutError as ex:
        _cli_log(hass, prefix12, "err", command, "gave up waiting for its turn", msg, connection)
        raise HomeAssistantError("busy") from ex
    finally:
        link.queued -= 1
    try:
        wait = link.settle_until - time.time()
        if wait > 0:
            await asyncio.sleep(wait)
        waited = time.time() - asked
        note = f"waited {waited:.0f} s for its turn" if waited >= 2 else ""
        link.command, link.since = command, time.time()
        try:
            reply = await _repeater_cli_once(hass, connection, msg, coordinator, contact, prefix12, command, expect_reply)
        except HomeAssistantError as ex:
            if str(ex) == "no_reply":
                link.unsettle()
                _cli_log(hass, prefix12, "warn", command, "no reply", msg, connection, note)
                _log_late_replies(hass, coordinator, prefix12)
            else:
                _cli_log(hass, prefix12, "err", command, str(ex), msg, connection, note)
            raise
        _cli_log(hass, prefix12, "ok", command, reply if expect_reply else "sent (no reply expected)", msg, connection, note)
        return reply
    finally:
        link.command = None
        link.lock.release()


def _log_late_replies(hass, coordinator, prefix12: str) -> None:
    """While a repeater settles after a missed reply, note anything that
    turns up: it's dropped (nobody takes it), but worth seeing in the log."""
    def _on(event) -> None:
        payload = getattr(event, "payload", None) or {}
        text = payload.get("text") if isinstance(payload, dict) else None
        if isinstance(text, str):
            _cli_log(hass, prefix12, "drop", "late reply dropped", f'"{text}" arrived while settling (nobody was waiting)')
    try:
        unsub = _subscribe_replies(coordinator, prefix12, _on)
    except Exception:  # noqa: BLE001
        return
    def _stop(_now=None) -> None:
        try:
            unsub()
        except Exception:  # noqa: BLE001
            pass
    hass.loop.call_later(REPEATER_SETTLE_S, _stop)


async def _repeater_cli_once(hass, connection, msg, coordinator, contact, prefix12: str, command: str, expect_reply: bool) -> str | None:
    loop = asyncio.get_running_loop()
    fut = loop.create_future()

    def _on_reply(event) -> None:
        if fut.done():
            return
        payload = getattr(event, "payload", None) or {}
        text = payload.get("text") if isinstance(payload, dict) else None
        if isinstance(text, str):
            fut.set_result(text)

    unsubscribe = _subscribe_replies(coordinator, prefix12, _on_reply) if expect_reply else (lambda: None)
    try:
        try:
            result = await _parent_command(hass, connection, msg, coordinator, "send_cmd", contact, command)
        except HomeAssistantError as ex:
            wait = _paused_seconds(ex)
            if wait is not None:
                raise _MeshPaused(wait) from ex
            raise
        failure = _command_failure(result)
        if failure:
            raise HomeAssistantError(failure)
        if not expect_reply:
            return None
        try:
            return await asyncio.wait_for(fut, REPEATER_REPLY_TIMEOUT_S)
        except TimeoutError as ex:
            raise HomeAssistantError("no_reply") from ex
    finally:
        try:
            unsubscribe()
        except Exception:  # noqa: BLE001
            pass


async def _repeater_context(hass, connection, msg, entry_id):
    coordinator = _get_coordinator(hass, entry_id)
    if not coordinator:
        connection.send_error(msg["id"], "not_found", "No MeshCore coordinator found")
        return None
    prefix = msg["target_prefix"].lower()
    rep = _find_repeater(coordinator, prefix)
    if rep is None:
        connection.send_error(msg["id"], "not_found", "That repeater isn't managed by the MeshCore integration")
        return None
    contact = _contact_for(coordinator, prefix)
    if not contact:
        connection.send_error(msg["id"], "not_found", "The repeater isn't in your radio's contacts")
        return None
    store, data = await _repeater_store(hass)
    entry = data.setdefault(prefix, {"values": {}})
    return coordinator, prefix, rep, contact, store, data, entry


def _public_entry(entry: dict) -> dict:
    return {"values": entry.get("values", {}), "access": entry.get("access"),
            "users": entry.get("users"), "users_at": entry.get("users_at")}


@websocket_api.websocket_command({
    vol.Required("type"): "meshcore_chat/repeater_settings",
    vol.Optional("entry_id"): str,
})
@websocket_api.async_response
async def ws_repeater_settings(hass, connection, msg):
    """What was last read from each managed repeater, and the allowance."""
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    _store, data = await _repeater_store(hass)
    connection.send_result(msg["id"], {
        "repeaters": {k: _public_entry(v) for k, v in data.items() if isinstance(v, dict)},
        "allowance": _allowance(coordinator) if coordinator else None,
        "groups": rs.GROUPS,
    })


@websocket_api.websocket_command({
    vol.Required("type"): "meshcore_chat/repeater_get",
    vol.Optional("entry_id"): str,
    vol.Optional("source"): vol.All(str, vol.Length(max=60)),
    vol.Required("target_prefix"): _PREFIX12,
    vol.Required("key"): vol.In(list(rs.READ_COMMANDS)),
})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_repeater_get(hass, connection, msg):
    """Read one setting. Result: {value} | {paused: seconds} | {access: guest}."""
    ctx = await _repeater_context(hass, connection, msg, msg.get("entry_id"))
    if ctx is None:
        return
    coordinator, prefix, rep, contact, store, data, entry = ctx
    key = msg["key"]
    try:
        access = await _repeater_login(hass, connection, msg, coordinator, rep, contact, entry)
        if access != "admin":
            await store.async_save(data)
            connection.send_result(msg["id"], {"access": access, "allowance": _allowance(coordinator)})
            return
        # A read changes nothing, so it's safe to try twice: after no reply,
        # or after a reply that doesn't fit (probably someone else's late one).
        link = _link(hass, prefix)
        retried = False
        while True:
            try:
                reply = await _repeater_cli(hass, connection, msg, coordinator, contact, prefix, rs.READ_COMMANDS[key])
            except HomeAssistantError as ex:
                if str(ex) == "no_reply" and not retried:
                    retried = True
                    continue
                raise
            try:
                value = rs.parse_reply(key, reply or "", now=time.time())
                break
            except rs.ReplyError as ex:
                if rs.is_error_reply(reply or ""):
                    connection.send_result(msg["id"], {"error": str(ex)[:160], "allowance": _allowance(coordinator)})
                    return
                link.unsettle()
                _cli_log(hass, prefix, "err", rs.READ_COMMANDS[key], f'"{reply}" doesn\'t fit {key.replace("_", " ")}' + (" again · read stopped" if retried else " · asking again"), msg, connection)
                if retried:
                    connection.send_result(msg["id"], {"error": str(ex)[:160], "mismatch": True, "allowance": _allowance(coordinator)})
                    return
                retried = True
        entry.setdefault("values", {})[key] = {"v": value, "at": int(time.time())}
        await store.async_save(data)
        connection.send_result(msg["id"], {"value": value, "at": int(time.time()), "access": access, "retried": retried,
                                           "allowance": _allowance(coordinator)})
    except _MeshPaused as ex:
        connection.send_result(msg["id"], {"paused": ex.seconds, "allowance": _allowance(coordinator)})
    except HomeAssistantError as ex:
        if str(ex) == "no_reply":
            entry.pop("login_at", None)  # log in again next time
            connection.send_result(msg["id"], {"no_reply": True, "allowance": _allowance(coordinator)})
            return
        connection.send_error(msg["id"], "failed", str(ex))
    except Exception as ex:  # noqa: BLE001
        _ws_send_error_safe(connection, msg["id"], ex, handler="ws_repeater_get")


@websocket_api.websocket_command({
    vol.Required("type"): "meshcore_chat/repeater_set",
    vol.Optional("entry_id"): str,
    vol.Optional("source"): vol.All(str, vol.Length(max=60)),
    vol.Required("target_prefix"): _PREFIX12,
    vol.Required("key"): vol.In(["radio", "tx", "repeat", "advert_interval", "flood_advert_interval",
                                 "flood_max", "lat", "lon", "gps", "gps_advert", "region",
                                 "name", "password", "guest_password", "prv_key"]),
    vol.Required("value"): vol.Any(dict, str, int, float, bool),
})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_repeater_set(hass, connection, msg):
    """Change one setting. Result: {ok, reply} | {paused} | {no_reply} | {access}."""
    value = msg["value"]
    if msg["key"] == "prv_key" and isinstance(value, str) and re.fullmatch(r"[0-9a-fA-F]{64}", value.strip()):
        # A 32-byte Ed25519 seed, as other tools export it: expand it to the
        # firmware's 64-byte form, the same way Import does for the companion.
        value = _seed_to_meshcore_priv(bytes.fromhex(value.strip())).hex()
    try:
        commands = rs.write_commands(msg["key"], value)
    except ValueError as ex:
        connection.send_error(msg["id"], "invalid", str(ex))
        return
    ctx = await _repeater_context(hass, connection, msg, msg.get("entry_id"))
    if ctx is None:
        return
    coordinator, prefix, rep, contact, store, data, entry = ctx
    try:
        access = await _repeater_login(hass, connection, msg, coordinator, rep, contact, entry)
        if access != "admin":
            connection.send_result(msg["id"], {"access": access})
            return
        reply = ""
        for cmd in commands:
            try:
                reply = await _repeater_cli(hass, connection, msg, coordinator, contact, prefix, cmd) or ""
            except HomeAssistantError as ex:
                if str(ex) != "no_reply":
                    raise
                # No reply doesn't mean it didn't happen: the change may have
                # been made and only the answer lost. Never send it again
                # blindly; read the setting back to find out.
                connection.send_result(msg["id"], {"no_reply": True, **await _verify_by_reading(hass, connection, msg, coordinator, contact, prefix, msg["key"], value)})
                return
            # Region commands answer "OK", " home is now X" or "Err - ...".
            # Region and password commands don't answer a plain "OK".
            lenient = msg["key"] in ("region", "password")
            ok = (not rs.is_error_reply(reply)) if lenient else rs.reply_ok(reply)
            if not ok:
                connection.send_result(msg["id"], {"ok": False, "reply": reply[:160]})
                return
        if msg["key"] in ("password", "guest_password", "prv_key"):
            reply = "OK"  # never echo secrets back (the password reply repeats it)
        if msg["key"] in ("prv_key", "password"):
            entry.pop("login_at", None)
        connection.send_result(msg["id"], {"ok": True, "reply": reply[:160], "allowance": _allowance(coordinator)})
    except _MeshPaused as ex:
        connection.send_result(msg["id"], {"paused": ex.seconds})
    except HomeAssistantError as ex:
        if str(ex) == "no_reply":
            connection.send_result(msg["id"], {"no_reply": True})
            return
        connection.send_error(msg["id"], "failed", str(ex))
    except Exception as ex:  # noqa: BLE001
        _ws_send_error_safe(connection, msg["id"], ex, handler="ws_repeater_set")


async def _verify_by_reading(hass, connection, msg, coordinator, contact, prefix, key, wanted) -> dict:
    """After a change got no reply: {verified: "applied" | "not_applied" | "unknown", now?}."""
    if key not in rs.CHECKABLE:
        return {"verified": "unknown"}
    try:
        reply = await _repeater_cli(hass, connection, msg, coordinator, contact, prefix, rs.READ_COMMANDS[key])
        now_value = rs.parse_reply(key, reply or "", now=time.time())
    except (HomeAssistantError, rs.ReplyError):
        _link(hass, prefix).unsettle()
        _cli_log(hass, prefix, "err", f"(check after no reply) {key.replace('_', ' ')}", "couldn't read it back: can't tell if it changed", msg, connection)
        return {"verified": "unknown"}
    ok = rs.matches(key, wanted, now_value)
    verdict = "unknown" if ok is None else "applied" if ok else "not_applied"
    _cli_log(hass, prefix, "ok" if ok else "warn", f"(check after no reply) {key.replace('_', ' ')}",
             {"applied": "read back: applied ✓", "not_applied": "read back: NOT applied", "unknown": "read back: can't tell"}[verdict], msg, connection)
    return {"verified": verdict, "now": now_value}


@websocket_api.websocket_command({
    vol.Required("type"): "meshcore_chat/repeater_action",
    vol.Optional("entry_id"): str,
    vol.Optional("source"): vol.All(str, vol.Length(max=60)),
    vol.Required("target_prefix"): _PREFIX12,
    vol.Required("action"): vol.In(list(rs.ACTIONS)),
})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_repeater_action(hass, connection, msg):
    """Flood advert, clock sync, find neighbours or reboot."""
    ctx = await _repeater_context(hass, connection, msg, msg.get("entry_id"))
    if ctx is None:
        return
    coordinator, prefix, rep, contact, store, data, entry = ctx
    command, expect = rs.ACTIONS[msg["action"]]
    try:
        access = await _repeater_login(hass, connection, msg, coordinator, rep, contact, entry)
        if access != "admin":
            connection.send_result(msg["id"], {"access": access})
            return
        reply = await _repeater_cli(hass, connection, msg, coordinator, contact, prefix, command, expect_reply=expect)
        if msg["action"] == "reboot":
            entry.pop("login_at", None)
        connection.send_result(msg["id"], {"ok": (not expect) or not rs.is_error_reply(reply or ""),
                                           "reply": (reply or "")[:160], "allowance": _allowance(coordinator)})
    except _MeshPaused as ex:
        connection.send_result(msg["id"], {"paused": ex.seconds})
    except HomeAssistantError as ex:
        if str(ex) == "no_reply":
            connection.send_result(msg["id"], {"no_reply": True})
            return
        connection.send_error(msg["id"], "failed", str(ex))
    except Exception as ex:  # noqa: BLE001
        _ws_send_error_safe(connection, msg["id"], ex, handler="ws_repeater_action")


@websocket_api.websocket_command({
    vol.Required("type"): "meshcore_chat/repeater_users",
    vol.Optional("entry_id"): str,
    vol.Required("target_prefix"): _PREFIX12,
})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_repeater_users(hass, connection, msg):
    """Logged-in users (admin request, not a message)."""
    ctx = await _repeater_context(hass, connection, msg, msg.get("entry_id"))
    if ctx is None:
        return
    coordinator, prefix, rep, contact, store, data, entry = ctx
    try:
        access = await _repeater_login(hass, connection, msg, coordinator, rep, contact, entry)
        if access != "admin":
            await store.async_save(data)
            connection.send_result(msg["id"], {"access": access})
            return
        result = await _parent_command(hass, connection, msg, coordinator, "req_acl_sync", contact)
        payload = getattr(result, "payload", result)
        rows = payload if isinstance(payload, list) else None
        if rows is None and isinstance(payload, dict):
            rows = _find_payload_value(payload, "acl_data")
            if not isinstance(rows, list):
                rows = next((v for v in payload.values() if isinstance(v, list)), None)
        users = []
        for row in rows or []:
            if isinstance(row, dict) and row.get("key"):
                perm = int(row.get("perm", 0)) & 3
                users.append({"key": str(row["key"])[:12], "role": {3: "admin", 2: "read_write", 1: "read_only"}.get(perm, "guest")})
        entry["users"] = users
        entry["users_at"] = int(time.time())
        await store.async_save(data)
        connection.send_result(msg["id"], {"users": users, "at": entry["users_at"]})
    except HomeAssistantError as ex:
        wait = _paused_seconds(ex)
        if wait is not None:
            connection.send_result(msg["id"], {"paused": wait})
            return
        connection.send_error(msg["id"], "failed", str(ex))
    except _MeshPaused as ex:
        connection.send_result(msg["id"], {"paused": ex.seconds})
    except Exception as ex:  # noqa: BLE001
        _ws_send_error_safe(connection, msg["id"], ex, handler="ws_repeater_users")


# ── Spam filter (shared by everyone using this Home Assistant) ──────────────

async def _spam_store(hass) -> tuple[Store, dict]:
    bucket = hass.data.setdefault(DOMAIN, {})
    cached = bucket.get("_spam_filter")
    if cached is None:
        store = Store(hass, 1, "meshcore_chat.spam_filter")
        data = sf.load(await store.async_load())
        cached = bucket["_spam_filter"] = (store, data)
    return cached


@websocket_api.websocket_command({vol.Required("type"): "meshcore_chat/spam_filter_get"})
@websocket_api.async_response
async def ws_spam_filter_get(hass, connection, msg):
    """The shared spam filter mode and rules. Any user can read them."""
    _store, data = await _spam_store(hass)
    connection.send_result(msg["id"], data)


@websocket_api.websocket_command({
    vol.Required("type"): "meshcore_chat/spam_filter_set",
    vol.Required("settings"): dict,
    vol.Optional("rev"): int,
})
@websocket_api.async_response
async def ws_spam_filter_set(hass, connection, msg):
    """Save the whole rule set. Any user can, as agreed: HA admin is needed
    for too much else already. `rev` stops one person's save wiping out
    another's made in the meantime."""
    store, data = await _spam_store(hass)
    if "rev" in msg and msg["rev"] != data.get("rev", 0):
        connection.send_result(msg["id"], {"conflict": True, "current": data})
        return
    try:
        clean = sf.validate(msg["settings"], data)
    except sf.SpamFilterError as err:
        connection.send_error(msg["id"], "invalid", str(err))
        return
    data.clear()
    data.update(clean)
    await store.async_save(data)
    connection.send_result(msg["id"], data)


@websocket_api.websocket_command({
    vol.Required("type"): "meshcore_chat/spam_filter_recent",
    vol.Optional("limit", default=500): vol.All(int, vol.Range(min=1, max=2000)),
})
@websocket_api.async_response
async def ws_spam_filter_recent(hass, connection, msg):
    """The newest received messages across every chat, so a rule can be
    previewed before it's saved. Only what a matcher needs is returned."""
    store = _get_store(hass, None)
    if store is None:
        connection.send_result(msg["id"], {"messages": []})
        return
    limit = msg["limit"]
    out: list[dict] = []
    for eid in list(store.get_message_index().keys()):
        # Only the newest are needed; with SQLite a chat can be very large.
        messages = await store.get_messages(eid, limit=max(limit * 3, 200))
        taken = 0
        for m in reversed(messages):
            if m.get("outgoing"):
                continue
            out.append({
                "id": m.get("id"), "entity_id": eid, "sender": m.get("sender", ""),
                "text": m.get("text", ""), "timestamp": m.get("timestamp", ""),
                "room_author": m.get("room_author"),
            })
            taken += 1
            if taken >= limit:
                break
    out.sort(key=lambda m: m["timestamp"] or "", reverse=True)
    connection.send_result(msg["id"], {"messages": out[:limit]})


# ── Favourite chats (per Home Assistant user) ───────────────────────────────

_FAV_KEY = re.compile(r"^(ch|c):[A-Za-z0-9_-]{1,64}$")
MAX_FAVOURITES = 200


async def _fav_store(hass) -> tuple[Store, dict]:
    bucket = hass.data.setdefault(DOMAIN, {})
    cached = bucket.get("_favourites")
    if cached is None:
        store = Store(hass, 1, "meshcore_chat.favourites")
        data = await store.async_load()
        cached = bucket["_favourites"] = (store, data if isinstance(data, dict) else {})
    return cached


@websocket_api.websocket_command({vol.Required("type"): "meshcore_chat/favourites_get"})
@websocket_api.async_response
async def ws_favourites_get(hass, connection, msg):
    """This user's favourite chats, in their order."""
    _store, data = await _fav_store(hass)
    connection.send_result(msg["id"], {"favourites": list(data.get(connection.user.id, []))})


@websocket_api.websocket_command({
    vol.Required("type"): "meshcore_chat/favourites_set",
    vol.Required("favourites"): [str],
})
@websocket_api.async_response
async def ws_favourites_set(hass, connection, msg):
    """Replace this user's favourites ("ch:<channel idx>" or "c:<key prefix>")."""
    favs: list[str] = []
    for key in msg["favourites"]:
        if _FAV_KEY.match(key) and key not in favs:
            favs.append(key)
    if len(favs) > MAX_FAVOURITES:
        connection.send_error(msg["id"], "invalid", f"At most {MAX_FAVOURITES} favourites.")
        return
    store, data = await _fav_store(hass)
    data[connection.user.id] = favs
    await store.async_save(data)
    connection.send_result(msg["id"], {"favourites": favs})



@websocket_api.websocket_command({
    vol.Required("type"): "meshcore_chat/repeater_link",
    vol.Required("target_prefix"): _PREFIX12,
})
@websocket_api.async_response
async def ws_repeater_link(hass, connection, msg):
    """Is this repeater free, waiting for a reply, or settling after a missed one?"""
    links = hass.data.get(DOMAIN, {}).get("_repeater_links", {})
    link = links.get(msg["target_prefix"].lower())
    connection.send_result(msg["id"], link.snapshot() if link else {"state": "ready", "command": None, "since": None, "settle_s": 0, "queued": 0})



@websocket_api.websocket_command({
    vol.Required("type"): "meshcore_chat/repeater_log",
    vol.Required("target_prefix"): _PREFIX12,
})
@websocket_api.require_admin
@websocket_api.async_response
async def ws_repeater_log(hass, connection, msg):
    """This repeater's command log, oldest first (admins only, like the commands)."""
    _store, data = await _log_store(hass)
    connection.send_result(msg["id"], {"lines": list(data.get(msg["target_prefix"].lower(), [])), "max": REPEATER_LOG_MAX})


# ─── meshcore_chat/direct_hops ──────────────────────────────────────


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/direct_hops",
        vol.Optional("since", default=0): vol.All(vol.Coerce(float), vol.Range(min=0)),
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_direct_hops(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Nodes heard passing messages straight to each other, from stored routes."""
    from .mesh_hops import direct_hops

    store = _get_store(hass, None)
    contacts = await _get_contacts_via_service(hass, msg.get("entry_id"))
    if store is None or contacts is None:
        connection.send_error(msg["id"], "not_found", "No MeshCore Chat data found")
        return
    messages: list[dict] = []
    for entity_id in list(store.get_message_index().keys()):
        messages.extend(await store.load_all(entity_id))
    # A few thousand messages at most: quick, and it reads the live cached
    # copies, so it stays on the event loop rather than in a thread.
    connection.send_result(msg["id"], direct_hops(messages, contacts, since=msg["since"]))


# ─── meshcore_chat/storage_* (how long messages are kept) ───────────


def _retention(hass: HomeAssistant):
    for entry in hass.config_entries.async_entries(DOMAIN):
        runtime = getattr(entry, "runtime_data", None)
        if getattr(runtime, "retention", None) is not None:
            return runtime.retention
    return None


@websocket_api.websocket_command({vol.Required("type"): "meshcore_chat/storage_get"})
@websocket_api.async_response
async def ws_storage_get(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Keep settings and what each chat holds. Any user can read; admins change."""
    retention = _retention(hass)
    if retention is None:
        connection.send_error(msg["id"], "not_found", "No MeshCore Chat data found")
        return
    out = await retention.overview()
    out["admin"] = bool(connection.user and connection.user.is_admin)
    connection.send_result(msg["id"], out)


@websocket_api.websocket_command(
    {vol.Required("type"): "meshcore_chat/storage_set", vol.Required("settings"): dict}
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_storage_set(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Save keep settings (admins). Refused if someone else saved since they were read."""
    from . import storage_settings as ss

    retention = _retention(hass)
    if retention is None:
        connection.send_error(msg["id"], "not_found", "No MeshCore Chat data found")
        return
    try:
        new = ss.validate(msg["settings"])
    except vol.Invalid as ex:
        connection.send_error(msg["id"], "invalid_format", str(ex))
        return
    try:
        saved = await retention.async_save(new)
    except ValueError:
        connection.send_error(msg["id"], "conflict", "These settings were changed elsewhere. Reload and try again.")
        return
    connection.send_result(msg["id"], {"settings": saved})


@websocket_api.websocket_command(
    {vol.Required("type"): "meshcore_chat/storage_clear_chat", vol.Required("entity_id"): str}
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_storage_clear_chat(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Delete every stored message in one chat (admins). The chat itself stays."""
    store = _get_store(hass, None)
    if store is None:
        connection.send_error(msg["id"], "not_found", "No MeshCore Chat data found")
        return
    existed = await store.delete_conversation(msg["entity_id"])
    connection.send_result(msg["id"], {"cleared": existed})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/route_events",
        vol.Optional("since", default=0): vol.All(vol.Coerce(float), vol.Range(min=0)),
        vol.Optional("until"): vol.Any(None, vol.All(vol.Coerce(float), vol.Range(min=0))),
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
async def ws_route_events(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Every stored heard route with its time, for the Nodes map replay and heatmap."""
    from .mesh_hops import route_events

    store = _get_store(hass, None)
    contacts = await _get_contacts_via_service(hass, msg.get("entry_id"))
    if store is None or contacts is None:
        connection.send_error(msg["id"], "not_found", "No MeshCore Chat data found")
        return
    by_chat = {eid: await store.load_since(eid, msg["since"]) for eid in list(store.get_message_index().keys())}
    self_pos = None
    coordinator = _get_coordinator(hass, msg.get("entry_id"))
    info = (getattr(getattr(coordinator, "api", None), "self_info", None) or {}) if coordinator else {}
    lat, lon = info.get("adv_lat"), info.get("adv_lon")
    if isinstance(lat, (int, float)) and isinstance(lon, (int, float)) and (lat or lon):
        self_pos = (float(lat), float(lon))
    connection.send_result(msg["id"], route_events(by_chat, contacts, since=msg["since"], until=msg.get("until"), self_pos=self_pos))


def _firmware_sources(hass: HomeAssistant):
    from .firmware_sources import FirmwareSources

    fs = hass.data.setdefault(DOMAIN, {}).get("_firmware_sources")
    if fs is None:
        fs = FirmwareSources(hass)
        hass.data[DOMAIN]["_firmware_sources"] = fs
    return fs


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/firmware_source",
        vol.Required("prefix"): vol.All(str, vol.Length(min=6, max=64)),
        vol.Required("role"): vol.In(["companion", "repeater", "room"]),
        vol.Optional("installed"): vol.Any(None, str),
        vol.Optional("refresh", default=False): bool,
    }
)
@websocket_api.async_response
async def ws_firmware_source(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """The custom firmware repo for a radio, if set, and that repo's latest release."""
    out = await _firmware_sources(hass).status(msg["prefix"], msg["role"], msg.get("installed"), force=msg["refresh"])
    out["admin"] = bool(connection.user and connection.user.is_admin)
    connection.send_result(msg["id"], out)


@websocket_api.websocket_command(
    {
        vol.Required("type"): "meshcore_chat/firmware_source_set",
        vol.Required("prefix"): vol.All(str, vol.Length(min=6, max=64)),
        vol.Optional("repo"): vol.Any(None, str),
        vol.Optional("include_pre", default=False): bool,
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_firmware_source_set(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Point a radio at the GitHub repo its firmware comes from, or back to official (repo empty)."""
    from .firmware_sources import parse_repo

    raw = (msg.get("repo") or "").strip()
    repo = parse_repo(raw) if raw else None
    if raw and not repo:
        connection.send_error(msg["id"], "invalid_format", "Enter a GitHub repo as owner/name, or its link")
        return
    await _firmware_sources(hass).set(msg["prefix"], repo, msg["include_pre"])
    connection.send_result(msg["id"], {"repo": repo})
