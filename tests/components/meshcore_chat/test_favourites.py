"""Favourite chats: per user, ordered, only valid keys kept."""

from types import SimpleNamespace

from custom_components.meshcore_chat import ws_api

from .test_ws_api import _call_ws, _Connection


def _conn(user_id: str) -> _Connection:
    c = _Connection()
    c.user = SimpleNamespace(id=user_id, is_admin=False)
    return c


async def test_favourites_are_per_user_and_ordered(hass):
    a = _conn("alice")
    await _call_ws(ws_api.ws_favourites_set, hass, a, {"id": 1, "favourites": ["c:7be011d40000", "ch:0", "ch:0", "bad key", "ch:<script>"]})
    assert a.results[0][1]["favourites"] == ["c:7be011d40000", "ch:0"]
    b = _conn("bob")
    await _call_ws(ws_api.ws_favourites_get, hass, b, {"id": 2})
    assert b.results[0][1]["favourites"] == []
    a2 = _conn("alice")
    await _call_ws(ws_api.ws_favourites_get, hass, a2, {"id": 3})
    assert a2.results[0][1]["favourites"] == ["c:7be011d40000", "ch:0"]


async def test_favourites_limit(hass):
    a = _conn("alice")
    await _call_ws(ws_api.ws_favourites_set, hass, a, {"id": 1, "favourites": [f"ch:{i}" for i in range(201)]})
    assert a.errors and a.errors[0][1] == "invalid"
