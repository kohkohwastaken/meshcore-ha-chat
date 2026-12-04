"""Reading and changing a managed repeater's settings over the mesh.

Each setting is one CLI command (one message from the core integration's
"messages" allowance) answered by one text reply of at most 160 characters.
This module holds what is pure: which command reads or writes which setting,
how replies are parsed, and the value limits the firmware enforces. The
websocket handlers in ws_api.py do the sending.

Checked against MeshCore firmware (src/helpers/CommonCLI.cpp,
CommonRadioPrefs.cpp, examples/simple_repeater/MyMesh.cpp):

* CLI commands are only accepted from an admin client.
* ``clock sync`` only moves the clock forward ("clock cannot go backwards").
* ``clock`` replies to the minute: ``HH:MM - D/M/YYYY UTC``.
* ``get advert.interval`` is in minutes (60-240, 0 = off);
  ``get flood.advert.interval`` in hours (3-168, 0 = off); flood.max <= 64.
* ``set radio`` replies "OK - reboot to apply"; ``set tx`` applies at once.
* ``gps``/``gps advert`` exist only on builds with GPS support.
"""
from __future__ import annotations

import re
from calendar import timegm
from typing import Any

# key -> CLI command that reads it
READ_COMMANDS: dict[str, str] = {
    "radio": "get radio",
    "tx": "get tx",
    "repeat": "get repeat",
    "advert_interval": "get advert.interval",
    "flood_advert_interval": "get flood.advert.interval",
    "flood_max": "get flood.max",
    "lat": "get lat",
    "lon": "get lon",
    "gps": "gps",
    "gps_advert": "gps advert",
    "board": "board",
    "power": "power",
    "boot": "get pwrmgt.bootreason",
    "region": "region",
    "default_scope": "region default",
    "owner": "get owner.info",
    "clock": "clock",
}

# The settings cards and the keys each reads, in order.
GROUPS: dict[str, list[str]] = {
    "radio": ["radio", "tx", "repeat", "advert_interval", "flood_advert_interval", "flood_max"],
    "location": ["lat", "lon", "gps", "gps_advert"],
    "general": ["board", "power", "boot", "region", "default_scope", "owner"],
    "clock": ["clock"],
}

GPS_ADVERT_VALUES = ("none", "prefs", "share")
BANDWIDTHS = (7.8, 10.4, 15.6, 20.8, 31.25, 41.7, 62.5, 125.0, 250.0, 500.0)
TX_MIN, TX_MAX = 1, 30
REGION_NAME = re.compile(r"#?[A-Za-z0-9._-]{1,30}")


class ReplyError(ValueError):
    """The repeater answered with an error, or something we can't read."""


def _strip(reply: str) -> str:
    text = (reply or "").strip()
    if text.startswith(">"):
        text = text[1:].strip()
    return text


def is_error_reply(reply: str) -> bool:
    low = (reply or "").strip().lower()
    return low.startswith(("err", "error", "unknown command", "failed")) or "not supported" in low


