"""Repeater commands: one at a time per repeater, late replies dropped,
reads retried, changes confirmed by reading back (never re-sent)."""

import asyncio
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from custom_components.meshcore_chat import repeater_settings as rs
from custom_components.meshcore_chat import ws_api

from .test_ws_api import _call_ws, _Connection

A = "a3f1aa000000"
B = "b4f1bb000000"


class FakeMesh:
    """Replies arrive after a delay to whoever is listening for that repeater
    at that moment, like the real radio. `script[command]` = (delay, text)."""

    def __init__(self, script):
        self.script = script
        self.listeners: dict[str, list] = {}
        self.sent: list[tuple[str, str, float]] = []

    async def parent(self, _h, _c, _m, _coord, command, contact, *args):
        if command == "send_login_sync":
            return SimpleNamespace(type="OK", payload={"acl_permissions": 3})
        prefix = contact["public_key"]
        cli = args[0]
        loop = asyncio.get_running_loop()
        self.sent.append((prefix, cli, loop.time()))
        delay, text = self.script[cli] if not callable(self.script[cli]) else self.script[cli]()
        if text is not None:
            loop.call_later(delay, lambda: [h(SimpleNamespace(payload={"text": text})) for h in list(self.listeners.get(prefix, []))])
        return SimpleNamespace(type="OK", payload={"type": 0})

    def subscribe(self, _coord, prefix, handler):
        self.listeners.setdefault(prefix, []).append(handler)
        return lambda: self.listeners[prefix].remove(handler)


@pytest.fixture
def fast(monkeypatch):
    monkeypatch.setattr(ws_api, "REPEATER_REPLY_TIMEOUT_S", 0.3)
    monkeypatch.setattr(ws_api, "REPEATER_SETTLE_S", 0.4)


def _patches(mesh):
    coordinator = MagicMock()
    coordinator._tracked_repeaters = [{"pubkey_prefix": A, "password": "pw"}, {"pubkey_prefix": B, "password": "pw"}]
    return (patch.object(ws_api, "_get_coordinator", return_value=coordinator),
            patch.object(ws_api, "_contact_for", side_effect=lambda _c, p: {"public_key": p}),
            patch.object(ws_api, "_parent_command", side_effect=mesh.parent),
            patch.object(ws_api, "_subscribe_replies", side_effect=mesh.subscribe))


async def _get(hass, prefix, key, i=1):
    conn = _Connection()
    await _call_ws(ws_api.ws_repeater_get, hass, conn, {"id": i, "target_prefix": prefix, "key": key})
    return conn.results[0][1] if conn.results else conn.errors


async def test_two_reads_at_once_take_turns_and_get_their_own_replies(hass, fast):
    mesh = FakeMesh({"get lat": (0.1, "> 51.29"), "get tx": (0.05, "> 22")})
    p = _patches(mesh)
    with p[0], p[1], p[2], p[3]:
        lat, tx = await asyncio.gather(_get(hass, A, "lat", 1), _get(hass, A, "tx", 2))
    assert lat["value"] == 51.29 and tx["value"] == 22
    # the second command only went out after the first got its reply
    assert mesh.sent[1][2] - mesh.sent[0][2] >= 0.09


async def test_different_repeaters_dont_wait_for_each_other(hass, fast):
    mesh = FakeMesh({"get tx": (0.2, "> 22")})
    p = _patches(mesh)
    with p[0], p[1], p[2], p[3]:
        await asyncio.gather(_get(hass, A, "tx", 1), _get(hass, B, "tx", 2))
    assert abs(mesh.sent[1][2] - mesh.sent[0][2]) < 0.1


async def test_late_reply_is_dropped_not_taken_by_the_next_command(hass, fast):
    """The knock-on case: lat answers after the timeout; lon must not get it."""
    mesh = FakeMesh({"get lat": (0.5, "> 51.29"), "get lon": (0.05, "> 0.42")})
    p = _patches(mesh)
    with p[0], p[1], p[2], p[3]:
        lat = await _get(hass, A, "lat", 1)   # times out, retries once, times out again
        lon = await _get(hass, A, "lon", 2)
    assert lat.get("no_reply") is True
    assert lon["value"] == 0.42


