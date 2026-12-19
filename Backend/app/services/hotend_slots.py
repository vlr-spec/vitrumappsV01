"""Slot mapping helpers between UI Hourly Hotend slot labels and ``hotend.hourly_reports``.

NOTE FOR MAINTAINERS:
The DB developer has not yet confirmed the exact ``slot_order`` (0..23),
``Asia/Kolkata`` (+05:30) timestamp convention, and post-midnight Shift 3
``production_date`` ownership. All slot mapping logic is intentionally isolated in
this single module so it can be updated in one place if the DB contract changes.
"""

from dataclasses import dataclass
from datetime import date, datetime, time as dtime, timedelta, timezone
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


def _resolve_ist_tz():
    try:
        return ZoneInfo("Asia/Kolkata")
    except ZoneInfoNotFoundError:
        return timezone(timedelta(hours=5, minutes=30))


IST_TZ = _resolve_ist_tz()

# 24-hour plant cycle starting at 7:00 AM (index == slot_order 0..23):
#   Shift 1: 0..7   ("7-8 AM"   .. "2-3 PM")
#   Shift 2: 8..15  ("3-4 PM"   .. "10-11 PM")
#   Shift 3: 16..23 ("11-12 AM" .. "6-7 AM")  [17..23 are 00:00..06:00 next calendar day]
ORDERED_START_HOURS_24: tuple[int, ...] = (
    7, 8, 9, 10, 11, 12, 13, 14,
    15, 16, 17, 18, 19, 20, 21, 22,
    23, 0, 1, 2, 3, 4, 5, 6,
)

SLOT_ORDER_BY_HOUR_24: dict[int, int] = {
    h24: idx for idx, h24 in enumerate(ORDERED_START_HOURS_24)
}


def _fmt_12h_hour(h24: int) -> int:
    h = h24 % 12
    return 12 if h == 0 else h


def _meridiem(h24: int) -> str:
    return "PM" if (h24 % 24) >= 12 else "AM"


def canonical_range_label_for_order(slot_order: int) -> str:
    """Return the UI range button label (e.g. ``'3-4 PM'``, ``'3-4 AM'``, ``'11-12 AM'``)."""
    if slot_order < 0 or slot_order > 23:
        raise ValueError(f"slot_order must be between 0 and 23, got {slot_order}")
    start_24 = ORDERED_START_HOURS_24[slot_order]
    end_24 = (start_24 + 1) % 24
    return f"{_fmt_12h_hour(start_24)}-{_fmt_12h_hour(end_24)} {_meridiem(end_24)}"


def canonical_single_hour_label(h24: int) -> str:
    """Return single-hour key (e.g. ``'3 PM'``, ``'12 AM'``)."""
    return f"{_fmt_12h_hour(h24)} {_meridiem(h24)}"


CANONICAL_RANGE_TO_ORDER: dict[str, int] = {
    canonical_range_label_for_order(order): order for order in range(24)
}

CANONICAL_SINGLE_TO_ORDER: dict[str, int] = {
    canonical_single_hour_label(ORDERED_START_HOURS_24[order]): order for order in range(24)
}

_SPLIT_RANGE_RE = re.compile(
    r"^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?\s*-\s*(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$",
    re.IGNORECASE,
)


def _to_24h(hour12: int, mer: str) -> int:
    if hour12 < 1 or hour12 > 12:
        raise ValueError(f"Invalid 12-hour hour value: {hour12}")
    h = hour12 % 12
    if mer.upper() == "PM":
        h += 12
    return h


def shift_for_slot_order(slot_order: int) -> int:
    """Return shift 1 (0..7), 2 (8..15), or 3 (16..23)."""
    if slot_order < 8:
        return 1
    if slot_order < 16:
        return 2
    return 3


@dataclass(frozen=True)
class ParsedHotendSlot:
    slot_order: int
    changeover_seq: int
    slot_start_time: datetime
    canonical_label: str


def build_slot_start_time(production_date: date, start_hour_24: int, minute: int = 0) -> datetime:
    """
    Construct timezone-aware ``Asia/Kolkata`` timestamp for a slot belonging to ``production_date``.
    Shift 3 hours after midnight (00:00..06:59) fall on ``production_date + 1 day`` while
    remaining under the shift's ``production_date``.
    """
    calendar_date = (
        production_date + timedelta(days=1) if start_hour_24 < 7 else production_date
    )
    return datetime.combine(calendar_date, dtime(hour=start_hour_24, minute=minute), tzinfo=IST_TZ)


