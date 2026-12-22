"""In-memory monotonic sequence tracker and SSE pub/sub broker for Hourly Hotend sync.

Zero database changes: maintains per-(date, machine_no, slot_key) monotonic ``seq``
counters and active subscriber queues in process memory.
"""

import asyncio
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import threading
from typing import Any, Optional


_SEQ_LOCK = threading.Lock()
_SEQ_COUNTERS: dict[tuple[str, int, str], int] = defaultdict(int)

_SUB_LOCK = threading.Lock()
_SUBSCRIBERS: set["_RealtimeSubscriber"] = set()


@dataclass(eq=False)
class _RealtimeSubscriber:
    queue: asyncio.Queue[str]
    loop: asyncio.AbstractEventLoop
    dates: Optional[frozenset[str]]


def make_slot_seq_key(date_iso: str, machine_id: int, slot_key: str) -> str:
    return f"{date_iso}|{machine_id}|{slot_key}"


def next_slot_seq(date_iso: str, machine_id: int, slot_key: str) -> int:
    """Increment and return the monotonic in-memory sequence number for a slot."""
    key = (date_iso, int(machine_id), slot_key)
    with _SEQ_LOCK:
        _SEQ_COUNTERS[key] += 1
        return _SEQ_COUNTERS[key]


def get_seq_snapshot(dates: Optional[list[str]] = None) -> dict[str, int]:
    """Return current sequence numbers filtered to the requested ISO date strings."""
    date_set = set(dates) if dates else None
    with _SEQ_LOCK:
        return {
            make_slot_seq_key(d_iso, m_id, s_key): seq_val
            for (d_iso, m_id, s_key), seq_val in _SEQ_COUNTERS.items()
            if date_set is None or d_iso in date_set
        }


def subscribe_hourly_hotend(dates: Optional[list[str]]) -> _RealtimeSubscriber:
    """Register an async SSE subscriber for the given dates (or all dates if empty)."""
    loop = asyncio.get_running_loop()
    normalized = frozenset(d.strip() for d in (dates or []) if d and d.strip()) or None
    sub = _RealtimeSubscriber(
        queue=asyncio.Queue(maxsize=256),
        loop=loop,
        dates=normalized,
    )
    with _SUB_LOCK:
        _SUBSCRIBERS.add(sub)
    return sub


def unsubscribe_hourly_hotend(sub: _RealtimeSubscriber) -> None:
    with _SUB_LOCK:
        _SUBSCRIBERS.discard(sub)


def _enqueue_safely(queue: asyncio.Queue[str], frame: str) -> None:
    if queue.full():
        try:
            queue.get_nowait()
        except asyncio.QueueEmpty:
            pass
    try:
        queue.put_nowait(frame)
    except asyncio.QueueFull:
        pass


def publish_hourly_hotend_update(
    *,
    date_iso: str,
    machine_id: int,
    hour_slot: str,
    seq: int,
    client_id: Optional[str],
    payload: dict[str, Any],
    updated_at: Optional[str] = None,
) -> None:
    """Broadcast an ``HOURLY_HOTEND_UPDATED`` event to subscribed SSE clients."""
    ts = updated_at or datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    event_body = {
        "type": "HOURLY_HOTEND_UPDATED",
        "date": date_iso,
        "machineId": int(machine_id),
        "hourSlot": hour_slot,
        "seq": int(seq),
        "clientId": (client_id or "").strip(),
        "updatedAt": ts,
        "payload": payload,
    }
    raw_json = json.dumps(event_body, separators=(",", ":"))
    frame = f"id: {seq}\nevent: hourly_hotend_updated\ndata: {raw_json}\n\n"

    with _SUB_LOCK:
        targets = [
            sub
            for sub in _SUBSCRIBERS
            if sub.dates is None or date_iso in sub.dates
        ]

    stale: list[_RealtimeSubscriber] = []
    for sub in targets:
        try:
            if sub.loop.is_closed():
                stale.append(sub)
                continue
            sub.loop.call_soon_threadsafe(_enqueue_safely, sub.queue, frame)
        except RuntimeError:
            stale.append(sub)

    if stale:
        with _SUB_LOCK:
            for sub in stale:
                _SUBSCRIBERS.discard(sub)


def reset_realtime_state() -> None:
    """Clear in-memory counters and subscribers (used in automated tests)."""
    with _SEQ_LOCK:
        _SEQ_COUNTERS.clear()
    with _SUB_LOCK:
        _SUBSCRIBERS.clear()
