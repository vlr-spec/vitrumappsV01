"""In-memory monotonic sequence tracker and SSE pub/sub broker for Hourly Production Monitor sync.

Zero database changes: maintains per-date monotonic ``seq`` counters and active
SSE subscriber queues in process memory.
"""

import asyncio
from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import threading
from typing import Iterable, Optional


_SEQ_LOCK = threading.Lock()
_SEQ_COUNTERS: dict[str, int] = defaultdict(int)

_SUB_LOCK = threading.Lock()
_SUBSCRIBERS: set["_QualityDailySubscriber"] = set()


@dataclass(eq=False)
class _QualityDailySubscriber:
    queue: asyncio.Queue[str]
    loop: asyncio.AbstractEventLoop
    dates: Optional[frozenset[str]]


def next_quality_daily_seq(date_iso: str) -> int:
    """Increment and return the monotonic in-memory sequence number for a production date."""
    key = (date_iso or "").strip()
    with _SEQ_LOCK:
        _SEQ_COUNTERS[key] += 1
        return _SEQ_COUNTERS[key]


def subscribe_quality_daily(dates: Optional[Iterable[str]] = None) -> _QualityDailySubscriber:
    """Register an async SSE subscriber for the given dates (or all dates if empty)."""
    loop = asyncio.get_running_loop()
    normalized = frozenset(d.strip() for d in (dates or []) if d and d.strip()) or None
    sub = _QualityDailySubscriber(
        queue=asyncio.Queue(maxsize=256),
        loop=loop,
        dates=normalized,
    )
    with _SUB_LOCK:
        _SUBSCRIBERS.add(sub)
    return sub


def unsubscribe_quality_daily(sub: _QualityDailySubscriber) -> None:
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


def publish_quality_daily_update(
    *,
    date_iso: str,
    machine_no: int,
    action: str,
    production_times: Optional[Iterable[str]] = None,
    split_group_ids: Optional[Iterable[str]] = None,
    machine_nos: Optional[Iterable[int]] = None,
    slot_states: Optional[dict[str, dict[str, bool]]] = None,
    client_id: Optional[str] = None,
    seq: Optional[int] = None,
    updated_at: Optional[str] = None,
) -> int:
    """Broadcast a ``QUALITY_DAILY_UPDATED`` SSE event to subscribed clients."""
    clean_date = (date_iso or "").strip()
    resolved_seq = int(seq) if seq is not None else next_quality_daily_seq(clean_date)
    ts = updated_at or datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    clean_times = list(dict.fromkeys(str(t).strip() for t in (production_times or []) if str(t).strip()))
    clean_groups = list(dict.fromkeys(str(g).strip() for g in (split_group_ids or []) if str(g).strip()))
    clean_machines = list(dict.fromkeys(int(m) for m in (machine_nos if machine_nos is not None else [machine_no])))

    event_body = {
        "type": "QUALITY_DAILY_UPDATED",
        "date": clean_date,
        "machineNo": int(machine_no),
        "machineNos": clean_machines,
        "action": str(action),
        "productionTimes": clean_times,
        "splitGroupIds": clean_groups,
        "slotStates": slot_states or {},
        "clientId": (client_id or "").strip(),
        "seq": resolved_seq,
        "updatedAt": ts,
    }
    raw_json = json.dumps(event_body, separators=(",", ":"))
    frame = f"id: {resolved_seq}\nevent: quality_daily_updated\ndata: {raw_json}\n\n"

    with _SUB_LOCK:
        targets = [
            sub
            for sub in _SUBSCRIBERS
            if sub.dates is None or clean_date in sub.dates
        ]

    stale: list[_QualityDailySubscriber] = []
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

    return resolved_seq


def reset_quality_daily_realtime_state() -> None:
    """Clear in-memory counters and subscribers (used in automated tests)."""
    with _SEQ_LOCK:
        _SEQ_COUNTERS.clear()
    with _SUB_LOCK:
        _SUBSCRIBERS.clear()