def parse_ui_slot(raw_slot: str, production_date: date) -> ParsedHotendSlot:
    """Parse any UI ``hour_slot`` string into ``(slot_order, changeover_seq, slot_start_time)``."""
    cleaned = (raw_slot or "").strip()
    if not cleaned:
        raise ValueError("hour_slot is required")

    # 1. Exact standard range label (e.g. "3-4 PM", "11-12 AM", "3-4 AM")
    order = CANONICAL_RANGE_TO_ORDER.get(cleaned)
    if order is not None:
        h24 = ORDERED_START_HOURS_24[order]
        return ParsedHotendSlot(
            slot_order=order,
            changeover_seq=0,
            slot_start_time=build_slot_start_time(production_date, h24, 0),
            canonical_label=cleaned,
        )

    # 2. Legacy single-hour format (e.g. "3 PM", "10 AM", "3 AM")
    single_order = CANONICAL_SINGLE_TO_ORDER.get(cleaned.upper())
    if single_order is not None:
        h24 = ORDERED_START_HOURS_24[single_order]
        return ParsedHotendSlot(
            slot_order=single_order,
            changeover_seq=0,
            slot_start_time=build_slot_start_time(production_date, h24, 0),
            canonical_label=canonical_range_label_for_order(single_order),
        )

    # 3. Job changeover split interval (e.g. "1-1:30 PM", "1:50-2 PM", "10:30 AM-11 AM")
    m = _SPLIT_RANGE_RE.match(cleaned)
    if m:
        s_h12 = int(m.group(1))
        s_min = int(m.group(2) or 0)
        e_h12 = int(m.group(4))
        end_mer = m.group(6).upper()
        if m.group(3):
            s_mer = m.group(3).upper()
        elif e_h12 == 12 and s_h12 == 11:
            # e.g. "11:30-12 AM" means 11:30 PM -> 12:00 AM midnight;
            #      "11:30-12 PM" means 11:30 AM -> 12:00 PM noon.
            s_mer = "PM" if end_mer == "AM" else "AM"
        else:
            s_mer = end_mer
        if not (0 <= s_min <= 59):
            raise ValueError(f"Invalid minute in hour_slot {cleaned!r}")
        s_h24 = _to_24h(s_h12, s_mer)
        order = SLOT_ORDER_BY_HOUR_24[s_h24]
        changeover_seq = 0 if s_min == 0 else 1
        return ParsedHotendSlot(
            slot_order=order,
            changeover_seq=changeover_seq,
            slot_start_time=build_slot_start_time(production_date, s_h24, s_min),
            canonical_label=cleaned,
        )

    raise ValueError(f"Unrecognized hour_slot format: {cleaned!r}")


def format_ui_slot(
    slot_order: int,
    slot_start_time: datetime | None,
    changeover_seq: int = 0,
) -> str:
    """Reconstruct UI slot label from stored ``(slot_order, slot_start_time, changeover_seq)``."""
    base_label = canonical_range_label_for_order(slot_order)
    if slot_start_time is None:
        return base_label

    local_dt = (
        slot_start_time.astimezone(IST_TZ)
        if slot_start_time.tzinfo is not None
        else slot_start_time.replace(tzinfo=IST_TZ)
    )
    if changeover_seq == 0 and local_dt.minute == 0:
        return base_label

    start_h24 = local_dt.hour
    end_h24 = (ORDERED_START_HOURS_24[slot_order] + 1) % 24
    start_mer = _meridiem(start_h24)
    end_mer = _meridiem(end_h24)
    start_txt = (
        f"{_fmt_12h_hour(start_h24)}"
        if local_dt.minute == 0
        else f"{_fmt_12h_hour(start_h24)}:{local_dt.minute:02d}"
    )
    end_txt = f"{_fmt_12h_hour(end_h24)} {end_mer}"
    if start_mer == end_mer:
        return f"{start_txt}-{end_txt}"
    return f"{start_txt} {start_mer}-{end_txt}"
