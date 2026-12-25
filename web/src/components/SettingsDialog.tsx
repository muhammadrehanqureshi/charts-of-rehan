/**
 * The settings dialogs, in TradingView's shape.
 *
 * A floating modal with tabs, opened from the chart itself: the gear opens
 * the chart's own settings (colours, grid, watermark), and an indicator's
 * title opens its settings (Inputs on the first tab, Styles on the second).
 * Escape or a click on the haze closes either one; nothing inside mutates
 * state except through the callbacks the app passes in, so a closed dialog
 * can never leave half a change behind.
 */

import { useEffect, useRef, useState } from "react";

/**
 * Inserting pasted text into a formula the long way.
 *
 * A paste event's default route has, on this machine, delivered formula
 * text with chunks of it missing by the time the browser committed it -
 * a controlled textarea whose value is rewritten on every keystroke can
 * fight the browser's own insert, and a paste of a 500-line study loses
 * the fight. Taking the clipboard here, splicing it into the value, and
 * handing the result to the controller leaves one write, ours, and the
 * spliced text is exactly what was on the clipboard.
 */
const CRLF = /\r\n?/g;

function splicePastedText(
  field: HTMLTextAreaElement,
  pasted: string,
  value: string,
): string {
  const start = field.selectionStart ?? value.length;
  const end = field.selectionEnd ?? value.length;
  return value.slice(0, start) + pasted + value.slice(end);
}

import type { IndicatorController } from "../hooks/useIndicators";
import type { ChartAppearance } from "../hooks/useAppearance";
import { FormulaError, validateFormula } from "../indicators/expression";
import { ScriptFileError, scriptFromText } from "../indicators/scriptFile";
import type {
  IndicatorDefinition,
  IndicatorSpec,
  ParamDef,
} from "../indicators/types";

export interface ModalProps {
  readonly title: string;
  readonly onClose: () => void;
  readonly children: React.ReactNode;
}

/** The haze-and-panel shell both dialogs share. */
export function Dialog({ title, onClose, children }: ModalProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);

  useEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    const first = ref.current?.querySelector<HTMLElement>(
      "input, select, textarea, button",
    );
    first?.focus();
    return () => window.removeEventListener("keydown", onKey);
    // Mount only. The parent creates a fresh onClose on every keystroke, and
    // depending on it here refocused the dialog's first control - the header
    // close button - after each letter, stealing the name field mid-word.
  }, []);

  return (
    <div className="settings-haze" role="presentation"
         onClick={(event) => {
           if (event.target === event.currentTarget) {
             onClose();
           }
         }}>
      <div className="settings-dialog" role="dialog" aria-label={title}
           ref={ref}>
        <header className="settings-dialog__head">
          <h2>{title}</h2>
          <button type="button" className="settings-dialog__close"
                  aria-label="Close the settings"
                  onClick={onClose}>
            ×
          </button>
        </header>
        {children}
      </div>
    </div>
  );
}

export interface ChartSettingsProps {
  readonly appearance: ChartAppearance;
  readonly onAppearance: (patch: {
    up?: string;
    down?: string;
    gridOn?: boolean;
    watermarkOn?: boolean;
  }) => void;
  /** The dialog's own reset, back to TV's dark defaults. */
  readonly onReset: () => void;
  readonly onClose: () => void;
}

/** The chart's own settings: colours, grid, watermark. */
export function ChartSettingsDialog(props: ChartSettingsProps) {
  const { appearance, onAppearance, onReset, onClose } = props;
  return (
    <Dialog title="Chart settings" onClose={onClose}>
      <div className="settings-dialog__body">
        <label className="settings-row">
          <span>Up colour</span>
          <input type="color" value={appearance.up} aria-label="Up colour"
                 onChange={(event) => onAppearance({ up: event.target.value })} />
        </label>
        <label className="settings-row">
          <span>Down colour</span>
          <input type="color" value={appearance.down} aria-label="Down colour"
                 onChange={(event) => onAppearance({ down: event.target.value })} />
        </label>
        <label className="settings-row settings-row--check">
          <span>Scrip watermark</span>
          <input type="checkbox" checked={appearance.watermarkOn}
                 aria-label="Scrip watermark"
                 onChange={(event) =>
                   onAppearance({ watermarkOn: event.target.checked })} />
        </label>
      </div>
      <footer className="settings-dialog__foot">
        <button type="button" onClick={onReset}>Reset defaults</button>
        <span className="settings-dialog__note">
          Saved per browser. The tape stays untouched.
        </span>
      </footer>
    </Dialog>
  );
}