async def test_read_retries_once_after_no_reply(hass, fast):
    attempts = iter([(9, None), (0.05, "> 22")])
    mesh = FakeMesh({"get tx": lambda: next(attempts)})
    p = _patches(mesh)
    with p[0], p[1], p[2], p[3]:
        tx = await _get(hass, A, "tx")
    assert tx["value"] == 22 and tx["retried"] is True


async def test_wrong_shaped_reply_retried_then_flagged(hass, fast):
    mesh = FakeMesh({"get radio": (0.05, "> 22")})
    p = _patches(mesh)
    with p[0], p[1], p[2], p[3]:
        r = await _get(hass, A, "radio")
    assert r["mismatch"] is True
    assert [c for _p, c, _t in mesh.sent].count("get radio") == 2


@pytest.mark.parametrize(("script", "verified"), [
    ({"set tx 20": (9, None), "get tx": (0.05, "> 20")}, "applied"),
    ({"set tx 20": (9, None), "get tx": (0.05, "> 22")}, "not_applied"),
    ({"set tx 20": (9, None), "get tx": (9, None)}, "unknown"),
])
async def test_change_without_reply_is_checked_never_resent(hass, fast, script, verified):
    mesh = FakeMesh(script)
    p = _patches(mesh)
    with p[0], p[1], p[2], p[3]:
        conn = _Connection()
        await _call_ws(ws_api.ws_repeater_set, hass, conn, {"id": 1, "target_prefix": A, "key": "tx", "value": 20})
    res = conn.results[0][1]
    assert res["no_reply"] is True and res["verified"] == verified
    assert [c for _p, c, _t in mesh.sent].count("set tx 20") == 1


async def test_link_state_reports_waiting_and_settling(hass, fast):
    mesh = FakeMesh({"get tx": (0.2, "> 22")})
    p = _patches(mesh)
    with p[0], p[1], p[2], p[3]:
        task = asyncio.create_task(_get(hass, A, "tx"))
        await asyncio.sleep(0.05)
        conn = _Connection()
        await _call_ws(ws_api.ws_repeater_link, hass, conn, {"id": 9, "target_prefix": A})
        assert conn.results[0][1]["state"] == "waiting" and conn.results[0][1]["command"] == "get tx"
        await task
        ws_api._link(hass, A).unsettle()
        conn = _Connection()
        await _call_ws(ws_api.ws_repeater_link, hass, conn, {"id": 10, "target_prefix": A})
        assert conn.results[0][1]["state"] == "settling"


def test_secrets_never_shown_in_link_state():
    assert "hunter2" not in ws_api._redact("password hunter2")
    assert "abc" not in ws_api._redact("set prv.key abcdef")
    assert ws_api._redact("get tx") == "get tx"


@pytest.mark.parametrize(("key", "reply"), [
    ("tx", "> 51.29"), ("tx", "> 99"), ("advert_interval", "> 22"), ("flood_advert_interval", "> 200"),
    ("flood_max", "> 120"), ("lat", "> 200"), ("lon", "> 0.42 extra"), ("tx", "> on"),
])
def test_number_replies_that_cant_be_this_setting_are_refused(key, reply):
    with pytest.raises(rs.ReplyError):
        rs.parse_reply(key, reply)


def test_number_replies_that_fit_are_read():
    assert rs.parse_reply("tx", "> 22") == 22
    assert rs.parse_reply("advert_interval", "> 0") == 0
    assert rs.parse_reply("lat", "> -51.2957687") == -51.2957687


async def _remote(hass, prefix, command, i=1):
    conn = _Connection()
    await _call_ws(ws_api.ws_execute_remote, hass, conn, {"id": i, "target_prefix": prefix, "command": command})
    return conn