def parse_reply(key: str, reply: str, now: float | None = None) -> Any:
    """Turn one CLI reply into a value. Raises ReplyError when it can't."""
    text = _strip(reply)
    if key == "gps":
        low = text.lower()
        if low.startswith("unknown command") or "can't find gps" in low or "cant find gps" in low:
            return {"available": False}
        if low == "off":
            return {"available": True, "on": False}
        m = re.match(r"on,\s*(active|deactivated),\s*(fix|no fix),\s*(\d+)\s*sats", low)
        if m:
            return {"available": True, "on": True, "active": m.group(1) == "active",
                    "fix": m.group(2) == "fix", "sats": int(m.group(3))}
        raise ReplyError(text)
    if key == "gps_advert" and text.lower().startswith("unknown command"):
        return None  # no GPS commands in this build
    if is_error_reply(text):
        raise ReplyError(text)
    if key == "radio":
        parts = [p.strip() for p in text.split(",")]
        if len(parts) != 4:
            raise ReplyError(text)
        try:
            return {"freq": float(parts[0]), "bw": float(parts[1]), "sf": int(parts[2]), "cr": int(parts[3])}
        except ValueError as ex:
            raise ReplyError(text) from ex
    if key in ("tx", "advert_interval", "flood_advert_interval", "flood_max"):
        # Whole numbers only, and only values the setting can have: a plain
        # number is the easiest reply to mistake for another setting's.
        if not re.fullmatch(r"-?\d+", text):
            raise ReplyError(text)
        v = int(text)
        ok = {
            "tx": TX_MIN - 10 <= v <= TX_MAX + 10,  # boards differ; the firmware doesn't range-check
            "advert_interval": v == 0 or 60 <= v <= 240,
            "flood_advert_interval": v == 0 or 3 <= v <= 168,
            "flood_max": 0 <= v <= 64,
        }[key]
        if not ok:
            raise ReplyError(text)
        return v
    if key in ("lat", "lon"):
        try:
            v = float(text)
        except ValueError as ex:
            raise ReplyError(text) from ex
        if not re.fullmatch(r"-?\d+(\.\d+)?", text) or not (-90 <= v <= 90 if key == "lat" else -180 <= v <= 180):
            raise ReplyError(text)
        return v
    if key == "repeat":
        if text.lower() not in ("on", "off"):
            raise ReplyError(text)
        return text.lower() == "on"
    if key == "gps_advert":
        if text.lower() not in GPS_ADVERT_VALUES:
            raise ReplyError(text)
        return text.lower()
    if key == "power":
        out: dict[str, Any] = {}
        for k, v in re.findall(r"(\w+):\s*([^\s]+)", text):
            out[k] = v
        if "batt" not in out and "ext" not in out:
            raise ReplyError(text)
        try:
            mv = int(re.sub(r"\D", "", out.get("batt", "")) or 0)
        except ValueError:
            mv = 0
        tri = lambda s: None if s in (None, "n/a") else s == "yes"  # noqa: E731
        return {"batt_mv": mv or None, "usb": tri(out.get("usb")), "solar": tri(out.get("solar_chg")),
                "ext": tri(out.get("ext")),
                # "charger" reads "no" on boards that can't tell; only trust it
                # when the board reports USB or solar detection.
                "charger": tri(out.get("charger")) if (out.get("usb") not in (None, "n/a") or out.get("solar_chg") not in (None, "n/a")) else None}
    if key == "boot":
        m = re.match(r"Reset:\s*(.*?);\s*Shutdown:\s*(.*)$", text)
        if not m:
            raise ReplyError(text)
        start, stop = m.group(1).strip(), m.group(2).strip()
        na = lambda s: None if s.lower() in ("not available", "") else s  # noqa: E731
        return {"start": na(start), "stop": na(stop)}
    if key == "clock":
        m = re.match(r"(\d{1,2}):(\d{2})\s*-\s*(\d{1,2})/(\d{1,2})/(\d{4})", text)
        if not m:
            raise ReplyError(text)
        hh, mm, d, mo, y = (int(g) for g in m.groups())
        epoch = timegm((y, mo, d, hh, mm, 0, 0, 0, 0))
        result: dict[str, Any] = {"time": epoch}
        if now is not None:
            # The reply carries minutes only; compare against the current minute.
            result["drift_s"] = int(epoch - (int(now) // 60) * 60)
        return result
    if key == "default_scope":
        m = re.search(r"default scope is\s+(\S+)", text)
        if not m:
            raise ReplyError(text)
        return None if m.group(1) == "<null>" else m.group(1)
    if key in ("board", "region", "owner"):
        return text
    return text


def _num(value: Any) -> float:
    try:
        return float(value)
    except (TypeError, ValueError) as ex:
        raise ValueError("Not a number") from ex


def write_commands(key: str, value: Any) -> list[str]:
    """The CLI command(s) that set one setting, after checking its limits."""
    if key == "radio":
        if not isinstance(value, dict):
            raise ValueError("Radio settings are incomplete")
        freq, bw = _num(value.get("freq")), _num(value.get("bw"))
        sf, cr = int(_num(value.get("sf"))), int(_num(value.get("cr")))
        if not 150 <= freq <= 2500:
            raise ValueError("Frequency must be 150–2500 MHz")
        if not any(abs(bw - b) < 0.01 for b in BANDWIDTHS):
            raise ValueError("Unsupported bandwidth")
        if not 5 <= sf <= 12:
            raise ValueError("Spreading factor must be 5–12")
        if not 5 <= cr <= 8:
            raise ValueError("Coding rate must be 5–8")
        return [f"set radio {freq:g},{bw:g},{sf},{cr}"]
    if key == "tx":
        tx = int(_num(value))
        if not TX_MIN <= tx <= TX_MAX:
            raise ValueError(f"TX power must be {TX_MIN}–{TX_MAX} dBm")
        return [f"set tx {tx}"]
    if key == "repeat":
        return [f"set repeat {'on' if value else 'off'}"]
    if key == "advert_interval":
        v = int(_num(value))
        if not (v == 0 or 60 <= v <= 240):
            raise ValueError("Local advert must be 60–240 minutes, or 0 for off")
        return [f"set advert.interval {v}"]
    if key == "flood_advert_interval":
        v = int(_num(value))
        if not (v == 0 or 3 <= v <= 168):
            raise ValueError("Flood advert must be 3–168 hours, or 0 for off")
        return [f"set flood.advert.interval {v}"]
    if key == "flood_max":
        v = int(_num(value))
        if not 0 <= v <= 64:
            raise ValueError("Flood max hops can be up to 64")
        return [f"set flood.max {v}"]
    if key in ("lat", "lon"):
        v = _num(value)
        if (key == "lat" and not -90 <= v <= 90) or (key == "lon" and not -180 <= v <= 180):
            raise ValueError("Location is out of range")
        return [f"set {key} {v:.6f}".rstrip("0").rstrip(".")]
    if key == "gps":
        return [f"gps {'on' if value else 'off'}"]
    if key == "gps_advert":
        if value not in GPS_ADVERT_VALUES:
            raise ValueError("Unknown location sharing choice")
        return [f"gps advert {value}"]
    if key == "name":
        name = str(value or "").strip()
        if not 1 <= len(name.encode()) <= 31 or any(c in name for c in "[]\\:,?*"):
            raise ValueError("Names are 1–31 characters and can't contain [ ] \\ : , ? *")
        return [f"set name {name}"]
    if key in ("password", "guest_password"):
        pw = str(value or "")
        if len(pw.encode()) > 15 or (key == "password" and not pw) or any(c.isspace() for c in pw):
            raise ValueError("Passwords are up to 15 characters, with no spaces" + ("" if key == "guest_password" else ", and can't be empty"))
        return [f"password {pw}"] if key == "password" else [f"set guest.password {pw}"]
    if key == "prv_key":
        hexkey = str(value or "").strip().lower()
        if not re.fullmatch(r"[0-9a-f]{128}", hexkey):
            raise ValueError("The private key must be 128 hex characters")
        return [f"set prv.key {hexkey}"]
    if key == "region":
        if not isinstance(value, dict):
            raise ValueError("Region change is incomplete")
        op = value.get("op")
        if op == "save":
            return ["region save"]
        name = str(value.get("name") or "").strip()
        if op == "default" and name in ("", "<null>"):
            return ["region default <null>"]
        if not REGION_NAME.fullmatch(name) and not (name == "*" and op in ("allowf", "denyf", "home")):
            raise ValueError("Region names are 1–30 letters, numbers, '-', '_' or '.' (an optional leading '#')")
        if op == "put":
            parent = str(value.get("parent") or "").strip()
            if parent and parent != "*" and not REGION_NAME.fullmatch(parent):
                raise ValueError("Unknown parent region")
            return [f"region put {name} {parent}".strip() if parent and parent != "*" else f"region put {name}"]
        if op == "default":
            return [f"region default {name}"]
        if op in ("remove", "allowf", "denyf", "home"):
            return [f"region {op} {name}"]
        raise ValueError("Unknown region change")
    raise ValueError("That setting can't be changed here")


# Actions: key -> (command, expects a reply)
ACTIONS: dict[str, tuple[str, bool]] = {
    "advert": ("advert", True),
    "clock_sync": ("clock sync", True),
    "discover": ("discover.neighbors", True),
    "reboot": ("reboot", False),
    "clear_stats": ("clear stats", True),
}


def reply_ok(reply: str) -> bool:
    low = (reply or "").strip().lower()
    return low.startswith("ok") and not is_error_reply(reply)


def decode_error_flags(value: Any) -> list[str]:
    """The repeater status 'full_evts' field is a set of error flags."""
    try:
        flags = int(float(value))
    except (TypeError, ValueError):
        return []
    names = []
    if flags & 1:
        names.append("Queue full")
    if flags & 2:
        names.append("Channel-busy timeout")
    if flags & 4:
        names.append("Receive start timeout")
    return names


# Settings a change can be confirmed for by reading them back.
CHECKABLE = ("radio", "tx", "repeat", "advert_interval", "flood_advert_interval", "flood_max", "lat", "lon", "gps", "gps_advert")


def matches(key: str, wanted: Any, read: Any) -> bool | None:
    """Whether a value read back is the one we tried to set.
    None when this setting can't be checked by reading it back."""
    try:
        if key == "radio":
            return (abs(float(read["freq"]) - float(wanted["freq"])) < 0.001 and abs(float(read["bw"]) - float(wanted["bw"])) < 0.01
                    and int(read["sf"]) == int(wanted["sf"]) and int(read["cr"]) == int(wanted["cr"]))
        if key in ("tx", "advert_interval", "flood_advert_interval", "flood_max"):
            return int(read) == int(_num(wanted))
        if key in ("lat", "lon"):
            return abs(float(read) - float(_num(wanted))) < 0.00001
        if key == "repeat":
            return bool(read) == bool(wanted)
        if key == "gps":
            return bool(read.get("on")) == bool(wanted)
        if key == "gps_advert":
            return read == wanted
    except (KeyError, TypeError, ValueError):
        return False
    return None
