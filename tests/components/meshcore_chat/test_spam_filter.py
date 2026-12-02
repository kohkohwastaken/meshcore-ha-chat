"""Spam filter: rule checking and the shared store."""

import pytest

from custom_components.meshcore_chat import spam_filter as sf
from custom_components.meshcore_chat import ws_api

from .test_ws_api import _call_ws, _Connection


def _rule(**kw):
    r = {"name": "Crypto", "on": True, "groups": [[{"type": "phrase", "value": "free btc"}]], "scope": {"all": True}}
    r.update(kw)
    return r


def test_validate_cleans_and_numbers_rules():
    out = sf.validate({"mode": "line", "rules": [_rule(), _rule(name="")]})
    assert out["mode"] == "line"
    assert [r["id"] for r in out["rules"]] == [1, 2]
    assert out["rules"][1]["name"] == "Rule"
    assert out["next_id"] == 3
    c = out["rules"][0]["groups"][0][0]
    assert c == {"type": "phrase", "value": "free btc", "match": "contains", "not": False}


def test_validate_keeps_ids_and_or_and_not():
    out = sf.validate({"mode": "hidden", "rules": [_rule(id=7, groups=[
        [{"type": "phrase", "value": "meshcore.co.uk"}],
        [{"type": "key", "value": "C4D5E6F7"}, {"type": "phrase", "value": "link in bio", "not": True}],
    ])]}, {"next_id": 3})
    r = out["rules"][0]
    assert r["id"] == 7 and out["next_id"] == 8
    assert r["groups"][1][0]["value"] == "c4d5e6f7"
    assert r["groups"][1][1]["not"] is True


@pytest.mark.parametrize("bad", [
    {"mode": "loud", "rules": []},
    {"mode": "off", "rules": [_rule(groups=[])]},
    {"mode": "off", "rules": [_rule(groups=[[]])]},
    {"mode": "off", "rules": [_rule(groups=[[{"type": "phrase", "value": "  "}]])]},
    {"mode": "off", "rules": [_rule(groups=[[{"type": "colour", "value": "x"}]])]},
    {"mode": "off", "rules": [_rule(groups=[[{"type": "key", "value": "zz"}]])]},
    {"mode": "off", "rules": [_rule(groups=[[{"type": "phrase", "value": "x" * 201}]])]},
    {"mode": "off", "rules": [_rule(groups=[[{"type": "regex", "value": "(a+)+$"}]])]},
])
def test_validate_rejects(bad):
    with pytest.raises(sf.SpamFilterError):
        sf.validate(bad)


def test_scope_keeps_kinds_and_named_chats():
    out = sf.validate({"mode": "line", "rules": [_rule(scope={"kinds": ["channel", "bogus"], "chats": [
        {"id": "abc123", "kind": "dm", "name": "Sam"}, {"id": "x", "kind": "planet"}]})]})
    assert out["rules"][0]["scope"] == {"all": False, "kinds": ["channel"], "chats": [{"id": "abc123", "kind": "dm", "name": "Sam"}]}


async def test_ws_get_set_and_conflict(hass):
    conn = _Connection()
    await _call_ws(ws_api.ws_spam_filter_get, hass, conn, {"id": 1})
    assert conn.results[0][1]["mode"] == "off" and conn.results[0][1]["rev"] == 0
    conn = _Connection()
    await _call_ws(ws_api.ws_spam_filter_set, hass, conn, {"id": 2, "rev": 0, "settings": {"mode": "line", "rules": [_rule()]}})
    saved = conn.results[0][1]
    assert saved["rev"] == 1 and saved["rules"][0]["id"] == 1
    # someone else saved in the meantime → conflict, nothing overwritten
    conn = _Connection()
    await _call_ws(ws_api.ws_spam_filter_set, hass, conn, {"id": 3, "rev": 0, "settings": {"mode": "off", "rules": []}})
    assert conn.results[0][1]["conflict"] is True
    assert conn.results[0][1]["current"]["mode"] == "line"


async def test_ws_set_invalid_is_an_error(hass):
    conn = _Connection()
    await _call_ws(ws_api.ws_spam_filter_set, hass, conn, {"id": 1, "settings": {"mode": "nope", "rules": []}})
    assert conn.errors and conn.errors[0][1] == "invalid"


def test_allowed_ids_kept_and_capped():
    out = sf.validate({"mode": "line", "rules": [], "allowed": ["a", "", 5, "b"] + [f"x{i}" for i in range(2100)]})
    assert out["allowed"][:0] == [] and len(out["allowed"]) == sf.MAX_ALLOWED
    assert sf.validate({"mode": "off", "rules": [], "allowed": ["a", "", 5, "b"]})["allowed"] == ["a", "b"]


async def test_ws_recent_skips_outgoing_and_sorts(hass):
    from unittest.mock import MagicMock, AsyncMock, patch
    store = MagicMock()
    store.get_message_index.return_value = {"binary_sensor.a_ch_0_messages": {}, "binary_sensor.a_abc123_messages": {}}
    data = {
        "binary_sensor.a_ch_0_messages": [
            {"id": "1", "sender": "Jo", "text": "hi", "timestamp": "2026-01-01T10:00:00"},
            {"id": "2", "sender": "me", "text": "yo", "timestamp": "2026-01-01T10:05:00", "outgoing": True},
        ],
        "binary_sensor.a_abc123_messages": [
            {"id": "3", "sender": "Sam", "text": "free btc", "timestamp": "2026-01-01T11:00:00"},
        ],
    }
    store._load_for_search = AsyncMock(side_effect=lambda eid: data[eid])
    with patch.object(ws_api, "_get_store", return_value=store):
        conn = _Connection()
        await _call_ws(ws_api.ws_spam_filter_recent, hass, conn, {"id": 1, "limit": 500})
    msgs = conn.results[0][1]["messages"]
    assert [m["id"] for m in msgs] == ["3", "1"]
    assert msgs[0]["entity_id"] == "binary_sensor.a_abc123_messages"


def test_many_or_groups_allowed_and_clear_error_past_limit():
    g = [[{"type": "phrase", "value": f"msg {i}"}] for i in range(sf.MAX_GROUPS)]
    assert len(sf.validate({"mode": "line", "rules": [_rule(groups=g)]})["rules"][0]["groups"]) == sf.MAX_GROUPS
    with pytest.raises(sf.SpamFilterError, match="more than 200 OR groups"):
        sf.validate({"mode": "line", "rules": [_rule(groups=g + [[{"type": "phrase", "value": "one more"}]])]})
