"""Parsing and limits for repeater settings (checked against MeshCore firmware)."""
import pytest

from custom_components.meshcore_chat import repeater_settings as rs


def test_parse_radio_and_numbers():
    assert rs.parse_reply("radio", "> 869.618,62.500,8,8") == {"freq": 869.618, "bw": 62.5, "sf": 8, "cr": 8}
    assert rs.parse_reply("tx", "> 22") == 22
    assert rs.parse_reply("advert_interval", "> 120") == 120
    assert rs.parse_reply("repeat", "> off") is False
    assert rs.parse_reply("lat", "> 51.2934") == pytest.approx(51.2934)


def test_parse_gps_variants():
    assert rs.parse_reply("gps", "Unknown command") == {"available": False}
    assert rs.parse_reply("gps", "Can't find GPS") == {"available": False}
    assert rs.parse_reply("gps", "off") == {"available": True, "on": False}
    assert rs.parse_reply("gps", "on, active, fix, 9 sats")["sats"] == 9
    assert rs.parse_reply("gps_advert", "Unknown command") is None
    assert rs.parse_reply("gps_advert", "> share") == "share"


def test_parse_power_hides_unknown_charger():
    rak = rs.parse_reply("power", "batt:3940 mV usb:n/a solar_chg:n/a ext:yes charger:no")
    assert rak == {"batt_mv": 3940, "usb": None, "solar": None, "ext": True, "charger": None}
    m6 = rs.parse_reply("power", "batt:4060 mV usb:no solar_chg:yes ext:no charger:yes")
    assert m6["solar"] is True and m6["charger"] is True


def test_parse_boot_and_clock():
    assert rs.parse_reply("boot", "> Reset: Wake from VBUS; Shutdown: Low Voltage") == {"start": "Wake from VBUS", "stop": "Low Voltage"}
    assert rs.parse_reply("boot", "> Reset: Not available; Shutdown: Not available") == {"start": None, "stop": None}
    c = rs.parse_reply("clock", "14:07 - 30/11/2026 UTC", now=1796047620 + 125)  # 14:09:05 UTC
    assert c["drift_s"] == -120


def test_errors_raise():
    with pytest.raises(rs.ReplyError):
        rs.parse_reply("tx", "Unknown command")
    with pytest.raises(rs.ReplyError):
        rs.parse_reply("radio", "ERROR: Power management not supported")


def test_write_limits():
    assert rs.write_commands("radio", {"freq": 869.618, "bw": 62.5, "sf": 8, "cr": 8}) == ["set radio 869.618,62.5,8,8"]
    assert rs.write_commands("advert_interval", 0) == ["set advert.interval 0"]
    for key, bad in (("advert_interval", 30), ("flood_advert_interval", 2), ("flood_max", 65), ("tx", 40)):
        with pytest.raises(ValueError):
            rs.write_commands(key, bad)
    with pytest.raises(ValueError):
        rs.write_commands("radio", {"freq": 869.6, "bw": 63, "sf": 8, "cr": 8})
    assert rs.write_commands("gps_advert", "none") == ["gps advert none"]


def test_error_flags_are_flags():
    assert rs.decode_error_flags(0) == []
    assert rs.decode_error_flags(3) == ["Queue full", "Channel-busy timeout"]


def test_region_commands():
    assert rs.write_commands("region", {"op": "put", "name": "kent", "parent": "uk"}) == ["region put kent uk"]
    assert rs.write_commands("region", {"op": "put", "name": "uk", "parent": "*"}) == ["region put uk"]
    assert rs.write_commands("region", {"op": "denyf", "name": "*"}) == ["region denyf *"]
    assert rs.write_commands("region", {"op": "save"}) == ["region save"]
    with pytest.raises(ValueError):
        rs.write_commands("region", {"op": "put", "name": "bad name; reboot"})


def test_default_scope():
    assert rs.parse_reply("default_scope", " default scope is #sa") == "#sa"
    assert rs.parse_reply("default_scope", " default scope is <null>") is None
    with pytest.raises(rs.ReplyError):
        rs.parse_reply("default_scope", "Err - ??")  # firmware before 1.15
    assert rs.write_commands("region", {"op": "default", "name": "#sa"}) == ["region default #sa"]
    assert rs.write_commands("region", {"op": "default", "name": ""}) == ["region default <null>"]


def test_identity_and_password_commands():
    assert rs.write_commands("name", "Hilltop") == ["set name Hilltop"]
    assert rs.write_commands("password", "s3cret") == ["password s3cret"]
    assert rs.write_commands("guest_password", "") == ["set guest.password "]
    assert rs.write_commands("prv_key", "ab" * 64) == ["set prv.key " + "ab" * 64]
    for key, bad in (("name", "a,b"), ("password", ""), ("password", "x" * 16), ("prv_key", "zz")):
        with pytest.raises(ValueError):
            rs.write_commands(key, bad)
