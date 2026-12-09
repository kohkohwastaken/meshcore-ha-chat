"""Direct hops from stored routes."""
from custom_components.meshcore_chat.mesh_hops import SELF, direct_hops

NOW = 1_800_000_000


def c(key, name, lat, lon, typ=2, heard=NOW - 60):
    return {"public_key": key + "0" * (64 - len(key)), "adv_name": name, "adv_lat": lat, "adv_lon": lon, "type": typ, "last_advert": heard}


def msg(path, sender="Alice", t="2027-01-15T08:00:00+00:00", **kw):
    return {"sender": sender, "timestamp": t, "rx_log_data": [{"path_nodes": path, "snr": 5}], **kw}


A = c("aa11", "Rep A", 51.30, 0.40)
B = c("bb22", "Rep B", 51.35, 0.45)
ALICE = c("cc33", "Alice", 51.25, 0.35, typ=1)


def pairs(r):
    return {(h["a"], h["b"]): h for h in r["hops"]}


def test_exact_chain_sender_to_self():
    r = direct_hops([msg(["aa", "bb"])], [A, B, ALICE], now=NOW)
    p = pairs(r)
    assert ("aa1100000000", "cc3300000000") in p  # sender → first hop
    assert ("aa1100000000", "bb2200000000") in p
    assert ("bb2200000000", SELF) in p
    assert r["stats"] == {"routes": 1, "hops": 2, "exact": 2, "guessed": 0, "unplaced": 0}


def test_ambiguous_prefix_picks_clearly_nearest():
    far = c("bb99", "Far B", 53.5, -2.2)
    r = direct_hops([msg(["aa", "bb"])], [A, B, far], now=NOW)
    p = pairs(r)
    assert p[("aa1100000000", "bb2200000000")]["guessed"] == 1
    assert r["stats"]["guessed"] == 1


def test_ambiguous_and_close_stays_unplaced_and_breaks_chain():
    near2 = c("bb98", "B twin", 51.36, 0.46)
    r = direct_hops([msg(["aa", "bb"])], [A, B, near2], now=NOW)
    assert r["stats"]["unplaced"] == 1
    assert not any(SELF in k for k in pairs(r))


def test_skips_outgoing_synthesized_old_duplicate_and_stale_repeaters():
    stale = c("dd44", "Old", 51.3, 0.4, heard=NOW - 200 * 86400)
    msgs = [
        msg(["aa"], outgoing=True),
        {"sender": "x", "timestamp": "2027-01-15T08:00:00+00:00", "rx_log_data": [{"hop_count": 3, "synthesized": True}]},
        msg(["aa"], t="2020-01-01T00:00:00+00:00"),
        {"sender": "x", "timestamp": "2027-01-15T08:00:00+00:00", "rx_log_data": [{"path_nodes": ["aa"]}, {"path_nodes": ["aa"]}]},
        msg(["dd"]),
    ]
    r = direct_hops(msgs, [A, stale], since=1_700_000_000, now=NOW)
    assert r["stats"]["routes"] == 2  # one de-duplicated, one with only a stale repeater
    assert pairs(r)[("aa1100000000", SELF)]["count"] == 1


def test_bad_input_is_ignored():
    msgs = [{"timestamp": "nope"}, {"timestamp": "2027-01-15T08:00:00+00:00", "rx_log_data": [{"path_nodes": [1, None]}, "x"]}]
    r = direct_hops(msgs, [{"public_key": None}, {"public_key": "ab", "adv_lat": "x"}], now=NOW)
    assert r["hops"] == []


def test_route_events_in_time_order_with_unplaced_hops():
    from custom_components.meshcore_chat.mesh_hops import route_events

    near2 = c("bb98", "B twin", 51.36, 0.46)
    chats = {
        "binary_sensor.x_ch_0_messages": [msg(["aa", "bb"], t="2027-01-15T09:00:00+00:00"),
                                          msg(["aa"], sender="wiki", t="2027-01-15T10:00:00+00:00", outgoing=True)],
        "binary_sensor.x_ch_1_messages": [msg(["aa"], sender="Nobody", t="2027-01-15T08:00:00+00:00")],
    }
    r = route_events(chats, [A, B, near2, ALICE], now=NOW)
    first, second, mine = r["events"]
    # Our own message: the echo we heard back starts from our radio.
    assert mine[2] == "wiki" and mine[3] == "self" and mine[4] == [["aa1100000000", False]]
    assert first[1] == "binary_sensor.x_ch_1_messages" and first[3] is None
    assert first[4] == [["aa1100000000", False]]
    assert second[2] == "Alice" and second[3] == "cc3300000000"
    assert second[4][0] == ["aa1100000000", False] and second[4][1] is None  # bb is ambiguous here
    assert r["truncated"] is False
    assert route_events(chats, [A], since=4_000_000_000, now=NOW)["events"] == []
    # No cap, and an end time leaves later messages out.
    assert len(route_events(chats, [A], now=NOW)["events"]) == 3
    assert [e[2] for e in route_events(chats, [A], now=NOW, until=first[0] + 1)["events"]] == [first[2]]


def test_route_events_own_message_first_hop_guessed_from_our_position():
    from custom_components.meshcore_chat.mesh_hops import route_events

    far = c("aa99", "Rep A far", 55.0, -3.0)
    chats = {"binary_sensor.x_ch_0_messages": [msg(["aa"], sender="wiki", outgoing=True)]}
    # Two repeaters share "aa": without our position it can't be placed; with it, the near one is picked.
    assert route_events(chats, [A, far], now=NOW)["events"][0][4] == [None]
    assert route_events(chats, [A, far], now=NOW, self_pos=(51.31, 0.41))["events"][0][4] == [["aa1100000000", True]]
