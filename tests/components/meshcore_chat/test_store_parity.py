"""The JSON and SQLite message stores behave the same.

Every test here runs against both stores, so the panel can't tell which
one is in use. Plus switching between them: copying in and copying back.
"""
from __future__ import annotations

from datetime import datetime, timedelta

import pytest
from homeassistant.core import HomeAssistant
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.meshcore_chat.const import (
    OPT_MAX_MESSAGES_PER_CONVERSATION,
    OPT_MESSAGE_RETENTION_DAYS,
)
from custom_components.meshcore_chat.message_store import MessageStore
from custom_components.meshcore_chat.sqlite_store import SqliteMessageStore

DOMAIN = "meshcore_chat"
CH = "binary_sensor.meshcore_aa_ch_0_messages"
DM = "binary_sensor.meshcore_aa_bb1122_messages"


def ts(minutes: float) -> str:
    return (datetime(2027, 1, 15, 8, 0) + timedelta(minutes=minutes)).isoformat()


def msg(i: int, *, minutes: float | None = None, out: bool = False, text: str | None = None, sender: str = "Alice") -> dict:
    return {
        "id": f"m{i}", "text": text if text is not None else f"hello {i}", "sender": sender,
        "timestamp": ts(i if minutes is None else minutes), "outgoing": out, "message_type": "channel",
    }


@pytest.fixture
def entry(hass: HomeAssistant) -> MockConfigEntry:
    e = MockConfigEntry(domain=DOMAIN, title="MeshCore Chat", entry_id="01PARITY", data={}, options={})
    e.add_to_hass(hass)
    return e


@pytest.fixture(params=["json", "sqlite"])
async def store(request, hass: HomeAssistant, entry: MockConfigEntry, tmp_path):
    s = MessageStore(hass, entry) if request.param == "json" else SqliteMessageStore(hass, entry, tmp_path / "m.db")
    await s.async_load_index()
    yield s
    await s.async_unload()


def ids(ms: list[dict]) -> list[str]:
    return [m["id"] for m in ms]


async def test_order_dedupe_and_out_of_order_insert(store):
    for i in (1, 2, 4):
        await store.store_message(CH, msg(i))
    await store.store_message(CH, msg(3))  # arrives late but sorts by time
    await store.store_message(CH, msg(2))  # duplicate
    assert ids(await store.load_all(CH)) == ["m1", "m2", "m3", "m4"]
    idx = store.get_message_index()[CH]
    assert idx["message_count"] == 4 and idx["last_preview"] == "hello 4"


async def test_cursor_paging(store):
    for i in range(1, 11):
        await store.store_message(CH, msg(i))
    assert ids(await store.get_messages(CH, limit=3)) == ["m8", "m9", "m10"]
    assert ids(await store.get_messages(CH, limit=3, before="m8")) == ["m5", "m6", "m7"]
    assert ids(await store.get_messages(CH, limit=3, after="m3")) == ["m4", "m5", "m6"]
    assert ids(await store.get_messages(CH, limit=3, before="nope")) == ["m8", "m9", "m10"]
    assert ids(await store.get_messages(CH, limit=2, after="nope")) == ["m1", "m2"]


async def test_window_around_anchor(store):
    for i in range(1, 21):
        await store.store_message(CH, msg(i))
    window, at, more_before, more_after, found = await store.get_messages_around(CH, "m10", 3, 4)
    assert ids(window) == ["m8", "m9", "m10", "m11", "m12", "m13", "m14"]
    assert (at, more_before, more_after, found) == (2, True, True, True)
    window, at, more_before, more_after, found = await store.get_messages_around(CH, "gone", 3, 4)
    assert ids(window) == [f"m{i}" for i in range(14, 21)]
    assert (at, more_before, more_after, found) == (7, True, False, False)


async def test_unread_counts(store):
    for i in range(1, 6):
        await store.store_message(CH, msg(i, out=(i == 4)))
    assert await store.count_unread_after(CH, None) == 4
    assert await store.count_unread_after(CH, "m2") == 2
    assert await store.count_unread_after(CH, "missing") == 4


async def test_trim_to_cap(hass, store, entry):
    hass.config_entries.async_update_entry(entry, options={OPT_MAX_MESSAGES_PER_CONVERSATION: 3})
    for i in range(1, 7):
        await store.store_message(CH, msg(i))
    assert ids(await store.load_all(CH)) == ["m4", "m5", "m6"]


async def test_updates_and_room_repeats(store):
    await store.store_message(DM, msg(1, out=True) | {"delivery_status": "pending"})
    await store.store_message(DM, msg(2) | {"room_author": "Bob", "sender_timestamp": 5})
    await store.update_message_delivery(DM, "m1", "delivered", rtt=120)
    assert await store.update_message_delivery_any("m1", "failed") == DM
    await store.update_message_delivery(DM, "m1", "delivered")  # failed sticks
    await store.update_message_rx_data(DM, "m2", [{"snr": 5}])
    assert await store.note_room_repeat(DM, "Bob", 5, "hello 2") is True
    assert await store.note_room_repeat(DM, "Bob", 6, "hello 2") is False
    m1, m2 = await store.load_all(DM)
    assert m1["delivery_status"] == "failed" and m1["rtt"] == 120
    assert m2["repeater_count"] == 1 and m2["room_repeats"] == 1
    assert await store.update_message_delivery_any("nope", "failed") is None


