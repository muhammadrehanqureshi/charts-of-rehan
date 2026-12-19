/**
 * The session calendar: the trading days this terminal can actually draw.
 *
 * TradingView's own bar is a plain sentence - "This session (live)" - which
 * told the reader nothing about which days exist. The owner asked for a
 * calendar instead: today's date, and ten years behind it. It is built here
 * as a real month grid, because a list of 43 rows hanging off a bar is not a
 * calendar and cannot answer "what about the 12th of last month?".
 *
 * Only days the service reports are selectable. A day with no stored session
 * is shown greyed rather than hidden, so the shape of the week is honest: an
 * empty day is an absence of data, not a failure of the picker. Ten years of
 * months are reachable, and the days beyond the service's own archive stay
 * disabled until it has them.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionRow } from "../api/types";
import { formatDayYear } from "../chart/format";

/** Eleven years of months: this year and the ten behind it. */
const BACK_YEARS = 10;
const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"] as const;

const monthFormat = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Karachi",
  month: "long",
});

function CalendarGlyph() {
  return (
    <svg className="toolbar__day-glyph" viewBox="0 0 24 24" width="15"
      height="15" fill="none" stroke="currentColor" strokeWidth="1.9"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="5" width="18" height="16" rx="2.5" />
      <path d="M8 3v4M16 3v4M3 10h18" />
      <path d="M8 14h.01M12 14h.01M16 14h.01M8 17.5h.01M12 17.5h.01" />
    </svg>
  );
}

