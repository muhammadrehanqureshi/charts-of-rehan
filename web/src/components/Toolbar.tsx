/**
 * The top bar, in TradingView's shape.
 *
 * Left: the brand, the symbol button that opens the quick search, the
 * timeframe chips, the screener and indicator menus, and the session
 * calendar.
 * Right: reload and the theme. Group separators between the clusters, as on
 * the trading terminal. Everything offered here exists in the service's own
 * answer - the chips are only the resolutions it serves, and the session menu
 * only the days it can draw - so nothing on this bar can silently fail.
 *
 * The watchlist has no hide/show control here: the pane is part of the
 * terminal, always on, and its layout gives the list real height.
 */

import type { Resolution, SessionRow } from "../api/types";
import { TIMEFRAMES, timeframeLabel } from "../chart/timeframes";
import { SessionCalendar } from "./SessionCalendar";

function ReloadGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none"
      stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"
      strokeLinejoin="round" aria-hidden="true">
      <path d="M20 11a8 8 0 1 0-2.34 5.66" />
      <path d="M20 4v7h-7" />
    </svg>
  );
}

function SettingsGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
      strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.12-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.7 1.7 0 0 0 .34-1.87 1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09a1.7 1.7 0 0 0 1.56-1.12 1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.7 1.7 0 0 0 1.87.34h.01A1.7 1.7 0 0 0 10 4.09V4a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87v.01a1.7 1.7 0 0 0 1.56 1.03H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1.03z" />
    </svg>
  );
}

export interface ToolbarProps {
  readonly symbol: string;
  readonly resolution: Resolution;
  readonly onResolution: (resolution: Resolution) => void;
  readonly resolutions: readonly Resolution[];
  readonly onDay: (day: string) => void;
  readonly sessions: readonly SessionRow[];
  /** The exchange's current day, so the calendar knows where "today" is. */
  readonly today: string;
  /** The day actually drawn, which the calendar opens on and names. */
  readonly drawnDay: string;
  readonly onRefresh: () => void;
  readonly busy: boolean;
  readonly indicatorsOpen: boolean;
  readonly onToggleIndicators: () => void;
  readonly onSearch: () => void;
  readonly onOpenSettings: () => void;
  readonly screenerOpen: boolean;
  readonly onToggleScreener: () => void;
}

export function Toolbar(props: ToolbarProps) {
  const {
    symbol, resolution, onResolution, resolutions, onDay, sessions,
    today, drawnDay, onRefresh, busy, indicatorsOpen, onToggleIndicators,
    onSearch, onOpenSettings, screenerOpen, onToggleScreener,
  } = props;
  const available = TIMEFRAMES.filter((item) => resolutions.includes(item.id));

  return (
    <header className="toolbar">
      <div className="toolbar__cell">
        <span
          className="toolbar__brand"
          aria-label="Charts of Rehan"
          title="Charts of Rehan - the PSX chart terminal"
        >
          <img
            className="toolbar__brand-mark"
            src="/logo.png"
            alt=""
            aria-hidden="true"
            draggable={false}
          />
        </span>
      </div>

      <div className="toolbar__sep" aria-hidden="true" />

      <div className="toolbar__cell">
        <button
          type="button"
          className="toolbar__symbol"
          onClick={onSearch}
          title="Choose a symbol (opens the quick search)"
        >
          <span className="toolbar__symbol-name">{symbol || "Symbol"}</span>
          <span className="toolbar__symbol-caret" aria-hidden="true">▾</span>
        </button>
      </div>

      <div className="toolbar__sep" aria-hidden="true" />

      <div className="toolbar__cell toolbar__cell--grow" role="group"
           aria-label="Timeframe">
        {available.map((item) => (
          <button
            key={item.id}
            type="button"
            className={item.id === resolution
              ? "toolbar__chip toolbar__chip--on"
              : "toolbar__chip"}
            aria-pressed={item.id === resolution}
            title={timeframeLabel(item.id)}
            onClick={() => onResolution(item.id)}
          >
            {item.short}
          </button>
        ))}
      </div>

      {/* A quiet rule between the chips and the two menus: without it the
          timeframe row ran straight into "Screener". */}
      <div className="toolbar__sep" aria-hidden="true" />

      <div className="toolbar__cell">
        <button
          type="button"
          className={screenerOpen ? "toolbar__menu toolbar__menu--on"
            : "toolbar__menu"}
          aria-expanded={screenerOpen}
          aria-label={screenerOpen ? "Hide the screener" : "Show the screener"}
          title="Screen every symbol in this session"
          onClick={onToggleScreener}
        >
          Screener
        </button>
      </div>

      <div className="toolbar__sep" aria-hidden="true" />

      <div className="toolbar__cell">
        <button
          type="button"
          className={indicatorsOpen ? "toolbar__menu toolbar__menu--on"
            : "toolbar__menu"}
          aria-expanded={indicatorsOpen}
          aria-label={indicatorsOpen ? "Hide indicators" : "Show indicators"}
          title="Show or hide the indicators panel"
          onClick={onToggleIndicators}
        >
          Indicators
          <span className="toolbar__symbol-caret" aria-hidden="true">▾</span>
        </button>
      </div>

      <div className="toolbar__sep" aria-hidden="true" />

      <div className="toolbar__cell toolbar__cell--end">
        <SessionCalendar
          sessions={sessions}
          today={today}
          drawnDay={drawnDay}
          onDay={onDay}
        />

        <button type="button" className="toolbar__icon" onClick={onRefresh}
                disabled={busy}
                aria-label="Reload the chart from the service"
                title={busy ? "Loading…" : "Reload"}>
          <ReloadGlyph />
        </button>
        <button type="button" className="toolbar__icon"
                aria-label="Open the chart settings"
                title="Chart settings"
                onClick={onOpenSettings}>
          <SettingsGlyph />
        </button>
      </div>
    </header>
  );
}
