"""Custom firmware sources: point a radio at the GitHub repo its build comes from.

Home Assistant's own firmware check compares against the official MeshCore
releases, which says nothing useful about a forked build. Here a user can name
the repo their companion or repeater's firmware comes from; we read that repo's
releases and show the newest one next to what the radio reports.

Fork release names vary a lot (``repeater-v1.16.0.fwdfilter3``, ``v1.16_0802``,
``Cairn 115``), so we don't claim one version is "newer" than another. We only
say whether the radio's reported version contains the latest release's version.
"""
from __future__ import annotations

import logging
import re
import time
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.storage import Store

_LOGGER = logging.getLogger(__name__)

STORE_KEY = "meshcore_chat.firmware_sources"
CACHE_S = 12 * 3600
ERROR_CACHE_S = 3600
REPO_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})/[A-Za-z0-9._-]{1,100}$")
ROLE_WORDS = {"companion": ("companion",), "repeater": ("repeater",), "room": ("room",)}


def parse_repo(text: str) -> str | None:
    """``owner/name`` from what a user typed: the pair itself or a GitHub link."""
    t = (text or "").strip()
    m = re.match(r"^(?:https?://)?(?:www\.)?github\.com/([^/\s]+)/([^/\s#?]+)", t)
    if m:
        t = f"{m.group(1)}/{m.group(2)}"
    t = t.removesuffix(".git").strip("/")
    return t if REPO_RE.match(t) else None


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9.]+", "", s.lower()).lstrip("v")


def version_token(tag: str, role: str) -> str:
    """A release tag without its role prefix: ``repeater-v1.16.0.x`` → ``1.16.0.x``."""
    t = tag.strip()
    for words in ROLE_WORDS.values():
        for w in words:
            t = re.sub(rf"^{w}[-_ ]*(?:server[-_ ]*)?", "", t, flags=re.I)
    return _norm(t)


def pick_release(releases: list[dict], role: str, include_pre: bool) -> dict | None:
    """The newest release for this kind of radio.

    When the repo labels releases by role (``companion-…``, ``repeater-…``),
    only those for this role count; otherwise every release does.
    """
    rel = [r for r in releases if not r.get("draft") and (include_pre or not r.get("prerelease"))]
    words = ROLE_WORDS.get(role, ())
    label = lambda r: f"{r.get('tag_name', '')} {r.get('name', '')}".lower()  # noqa: E731
    if any(any(w in label(r) for ws in ROLE_WORDS.values() for w in ws) for r in rel):
        rel = [r for r in rel if any(w in label(r) for w in words)]
    rel.sort(key=lambda r: r.get("published_at") or "", reverse=True)
    return rel[0] if rel else None


def matches(installed: str | None, tag: str, role: str) -> bool | None:
    """Whether the radio's reported version names this release. None when unknown."""
    if not installed:
        return None
    tok = version_token(tag, role)
    if not tok or not re.search(r"\d", tok):
        return None
    return tok in _norm(installed)


class FirmwareSources:
    """Which repo each radio's firmware comes from, and those repos' releases."""

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self._store = Store(hass, 1, STORE_KEY)
        self._sources: dict[str, dict[str, Any]] | None = None
        self._cache: dict[str, tuple[float, list[dict] | None, str | None]] = {}

    async def _load(self) -> dict[str, dict[str, Any]]:
        if self._sources is None:
            data = await self._store.async_load() or {}
            self._sources = dict(data.get("sources") or {})
        return self._sources

    async def get(self, prefix: str) -> dict[str, Any] | None:
        return (await self._load()).get(prefix.lower()[:12])

    async def set(self, prefix: str, repo: str | None, include_pre: bool) -> None:
        src = await self._load()
        key = prefix.lower()[:12]
        if repo:
            src[key] = {"repo": repo, "include_pre": bool(include_pre)}
        else:
            src.pop(key, None)
        await self._store.async_save({"sources": src})

    async def releases(self, repo: str, *, force: bool = False) -> tuple[list[dict] | None, str | None]:
        now = time.monotonic()
        hit = self._cache.get(repo)
        if hit and not force and now - hit[0] < (CACHE_S if hit[1] is not None else ERROR_CACHE_S):
            return hit[1], hit[2]
        rel: list[dict] | None = None
        err: str | None = None
        try:
            session = async_get_clientsession(self.hass)
            async with session.get(
                f"https://api.github.com/repos/{repo}/releases?per_page=30",
                headers={"Accept": "application/vnd.github+json", "User-Agent": "meshcore-ha-chat"},
                timeout=15,
            ) as resp:
                if resp.status == 404:
                    err = "not_found"
                elif resp.status in (403, 429):
                    err = "rate_limited"
                elif resp.status != 200:
                    err = f"http_{resp.status}"
                else:
                    body = await resp.json()
                    rel = [
                        {k: r.get(k) for k in ("tag_name", "name", "html_url", "published_at", "prerelease", "draft")}
                        for r in body if isinstance(r, dict)
                    ]
        except Exception as e:  # network trouble shouldn't break the page
            _LOGGER.debug("Firmware releases for %s: %s", repo, e)
            err = "unreachable"
        self._cache[repo] = (now, rel, err)
        return rel, err

    async def status(self, prefix: str, role: str, installed: str | None, *, force: bool = False) -> dict[str, Any]:
        src = await self.get(prefix)
        if not src:
            return {"repo": None}
        rel, err = await self.releases(src["repo"], force=force)
        out: dict[str, Any] = {"repo": src["repo"], "include_pre": src.get("include_pre", False), "error": err, "latest": None}
        if rel is not None:
            r = pick_release(rel, role, src.get("include_pre", False))
            if r:
                out["latest"] = {"tag": r["tag_name"], "name": r.get("name") or r["tag_name"], "url": r.get("html_url"),
                                 "published": r.get("published_at"), "prerelease": bool(r.get("prerelease"))}
                out["matches"] = matches(installed, r["tag_name"], role)
            elif not rel:
                out["error"] = "no_releases"
        return out
