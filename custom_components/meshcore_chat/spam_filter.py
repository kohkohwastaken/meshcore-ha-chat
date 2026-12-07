"""Spam filter settings: one shared mode and rule set for the whole install.

Matching happens in the panel. Messages are never deleted or changed here;
this module only checks and stores what people save.

A rule has one `root` group. A group has an operator ("and"/"or") and
children, each a row (one condition, which can be negated) or another group,
nested up to MAX_DEPTH levels. Older rules stored `groups` (OR of AND lists);
they're converted when read.
"""

from __future__ import annotations

import re
from typing import Any

MODES = ("off", "line", "hidden")
TYPES = ("phrase", "regex", "name", "key")
MATCHES = ("contains", "word")
KINDS = ("channel", "room", "dm")

MAX_RULES = 200
MAX_DEPTH = 4
MAX_NODES = 1000
MAX_VALUE = 200
MAX_NAME = 80
MAX_CHATS = 500
MAX_ALLOWED = 2000
_HEX = re.compile(r"^[0-9a-f]{1,64}$")
_RISKY = re.compile(r"\([^()]*[+*][^()]*\)\s*[+*{]")


_BAD_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]")


def _text(raw: Any, what: str, limit: int) -> str:
    """A user-typed string, refused if it isn't text or has characters that
    can't be stored (control characters, broken emoji halves). Everything
    else (quotes, backslashes, <, emoji, any script) is kept as typed."""
    if raw is None:
        return ""
    if not isinstance(raw, (str, int, float)) or isinstance(raw, bool):
        raise SpamFilterError(f"{what} must be text.")
    value = str(raw).strip()
    if _BAD_CHARS.search(value):
        raise SpamFilterError(f"{what} contains a character that can't be stored (a control character or a broken emoji).")
    if len(value) > limit:
        raise SpamFilterError(f"{what} is longer than {limit} characters.")
    return value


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
    value = _text(raw.get("value"), "A filter", MAX_VALUE)
    if not value:
        raise SpamFilterError("A filter is empty.")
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
            name = _BAD_CHARS.sub("", str(c.get("name") or cid))[:MAX_NAME]
            chats.append({"id": _BAD_CHARS.sub("", cid), "kind": kind, "name": name})
    if len(chats) > MAX_CHATS:
        raise SpamFilterError("Too many chats picked for one rule.")
    return {"all": False, "kinds": sorted(set(kinds)), "chats": chats}


def legacy_root(groups: Any) -> dict[str, Any]:
    """OR-of-AND `groups` (0.4.15-beta.2–5) → a root group. Same meaning."""
    children = []
    for g in groups if isinstance(groups, list) else []:
        rows = [dict(c, kind="row") for c in g if isinstance(c, dict)] if isinstance(g, list) else []
        if len(rows) == 1:
            children.append(rows[0])
        elif rows:
            children.append({"kind": "group", "op": "and", "children": rows})
    return {"kind": "group", "op": "or", "children": children}


def _node(raw: Any, label: str, depth: int, count: list[int]) -> dict[str, Any] | None:
    """Check one node; empty groups are dropped (returns None)."""
    count[0] += 1
    if count[0] > MAX_NODES:
        raise SpamFilterError(f"{label} has more than {MAX_NODES} filters. Split it into more rules.")
    if not isinstance(raw, dict):
        raise SpamFilterError(f"{label} has a filter that isn't valid.")
    if raw.get("kind") == "group":
        if depth >= MAX_DEPTH:
            raise SpamFilterError(f"{label} is nested more than {MAX_DEPTH} levels deep.")
        op = raw.get("op")
        if op not in ("and", "or"):
            raise SpamFilterError(f"{label} has a group that isn't And or Or.")
        kids = [n for n in (_node(c, label, depth + 1, count) for c in raw.get("children") or []) if n]
        return {"kind": "group", "op": op, "children": kids} if kids else None
    return {"kind": "row", **_cond(raw)}


def _unique(name: str, taken: set[str]) -> str:
    if name.lower() not in taken:
        return name
    n = 2
    while f"{name} ({n})".lower() in taken:
        n += 1
    return f"{name} ({n})"


def _next_rule_name(taken: set[str]) -> str:
    n = 1
    while f"rule {n}" in taken:
        n += 1
    return f"Rule {n}"