export interface IndicatorSettingsProps {
  readonly spec: IndicatorSpec;
  readonly definition: IndicatorDefinition | undefined;
  readonly controller: Pick<
    IndicatorController,
    "setParam" | "setColor" | "toggle" | "update" | "remove"
  >;
  readonly onClose: () => void;
}

function paramValue(spec: IndicatorSpec, param: ParamDef): string {
  const value = spec.params[param.key];
  return value === undefined ? String(param.default) : String(value);
}

/** An indicator's settings: Inputs, then Styles, as TV lays them out. */
export function IndicatorSettingsDialog(props: IndicatorSettingsProps) {
  const { spec, definition, controller, onClose } = props;
  const [tab, setTab] = useState<"inputs" | "styles">( definition?.params.length ? "inputs" : "styles");
  const [fileError, setFileError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const loadFile = async (file: File | undefined): Promise<void> => {
    if (file === undefined) {
      return;
    }
    try {
      const loaded = scriptFromText(await file.text(), file.name);
      controller.setParam(spec.id, "expr", loaded.source);
      const current = spec.params["name"];
      if (typeof current !== "string" || current.trim().length === 0) {
        controller.setParam(spec.id, "name", loaded.name);
      }
      setFileError(null);
    } catch (error) {
      setFileError(error instanceof ScriptFileError || error instanceof Error
        ? error.message : String(error));
    }
  };

  const formulaError = (() => {
    if (!definition?.formula) {
      return null;
    }
    const raw = spec.params["expr"];
    const source = typeof raw === "string" ? raw : String(raw ?? "");
    try {
      validateFormula(source);
      return null;
    } catch (error) {
      return error instanceof FormulaError || error instanceof Error
        ? error.message
        : String(error);
    }
  })();

  const formulaLines = definition?.formula
    && typeof spec.params["expr"] === "string"
    ? (spec.params["expr"] as string).split("\n").length
    : 0;

  return (
    <Dialog
      title={definition === undefined ? "Indicator" : definition.label}
      onClose={onClose}
    >
      <div className="settings-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "inputs"}
                className={tab === "inputs" ? "settings-tab settings-tab--on"
                  : "settings-tab"}
                onClick={() => setTab("inputs")}
                disabled={definition === undefined
                  || definition.params.length === 0}>
          Inputs
        </button>
        <button type="button" role="tab" aria-selected={tab === "styles"}
                className={tab === "styles" ? "settings-tab settings-tab--on"
                  : "settings-tab"}
                onClick={() => setTab("styles")}>
          Styles
        </button>
      </div>

      <div className="settings-dialog__body">
        {tab === "inputs" && definition !== undefined ? (
          <>
            {definition.formula ? (
              <label className="settings-row">
                <span>Name</span>
                <input
                  type="text"
                  aria-label="Script name"
                  value={String(spec.params["name"] ?? "")}
                  onChange={(event) =>
                    controller.setParam(spec.id, "name", event.target.value)}
                />
              </label>
            ) : null}
            {definition.params.length === 0
              ? <p className="settings-dialog__note">
                  This indicator has no inputs.
                </p>
              : definition.params.map((param) => (
              <label
                key={param.key}
                className={param.kind === "toggle"
                  ? "settings-row settings-row--check" : "settings-row"}
              >
                <span>{param.label}</span>
                {param.kind === "toggle" ? (
                  <input
                    type="checkbox"
                    checked={Number(paramValue(spec, param)) !== 0}
                    aria-label={param.label}
                    onChange={(event) =>
                      controller.setParam(spec.id, param.key,
                        event.target.checked ? 1 : 0)}
                  />
                ) : param.kind === "number" ? (
                  <input
                    type="number"
                    value={paramValue(spec, param)}
                    min={param.min ?? 1}
                    max={param.max ?? 1000}
                    step={param.step ?? 1}
                    onChange={(event) =>
                      controller.setParam(spec.id, param.key,
                        event.target.value)}
                  />
                ) : param.kind === "color" ? (
                  <input
                    type="color"
                    aria-label={param.label}
                    value={paramValue(spec, param)}
                    onChange={(event) =>
                      controller.setParam(spec.id, param.key,
                        event.target.value)}
                  />
                ) : (
                  <textarea
                    rows={definition?.formula ? 12 : 3}
                    spellCheck={false}
                    aria-label={param.label}
                    value={paramValue(spec, param)}
                    onChange={(event) =>
                      controller.setParam(spec.id, param.key,
                        event.target.value.replace(CRLF, "\n"))}
                    onPaste={(event) => {
                      if (!definition?.formula) {
                        return;
                      }
                      const text =
                        event.clipboardData.getData("text/plain");
                      if (text.length === 0) {
                        return;
                      }
                      // The browser's own insert is taken out here; the
                      // spliced text is set on the controller, which is
                      // the one write.
                      event.preventDefault();
                      const field = event.currentTarget;
                      const at = (field.selectionStart ?? 0) + text.length;
                      const next = splicePastedText(
                        field, text.replace(CRLF, "\n"),
                        paramValue(spec, param));
                      controller.setParam(spec.id, param.key, next);
                      // The caret lands at the end of what was inserted,
                      // so the pasted study reads where it was put.
                      requestAnimationFrame(() => {
                        field.setSelectionRange(at, at);
                      });
                    }}
                  />
                )}
              </label>
              ))}
            {definition.formula ? (
              <div className="settings-file">
                <span>Load a Pine or text script</span>
                <button
                  type="button"
                  className="settings-file__button"
                  onClick={() => fileInput.current?.click()}
                >
                  Choose file
                </button>
                <input
                  ref={fileInput}
                  type="file"
                  hidden
                  accept=".pine,.txt,.ps,text/plain"
                  onChange={(event) => {
                    void loadFile(event.target.files?.[0]);
                    event.target.value = "";
                  }}
                />
              </div>
            ) : null}
            {fileError !== null ? (
              <p className="indicator__error" role="status">{fileError}</p>
            ) : null}
          </>
        ) : (
          <>
            <label className="settings-row">
              <span>Line colour</span>
              <input type="color" value={spec.color} aria-label="Line colour"
                     onChange={(event) =>
                       controller.setColor(spec.id, event.target.value)} />
            </label>
            <label className="settings-row settings-row--check">
              <span>Visible on the chart</span>
              <input type="checkbox" checked={spec.visible}
                     aria-label="Visible on the chart"
                     onChange={() => controller.toggle(spec.id)} />
            </label>
            {definition?.formula ? (
              <label className="settings-row">
                <span>Draw</span>
                <select
                  value={spec.placement ?? "overlay"}
                  onChange={(event) =>
                    controller.update(spec.id, {
                      placement: event.target.value === "pane"
                        ? "pane" : "overlay",
                    })}
                >
                  <option value="overlay">Over price</option>
                  <option value="pane">Own pane</option>
                </select>
              </label>
            ) : null}
          </>
        )}
        {definition?.formula ? (
          <p className="settings-dialog__note">
            A formula or a pasted Pine study, up to 1,000 lines; its
            last line is what the chart draws. Series (open, high, low,
            close, volume, hl2, ohlc4, bar_index, na, true/false), functions
            (sma, ema, rsi, atr, stddev, highest, lowest, pivothigh, pivotlow, roc, change, obv,
            round, floor, ceil, pow, sign, shift, abs, sqrt, log, exp, min,
            max, nz, plot), `name = expression`, comparisons, `a ? b : c`,
            `close[1]` history, `//` comments, `ta.`/`math.` namespaces and
            `input.*` defaults. Drawing lines (indicator, plotshape, box.*,
            array.*, if blocks) are read and dropped, never drawn.
          </p>
        ) : null}
        {definition?.formula ? (
          <p className="settings-dialog__note" role="status">
            {formulaLines} line(s) of the {1_000} a script is allowed. The
            parser reads the whole script; the chart draws the last plotted
            line.
          </p>
        ) : null}
        {formulaError !== null
          ? <p className="indicator__error" role="status">{formulaError}</p>
          : null}
      </div>

      <footer className="settings-dialog__foot">
        <button type="button" className="settings-dialog__remove"
                onClick={() => {
                  controller.remove(spec.id);
                  onClose();
                }}>
          Remove indicator
        </button>
        {definition?.formula ? (
          <button type="button" className="settings-dialog__save"
                  disabled={formulaError !== null}
                  title={formulaError ?? "Save and close"}
                  onClick={onClose}>
            Save
          </button>
        ) : null}
      </footer>
    </Dialog>
  );
}