async def test_command_box_takes_its_turn_and_frees_the_repeater(hass, fast):
    mesh = FakeMesh({"ver": (0.1, "v1.15"), "get tx": (0.05, "> 22")})
    p = _patches(mesh)
    coordinator = MagicMock()
    coordinator._tracked_repeaters = [{"pubkey_prefix": A, "password": "pw"}]
    coordinator._tracked_clients = []
    coordinator.api.contact_by_prefix = lambda p_: {"public_key": p_}
    with patch.object(ws_api, "_get_coordinator", return_value=coordinator), p[1], p[2], p[3], \
         patch.object(ws_api, "_modern_parent", return_value=True), \
         patch.object(ws_api, "_format_event_response", return_value="sent"):
        await _remote(hass, A, "ver")
        # the Command box returned at once, but the repeater stays busy until "ver" is answered
        assert ws_api._link(hass, A).snapshot()["state"] == "waiting"
        tx = await _get(hass, A, "tx", 2)
    assert tx["value"] == 22
    cmds = [c for _p, c, _t in mesh.sent]
    assert cmds == ["ver", "get tx"]
    assert mesh.sent[1][2] - mesh.sent[0][2] >= 0.09
    assert ws_api._link(hass, A).snapshot()["state"] == "ready"


async def test_command_box_failure_frees_the_repeater(hass, fast):
    from homeassistant.exceptions import HomeAssistantError

    async def fail(*_a, **_k):
        raise HomeAssistantError("radio unplugged")

    coordinator = MagicMock()
    coordinator._tracked_repeaters = [{"pubkey_prefix": A, "password": None}]
    coordinator._tracked_clients = []
    coordinator.api.contact_by_prefix = lambda p_: {"public_key": p_}
    with patch.object(ws_api, "_get_coordinator", return_value=coordinator), \
         patch.object(ws_api, "_parent_command", side_effect=fail), \
         patch.object(ws_api, "_subscribe_replies", return_value=lambda: None), \
         patch.object(ws_api, "_modern_parent", return_value=True):
        conn = await _remote(hass, A, "ver")
    assert not conn.results
    assert not ws_api._link(hass, A).lock.locked()


async def _log(hass, prefix):
    await hass.async_block_till_done()
    conn = _Connection()
    await _call_ws(ws_api.ws_repeater_log, hass, conn, {"id": 99, "target_prefix": prefix})
    return conn.results[0][1]["lines"]


async def test_log_pairs_commands_with_replies_and_notes_problems(hass, fast):
    mesh = FakeMesh({"get lat": (0.5, "> 51.29"), "get lon": (0.05, "> 0.42")})
    p = _patches(mesh)
    with p[0], p[1], p[2], p[3]:
        conn = _Connection()
        await _call_ws(ws_api.ws_repeater_get, hass, conn, {"id": 1, "target_prefix": A, "key": "lat", "source": "Read Location"})
        await _get(hass, A, "lon", 2)
        lines = await _log(hass, A)
    summary = [(l["cmd"], l["k"], l["res"]) for l in lines]
    assert ("get lat", "warn", "no reply") in summary
    assert any(c == "late reply dropped" and k == "drop" and "51.29" in r for c, k, r in summary)
    assert ("get lon", "ok", "> 0.42") in summary
    assert lines[0]["src"] == "Read Location"


async def test_log_never_contains_secrets(hass, fast):
    mesh = FakeMesh({"password hunter2": (0.05, "password now: hunter2")})
    p = _patches(mesh)
    with p[0], p[1], p[2], p[3]:
        conn = _Connection()
        await _call_ws(ws_api.ws_repeater_set, hass, conn, {"id": 1, "target_prefix": A, "key": "password", "value": "hunter2"})
        lines = await _log(hass, A)
    assert "hunter2" not in str(lines)
    assert lines[-1]["cmd"].startswith("password") and lines[-1]["res"] == "OK"


async def test_log_keeps_the_last_200(hass, fast):
    for i in range(205):
        ws_api._cli_log(hass, A, "ok", f"get tx {i}", "> 22")
    lines = await _log(hass, A)
    assert len(lines) == 200 and lines[0]["cmd"] == "get tx 5"