def load(data: Any) -> dict[str, Any]:
    """Stored settings, with any older rules converted to the nested form."""
    if not isinstance(data, dict):
        return default_settings()
    for r in data.get("rules", []) or []:
        if isinstance(r, dict) and "root" not in r and "groups" in r:
            r["root"] = legacy_root(r.pop("groups"))
    return data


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
    taken: set[str] = set()
    rules = []
    for r in rules_in:
        if not isinstance(r, dict):
            raise SpamFilterError("A rule is not valid.")
        label = (str(r.get("name")) if isinstance(r.get("name"), str) else "").strip()[:MAX_NAME] or "A new rule"
        root_in = r.get("root") if "root" in r else legacy_root(r.get("groups"))
        if not isinstance(root_in, dict) or root_in.get("kind") != "group":
            raise SpamFilterError(f"{label} has no filters.")
        root = _node(root_in, label, 0, [0])
        if not root:
            raise SpamFilterError(f"{label} has no filters.")
        rid = r.get("id")
        if not isinstance(rid, int) or rid <= 0 or rid in used:
            rid = next_id
        used.add(rid)
        next_id = max(next_id, rid + 1)
        name = _text(r.get("name"), "A rule name", MAX_NAME)
        # Names are unique (ignoring case). Blank → "Rule N"; a clash (two
        # people saving at once) gets " (2)" rather than failing.
        name = _unique(name, taken) if name else _next_rule_name(taken)
        taken.add(name.lower())
        rules.append({
            "id": rid,
            "on": bool(r.get("on", True)),
            "name": name,
            "root": root,
            "scope": _scope(r.get("scope")),
        })
    allowed = [str(a)[:120] for a in (raw.get("allowed") or []) if isinstance(a, str) and a][-MAX_ALLOWED:]
    return {"mode": mode, "rules": rules, "allowed": allowed, "next_id": next_id, "rev": int((prev or {}).get("rev", 0)) + 1}


# ─── Matching (same rules as frontend/src/utils/spam-filter.ts) ─────────────
# Used to delete spam after a set time. Kept in step with the panel by
# shared test cases (tests/fixtures/spam_cases.json), run on both sides.

_regex_cache: dict[str, re.Pattern | None] = {}


def _compile(src: str, flags: int = re.IGNORECASE) -> re.Pattern | None:
    key = f"{flags}\0{src}"
    if key not in _regex_cache:
        try:
            _regex_cache[key] = re.compile(src, flags)
        except re.error:
            _regex_cache[key] = None
        if len(_regex_cache) > 500:
            _regex_cache.pop(next(iter(_regex_cache)))
    return _regex_cache[key]


def cond_valid(c: dict) -> bool:
    v = str(c.get("value") or "").strip()
    if not v or _BAD_CHARS.search(v):
        return False
    if c.get("type") == "regex":
        return not _RISKY.search(c["value"]) and _compile(c["value"]) is not None
    if c.get("type") == "key":
        return re.fullmatch(r"[0-9a-fA-F]{1,64}", v) is not None
    return True


def _cond_hits(c: dict, t: dict) -> bool:
    v = str(c.get("value") or "").strip().lower()
    text = t.get("text") or ""
    kind = c.get("type")
    if kind == "phrase":
        if c.get("match") == "word":
            # Letters, digits and _ count as part of a word, like the panel's [\p{L}\p{N}_].
            p = _compile(rf"(?<![^\W]){re.escape(v)}(?![^\W])", re.IGNORECASE)
            return bool(p and p.search(text))
        return v in text.lower()
    if kind == "regex":
        p = _compile(c.get("value") or "")
        return bool(p and p.search(text))
    if kind == "name":
        return (t.get("sender") or "").strip().lower() == v
    if kind == "key":
        key = t.get("key")
        return bool(key) and str(key).lower().startswith(v)
    return False


def _node_hit(n: dict, t: dict) -> bool | None:
    if n.get("kind") != "group":
        if not cond_valid(n):
            return None
        hit = _cond_hits(n, t)
        return not hit if n.get("not") else hit
    results = [r for r in (_node_hit(c, t) for c in n.get("children") or []) if r is not None]
    if not results:
        return None
    return all(results) if n.get("op") == "and" else any(results)


def in_scope(scope: dict, t: dict) -> bool:
    if scope.get("all"):
        return True
    if t.get("kind") in (scope.get("kinds") or []):
        return True
    return any(c.get("id") == t.get("chat_id") and c.get("kind") == t.get("kind") for c in scope.get("chats") or [])


def is_spam(settings: dict, t: dict) -> bool:
    """True when an enabled rule catches the message (and it isn't marked Not spam).

    ``t``: id, chat_id, kind (channel|room|dm), text, sender, key, outgoing.
    Ignores the display mode except "off", which turns the filter off.
    """
    if settings.get("mode") == "off" or t.get("outgoing"):
        return False
    if t.get("id") and t["id"] in set(settings.get("allowed") or []):
        return False
    for rule in settings.get("rules") or []:
        if rule.get("on") and in_scope(rule.get("scope") or {}, t) and _node_hit(rule.get("root") or {}, t) is True:
            return True
    return False
