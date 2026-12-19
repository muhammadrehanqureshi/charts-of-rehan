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
import { CaretGlyph, SessionCalendar } from "./SessionCalendar";

function ReloadGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"
      aria-hidden="true">
      <path d="M17.65 6.35A7.95 7.95 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z" />
    </svg>
  );
}

function SettingsGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"
      aria-hidden="true">
      <path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.48.48 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96a.49.49 0 0 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6A3.6 3.6 0 1 1 12 8.4a3.6 3.6 0 0 1 0 7.2z" />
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
          title="Choose a scrip (opens the quick search)"
        >
          <span className="toolbar__symbol-name">{symbol || "Scrip"}</span>
          <span className="toolbar__caret" aria-hidden="true">
            <CaretGlyph />
          </span>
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
          title="Screen every scrip in this session"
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
          <span className="toolbar__caret" aria-hidden="true">
            <CaretGlyph />
          </span>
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
