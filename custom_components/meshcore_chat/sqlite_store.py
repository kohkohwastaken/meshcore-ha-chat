"""Optional SQLite message store for MeshCore Chat.

Same public interface as :class:`MessageStore`, but each message is a row
in one database file, so adding or changing a message writes that row
only, and reads fetch just what's asked for. That makes much larger chats
practical than the JSON store, which rewrites a whole chat on every save
and keeps it in memory while it's open.

All database work runs on one dedicated thread (SQLite connections are not
safe to share across threads), so calls never block the event loop and
never run at the same time.

Switching between stores:
  * JSON → SQLite: existing JSON chats are copied in (``import_json``); the
    JSON files are left untouched as a backup. Messages that arrive during
    the copy are safe: rows are keyed by (chat, message id), so the copy
    skips anything already stored.
  * SQLite → JSON: the newest messages of each chat, up to the JSON limit,
    are written back (``export_json``); the database file is kept.
"""
from __future__ import annotations

import asyncio
import json
import logging
import sqlite3
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, TypeVar

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant

from .const import (
    DEFAULT_MAX_MESSAGES_PER_CONVERSATION,
    DEFAULT_MESSAGE_RETENTION_DAYS,
    OPT_MAX_MESSAGES_PER_CONVERSATION,
    OPT_MESSAGE_RETENTION_DAYS,
    SQLITE_MAX_MESSAGES,
)
from .message_store import MessageStore, _backfill_messages
from .utils import hoist_flood_scope, wildcard_global_allowlisted

_LOGGER = logging.getLogger(__name__)

T = TypeVar("T")

SCHEMA_VERSION = 1
SQLITE_MAX = SQLITE_MAX_MESSAGES

_SCHEMA = """
CREATE TABLE IF NOT EXISTS messages (
    seq       INTEGER PRIMARY KEY,
    entity_id TEXT    NOT NULL,
    mid       TEXT    NOT NULL,
    ts        TEXT    NOT NULL,
    outgoing  INTEGER NOT NULL,
    sender    TEXT    NOT NULL,
    body      TEXT    NOT NULL,
    data      TEXT    NOT NULL,
    UNIQUE (entity_id, mid)
);
CREATE INDEX IF NOT EXISTS messages_by_chat ON messages (entity_id, ts, seq);
CREATE INDEX IF NOT EXISTS messages_by_id ON messages (mid);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
"""


def db_path(hass: HomeAssistant, entry_id: str) -> Path:
    """Where an entry's message database lives (next to HA's other storage)."""
    return Path(hass.config.path(".storage", f"meshcore_chat.{entry_id}.messages.db"))


def _row(message: dict) -> tuple[str, str, int, str, str, str]:
    mid = str(message.get("id") or "") or f"noid-{uuid.uuid4().hex}"
    return (
        mid,
        str(message.get("timestamp") or ""),
        1 if message.get("outgoing") else 0,
        str(message.get("sender") or ""),
        str(message.get("text") or ""),
        json.dumps(message, ensure_ascii=False, separators=(",", ":")),
    )


