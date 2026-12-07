"""Spam filter: rule checking, conversion, names and the shared store."""

from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from custom_components.meshcore_chat import spam_filter as sf
from custom_components.meshcore_chat import ws_api

from .test_ws_api import _call_ws, _Connection


def row(value, type_="phrase", **kw):
    return {"kind": "row", "type": type_, "value": value, **kw}


def grp(op, *children):
    return {"kind": "group", "op": op, "children": list(children)}


def _rule(**kw):
    r = {"name": "Crypto", "on": True, "root": grp("or", row("free btc")), "scope": {"all": True}}
    r.update(kw)
    return r


def test_validate_cleans_and_numbers_rules():
    out = sf.validate({"mode": "line", "rules": [_rule(), _rule(name="")]})
    assert [r["id"] for r in out["rules"]] == [1, 2]
    assert out["rules"][1]["name"] == "Rule 1"
    assert out["rules"][0]["root"] == grp("or", {"kind": "row", "type": "phrase", "value": "free btc", "match": "contains", "not": False})


def test_nested_groups_and_not():
    root = grp("or", row("wadamesh.com"), grp("and", grp("or", row("trademark"), row("Kirby")), grp("or", row("C4D5", "key"), row("link in bio", **{"not": True}))))
    r = sf.validate({"mode": "line", "rules": [_rule(root=root)]})["rules"][0]
    inner = r["root"]["children"][1]["children"][1]["children"]
    assert inner[0]["value"] == "c4d5" and inner[1]["not"] is True


def test_empty_groups_dropped_and_empty_rule_rejected():
    r = sf.validate({"mode": "line", "rules": [_rule(root=grp("or", row("x"), grp("and")))]})["rules"][0]
    assert r["root"]["children"] == [{"kind": "row", "type": "phrase", "value": "x", "match": "contains", "not": False}]
    with pytest.raises(sf.SpamFilterError, match="no filters"):
        sf.validate({"mode": "line", "rules": [_rule(root=grp("or", grp("and")))]})


def test_depth_limit():
    deep = grp("or", grp("and", grp("or", grp("and", row("x")))))
    sf.validate({"mode": "line", "rules": [_rule(root=deep)]})
    with pytest.raises(sf.SpamFilterError, match="more than 4 levels"):
        sf.validate({"mode": "line", "rules": [_rule(root=grp("or", deep))]})


def test_names_unique_and_rule_n():
    out = sf.validate({"mode": "line", "rules": [_rule(name="Spam"), _rule(name="spam"), _rule(name=""), _rule(name="Rule 1"), _rule(name="")]})
    assert [r["name"] for r in out["rules"]] == ["Spam", "spam (2)", "Rule 1", "Rule 1 (2)", "Rule 2"]


def test_legacy_groups_converted():
    legacy = {"mode": "line", "rules": [{"id": 4, "name": "old", "on": True, "scope": {"all": True},
              "groups": [[{"type": "phrase", "value": "a"}], [{"type": "phrase", "value": "b"}, {"type": "name", "value": "bob"}]]}]}
    loaded = sf.load(legacy)
    assert "groups" not in loaded["rules"][0]
    root = loaded["rules"][0]["root"]
    assert root["op"] == "or" and root["children"][0]["value"] == "a"
    assert root["children"][1]["op"] == "and" and len(root["children"][1]["children"]) == 2
    # and saving an old-shaped rule from an older panel still works
    out = sf.validate({"mode": "line", "rules": [{"name": "x", "groups": [[{"type": "phrase", "value": "a"}]]}]})
    assert out["rules"][0]["root"]["children"][0]["value"] == "a"


@pytest.mark.parametrize("bad", [
    {"mode": "loud", "rules": []},
    {"mode": "off", "rules": [_rule(root=grp("or"))]},
    {"mode": "off", "rules": [_rule(root=grp("xor", row("a")))]},
    {"mode": "off", "rules": [_rule(root=grp("or", row("  ")))]},
    {"mode": "off", "rules": [_rule(root=grp("or", row("x", "colour")))]},
    {"mode": "off", "rules": [_rule(root=grp("or", row("zz", "key")))]},
    {"mode": "off", "rules": [_rule(root=grp("or", row("x" * 201)))]},
    {"mode": "off", "rules": [_rule(root=grp("or", row("(a+)+$", "regex")))]},
])
def test_validate_rejects(bad):
    with pytest.raises(sf.SpamFilterError):
        sf.validate(bad)


def test_node_limit():
    root = grp("or", *[row(f"m{i}") for i in range(sf.MAX_NODES)])
    with pytest.raises(sf.SpamFilterError, match="more than 1000 filters"):
        sf.validate({"mode": "line", "rules": [_rule(root=root)]})


def test_scope_keeps_kinds_and_named_chats():
    out = sf.validate({"mode": "line", "rules": [_rule(scope={"kinds": ["channel", "bogus"], "chats": [
        {"id": "abc123", "kind": "dm", "name": "Sam"}, {"id": "x", "kind": "planet"}]})]})
    assert out["rules"][0]["scope"] == {"all": False, "kinds": ["channel"], "chats": [{"id": "abc123", "kind": "dm", "name": "Sam"}]}


