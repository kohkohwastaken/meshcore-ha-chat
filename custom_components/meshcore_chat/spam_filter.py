"""Spam filter settings: one shared mode and rule set for the whole install.

Matching happens in the panel. Messages are never deleted or changed here;
this module only checks and stores what people save.

A rule blocks a message if ANY of its groups match. A group matches if ALL
of its conditions match. A condition can be negated.
"""

from __future__ import annotations

import re
from typing import Any

MODES = ("off", "line", "hidden")
TYPES = ("phrase", "regex", "name", "key")
MATCHES = ("contains", "word")
KINDS = ("channel", "room", "dm")

MAX_RULES = 200
MAX_GROUPS = 200
MAX_CONDS = 20
MAX_VALUE = 200
MAX_NAME = 80
MAX_CHATS = 500
MAX_ALLOWED = 2000
_HEX = re.compile(r"^[0-9a-f]{1,64}$")
_RISKY = re.compile(r"\([^()]*[+*][^()]*\)\s*[+*{]")


class SpamFilterError(ValueError):
    """A rule set that can't be saved, with a reason people can read."""


def default_settings() -> dict[str, Any]:
    return {"mode": "off", "rules": [], "allowed": [], "next_id": 1, "rev": 0}


def _cond(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise SpamFilterError("A condition is not valid.")
    ctype = raw.get("type")
    if ctype not in TYPES:
        raise SpamFilterError(f"Unknown condition type: {ctype!r}.")
    value = str(raw.get("value", "")).strip()
    if not value:
        raise SpamFilterError("A condition is empty.")
    if len(value) > MAX_VALUE:
        raise SpamFilterError(f"A condition is longer than {MAX_VALUE} characters.")
    match = raw.get("match", "contains")
    if match not in MATCHES:
        match = "contains"
    # Regexes run in the browser (JavaScript syntax), so the panel checks
    # them; here we only refuse nested repeats that can freeze it.
    if ctype == "regex" and _RISKY.search(value):
        raise SpamFilterError("That regex repeats a repeat, like (a+)+, which can freeze the chat.")
    if ctype == "key":
        value = value.lower()
        if not _HEX.match(value):
            raise SpamFilterError("A sender key must be hex characters.")
    return {"type": ctype, "value": value, "match": match, "not": bool(raw.get("not", False))}


def _scope(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {"all": True}
    if raw.get("all"):
        return {"all": True}
    kinds = [k for k in raw.get("kinds", []) or [] if k in KINDS]
    chats = []
    for c in raw.get("chats", []) or []:
        if not isinstance(c, dict):
            continue
        cid = str(c.get("id", ""))[:80]
        kind = c.get("kind")
        if cid and kind in KINDS:
            chats.append({"id": cid, "kind": kind, "name": str(c.get("name", cid))[:MAX_NAME]})
    if len(chats) > MAX_CHATS:
        raise SpamFilterError("Too many chats picked for one rule.")
    return {"all": False, "kinds": sorted(set(kinds)), "chats": chats}


def validate(raw: Any, prev: dict[str, Any] | None = None) -> dict[str, Any]:
    """Check a whole settings object and return the cleaned version."""
    if not isinstance(raw, dict):
        raise SpamFilterError("Settings are not valid.")
    mode = raw.get("mode", "off")
    if mode not in MODES:
        raise SpamFilterError(f"Unknown mode: {mode!r}.")
    rules_in = raw.get("rules", [])
    if not isinstance(rules_in, list) or len(rules_in) > MAX_RULES:
        raise SpamFilterError(f"At most {MAX_RULES} rules.")
    next_id = int((prev or {}).get("next_id", 1))
    used: set[int] = set()
    rules = []
    for r in rules_in:
        if not isinstance(r, dict):
            raise SpamFilterError("A rule is not valid.")
        groups_in = r.get("groups")
        label = str(r.get("name", "")).strip() or "A rule"
        if not isinstance(groups_in, list) or not groups_in:
            raise SpamFilterError(f"{label} has no conditions.")
        if len(groups_in) > MAX_GROUPS:
            raise SpamFilterError(f"{label} has more than {MAX_GROUPS} OR groups. Start a new rule for these.")
        groups = []
        for g in groups_in:
            if not isinstance(g, list) or not g:
                raise SpamFilterError(f"{label} has an empty OR group.")
            if len(g) > MAX_CONDS:
                raise SpamFilterError(f"{label} has more than {MAX_CONDS} conditions in one group.")
            groups.append([_cond(c) for c in g])
        rid = r.get("id")
        if not isinstance(rid, int) or rid <= 0 or rid in used:
            rid = next_id
        used.add(rid)
        next_id = max(next_id, rid + 1)
        name = str(r.get("name", "")).strip()[:MAX_NAME] or "Rule"
        rules.append({
            "id": rid,
            "on": bool(r.get("on", True)),
            "name": name,
            "groups": groups,
            "scope": _scope(r.get("scope")),
        })
    allowed = [str(a)[:120] for a in (raw.get("allowed") or []) if isinstance(a, str) and a][-MAX_ALLOWED:]
    return {"mode": mode, "rules": rules, "allowed": allowed, "next_id": next_id, "rev": int((prev or {}).get("rev", 0)) + 1}