async def test_search_delete_and_cleanup(hass, store, entry):
    await store.store_message(CH, msg(1, text="Weather is nice"))
    await store.store_message(CH, msg(2, sender="WeatherBot", text="x"))
    await store.store_message(DM, msg(3, text="no match"))
    found = await store.search("weather")
    assert sorted(ids(found)) == ["m1", "m2"] and all(f["entity_id"] == CH for f in found)
    assert ids(await store.search("weather", from_date=ts(2))) == ["m2"]
    assert await store.delete_message(CH, "m1") is True
    assert await store.delete_message(CH, "m1") is False
    assert await store.delete_conversation(DM) is True
    assert DM not in store.get_message_index()
    # Retention: everything here is from 2027, so a 1-day window keeps it all
    # only when "now" is close; push the messages into the past instead.
    await store.store_message(CH, msg(9, minutes=-(10 * 24 * 60)))
    hass.config_entries.async_update_entry(entry, options={OPT_MESSAGE_RETENTION_DAYS: 1})
    old_now = datetime(2027, 1, 15, 9, 0)

    class _Now(datetime):
        @classmethod
        def now(cls, tz=None):
            return old_now

    import custom_components.meshcore_chat.message_store as ms
    import custom_components.meshcore_chat.sqlite_store as ss
    real = (ms.datetime, ss.datetime)
    ms.datetime = ss.datetime = _Now
    try:
        await store.cleanup_old_messages()
    finally:
        ms.datetime, ss.datetime = real
    assert ids(await store.load_all(CH)) == ["m2"]


async def test_odd_text_round_trips(store):
    weird = msg(1, text="quote ' \" ; DROP TABLE messages; -- 🦊 ‮")
    await store.store_message(CH, weird)
    assert (await store.load_all(CH))[0]["text"] == weird["text"]
    assert ids(await store.search("drop table")) == ["m1"]


async def test_copy_in_keeps_json_and_skips_duplicates(hass, entry, tmp_path):
    js = MessageStore(hass, entry)
    await js.async_load_index()
    for i in range(1, 6):
        await js.store_message(CH, msg(i))
    await js.flush()
    db = SqliteMessageStore(hass, entry, tmp_path / "m.db")
    await db.async_load_index()
    await db.store_message(CH, msg(3))  # arrived during the copy
    await db.store_message(CH, msg(6))
    assert await db.import_json(js) == 4
    assert ids(await db.load_all(CH)) == ["m1", "m2", "m3", "m4", "m5", "m6"]
    assert ids(await js.load_all(CH)) == ["m1", "m2", "m3", "m4", "m5"]  # JSON untouched
    await db.async_unload()
    await js.async_unload()


async def test_copy_back_writes_newest_up_to_limit(hass, entry, tmp_path):
    db = SqliteMessageStore(hass, entry, tmp_path / "m.db")
    await db.async_load_index()
    for i in range(1, 11):
        await db.store_message(CH, msg(i))
    js = MessageStore(hass, entry)
    await js.async_load_index()
    assert await db.export_json(js, limit=4) == 1
    assert ids(await js.load_all(CH)) == ["m7", "m8", "m9", "m10"]
    assert js.get_message_index()[CH]["message_count"] == 4
    await db.async_unload()
    await js.async_unload()


async def test_json_store_stays_within_its_limit(hass, entry):
    hass.config_entries.async_update_entry(entry, options={OPT_MAX_MESSAGES_PER_CONVERSATION: 100000})
    js = MessageStore(hass, entry)
    await js.async_load_index()
    with pytest.MonkeyPatch.context() as mp:
        import custom_components.meshcore_chat.message_store as ms
        mp.setattr(ms, "JSON_MAX_MESSAGES", 3)
        for i in range(1, 6):
            await js.store_message(CH, msg(i))
    assert ids(await js.load_all(CH)) == ["m3", "m4", "m5"]
    await js.async_unload()


async def test_switching_on_and_off_at_setup(hass, entry):
    from custom_components.meshcore_chat import _async_open_store
    from custom_components.meshcore_chat.sqlite_store import db_path

    path = db_path(hass, entry.entry_id)
    for p in (path, path.with_name(path.name + "-wal"), path.with_name(path.name + "-shm")):
        p.unlink(missing_ok=True)
    js = MessageStore(hass, entry)
    await js.async_load_index()
    for i in range(1, 4):
        await js.store_message(CH, msg(i))
    await js.flush()
    await js.async_unload()

    # On: copied in (in the background), JSON kept.
    hass.config_entries.async_update_entry(entry, options={"storage": "sqlite"})
    db = await _async_open_store(hass, entry)
    assert isinstance(db, SqliteMessageStore)
    await hass.async_block_till_done()
    assert ids(await db.load_all(CH)) == ["m1", "m2", "m3"]
    assert await db.get_meta("active") == "1"
    await db.store_message(CH, msg(4))
    await db.async_unload()

    # Off: newest copied back to JSON, database kept.
    hass.config_entries.async_update_entry(entry, options={"storage": "json"})
    back = await _async_open_store(hass, entry)
    assert type(back) is MessageStore
    assert ids(await back.load_all(CH)) == ["m1", "m2", "m3", "m4"]
    assert db_path(hass, entry.entry_id).exists()
    await back.async_unload()

    # On again: nothing doubled.
    hass.config_entries.async_update_entry(entry, options={"storage": "sqlite"})
    again = await _async_open_store(hass, entry)
    await hass.async_block_till_done()
    assert ids(await again.load_all(CH)) == ["m1", "m2", "m3", "m4"]
    await again.async_unload()
    for p in (path, path.with_name(path.name + "-wal"), path.with_name(path.name + "-shm")):
        p.unlink(missing_ok=True)