def test_allowed_ids_kept_and_capped():
    out = sf.validate({"mode": "line", "rules": [], "allowed": ["a", "", 5, "b"] + [f"x{i}" for i in range(2100)]})
    assert len(out["allowed"]) == sf.MAX_ALLOWED
    assert sf.validate({"mode": "off", "rules": [], "allowed": ["a", "", 5, "b"]})["allowed"] == ["a", "b"]


async def test_ws_get_set_and_conflict(hass):
    conn = _Connection()
    await _call_ws(ws_api.ws_spam_filter_get, hass, conn, {"id": 1})
    assert conn.results[0][1]["mode"] == "off" and conn.results[0][1]["rev"] == 0
    conn = _Connection()
    await _call_ws(ws_api.ws_spam_filter_set, hass, conn, {"id": 2, "rev": 0, "settings": {"mode": "line", "rules": [_rule()]}})
    saved = conn.results[0][1]
    assert saved["rev"] == 1 and saved["rules"][0]["id"] == 1
    conn = _Connection()
    await _call_ws(ws_api.ws_spam_filter_set, hass, conn, {"id": 3, "rev": 0, "settings": {"mode": "off", "rules": []}})
    assert conn.results[0][1]["conflict"] is True
    assert conn.results[0][1]["current"]["mode"] == "line"


async def test_ws_set_invalid_is_an_error(hass):
    conn = _Connection()
    await _call_ws(ws_api.ws_spam_filter_set, hass, conn, {"id": 1, "settings": {"mode": "nope", "rules": []}})
    assert conn.errors and conn.errors[0][1] == "invalid"


async def test_ws_recent_skips_outgoing_and_sorts(hass):
    store = MagicMock()
    store.get_message_index.return_value = {"binary_sensor.a_ch_0_messages": {}, "binary_sensor.a_abc123_messages": {}}
    data = {
        "binary_sensor.a_ch_0_messages": [
            {"id": "1", "sender": "Jo", "text": "hi", "timestamp": "2026-01-01T10:00:00"},
            {"id": "2", "sender": "me", "text": "yo", "timestamp": "2026-01-01T10:05:00", "outgoing": True},
        ],
        "binary_sensor.a_abc123_messages": [{"id": "3", "sender": "Sam", "text": "free btc", "timestamp": "2026-01-01T11:00:00"}],
    }
    store.get_messages = AsyncMock(side_effect=lambda eid, limit=50: data[eid][-limit:])
    with patch.object(ws_api, "_get_store", return_value=store):
        conn = _Connection()
        await _call_ws(ws_api.ws_spam_filter_recent, hass, conn, {"id": 1, "limit": 500})
    assert [m["id"] for m in conn.results[0][1]["messages"]] == ["3", "1"]


ODD = [
    'he said "hi"', "it's", "back\\slash \\n \\u0041", "C:\\temp\\", "<script>alert(1)</script>", "${x} `tick`",
    "50% off (today) [only] {now} *wow* +1 ?? ^^ $$ | a.b", "🚀🔥 free 👍🏽", "Ünïcödé ß", "مرحبا", "שלום", "日本語テキスト",
    "zero\u200bwidth", "tab\there", "line\nbreak", "\\\\", "\"'`", "-- ; DROP TABLE x", "../../etc/passwd", "%00%0a",
]


def test_odd_characters_survive_saving_exactly():
    """What the user typed is stored and read back byte for byte, through the
    same JSON Home Assistant's Store writes."""
    from homeassistant.helpers.json import json_bytes
    import json

    root = grp("or", *[row(v) for v in ODD], row('a"b\\c', "name"))
    out = sf.validate({"mode": "line", "rules": [_rule(name='Trolls "and" \\co 🚀', root=root)]})
    back = json.loads(json_bytes(out))
    assert back == out
    assert [c["value"] for c in back["rules"][0]["root"]["children"]][:-1] == [v.strip() for v in ODD]
    assert back["rules"][0]["name"] == 'Trolls "and" \\co 🚀'


@pytest.mark.parametrize("bad", ["a\x00b", "bell\x07", "esc\x1b[31m", "half \ud83d emoji", "del\x7f"])
def test_unstorable_characters_refused(bad):
    with pytest.raises(sf.SpamFilterError, match="can't be stored"):
        sf.validate({"mode": "line", "rules": [_rule(root=grp("or", row(bad)))]})
    with pytest.raises(sf.SpamFilterError, match="can't be stored"):
        sf.validate({"mode": "line", "rules": [_rule(name=bad)]})


@pytest.mark.parametrize("value", [{"a": 1}, ["x"], True])
def test_non_text_values_refused(value):
    with pytest.raises(sf.SpamFilterError, match="must be text"):
        sf.validate({"mode": "line", "rules": [_rule(root=grp("or", row(value)))]})


def test_scope_chat_names_cleaned_not_refused():
    out = sf.validate({"mode": "line", "rules": [_rule(scope={"chats": [{"id": "ab\x00", "kind": "dm", "name": "Sam\x07 🚀"}]})]})
    assert out["rules"][0]["scope"]["chats"] == [{"id": "ab", "kind": "dm", "name": "Sam 🚀"}]