export function CaretGlyph() {
  return (
    <svg className="cal__caret-glyph" viewBox="0 0 24 24" width="11"
      height="11" fill="none" stroke="currentColor" strokeWidth="2.2"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

const pad = (value: number): string => String(value).padStart(2, "0");
const dayKey = (year: number, month: number, day: number): string =>
  `${year}-${pad(month + 1)}-${pad(day)}`;

/** The Karachi calendar day of an ISO instant, as y/m/d numbers. */
function partsOf(iso: string): { year: number; month: number; day: number } {
  const text = iso.slice(0, 10);
  const [year, month, day] = text.split("-").map(Number);
  if (!year || month === undefined || day === undefined) {
    const now = new Date();
    return {
      year: now.getUTCFullYear(),
      month: now.getUTCMonth(),
      day: now.getUTCDate(),
    };
  }
  return { year, month: month - 1, day };
}

export interface SessionCalendarProps {
  readonly sessions: readonly SessionRow[];
  /** The exchange's current day, from the service; "" before it answers. */
  readonly today: string;
  /** The day on the plate right now, live or stored. */
  readonly drawnDay: string;
  readonly onDay: (day: string) => void;
}

export function SessionCalendar(props: SessionCalendarProps) {
  const { sessions, today, drawnDay, onDay } = props;
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const anchor = useMemo(() => partsOf(drawnDay || today), [drawnDay, today]);
  const [cursor, setCursor] = useState({ year: anchor.year, month: anchor.month });

  const now = useMemo(() => partsOf(today), [today]);
  const earliestYear = now.year - BACK_YEARS;
  const byDay = useMemo(() => {
    const map = new Map<string, SessionRow>();
    for (const row of sessions) {
      map.set(row.day, row);
    }
    return map;
  }, [sessions]);

  // Open on the day being drawn: the picker should not make the reader hunt
  // for the month the chart is already showing.
  useEffect(() => {
    if (open) {
      setCursor({ year: anchor.year, month: anchor.month });
    }
  }, [open, anchor.year, anchor.month]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    const onDown = (event: PointerEvent) => {
      const el = root.current;
      if (el !== null && !el.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown, true);
    };
  }, [open]);

  const monthStart = Date.UTC(cursor.year, cursor.month, 1);
  const todayMonth = Date.UTC(now.year, now.month, 1);
  const floorMonth = Date.UTC(earliestYear, now.month, 1);
  const firstWeekday = (new Date(monthStart).getUTCDay() + 6) % 7;
  const daysInMonth = new Date(Date.UTC(cursor.year, cursor.month + 1, 0))
    .getUTCDate();
  const cells: (number | null)[] = [];
  for (let i = 0; i < firstWeekday; i += 1) {
    cells.push(null);
  }
  for (let day = 1; day <= daysInMonth; day += 1) {
    cells.push(day);
  }
  const years: number[] = [];
  for (let year = now.year; year >= earliestYear; year -= 1) {
    years.push(year);
  }

  const step = (delta: number) => {
    const next = new Date(Date.UTC(cursor.year, cursor.month + delta, 1));
    const stamp = next.getTime();
    if (stamp > todayMonth || stamp < floorMonth) {
      return;
    }
    setCursor({ year: next.getUTCFullYear(), month: next.getUTCMonth() });
  };

  const chooseYear = (year: number) => {
    let month = cursor.month;
    if (year === now.year) {
      month = Math.min(month, now.month);
    }
    if (year === earliestYear) {
      month = Math.max(month, now.month);
    }
    setCursor({ year, month });
  };

  const label = drawnDay.length > 0
    ? formatDayYear(`${drawnDay}T00:00:00+05:00`)
    : "Calendar";

  return (
    <div className="toolbar__session" ref={root}>
      <button
        type="button"
        className={open ? "toolbar__day toolbar__day--on" : "toolbar__day"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Session calendar, showing ${label}`}
        title="Pick a session from the calendar"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="toolbar__day-icon" aria-hidden="true">
          <CalendarGlyph />
        </span>
        <span className="toolbar__day-label">{label}</span>
        <span className="toolbar__day-caret" aria-hidden="true">
          <CaretGlyph />
        </span>
      </button>

      {open ? (
        <div className="cal" role="dialog" aria-label="Session calendar">
          <div className="cal__head">
            <button
              type="button"
              className="cal__arrow"
              onClick={() => step(-1)}
              disabled={monthStart <= floorMonth}
              aria-label="Previous month"
              title="Previous month"
            >
              ‹
            </button>
            <span
              className="cal__month"
              title={monthFormat.format(new Date(Date.UTC(cursor.year, cursor.month, 2)))
                + ` ${cursor.year}`}
            >
              {monthFormat.format(new Date(Date.UTC(cursor.year, cursor.month, 2)))}
            </span>
            <span className="cal__yearwrap">
              <select
                className="cal__year"
                aria-label="Year"
                value={cursor.year}
                onChange={(event) => chooseYear(Number(event.target.value))}
              >
                {years.map((year) => (
                  <option key={year} value={year}>{year}</option>
                ))}
              </select>
              <CaretGlyph />
            </span>
            <button
              type="button"
              className="cal__arrow"
              onClick={() => step(1)}
              disabled={monthStart >= todayMonth}
              aria-label="Next month"
              title="Next month"
            >
              ›
            </button>
          </div>

          <div className="cal__week" aria-hidden="true">
            {WEEKDAYS.map((name) => (
              <span key={name} className="cal__weekday">{name}</span>
            ))}
          </div>

          <div className="cal__grid" role="grid">
            {cells.map((day, index) => {
              if (day === null) {
                return <span key={`pad-${index}`} className="cal__pad" />;
              }
              const key = dayKey(cursor.year, cursor.month, day);
              const row = byDay.get(key);
              const isToday = key === today;
              const isDrawn = key === drawnDay;
              const level = row === undefined
                ? "none"
                : (row.archived || row.eod === true) ? "stored" : "live";
              return (
                <button
                  key={key}
                  type="button"
                  className={`cal__day cal__day--${level}`
                    + (isToday ? " cal__day--today" : "")}
                  disabled={row === undefined}
                  aria-pressed={isDrawn}
                  aria-label={row === undefined
                    ? `${key}, no session stored`
                    : `${key}, ${row.archived ? "stored session"
                      : row.eod ? "daily history" : "session"}`}
                  title={row === undefined
                    ? "No session stored for this day."
                    : row.eod ? `${row.day} · Daily history`
                      : `${row.day}${row.current ? " · Today" : ""}`}
                  onClick={() => {
                    onDay(key);
                    setOpen(false);
                  }}
                >
                  <span className="cal__num">{day}</span>
                </button>
              );
            })}
          </div>

          <div className="cal__foot">
            <button
              type="button"
              className="cal__latest"
              onClick={() => {
                onDay("");
                setOpen(false);
              }}
            >
              Latest session
            </button>
            <span className="cal__count">
              {sessions.length === 0
                ? "No sessions reported."
                : `${sessions.length.toLocaleString("en-US")} stored`}
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