class SqliteMessageStore(MessageStore):
    """Message store backed by one SQLite database per config entry.

    Reuses :class:`MessageStore` for the small always-in-memory index of
    chats (and its JSON file), so the chat list looks the same with
    either store.
    """

    def __init__(self, hass: HomeAssistant, config_entry: ConfigEntry, path: Path | None = None) -> None:
        super().__init__(hass, config_entry)
        self._path = path or db_path(hass, config_entry.entry_id)
        self._pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="meshcore_chat_db")
        self._db: sqlite3.Connection | None = None
        self._pending_index: list[tuple[str, dict | None]] = []

    # ── plumbing ───────────────────────────────────────────────────────────

    async def _run(self, fn: Callable[[sqlite3.Connection], T]) -> T:
        def call() -> T:
            if self._db is None:
                self._path.parent.mkdir(parents=True, exist_ok=True)
                db = sqlite3.connect(self._path, check_same_thread=False)
                db.execute("PRAGMA journal_mode=WAL")
                db.execute("PRAGMA synchronous=NORMAL")
                db.executescript(_SCHEMA)
                db.execute("INSERT OR IGNORE INTO meta VALUES ('schema', ?)", (str(SCHEMA_VERSION),))
                db.commit()
                self._db = db
            try:
                result = fn(self._db)
                self._db.commit()
                return result
            except Exception:
                self._db.rollback()
                raise

        try:
            return await asyncio.get_running_loop().run_in_executor(self._pool, call)
        finally:
            # Index entries worked out on the DB thread are applied here, on the loop.
            while self._pending_index:
                eid, entry = self._pending_index.pop(0)
                if entry is None:
                    self._message_index.pop(eid, None)
                else:
                    self._message_index[eid] = entry

    def _max(self) -> int:
        value = self.config_entry.options.get(
            OPT_MAX_MESSAGES_PER_CONVERSATION, DEFAULT_MAX_MESSAGES_PER_CONVERSATION
        )
        try:
            return max(1, min(SQLITE_MAX, int(value)))
        except (TypeError, ValueError):
            return DEFAULT_MAX_MESSAGES_PER_CONVERSATION

    @staticmethod
    def _decode(rows: list[tuple]) -> list[dict]:
        out = []
        for (data,) in rows:
            try:
                m = json.loads(data)
            except ValueError:
                continue
            if isinstance(m, dict):
                out.append(m)
        return out

    @staticmethod
    def _pos(db: sqlite3.Connection, entity_id: str, mid: str | None) -> tuple[str, int] | None:
        if not mid:
            return None
        return db.execute(
            "SELECT ts, seq FROM messages WHERE entity_id=? AND mid=?", (entity_id, mid)
        ).fetchone()

    def _refresh_index(self, db: sqlite3.Connection, entity_id: str) -> None:
        """Recompute a chat's index entry on the DB thread; applied on the event loop after the call."""
        count = db.execute("SELECT COUNT(*) FROM messages WHERE entity_id=?", (entity_id,)).fetchone()[0]
        if not count:
            self._pending_index.append((entity_id, None))
            return
        newest = self._decode(db.execute(
            "SELECT data FROM messages WHERE entity_id=? ORDER BY ts DESC, seq DESC LIMIT 1", (entity_id,)
        ).fetchall())
        n = newest[0] if newest else {}
        self._pending_index.append((entity_id, {
            "message_count": count,
            "last_message_ts": n.get("timestamp", ""),
            "last_sender": n.get("sender", ""),
            "last_preview": (n.get("text", "") or "")[:80],
            "last_outgoing": bool(n.get("outgoing", False)),
        }))

    async def _reindex(self, entity_id: str) -> None:
        await self._run(lambda db: self._refresh_index(db, entity_id))
        self._schedule_index_save()

    # ── lifecycle ──────────────────────────────────────────────────────────

    async def async_unload(self) -> None:
        await self.flush()

        def close(db: sqlite3.Connection) -> None:
            db.execute("PRAGMA wal_checkpoint(TRUNCATE)")

        try:
            await self._run(close)
        finally:
            def shut() -> None:
                if self._db is not None:
                    self._db.close()
                    self._db = None

            loop = asyncio.get_running_loop()
            await loop.run_in_executor(self._pool, shut)
            # Wait for the DB thread to finish so nothing is left running.
            await loop.run_in_executor(None, self._pool.shutdown, True)

    async def flush(self) -> None:
        # Rows are committed as they're written; only the index is debounced.
        if self._index_save_timer is not None:
            self._index_save_timer.cancel()
            self._index_save_timer = None
        await self._save_index()

    # ── reads ──────────────────────────────────────────────────────────────

    async def load_all(self, entity_id: str) -> list[dict]:
        return await self._run(lambda db: self._decode(db.execute(
            "SELECT data FROM messages WHERE entity_id=? ORDER BY ts, seq", (entity_id,)
        ).fetchall()))

    async def _ensure_loaded(self, entity_id: str) -> list[dict]:  # compatibility
        return await self.load_all(entity_id)

    async def _load_for_search(self, entity_id: str) -> list[dict]:  # compatibility
        return await self.load_all(entity_id)

    async def get_messages(
        self, entity_id: str, limit: int = 50, before: str | None = None, after: str | None = None
    ) -> list[dict]:
        """Same cursor rules as the JSON store: ``before``/``after`` are message ids."""

        def q(db: sqlite3.Connection) -> list[dict]:
            where, args = ["entity_id=?"], [entity_id]
            bpos = self._pos(db, entity_id, before) if before else None
            if bpos:
                where.append("(ts, seq) < (?, ?)")
                args += list(bpos)
            if after:
                apos = self._pos(db, entity_id, after)
                if apos:
                    where.append("(ts, seq) > (?, ?)")
                    args += list(apos)
                # 'after' returns the oldest first, up to limit.
                rows = db.execute(
                    f"SELECT data FROM messages WHERE {' AND '.join(where)} ORDER BY ts, seq LIMIT ?", (*args, limit)
                ).fetchall()
                return self._decode(rows)
            rows = db.execute(
                f"SELECT data FROM messages WHERE {' AND '.join(where)} ORDER BY ts DESC, seq DESC LIMIT ?", (*args, limit)
            ).fetchall()
            return self._decode(rows[::-1])

        return await self._run(q)

    async def get_messages_around(
        self, entity_id: str, anchor_id: str, before_limit: int = 25, after_limit: int = 50
    ) -> tuple[list[dict], int, bool, bool, bool]:
        def q(db: sqlite3.Connection):
            pos = self._pos(db, entity_id, anchor_id)
            total = db.execute("SELECT COUNT(*) FROM messages WHERE entity_id=?", (entity_id,)).fetchone()[0]
            if pos is None:
                rows = db.execute(
                    "SELECT data FROM messages WHERE entity_id=? ORDER BY ts DESC, seq DESC LIMIT ?",
                    (entity_id, before_limit + after_limit),
                ).fetchall()
                tail = self._decode(rows[::-1])
                return tail, len(tail), total > len(rows), False, False
            older = db.execute(
                "SELECT data FROM messages WHERE entity_id=? AND (ts, seq) <= (?, ?) ORDER BY ts DESC, seq DESC LIMIT ?",
                (entity_id, *pos, max(1, before_limit)),
            ).fetchall()[::-1]
            newer = db.execute(
                "SELECT data FROM messages WHERE entity_id=? AND (ts, seq) > (?, ?) ORDER BY ts, seq LIMIT ?",
                (entity_id, *pos, after_limit),
            ).fetchall()
            n_older = db.execute(
                "SELECT COUNT(*) FROM messages WHERE entity_id=? AND (ts, seq) <= (?, ?)", (entity_id, *pos)
            ).fetchone()[0]
            n_newer = total - n_older
            window = self._decode(older + newer)
            return window, len(self._decode(older)) - 1, n_older > len(older), n_newer > len(newer), True

        return await self._run(q)

    async def count_unread_after(self, entity_id: str, cursor_id: str | None) -> int:
        def q(db: sqlite3.Connection) -> int:
            pos = self._pos(db, entity_id, cursor_id)
            if pos is None:
                return db.execute(
                    "SELECT COUNT(*) FROM messages WHERE entity_id=? AND outgoing=0", (entity_id,)
                ).fetchone()[0]
            return db.execute(
                "SELECT COUNT(*) FROM messages WHERE entity_id=? AND outgoing=0 AND (ts, seq) > (?, ?)",
                (entity_id, *pos),
            ).fetchone()[0]

        return await self._run(q)

    async def search(
        self,
        query: str,
        entity_id: str | None = None,
        from_date: str | None = None,
        to_date: str | None = None,
        limit: int = 20,
    ) -> list[dict]:
        needle = query.lower()
        entities = [entity_id] if entity_id else list(self._message_index.keys())

        def q(db: sqlite3.Connection) -> list[dict]:
            out: list[dict] = []
            for eid in entities:
                where = ["entity_id=?", "(instr(lower(body), ?) > 0 OR instr(lower(sender), ?) > 0)"]
                args: list[Any] = [eid, needle, needle]
                if from_date:
                    where.append("ts >= ?")
                    args.append(from_date)
                if to_date:
                    where.append("ts <= ?")
                    args.append(to_date)
                rows = db.execute(
                    f"SELECT data FROM messages WHERE {' AND '.join(where)} ORDER BY ts DESC, seq DESC LIMIT ?",
                    (*args, limit - len(out)),
                ).fetchall()
                out.extend({**m, "entity_id": eid} for m in self._decode(rows))
                if len(out) >= limit:
                    break
            return out

        return await self._run(q)

    # ── writes ─────────────────────────────────────────────────────────────

    async def store_message(self, entity_id: str, message: dict) -> None:
        cap = self._max()

        def w(db: sqlite3.Connection) -> bool:
            cur = db.execute(
                "INSERT OR IGNORE INTO messages (entity_id, mid, ts, outgoing, sender, body, data) VALUES (?,?,?,?,?,?,?)",
                (entity_id, *_row(message)),
            )
            if cur.rowcount == 0:
                return False
            over = db.execute("SELECT COUNT(*) FROM messages WHERE entity_id=?", (entity_id,)).fetchone()[0] - cap
            if over > 0:
                db.execute(
                    "DELETE FROM messages WHERE seq IN (SELECT seq FROM messages WHERE entity_id=? ORDER BY ts, seq LIMIT ?)",
                    (entity_id, over),
                )
            self._refresh_index(db, entity_id)
            return True

        if await self._run(w):
            self._schedule_index_save()

    async def _edit(self, entity_id: str, message_id: str, change: Callable[[dict], bool]) -> bool:
        """Load one message, let ``change`` edit it (return False to skip), write it back."""

        def w(db: sqlite3.Connection) -> bool:
            row = db.execute(
                "SELECT seq, data FROM messages WHERE entity_id=? AND mid=?", (entity_id, message_id)
            ).fetchone()
            if not row:
                return False
            try:
                m = json.loads(row[1])
            except ValueError:
                return False
            if not change(m):
                return True
            _, ts, out, sender, body, data = _row(m)
            db.execute(
                "UPDATE messages SET ts=?, outgoing=?, sender=?, body=?, data=? WHERE seq=?",
                (ts, out, sender, body, data, row[0]),
            )
            return True

        return await self._run(w)

    async def note_room_repeat(self, entity_id: str, author: str, sender_ts: int | None, text: str) -> bool:
        recent = await self.get_messages(entity_id, limit=100)
        for m in reversed(recent):
            if (
                m.get("room_author") == author
                and m.get("text") == text
                and (sender_ts is None or m.get("sender_timestamp") == sender_ts)
            ):
                def bump(x: dict) -> bool:
                    x["room_repeats"] = int(x.get("room_repeats", 0)) + 1
                    return True

                await self._edit(entity_id, str(m.get("id")), bump)
                return True
        return False

    async def update_message_rx_data(self, entity_id: str, message_id: str, rx_log_data: list) -> None:
        allow = wildcard_global_allowlisted(self.hass)

        def change(m: dict) -> bool:
            m["rx_log_data"] = rx_log_data
            m["repeater_count"] = len(rx_log_data)
            hoist_flood_scope(m, wildcard_global_allowlisted(self.hass, m.get("entry_id")) if m.get("entry_id") else allow)
            return True

        await self._edit(entity_id, message_id, change)

    async def update_message_delivery(
        self, entity_id: str, message_id: str, status: str | None, **kwargs: Any
    ) -> None:
        def change(m: dict) -> bool:
            if m.get("collecting") is False and kwargs.get("collecting") is True:
                return False
            if status is not None and (m.get("delivery_status") != "failed" or status == "failed"):
                m["delivery_status"] = status
            m.update(kwargs)
            if "rx_log_data" in kwargs:
                m["repeater_count"] = len(kwargs["rx_log_data"] or [])
                hoist_flood_scope(m, wildcard_global_allowlisted(self.hass, m.get("entry_id")))
            return True

        await self._edit(entity_id, message_id, change)

    async def update_message_delivery_any(self, message_id: str, status: str | None, **kwargs: Any) -> str | None:
        known = set(self._message_index)
        rows = await self._run(lambda db: db.execute(
            "SELECT entity_id FROM messages WHERE mid=?", (message_id,)
        ).fetchall())
        for (eid,) in rows:
            if eid in known:
                await self.update_message_delivery(eid, message_id, status, **kwargs)
                return eid
        return None

    async def delete_message(self, entity_id: str, message_id: str) -> bool:
        def w(db: sqlite3.Connection) -> bool:
            cur = db.execute("DELETE FROM messages WHERE entity_id=? AND mid=?", (entity_id, message_id))
            if not cur.rowcount:
                return False
            self._refresh_index(db, entity_id)
            return True

        if not await self._run(w):
            return False
        self._schedule_index_save()
        return True

    async def delete_conversation(self, entity_id: str) -> bool:
        removed = await self._run(lambda db: db.execute(
            "DELETE FROM messages WHERE entity_id=?", (entity_id,)
        ).rowcount)
        existed = bool(removed) or entity_id in self._message_index
        if self._message_index.pop(entity_id, None) is not None:
            self._schedule_index_save()
        return existed

    async def cleanup_old_messages(self) -> None:
        days = self.config_entry.options.get(OPT_MESSAGE_RETENTION_DAYS, DEFAULT_MESSAGE_RETENTION_DAYS)
        cutoff = (datetime.now() - timedelta(days=days)).isoformat()

        def w(db: sqlite3.Connection) -> int:
            touched = [e for (e,) in db.execute(
                "SELECT DISTINCT entity_id FROM messages WHERE ts <= ?", (cutoff,)
            ).fetchall()]
            n = db.execute("DELETE FROM messages WHERE ts <= ?", (cutoff,)).rowcount
            for eid in touched:
                self._refresh_index(db, eid)
            return n

        pruned = await self._run(w)
        if pruned:
            self._schedule_index_save()
            _LOGGER.info("Message retention cleanup: pruned %d messages older than %d days", pruned, days)

    # ── switching stores ───────────────────────────────────────────────────

    async def get_meta(self, key: str) -> str | None:
        row = await self._run(lambda db: db.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone())
        return row[0] if row else None

    async def set_meta(self, key: str, value: str) -> None:
        await self._run(lambda db: db.execute("INSERT OR REPLACE INTO meta VALUES (?, ?)", (key, value)))

    async def import_json(self, source: MessageStore) -> int:
        """Copy every JSON chat in. Already-stored messages are skipped. Returns rows added."""
        allow = wildcard_global_allowlisted(self.hass)
        cap = self._max()
        added = 0
        for entity_id in list(source.get_message_index().keys()):
            messages = await source.load_all(entity_id)
            if not messages:
                continue
            _backfill_messages(messages, allow)

            def w(db: sqlite3.Connection, eid: str = entity_id, msgs: list[dict] = messages) -> int:
                n = 0
                for m in msgs:
                    n += db.execute(
                        "INSERT OR IGNORE INTO messages (entity_id, mid, ts, outgoing, sender, body, data) VALUES (?,?,?,?,?,?,?)",
                        (eid, *_row(m)),
                    ).rowcount
                over = db.execute("SELECT COUNT(*) FROM messages WHERE entity_id=?", (eid,)).fetchone()[0] - cap
                if over > 0:
                    db.execute(
                        "DELETE FROM messages WHERE seq IN (SELECT seq FROM messages WHERE entity_id=? ORDER BY ts, seq LIMIT ?)",
                        (eid, over),
                    )
                self._refresh_index(db, eid)
                return n

            added += await self._run(w)
        await self._save_index()
        return added

    async def export_json(self, target: MessageStore, limit: int) -> int:
        """Write the newest ``limit`` messages of every chat to the JSON store. Returns chats written."""
        chats = await self._run(lambda db: [e for (e,) in db.execute("SELECT DISTINCT entity_id FROM messages").fetchall()])
        for entity_id in chats:
            rows = await self.get_messages(entity_id, limit=limit)
            await target._store_for(entity_id).async_save(rows)
            n = rows[-1] if rows else {}
            target._message_index[entity_id] = {
                "message_count": len(rows),
                "last_message_ts": n.get("timestamp", ""),
                "last_sender": n.get("sender", ""),
                "last_preview": (n.get("text", "") or "")[:80],
                "last_outgoing": bool(n.get("outgoing", False)),
            }
        await target._save_index()
        return len(chats)


__all__ = ["SqliteMessageStore", "db_path"]
