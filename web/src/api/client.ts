/**
 * The REST + SSE client for the chart service.
 *
 * Three behaviours are worth reading the code for:
 *
 * 1. **Every failure has a category.** A network error, an HTTP status, a
 *    rate limit and a contract violation are different facts about the
 *    world, and the UI says which one happened. Nothing is swallowed.
 * 2. **Retries are bounded and only for retryable answers.** A 503 or a
 *    dropped connection is retried with proportional backoff and jitter, and
 *    the server's own `Retry-After` wins when it sends one. A 400 or a 404
 *    is returned at once: a wrong request does not become right by asking
 *    again.
 * 3. **The stream reconnects by itself.** `EventSource` reconnects after a
 *    dropped connection with its own schedule; this client adds a bounded
 *    backoff on top so a service that is restarting is not hit every second,
 *    and it reports the state it is in rather than pretending to be live.
 *
 * Time and randomness are injectable so the tests can prove all of it
 * without waiting a single real second.
 */

import {
  type BarEvent,
  type BookReport,
  type ChartPayload,
  type DeltaReport,
  type ErrorCategory,
  type OrderFlowReport,
  type PrintReport,
  type Resolution,
  type SessionsReport,
  type SymbolRow,
  ContractViolation,
  parseBarEvent,
  parseBook,
  parseDelta,
  parseErrorBody,
  parseOrderFlow,
  parsePayload,
  parsePrints,
  parseSessions,
  parseSymbolRows,
  parseSymbols,
} from "./types";

export type { BookReport } from "./types";

export class ApiError extends Error {
  readonly category: ErrorCategory;
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  readonly detail: string;

  constructor(
    category: ErrorCategory,
    detail: string,
    options: { status?: number; retryAfterSeconds?: number | null } = {},
  ) {
    super(`${category}: ${detail}`);
    this.name = "ApiError";
    this.category = category;
    this.detail = detail;
    this.status = options.status ?? 0;
    this.retryAfterSeconds = options.retryAfterSeconds ?? null;
  }

  /** Is a second attempt plausibly useful? */
  get retryable(): boolean {
    if (this.category === "NETWORK" || this.category === "TIMEOUT") {
      return true;
    }
    if (this.category === "RATE_LIMITED") {
      return true;
    }
    return this.status >= 500;
  }
}

/** The slice of EventSource this client uses, so a test can stand in. */
export interface EventSourceLike {
  addEventListener(type: string, listener: (event: MessageEvent) => void): void;
  close(): void;
  onerror: ((event: Event) => void) | null;
  onopen: ((event: Event) => void) | null;
}

export interface ClientOptions {
  /** Base URL of the service; empty means same origin, which is the norm. */
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly attempts?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly eventSourceFactory?: (url: string) => EventSourceLike;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly random?: () => number;
}

export interface StreamHandlers {
  onSnapshot: (payload: ChartPayload) => void;
  onBars: (event: BarEvent) => void;
  onState: (state: StreamState, detail?: string) => void;
}

export type StreamState = "connecting" | "live" | "reconnecting" | "closed";

export interface StreamHandle {
  close(): void;
}

const DEFAULTS = {
  timeoutMs: 8000,
  attempts: 3,
  baseDelayMs: 500,
  maxDelayMs: 5000,
} as const;

function defaultEventSource(url: string): EventSourceLike {
  return new EventSource(url);
}

const sleepFor = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

