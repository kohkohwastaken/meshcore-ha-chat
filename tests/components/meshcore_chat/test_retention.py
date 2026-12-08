"""Keep settings: validation, carrying over old options, and the clean-up."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import pytest
import voluptuous as vol
from homeassistant.core import HomeAssistant
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.meshcore_chat import storage_settings as ss
from custom_components.meshcore_chat.retention import Retention, _chat_name
from custom_components.meshcore_chat.sqlite_store import SqliteMessageStore

DOMAIN = "meshcore_chat"
NOW = datetime(2027, 3, 1, 12, 0, tzinfo=timezone.utc)
PUB = "binary_sensor.meshcore_aa_ch_0_messages"
KENT = "binary_sensor.meshcore_aa_ch_3_messages"
DM = "binary_sensor.meshcore_aa_bb1122_messages"
ROOM = "binary_sensor.meshcore_aa_cc3344_messages"


def m(i, days_ago=0.0, text=None, out=False, sender="Alice", size=0, now=None, **kw):
    t = ((now or NOW) - timedelta(days=days_ago)).isoformat()
    return {"id": f"m{i}", "text": text if text is not None else "x" * size or f"hi {i}", "sender": sender,
            "timestamp": t, "outgoing": out, **kw}


@pytest.fixture
def entry(hass: HomeAssistant) -> MockConfigEntry:
    e = MockConfigEntry(domain=DOMAIN, title="MeshCore Chat", entry_id="01RET", data={}, options={})
    e.add_to_hass(hass)
    return e


@pytest.fixture
async def db(hass, entry, tmp_path):
    s = SqliteMessageStore(hass, entry, tmp_path / "r.db")
    await s.async_load_index()
    yield s
    await s.async_unload()


async def ids(db, eid):
    return [x["id"] for x in await db.load_all(eid)]


# ── settings ──────────────────────────────────────────────────────────


def test_fresh_defaults_and_old_options_carried_over():
    fresh = ss.default_settings()
    assert fresh["defaults"]["channel"] == {"count": 10000, "days": 365}
    assert fresh["defaults"]["room"] == {"count": 10000, "days": 365}
    assert fresh["defaults"]["dm"] == {"count": 0, "days": 0}
    assert fresh["cap_mb"] == 1024 and fresh["spam"] == {"mode": "days", "days": 7}
    old = ss.default_settings(5000, 30)
    assert all(old["defaults"][k] == {"count": 5000, "days": 30} for k in ss.KINDS)
    assert old["cap_mb"] == 0 and old["spam"]["mode"] == "keep"  # upgrades behave as before


@pytest.mark.parametrize("bad", [
    {"defaults": {"channel": {"count": 10, "days": 0}}},
    {"defaults": {"dm": {"count": 200000, "days": 0}}},
    {"defaults": {"room": {"count": 0, "days": -1}}},
    {"cap_mb": 5},
    {"spam": {"mode": "never"}},
    {"spam": {"mode": "days", "days": 0}},
    {"chats": {"not-an-entity": {"forever": True}}},
    {"defaults": {"channel": {"count": "lots"}}},
    "nope",
])
def test_validate_refuses(bad):
    with pytest.raises(vol.Invalid):
        ss.validate(bad)


def test_validate_keeps_good_values():
    v = ss.validate({"defaults": {"channel": {"count": 2000, "days": 30}}, "cap_mb": 250,
                     "spam": {"mode": "days", "days": 3}, "chats": {KENT: {"forever": True}, PUB: {"count": 500, "days": 0}}, "rev": 4})
    assert v["defaults"]["channel"] == {"count": 2000, "days": 30}
    assert v["defaults"]["dm"] == ss.DEFAULTS["dm"]
    assert v["chats"][KENT] == {"forever": True} and v["rev"] == 4


def test_kinds_and_rules():
    assert ss.chat_kind(PUB) == "channel"
    assert ss.chat_kind(DM) == "dm"
    assert ss.chat_kind(ROOM, {"cc3344dd5566"}) == "room"
    s = ss.validate({"chats": {KENT: {"forever": True}}})
    assert ss.rule_for(s, KENT, "channel") == {"forever": True}
    assert ss.rule_for(s, PUB, "channel") == ss.DEFAULTS["channel"]
    assert _chat_name("MeshCore wiki (58e107) #kent Messages", KENT) == "#kent"
    assert _chat_name(None, KENT) == "meshcore_aa_ch_3_messages"


# ── clean-up ──────────────────────────────────────────────────────────


async def test_age_and_count_per_chat_and_forever(db):
    for i in range(1, 6):
        await db.store_message(PUB, m(i, days_ago=10 - i))  # 9..5 days old
        await db.store_message(KENT, m(i, days_ago=400))
    rules = {PUB: {"count": 2, "days": 7}, KENT: {"forever": True}}
    out = await db.apply_limits(rules, now=NOW)
    assert await ids(db, PUB) == ["m4", "m5"]  # m1,m2 too old; then the newest 2 of m3..m5
    assert await ids(db, KENT) == ["m1", "m2", "m3", "m4", "m5"]
    assert out["age"] == 2 and out["count"] == 1
    assert db.get_message_index()[PUB]["message_count"] == 2


async def test_per_chat_cap_applies_on_arrival(db):
    db.rule_for = lambda eid, msg: {"count": 3, "days": 0} if eid == PUB else {"forever": True}
    for i in range(1, 6):
        await db.store_message(PUB, m(i, days_ago=5 - i))
        await db.store_message(DM, m(i, days_ago=5 - i))
    assert await ids(db, PUB) == ["m3", "m4", "m5"]
    assert len(await ids(db, DM)) == 5


async def test_size_limit_trims_biggest_chat_first_and_skips_forever(db):
    for i in range(1, 11):
        await db.store_message(PUB, m(i, days_ago=20 - i, size=1000))
    for i in range(1, 4):
        await db.store_message(DM, m(i, days_ago=30, size=1000))
    for i in range(1, 6):
        await db.store_message(KENT, m(i, days_ago=40, size=1000))
    usage = await db.usage()
    total = sum(u["bytes"] for u in usage.values())
    per = usage[PUB]["bytes"] // 10
    rules = {PUB: {"count": 0, "days": 0}, DM: {"count": 0, "days": 0}, KENT: {"forever": True}}
    out = await db.apply_limits(rules, cap_bytes=total - 4 * per, now=NOW)
    assert out["size"] == 4
    assert await ids(db, PUB) == ["m5", "m6", "m7", "m8", "m9", "m10"]  # biggest chat, oldest first
    assert len(await ids(db, DM)) == 3 and len(await ids(db, KENT)) == 5
    # A limit smaller than the forever chat alone: only non-forever chats are emptied.
    await db.apply_limits(rules, cap_bytes=1, now=NOW)
    assert await ids(db, PUB) == [] and await ids(db, DM) == []
    assert len(await ids(db, KENT)) == 5


async def test_spam_deleted_only_after_its_days(db):
    await db.store_message(PUB, m(1, days_ago=10, text="buy now"))
    await db.store_message(PUB, m(2, days_ago=1, text="buy now"))
    await db.store_message(PUB, m(3, days_ago=10, text="hello"))
    await db.store_message(PUB, m(4, days_ago=10, text="buy now", out=True))
    before = (NOW - timedelta(days=7)).isoformat()
    out = await db.apply_limits({PUB: {"count": 0, "days": 0}}, spam_before=before,
                                is_spam=lambda eid, msg: "buy" in msg["text"], now=NOW)
    assert out["spam"] == 1
    assert await ids(db, PUB) == ["m3", "m4", "m2"]  # oldest first


# ── the whole thing, through Retention ────────────────────────────────


async def test_retention_uses_spam_rules_and_room_keys(hass, entry, db):
    spam = {"mode": "line", "allowed": ["m5"], "next_id": 2, "rev": 1, "rules": [
        {"id": 1, "on": True, "name": "r", "scope": {"all": False, "kinds": ["room"]},
         "root": {"kind": "group", "op": "or", "children": [{"kind": "row", "type": "key", "value": "dd", "match": "contains", "not": False}]}},
    ]}
    await db.store_message(ROOM, m(1, days_ago=10, now=datetime.now(timezone.utc), room_author="dd99"))
    await db.store_message(ROOM, m(2, days_ago=10, now=datetime.now(timezone.utc), room_author="ee11"))
    await db.store_message(ROOM, m(5, days_ago=10, now=datetime.now(timezone.utc), room_author="dd77"))  # marked Not spam
    await db.store_message(DM, m(3, days_ago=10, now=datetime.now(timezone.utc), text="dd"))
    contacts = [{"public_key": "cc3344dd5566" + "0" * 52, "type": 3}]
    r = Retention(hass, entry, db)
    with patch("custom_components.meshcore_chat.ws_api._get_contacts_via_service", return_value=contacts), \
         patch("custom_components.meshcore_chat.ws_api._spam_store", return_value=(None, spam)):
        await r.async_load()
        await r.async_save({**r.settings, "spam": {"mode": "days", "days": 7}, "rev": r.settings["rev"]})
        await hass.async_block_till_done(wait_background_tasks=True)
        assert r.kind(ROOM) == "room"
        assert await ids(db, ROOM) == ["m2", "m5"]
        assert await ids(db, DM) == ["m3"]
        with pytest.raises(ValueError):
            await r.async_save({**r.settings, "rev": 0})  # stale
        view = await r.overview()
    r.async_unload()
    names = {c["entity_id"]: c for c in view["chats"]}
    assert names[ROOM]["kind"] == "room" and names[ROOM]["count"] == 2
    assert view["total"]["count"] == 3 and view["total"]["file_bytes"] > 0


async def test_first_load_carries_old_options(hass, tmp_path):
    e = MockConfigEntry(domain=DOMAIN, title="x", entry_id="01OLD", data={},
                        options={"max_messages_per_conversation": 5000, "message_retention_days": 30})
    e.add_to_hass(hass)
    s = SqliteMessageStore(hass, e, tmp_path / "o.db")
    await s.async_load_index()
    r = Retention(hass, e, s)
    with patch("homeassistant.helpers.storage.Store.async_load", return_value=None):
        await r.async_load()
    assert r.settings["defaults"]["dm"] == {"count": 5000, "days": 30}
    r.async_unload()
    await s.async_unload()