function retryAfterSeconds(headers: Headers): number | null {
  const raw = headers.get("retry-after");
  if (raw === null) {
    return null;
  }
  const seconds = Number.parseFloat(raw);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

export class ChartClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly attempts: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly eventSourceFactory: (url: string) => EventSourceLike;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly random: () => number;

  constructor(options: ClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? "";
    this.timeoutMs = options.timeoutMs ?? DEFAULTS.timeoutMs;
    this.attempts = options.attempts ?? DEFAULTS.attempts;
    this.baseDelayMs = options.baseDelayMs ?? DEFAULTS.baseDelayMs;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULTS.maxDelayMs;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.eventSourceFactory =
      options.eventSourceFactory ?? defaultEventSource;
    this.sleep = options.sleep ?? sleepFor;
    this.random = options.random ?? Math.random;
  }

  async bars(
    symbol: string,
    resolution: Resolution,
    options: {
      limit?: number;
      day?: string;
      /** Merge this many newest sessions into one chart (2+). */
      days?: number | undefined;
      /** Fill older coarser-grained bars so the chart scrolls back years. */
      backfill?: number | undefined;
      /** Add marked flat buckets for missing no-trade session buckets. */
      fill?: "flat" | undefined;
      signal?: AbortSignal;
      /** Longer for a decade backfill; the ordinary 8s is for live polls. */
      timeoutMs?: number;
    } = {},
  ): Promise<ChartPayload> {
    const query = new URLSearchParams({ symbol, resolution });
    if (options.limit !== undefined) {
      query.set("limit", String(options.limit));
    }
    if (options.day !== undefined && options.day.length > 0) {
      query.set("day", options.day);
    }
    if (options.days !== undefined && options.days > 1) {
      query.set("days", String(Math.round(options.days)));
    }
    if (options.backfill !== undefined && options.backfill > 1) {
      query.set("backfill", String(Math.round(options.backfill)));
    }
    if (options.fill === "flat") {
      query.set("fill", "flat");
    }
    const url = `${this.baseUrl}/api/bars?${query.toString()}`;
    const raw = await this.request(url, options.signal, options.timeoutMs);
    try {
      return parsePayload(raw);
    } catch (error) {
      if (error instanceof ContractViolation) {
        throw new ApiError("CONTRACT", error.message);
      }
      throw error;
    }
  }

  /**
   * One symbol's order prints: the tape's own ledger, on which a chart
   * can draw the trades as they came. A source without a ledger answers
   * events: [] with a note, so a missing feature is not an error state.
   */
  async prints(
    symbol: string,
    day = "",
    signal?: AbortSignal,
    days = 0,
  ): Promise<PrintReport> {
    const query = new URLSearchParams({ symbol });
    if (day.length > 0) {
      query.set("day", day);
    }
    if (days > 1) {
      query.set("days", String(days));
    }
    const raw = await this.request(
      `${this.baseUrl}/api/prints?${query.toString()}`, signal);
    try {
      return parsePrints(raw);
    } catch (error) {
      if (error instanceof ContractViolation) {
        throw new ApiError("CONTRACT", error.message);
      }
      throw error;
    }
  }

  /**
   * Every symbol's buy/sell split for one session, in one call.
   *
   * The watchlist needs a buy and a sell number for every row, and asking
   * `/api/prints` once per symbol would turn one panel into a hundred
   * requests. A source with no print tape answers an empty list with a note.
   */
  async orderFlow(
    day = "",
    signal?: AbortSignal,
  ): Promise<OrderFlowReport> {
    const query = new URLSearchParams();
    if (day.length > 0) {
      query.set("day", day);
    }
    const suffix = query.toString();
    const raw = await this.request(
      `${this.baseUrl}/api/orderflow${suffix.length > 0 ? `?${suffix}` : ""}`,
      signal,
    );
    try {
      return parseOrderFlow(raw);
    } catch (error) {
      if (error instanceof ContractViolation) {
        throw new ApiError("CONTRACT", error.message);
      }
      throw error;
    }
  }

  /**
   * One symbol's per-minute buy/sell split, for a volume-delta pane.
   *
   * The split is measured from the venue's own running counter, so the pane
   * and the order tape read the same numbers. A source with no tape answers
   * an empty series with a note.
   */
  async delta(
    symbol: string,
    day = "",
    signal?: AbortSignal,
    days = 0,
  ): Promise<DeltaReport> {
    const query = new URLSearchParams({ symbol });
    if (day.length > 0) {
      query.set("day", day);
    }
    if (days > 1 && day.length === 0) {
      query.set("days", String(days));
    }
    const raw = await this.request(
      `${this.baseUrl}/api/delta?${query.toString()}`, signal);
    try {
      return parseDelta(raw);
    } catch (error) {
      if (error instanceof ContractViolation) {
        throw new ApiError("CONTRACT", error.message);
      }
      throw error;
    }
  }

  /** One symbol's top of the venue's own book, as the tape last saw it. */
  async book(
    symbol: string,
    day = "",
    signal?: AbortSignal,
  ): Promise<BookReport> {
    const query = new URLSearchParams({ symbol });
    if (day.length > 0) {
      query.set("day", day);
    }
    const raw = await this.request(
      `${this.baseUrl}/api/book?${query.toString()}`, signal);
    try {
      return parseBook(raw);
    } catch (error) {
      if (error instanceof ContractViolation) {
        throw new ApiError("CONTRACT", error.message);
      }
      throw error;
    }
  }

  async health(): Promise<unknown> {
    return this.request(`${this.baseUrl}/api/health`);
  }

  async feedHealth(): Promise<unknown> {
    return this.request(`${this.baseUrl}/api/feed-health`);
  }

  /** The symbols this service can serve, for the picker. */
  async symbols(signal?: AbortSignal): Promise<string[]> {
    const raw = await this.request(`${this.baseUrl}/api/symbols`, signal);
    try {
      return parseSymbols(raw);
    } catch (error) {
      if (error instanceof ContractViolation) {
        throw new ApiError("CONTRACT", error.message);
      }
      throw error;
    }
  }

  /**
   * The catalogue with per-session facts, for the watchlist.
   *
   * ``day`` asks a named session (the same contract the chart uses); without
   * it the service answers for the session its own clock calls current. The
   * facts are what let a watchlist mark a symbol that printed nothing in this
   * session, instead of leaving the reader to guess from an empty chart.
   */
  async symbolRows(
    day?: string,
    signal?: AbortSignal,
  ): Promise<SymbolRow[]> {
    const query = new URLSearchParams({ facts: "1" });
    if (day !== undefined && day.length > 0) {
      query.set("day", day);
    }
    // The first facts answer folds a whole session's capture, and a cold
    // build can outlast the 8s live-poll budget. A blank watchlist is worse
    // than a slower one, so this read gets its own, longer limit.
    const raw = await this.request(
      `${this.baseUrl}/api/symbols?${query.toString()}`, signal, 20_000);
    try {
      return parseSymbolRows(raw);
    } catch (error) {
      if (error instanceof ContractViolation) {
        throw new ApiError("CONTRACT", error.message);
      }
      throw error;
    }
  }

  /**
   * Every session this service can draw, newest first.
   *
   * This is the call that makes the chart honest about time: the day selector
   * is built from the service's own answer, never from the browser's clock,
   * so choosing a session can only ever ask for a session that exists.
   */
  async sessions(signal?: AbortSignal): Promise<SessionsReport> {
    const raw = await this.request(`${this.baseUrl}/api/sessions`, signal);
    try {
      return parseSessions(raw);
    } catch (error) {
      if (error instanceof ContractViolation) {
        throw new ApiError("CONTRACT", error.message);
      }
      throw error;
    }
  }

  /**
   * Open the live stream for one symbol.
   *
   * The returned handle closes everything, including a pending reconnect:
   * a component that unmounts must not leave a timer behind.
   */
  stream(
    symbol: string,
    resolution: Resolution,
    handlers: StreamHandlers,
    options: { day?: string; fill?: "flat" | undefined } = {},
  ): StreamHandle {
    const query = new URLSearchParams({ symbol, resolution });
    // A named session is a finished thing: there is nothing to stream, so the
    // caller simply does not ask for one and gets a plain REST answer.
    if (options.day !== undefined && options.day.length > 0) {
      query.set("day", options.day);
    }
    if (options.fill === "flat") {
      query.set("fill", "flat");
    }
    const path = `/api/stream?${query.toString()}`;
    const url = this.baseUrl.length > 0 ? `${this.baseUrl}${path}` : path;
    let closed = false;
    let source: EventSourceLike | null = null;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const open = () => {
      if (closed) {
        return;
      }
      handlers.onState(attempt === 0 ? "connecting" : "reconnecting");
      source = this.eventSourceFactory(url);
      source.onopen = () => {
        attempt = 0;
        handlers.onState("live");
      };
      source.addEventListener("snapshot", (event: MessageEvent) => {
        try {
          handlers.onSnapshot(parsePayload(JSON.parse(String(event.data))));
        } catch (error) {
          handlers.onState("reconnecting", describe(error));
        }
      });
      source.addEventListener("bars", (event: MessageEvent) => {
        try {
          handlers.onBars(parseBarEvent(JSON.parse(String(event.data))));
        } catch (error) {
          handlers.onState("reconnecting", describe(error));
        }
      });
      source.addEventListener("idle", () => {
        // The service says nothing has happened for a while. That is not an
        // error; the stream itself is still open.
        handlers.onState("live");
      });
      source.onerror = () => {
        if (closed) {
          return;
        }
        source?.close();
        source = null;
        attempt += 1;
        const ceiling = this.maxDelayMs + this.baseDelayMs * attempt;
        const delay = Math.min(
          ceiling,
          this.baseDelayMs * 2 ** (attempt - 1) * (0.5 + this.random()),
        );
        handlers.onState(
          "reconnecting",
          `stream interrupted, reconnecting in ${Math.round(delay / 100) / 10}s`,
        );
        timer = setTimeout(open, delay);
      };
    };

    open();

    return {
      close: () => {
        closed = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        source?.close();
        source = null;
        handlers.onState("closed");
      },
    };
  }

  /** One request with a timeout, a bounded retry loop and named failures. */
  private async request(
    url: string,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<unknown> {
    let lastError: ApiError | null = null;
    // Read through a call so a narrowing of the first check does not make the
    // later one look like a comparison against a constant type.
    const cancelled = () => signal?.aborted === true;
    for (let attempt = 1; attempt <= this.attempts; attempt += 1) {
      // A caller that has moved on - a new symbol, a new rung, a session
      // picked while this answer was in flight - must not be retried: the
      // retry would fetch a chart nobody is looking at, and a 15,000-bar
      // minute span is a megabyte of work for the service and the parser.
      if (cancelled()) {
        throw new ApiError("TIMEOUT", "the caller cancelled the request");
      }
      try {
        return await this.once(url, signal, timeoutMs);
      } catch (error) {
        const failure =
          error instanceof ApiError
            ? error
            : new ApiError("INTERNAL", describe(error));
        lastError = failure;
        if (cancelled()) {
          throw failure;
        }
        if (!failure.retryable || attempt === this.attempts) {
          throw failure;
        }
        const fromServer = failure.retryAfterSeconds;
        const backoff = Math.min(
          this.maxDelayMs,
          this.baseDelayMs * 2 ** (attempt - 1) * (0.5 + this.random()),
        );
        const waitMs =
          fromServer !== null
            ? Math.min(this.maxDelayMs, fromServer * 1000)
            : backoff;
        await this.sleep(waitMs);
      }
    }
    throw lastError ?? new ApiError("INTERNAL", "no attempt was made");
  }

  private async once(
    url: string,
    signal?: AbortSignal,
    requestedTimeoutMs?: number,
  ): Promise<unknown> {
    if (signal?.aborted === true) {
      throw new ApiError("TIMEOUT", "the caller cancelled the request");
    }
    const controller = new AbortController();
    const timeoutMs = requestedTimeoutMs ?? this.timeoutMs;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    if (signal !== undefined) {
      signal.addEventListener("abort", () => controller.abort(), {
        once: true,
      });
    }
    let response: Response;
    try {
      response = await this.fetchImpl(url, { signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ApiError("TIMEOUT", `no answer within ${timeoutMs}ms`);
      }
      throw new ApiError("NETWORK", describe(error));
    } finally {
      clearTimeout(timeout);
    }
    const body = await this.readJson(response);
    if (!response.ok) {
      const parsed = safeErrorBody(body);
      throw new ApiError(parsed.code, parsed.detail, {
        status: response.status,
        retryAfterSeconds: retryAfterSeconds(response.headers),
      });
    }
    if (body === null) {
      throw new ApiError("CONTRACT", "the answer was not JSON");
    }
    return body;
  }

  private async readJson(response: Response): Promise<unknown> {
    try {
      const text = await response.text();
      return text.length === 0 ? null : JSON.parse(text);
    } catch {
      return null;
    }
  }
}

function safeErrorBody(raw: unknown): { code: ErrorCategory; detail: string } {
  try {
    return parseErrorBody(raw);
  } catch {
    return { code: "INTERNAL", detail: "the service sent no usable error body" };
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
