/* eslint-disable @typescript-eslint/no-explicit-any -- untyped JSON from score-node / the oracle, shaped at the point of use */
/**
 * The app on the real backend: score-node (engine, read model, relayer) + the oracle (listings,
 * rounds, faucet). Implements the same ProtocolClient as the mock, so every screen works unchanged.
 * Amounts arrive in base units (6 decimals; prices × 10⁹) and leave here as plain numbers.
 */
import {
  BOND_PRICE,
  LAUNCH_PRICE,
  LEAGUE_NAMES,
  PLAYERS,
  PLAYERS_BY_ID,
  POOL_OPEN_PRICE,
  PROTOCOL_CONFIG,
  RESTRICTED_COUNTRIES,
  S_MAX,
  bookTick,
  gridBook,
  tickFits,
  competitionsFor,
  emptyPoints,
  holdAgeDays,
  quoteClaim,
  quoteCurveBuy,
  sellTaxRate,
  totalPoints,
  type ClaimMode,
} from "@score/core";
import { isAddress } from "@solana/kit";
import { ApiError, NodeApi, type ScoreSigner } from "@/lib/score-api/node";
import { addressBytes } from "@/lib/score-api/node";
import { ProtocolError, type ProtocolErrorCode } from "../errors";
import { applyView, type PatchableView, type ViewPatch } from "../live-patch";
import { uniqueIds } from "./row-ids";
import { configView } from "../mock/views";
import { loadJson, removeKey, saveJson } from "../storage";
import type {
  ActivityItem,
  ActivityKind,
  BoardView,
  ClaimableView,
  FundsClient,
  FundsView,
  HolderRow,
  LimitOrder,
  LiquidityQuote,
  LpPositionView,
  MatchEventView,
  PlayerDetail,
  PlayerFilter,
  PlayerId,
  PlayerSummary,
  Portfolio,
  PositionView,
  PricePoint,
  PriceRange,
  ProtocolClient,
  ProtocolConfigView,
  ProtocolEvent,
  ProtocolStats,
  Quote,
  RoundResult,
  RoundState,
  SignInInput,
  TradeRecord,
  TxResult,
  Unsubscribe,
  UserSession,
  ValuePoint,
  ValueRange,
} from "../types";

const M = 1e6; // base units per USDC / token
const PX = 1e9; // price scale
const SLIPPAGE = 0.01;
/**
 * A buy or sell trades on the quote the screen is showing if it's this recent. Older, or none, and it
 * quotes again first. Either way the order carries a minimum it must get (SLIPPAGE), so a price
 * that moved since is refused by the engine, never filled worse.
 */
const QUOTE_REUSE_MS = 10_000;
const SESSION_KEY = "score:session:devnet:v1";
const BURNER_KEY = "score:burner:v1";

const usd = (micro: number | null | undefined) => (micro ?? 0) / M;
const tok = (base: number | null | undefined) => (base ?? 0) / M;
const px = (p: number | null | undefined) => (p ?? 0) / PX;
const fmtUsd = (n: number) =>
  `$${n.toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 })}`;
const fmtTok = (n: number) =>
  n.toLocaleString("en-US", { maximumFractionDigits: n < 100 ? 2 : 0 });
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ backend shapes

interface MarketRow {
  player: number;
  state: "launching" | "bonded";
  listedTs: number | null;
  bondedTs: number | null;
  sold: number;
  raised: number;
  threshold: number;
  minted: number;
  reserveLeft: number;
  px: number;
  px24: number;
  volume24h: number;
  poolUsdc: number | null;
  poolTokens: number | null;
  protocolTokens: number;
  sparkline: number[];
}
interface MarketDetail extends MarketRow {
  bids: { px: number; usdc: number; orders: number }[];
  asks: { px: number; tokens: number; orders: number }[];
  holders: { user: string; tokens: number; lp: boolean; mine: boolean }[];
  holderCount: number;
  protocolShare: number;
  activeLiquidity: string | null;
  trades: TradeRow[];
  dividends: {
    round: number;
    payout: number;
    circulating: number;
    ts: number;
  }[];
  dividendsPaid: number;
}
interface TradeRow {
  id: number;
  player: number;
  user: string;
  side: "buy" | "sell";
  venue: "curve" | "pool";
  usdc: number;
  tokens: number;
  fee: number;
  ts: number;
  mine: boolean;
}
interface UserView {
  seq: number;
  /** Last command nonce the read model has seen for this user. */
  nonce: number;
  free: number;
  locked: number;
  inOrders: number;
  value: number;
  positionsValue: number;
  lpValue: number;
  fees: number;
  dividends: number;
  deposits: number;
  withdrawals: number;
  realized: number;
  positions: {
    player: number;
    amount: number;
    locked: number;
    entryTs: number;
    capBought: number;
    cost: number;
    costTokens: number;
    realized: number;
    px: number;
  }[];
  lps: {
    id: number;
    player: number;
    liquidity: string;
    share: number;
    tokens: number;
    usdc: number;
    feeTokens: number;
    feeUsdc: number;
    value: number;
    deposited: number;
    entryPx: number;
    entryTs: number;
  }[];
  orders: {
    id: number;
    player: number;
    side: "buy" | "sell";
    px: number;
    remaining: number;
  }[];
  claims: {
    round: number;
    player: number;
    amount: number;
    electionPx: number | null;
  }[];
  activity: {
    id: string;
    seq: number;
    ts: number;
    kind: string;
    player: number | null;
    usdc: number;
    tokens: number;
    detail: string;
  }[];
}
/** score-node's "user" stream event: the numbers a waiting action needs. */
interface UserEvent {
  user: string;
  seq: number;
  free?: number;
  nonce?: number;
  deposits?: number;
  withdrawals?: number;
}
interface OraclePlayer {
  id: string;
  engineId: number;
  listed: boolean;
  launchAt: number | null;
  listedAt: number | null;
  avgScore: number;
  form: PlayerDetail["form"];
  lastScore: number | null;
  lastBoardRank: number | null;
  liveScore: number | null;
  playsThisWindow: boolean;
}
type OracleRound = Omit<RoundState, "my"> & { payouts: Record<string, number>; seq?: number };

const EARLY_KEPT = 16;
/** The oracle beats every 20 s; this much silence means its socket is dead. */
export const ORACLE_SILENT_MS = 45_000;

/**
 * The round to hold once a load returns. A load can land after patches newer than it: if any patch was
 * applied while it was in flight (so it is the same oracle, whose `seq` only grows) and the held round is
 * past it, the held round stands; going back would undo what is already on screen (a goal vanishing
 * for a second). Otherwise the load wins (`seq` restarts with the oracle), with any patches that
 * arrived ahead of it chained on.
 */
export function settleLoad(held: OracleRound | null, loaded: OracleRound, patchedInFlight: boolean, early: ViewPatch[]): OracleRound {
  if (held && patchedInFlight && held.round === loaded.round && (held.seq ?? 0) > (loaded.seq ?? 0)) return held;
  let v = loaded;
  for (const p of [...early].sort((a, b) => a.from - b.from)) {
    const n = applyView(v as unknown as PatchableView, p);
    if (n) v = n as unknown as OracleRound;
  }
  return v;
}
interface OracleResult {
  round: number;
  windowLabel: string;
  kind: "league" | "ucl";
  settledAt: number;
  pool: number;
  bps: number;
  effectiveRate: number;
  boards: BoardView[];
  payouts: Record<string, number>;
}
interface QuoteOut {
  ok: boolean;
  error?: string;
  outcome?: any;
  pxBefore: number;
  pxAfter?: number;
  curve?: boolean;
  graduated?: boolean;
  capBought?: number;
  held?: number;
  entryTs?: number;
  tokensIn?: number;
  swap?: any;
  share?: number;
  maxTokens?: number;
  needTokens?: number;
  liquidity?: string;
}

// ------------------------------------------------------------------ errors

function engineError(
  code: string | null | undefined,
  ctx: { ticker?: string } = {}
): ProtocolError {
  const t = ctx.ticker ? `$${ctx.ticker}` : "tokens";
  const map: Record<string, [ProtocolErrorCode, string]> = {
    InsufficientFunds: [
      "INSUFFICIENT_USDC",
      "Not enough USDC in your balance.",
    ],
    InsufficientTokens: ["INSUFFICIENT_TOKENS", `You don't hold enough ${t}.`],
    Slippage: [
      "INVALID_AMOUNT",
      "The price moved before your order landed. Check the new quote and try again.",
    ],
    AccountLimit: [
      "CAP_PER_ACCOUNT",
      "You've reached the 240,000-token launch limit for this player.",
    ],
    PurchaseLimit: [
      "CAP_PER_PURCHASE",
      "Launch limit: 240,000 tokens per purchase.",
    ],
    WrongState: [
      "ALREADY_BONDED",
      "This player's market just changed (it may have bonded). Try again.",
    ],
    Paused: [
      "NETWORK",
      "Trading is paused for a moment. Deposits, withdrawals and claims still work.",
    ],
    NoFill: ["INSUFFICIENT_LIQUIDITY", "Nothing fills at that size or price."],
    TooManyOrders: [
      "INVALID_AMOUNT",
      "You have the most open orders allowed. Cancel one first.",
    ],
    TooManyPositions: [
      "INVALID_AMOUNT",
      "You have the most liquidity positions allowed.",
    ],
    BadAmount: [
      "INVALID_AMOUNT",
      "That amount is too small. Orders and liquidity start at $1.",
    ],
    BadPrice: ["INVALID_AMOUNT", "That limit price isn't allowed."],
    WouldCross: ["INVALID_AMOUNT", "That price would trade right away."],
    NothingToClaim: ["NOTHING_TO_CLAIM", "Nothing left to claim."],
    ReserveLow: [
      "INSUFFICIENT_LIQUIDITY",
      "The player's token reserve is too low for a token claim. Take USDC instead.",
    ],
    UnknownPlayer: ["NOT_LAUNCHED", "This player hasn't launched yet."],
    UnknownPosition: [
      "INSUFFICIENT_SHARES",
      "That liquidity position is gone.",
    ],
    UnknownOrder: ["NOT_FOUND", "That order already filled or was cancelled."],
    NotOwner: ["NOT_FOUND", "That isn't yours."],
    BadNonce: [
      "NETWORK",
      "Another tab sent an order at the same moment. Try again.",
    ],
    BadSignature: [
      "NOT_SIGNED_IN",
      "Your wallet signature didn't check out. Sign in again.",
    ],
    NETWORK: [
      "NETWORK",
      "Can't reach the score server. Check your connection and try again.",
    ],
  };
  const hit = code ? map[code] : undefined;
  return hit
    ? new ProtocolError(hit[0], hit[1])
    : new ProtocolError(
        "NETWORK",
        "Something went wrong on the server. Try again."
      );
}

/**
 * How long an action took, click to result, kept on `window.__scoreTimings` (last 50) and printed
 * when `localStorage.scoreTiming = "1"`. For measuring the app as a user feels it.
 */
function timing(label: string, t0: number): void {
  if (typeof window === "undefined") return;
  const ms = Math.round(performance.now() - t0);
  const w = window as unknown as {
    __scoreTimings?: { label: string; ms: number; at: number }[];
  };
  const list = (w.__scoreTimings ??= []);
  list.push({ label, ms, at: Date.now() });
  if (list.length > 50) list.shift();
  try {
    if (localStorage.getItem("scoreTiming") === "1")
      console.info(`[score] ${label}: ${ms} ms`);
  } catch {
    // storage blocked: the list above still has it
  }
}

function rethrow(e: unknown, ctx: { ticker?: string } = {}): never {
  if (e instanceof ProtocolError) throw e;
  if (e instanceof ApiError) {
    if (e.code) throw engineError(e.code, ctx);
    if (e.status === 409)
      throw new ProtocolError(
        "NETWORK",
        "The protocol is closed (exit mode). Withdraw on-chain from the docs page."
      );
    if (e.status === 503) throw new ProtocolError("NETWORK", e.message);
    throw new ProtocolError(
      "NETWORK",
      e.message || "Something went wrong. Try again."
    );
  }
  if (e instanceof Error && /reject|denied|cancel/i.test(e.message))
    throw new ProtocolError("INVALID_AMOUNT", "You cancelled the signature.");
  throw new ProtocolError(
    "NETWORK",
    e instanceof Error ? e.message : "Something went wrong. Try again."
  );
}

// ------------------------------------------------------------------ client

export interface ApiClientOptions {
  node: string;
  oracle: string;
  /** No Privy: use a test key kept in this browser. */
  burner: boolean;
  /** Read-only replicas in other regions; reads and the live stream use the fastest (`replica.rs`). */
  readers?: string[];
}

export class ApiProtocolClient implements ProtocolClient {
  readonly mode = "devnet" as const;
  readonly node: NodeApi;
  private oracle: string;
  private listeners = new Set<(e: ProtocolEvent) => void>();
  private signer: ScoreSigner | null = null;
  private signerWaiters: ((s: ScoreSigner) => void)[] = [];
  private session: UserSession | null = null;
  private accessToken: (() => Promise<string | null>) | null = null;
  /** Highest log sequence number our own commands reached: reads wait for the read model to catch up. */
  private seenSeq = 0;
  private ids = new Map<string, number>();
  private slugs = new Map<number, string>();
  private oraclePlayers = new Map<string, OraclePlayer>();
  private oracleAt = 0;
  private markets = new Map<number, MarketRow>();
  /** The last full read of each market, so a streamed price can redraw its book without another fetch. */
  private details = new Map<number, MarketDetail>();
  /** Each book's price grid, kept while it still fits so the ladder doesn't re-grid as the price drifts. */
  private ticks = new Map<number, number>();
  private lastRound: OracleRound | null = null;
  /** The round as the oracle sent it (server clock), which its patches apply to; and the clock skew. */
  private rawRound: OracleRound | null = null;
  private skew = 0;
  /** Round patches applied so far, and ones that arrived ahead of the round held (kept for the next load). */
  private patchesApplied = 0;
  private early: ViewPatch[] = [];
  /** Your part of the last round read: kept so a live patch can be priced without fetching it again. */
  private myBase: { round: number; snapshotTaken: boolean; signedIn: boolean; players: Omit<RoundState["my"]["players"][number], "provisionalUsd" | "playing">[] } | null = null;
  private user: UserView | null = null;
  private sockets: WebSocket[] = [];
  private running = false;
  /** Bumped on stop(): a socket from an earlier start never reconnects or reports. */
  private gen = 0;
  private stoppedOnce = false;
  private settling = new Map<
    number,
    { pool: number; timer: ReturnType<typeof setTimeout> }
  >();
  private funding = false;
  /** Pushed "user" events for the signed-in user, for actions waiting on them (no polling). */
  private userWaiters = new Set<(m: UserEvent) => void>();
  /** Pushed landing / failure of our relayed transactions, by signature. */
  private txWaiters = new Map<string, (status: string) => void>();
  /** The quotes the screen is showing, so a click trades on them without asking again. */
  private quotes = new Map<string, { at: number; q: Quote }>();

  constructor(private opts: ApiClientOptions) {
    this.node = new NodeApi(opts.node);
    this.oracle = opts.oracle;
    this.session = loadJson<UserSession>(
      SESSION_KEY,
      (v): v is UserSession =>
        !!v && typeof (v as UserSession).address === "string"
    );
    if (opts.burner && this.session)
      void this.burnerSigner().then((s) => this.setSigner(s));
  }

  // ------------------------------------------------------------ wiring

  /** The wallet that signs for the session (Privy's, Phantom's, or the dev burner). */
  setSigner(s: ScoreSigner | null): void {
    this.signer = s;
    if (s) {
      for (const w of this.signerWaiters.splice(0)) w(s);
    }
  }
  setAccessToken(f: (() => Promise<string | null>) | null): void {
    this.accessToken = f;
  }
  private async needSigner(waitMs = 8_000): Promise<ScoreSigner> {
    if (!this.session)
      throw new ProtocolError("NOT_SIGNED_IN", "Sign in to trade.");
    if (this.signer && this.signer.address === this.session.address)
      return this.signer;
    // Privy restores its wallet a moment after load (and creates it on a first sign-in): wait for it.
    const s = await Promise.race([
      new Promise<ScoreSigner>((ok) => this.signerWaiters.push(ok)),
      sleep(waitMs).then(() => null),
    ]);
    if (!s || s.address !== this.session.address)
      throw new ProtocolError(
        "NOT_SIGNED_IN",
        "Your wallet isn't connected. Sign in again."
      );
    return s;
  }

  private async burnerSigner(): Promise<ScoreSigner> {
    const { createKeyPairSignerFromBytes, createKeyPairFromPrivateKeyBytes } =
      await import("@solana/kit");
    const { keypairSigner } = await import("@/lib/score-api/node");
    let bytes = loadJson<number[]>(
      BURNER_KEY,
      (v): v is number[] => Array.isArray(v) && v.length === 64
    );
    if (!bytes) {
      const seed = crypto.getRandomValues(new Uint8Array(32));
      const kp = await createKeyPairFromPrivateKeyBytes(seed, true);
      const pub = new Uint8Array(
        await crypto.subtle.exportKey("raw", kp.publicKey)
      );
      bytes = [...seed, ...pub];
      saveJson(BURNER_KEY, bytes);
    }
    return keypairSigner(
      await createKeyPairSignerFromBytes(new Uint8Array(bytes))
    );
  }

  private emit(e: ProtocolEvent): void {
    for (const l of this.listeners) l(e);
  }

  subscribe(handler: (e: ProtocolEvent) => void): Unsubscribe {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const gen = this.gen;
    // The live stream comes from wherever reads go: the nearest replica once one is picked.
    void this.pickReader().finally(() =>
      this.connect(
        () => `${this.node.readUrl.replace(/^http/, "ws")}/v1/view/stream`,
        (m) => this.onNodeEvent(m),
        gen
      )
    );
    this.connect(
      `${this.oracle.replace(/^http/, "ws")}/v1/stream`,
      (m) => this.onOracleEvent(m),
      gen,
      0,
      ORACLE_SILENT_MS
    );
    // Back from a hidden tab: prices and rounds moved on while we weren't listening.
    if (this.stoppedOnce) this.emit({ type: "session" });
  }

  private readerPick: Promise<void> | null = null;
  private readerAt = 0;
  /** Sockets closed on purpose to move to another node: they reconnect without a notice. */
  private moving = new WeakSet<WebSocket>();

  /**
   * Read from the fastest node: each replica (and the primary) answers `/v1/view/head` twice, the
   * second timed on a warm connection. A replica only takes reads if it's clearly faster and
   * current (a replica behind the primary answers 503). Re-checked every 10 minutes, and a minute
   * after a replica fails.
   */
  private pickReader(): Promise<void> {
    const replicas = this.opts.readers ?? [];
    if (!replicas.length || typeof fetch === "undefined")
      return Promise.resolve();
    if (this.readerPick && Date.now() - this.readerAt < 10 * 60_000)
      return this.readerPick;
    this.readerAt = Date.now();
    this.node.onReaderDown = () => {
      // Reads already went back to the primary; move the stream too, and look again in a minute.
      this.readerAt = Date.now() - 9 * 60_000;
      this.restream();
    };
    const probe = async (u: string): Promise<number> => {
      try {
        await fetch(`${u}/v1/view/head`, {
          signal: AbortSignal.timeout(2_000),
        });
        const t = performance.now();
        const r = await fetch(`${u}/v1/view/head`, {
          signal: AbortSignal.timeout(2_000),
        });
        return r.ok ? performance.now() - t : Infinity;
      } catch {
        return Infinity;
      }
    };
    const before = this.node.readUrl;
    this.readerPick = (async () => {
      const all = [this.opts.node, ...replicas];
      const ms = await Promise.all(all.map(probe));
      let best = 0;
      ms.forEach((t, i) => {
        if (t < ms[best]!) best = i;
      });
      // Writes go to the primary anyway: a replica has to save real time to be worth it.
      this.node.setReader(
        best > 0 && ms[best]! + 25 < ms[0]! ? all[best]! : null
      );
      if (typeof window !== "undefined")
        (window as unknown as { __scoreReader?: unknown }).__scoreReader = {
          url: this.node.readUrl,
          ms: Object.fromEntries(all.map((u, i) => [u, Math.round(ms[i]!)])),
        };
      if (this.node.readUrl !== before) this.restream();
    })();
    return this.readerPick;
  }

  /** Reconnect the node stream to wherever reads go now (quietly: it's a move, not a drop). */
  private restream(): void {
    const node = this.opts.node.replace(/^http/, "ws");
    const oracle = this.oracle.replace(/^http/, "ws");
    for (const s of this.sockets) {
      if (s.url.startsWith(oracle)) continue;
      if (s.url.startsWith(node) && this.node.readUrl === this.opts.node)
        continue;
      this.moving.add(s);
      s.close();
    }
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.stoppedOnce = true;
    this.gen++;
    for (const s of this.sockets.splice(0)) s.close();
  }

  /**
   * `silentMs`: a stream that beats (the oracle's, every 20 s) and has said nothing for this long is
   * dead without having closed (a Wi-Fi switch, a laptop lid): drop it and reconnect.
   */
  private connect(
    target: string | (() => string),
    onMsg: (m: any) => void,
    gen: number,
    attempt = 0,
    silentMs = 0
  ): void {
    if (!this.running || gen !== this.gen || typeof WebSocket === "undefined")
      return;
    const url = typeof target === "string" ? target : target();
    const ws = new WebSocket(url);
    this.sockets.push(ws);
    let opened = false;
    let heardAt = Date.now();
    let dropped = false;
    const watch = silentMs
      ? setInterval(() => {
          if (!opened || dropped || Date.now() - heardAt < silentMs) return;
          dropped = true;
          ws.close();
          lost(); // its close event may take as long as the network does
        }, Math.min(5_000, silentMs / 3))
      : null;
    ws.onopen = () => {
      if (gen !== this.gen) return ws.close();
      opened = true;
      heardAt = Date.now();
      // Back after a drop: anything may have changed while we were away.
      if (attempt > 0) {
        this.emit({ type: "connection", online: true });
        this.emit({ type: "session" });
      }
    };
    ws.onmessage = (m) => {
      if (gen !== this.gen || dropped) return;
      heardAt = Date.now();
      try {
        onMsg(JSON.parse(String(m.data)));
      } catch {
        // ignore malformed
      }
    };
    ws.onclose = () => {
      if (dropped) return; // already reconnecting (see `watch`)
      lost();
    };
    const lost = () => {
      if (watch) clearInterval(watch);
      this.sockets = this.sockets.filter((s) => s !== ws);
      if (!this.running || gen !== this.gen) return;
      if (this.moving.has(ws)) {
        // Moved to another node: reconnect now, and refetch what may have changed in between.
        this.connect(target, onMsg, gen, 0, silentMs);
        this.emit({ type: "session" });
        return;
      }
      // Say "reconnecting" only when a stream we had actually been reading drops. A socket that
      // never opened (a slow first connect, a devnet blip) retries quietly: the app still reads
      // everything over HTTP, so a notice then is noise, not news.
      if (opened) this.emit({ type: "connection", online: false });
      setTimeout(
        () => this.connect(target, onMsg, gen, attempt + 1, silentMs),
        Math.min(10_000, 500 * 2 ** Math.min(attempt, 5))
      );
    };
  }

  private me(): string | null {
    return this.session?.address ?? null;
  }

  private onNodeEvent(m: any): void {
    const id =
      typeof m.player === "number" ? this.slugs.get(m.player) : undefined;
    switch (m.type) {
      case "trade": {
        if (!id) return;
        this.emit({
          type: "trade",
          trade: this.tradeOf({ ...m, id: m.seq, mine: m.user === this.me() }),
        });
        return;
      }
      case "market":
      case "listed": {
        if (!id) return;
        // A trade moved the pool: redraw the book and price from the streamed price now (the swap leaves the
        // active liquidity alone), and let the full refetch catch up behind it.
        const d = this.details.get(m.player);
        // Any quote for this player was priced before this move: the next order quotes afresh.
        if (m.type === "market")
          for (const k of this.quotes.keys())
            if (k.includes(`:${id}:`)) this.quotes.delete(k);
        if (
          m.type === "market" &&
          d &&
          typeof m.px === "number" &&
          m.px > 0 &&
          m.px !== d.px
        ) {
          const next = { ...d, px: m.px };
          this.emit({
            type: "tick",
            playerId: id,
            price: px(m.px),
            book: this.bookOf(m.player, next),
          });
        }
        this.emit({ type: "market", playerIds: [id] });
        return;
      }
      case "bonded":
        if (id)
          this.emit({
            type: "bonded",
            playerId: id,
            mine: m.user === this.me(),
            split: {
              pool: usd(m.split?.pool),
              vault: usd(m.split?.vault),
              treasury: usd(m.split?.treasury),
            },
          });
        return;
      case "fill":
        if (id && m.user === this.me()) {
          const order: LimitOrder = {
            id: `fill-${m.seq}`,
            playerId: id,
            ticker: PLAYERS_BY_ID[id]?.ticker ?? id,
            side: m.side,
            price: m.tokens > 0 ? m.usdc / m.tokens : 0,
            usdc: usd(m.usdc),
            tokens: tok(m.tokens),
            createdAt: Date.now(),
          };
          this.emit({
            type: "order-filled",
            order,
            summary: `${m.side === "buy" ? "Bought" : "Sold"} ${fmtTok(tok(m.tokens))} $${order.ticker} for ${fmtUsd(usd(m.usdc))}`,
          });
        }
        return;
      case "user":
        if (m.user === this.me()) {
          if (typeof m.nonce === "number")
            this.node.noteNonce(m.user, BigInt(m.nonce));
          for (const w of this.userWaiters) w(m);
          this.emit({ type: "user" });
        }
        return;
      case "tx":
        this.txWaiters.get(m.sig)?.(m.status);
        return;
      case "credited": {
        const mine = Array.isArray(m.users) && m.users.includes(this.me());
        const s = this.settling.get(m.round);
        if (s) {
          clearTimeout(s.timer);
          this.settling.delete(m.round);
          void this.settledFor(m.round, s.pool, mine);
        } else if (mine) {
          this.emit({ type: "user" });
        }
        return;
      }
      case "resync":
        this.emit({ type: "session" });
        return;
    }
  }

  private async settledFor(
    round: number,
    pool: number,
    mine: boolean
  ): Promise<void> {
    let myDividends = 0;
    if (mine && this.me()) {
      const res = await this.node
        .get<{ round: number; mine: { player: number; amount: number }[] }[]>(
          `/v1/view/results?limit=3&user=${this.me()}`
        )
        .catch(() => []);
      myDividends = usd(
        res
          .find((r) => r.round === round)
          ?.mine.reduce((a, x) => a + x.amount, 0) ?? 0
      );
    }
    this.emit({ type: "settled", round, pool, myDividends });
  }

  private onOracleEvent(m: any): void {
    switch (m.type) {
      case "phase":
        this.emit({ type: "phase", round: m.round, phase: m.phase });
        return;
      case "match":
        // The round itself moves by patch (below); this only feeds the toasts and the player list.
        this.emit({ type: "match", events: m.events as MatchEventView[], patched: true });
        return;
      case "round":
        this.onRoundPatch(m.patch as ViewPatch);
        return;
      case "snapshot":
        void this.myKickoffTokens(m.round).then((myTokens) =>
          this.emit({ type: "snapshot", round: m.round, myTokens })
        );
        return;
      case "launched":
        this.oracleAt = 0;
        this.emit({ type: "launched", playerIds: m.playerIds });
        return;
      case "settled": {
        // Dividends are credited once the batch moving them is final on Solana (~1–3 s later).
        const timer = setTimeout(() => {
          this.settling.delete(m.round);
          void this.settledFor(m.round, m.pool, false);
        }, 20_000);
        this.settling.set(m.round, { pool: m.pool, timer });
        this.oracleAt = 0;
        return;
      }
      case "clock":
        this.emit({ type: "clock" });
        return;
      case "beat":
        // Patches arrive in order on this socket, so a beat ahead of the round held means one was lost.
        if (this.rawRound && m.round === this.rawRound.round && m.seq > (this.rawRound.seq ?? 0)) this.emit({ type: "clock" });
        return;
    }
  }

  private async myKickoffTokens(round: number): Promise<number> {
    const me = this.me();
    if (!me) return 0;
    const snap = await this.node
      .get<{ players: { mine: number }[] } | null>(
        `/v1/view/rounds/${round}/snapshot?user=${me}`
      )
      .catch(() => null);
    return tok(snap?.players.reduce((a, p) => a + p.mine, 0) ?? 0);
  }

  // ------------------------------------------------------------ registry + markets

  private async loadOracle(force = false): Promise<void> {
    if (
      !force &&
      this.oraclePlayers.size &&
      Date.now() - this.oracleAt < 15_000
    )
      return;
    const r = await fetch(`${this.oracle}/v1/players`).then(
      (x) =>
        x.json() as Promise<{
          ids: Record<string, number>;
          players: OraclePlayer[];
        }>
    );
    this.ids = new Map(Object.entries(r.ids));
    this.slugs = new Map(Object.entries(r.ids).map(([k, v]) => [v, k]));
    this.oraclePlayers = new Map(r.players.map((p) => [p.id, p]));
    this.oracleAt = Date.now();
  }

  private engineId(id: PlayerId): number {
    const n = this.ids.get(id);
    if (n === undefined)
      throw new ProtocolError("NOT_FOUND", `No player "${id}".`);
    return n;
  }

  private after(): string {
    return this.seenSeq ? `after=${this.seenSeq}` : "";
  }

  private marketsLoad: { at: number; seq: number; p: Promise<void> } | null =
    null;
  /** All markets. Concurrent and back-to-back reads (one per player list on screen) share one request. */
  private loadMarkets(): Promise<void> {
    const hit = this.marketsLoad;
    if (hit && hit.seq >= this.seenSeq && Date.now() - hit.at < 250)
      return hit.p;
    const p = this.node
      .get<{ markets: MarketRow[] }>(`/v1/view/markets?${this.after()}`)
      .then((r) => {
        this.markets = new Map(r.markets.map((m) => [m.player, m]));
      });
    this.marketsLoad = { at: Date.now(), seq: this.seenSeq, p };
    p.catch(() => (this.marketsLoad = null));
    return p;
  }

  private async loadRound(): Promise<OracleRound> {
    const t0 = Date.now();
    const applied0 = this.patchesApplied;
    const res = await fetch(`${this.oracle}/v1/round`);
    const r = (await res.json()) as OracleRound & { serverNow?: number };
    const serverNow = Number(res.headers.get("x-server-now")) || r.serverNow;
    // Countdowns run on this device's clock: shift the server's times by the difference.
    if (serverNow) {
      const skew = (t0 + Date.now()) / 2 - serverNow;
      this.skew = Math.abs(skew) > 1_000 ? skew : 0;
    }
    delete r.serverNow;
    const held = settleLoad(this.rawRound, r, this.patchesApplied !== applied0, this.early);
    // Patches chained on here count as applied: a load still in flight from before them must not undo them.
    if (held !== this.rawRound && (held.seq ?? 0) > (r.seq ?? 0)) this.patchesApplied++;
    this.rawRound = held;
    this.early = [];
    this.lastRound = this.deskew(this.rawRound);
    return this.lastRound;
  }

  private deskew(r: OracleRound): OracleRound {
    return this.skew ? { ...r, phaseStartedAt: r.phaseStartedAt + this.skew, phaseEndsAt: r.phaseEndsAt + this.skew } : r;
  }

  /**
   * A live round patch from the oracle: applied to the held round, re-priced against your kickoff
   * holdings and handed to the cache, with no request. Anything out of step (a missed patch, a phase
   * change, no round held yet) falls back to one refetch.
   */
  private onRoundPatch(patch: ViewPatch): void {
    const next = this.rawRound ? applyView(this.rawRound as unknown as PatchableView, patch) : null;
    if (!next) {
      // Ahead of the round held (one missed, or a load in flight): keep it for the load to chain on.
      if (!this.rawRound || patch.from > (this.rawRound.seq ?? 0)) this.early = [...this.early, patch].slice(-EARLY_KEPT);
      if (this.rawRound) this.emit({ type: "clock" });
      return;
    }
    this.patchesApplied++;
    this.rawRound = next as unknown as OracleRound;
    this.lastRound = this.deskew(this.rawRound);
    const base = this.myBase;
    const snapshotTaken = this.lastRound.phase !== "open";
    if (!base || base.round !== this.lastRound.round || base.snapshotTaken !== snapshotTaken || base.signedIn !== !!this.me()) {
      this.emit({ type: "clock" });
      return;
    }
    this.emit({ type: "round", round: this.compose(this.lastRound, base) });
  }

  /**
   * Your view. Reads that land together (the player, the portfolio and the round all want it) share one request,
   * and a result under a second old is reused unless you've acted since (`seenSeq` moved), so a busy market
   * doesn't multiply it.
   */
  private userLoad: {
    at: number;
    seq: number;
    me: string;
    p: Promise<UserView>;
  } | null = null;
  private async loadUser(): Promise<UserView | null> {
    const me = this.me();
    if (!me) return (this.user = null);
    const hit = this.userLoad;
    if (
      hit &&
      hit.me === me &&
      hit.seq >= this.seenSeq &&
      Date.now() - hit.at < 1_000
    )
      return hit.p;
    const p = this.node
      .get<UserView>(`/v1/view/users/${me}?${this.after()}`)
      .then((u) => {
        this.user = u;
        // The next order then signs without asking the server for a nonce.
        if (typeof u.nonce === "number")
          this.node.noteNonce(me, BigInt(u.nonce));
        return u;
      });
    this.userLoad = { at: Date.now(), seq: this.seenSeq, me, p };
    p.catch(() => {
      if (this.userLoad?.p === p) this.userLoad = null;
    });
    return p;
  }

  /**
   * The listings and the market list every read builds on. Reads other than the market list itself use the copy
   * already here when it is under 30 s old and you haven't acted since (refreshing it in the background once it is
   * over 2 s old), so a player switch is one round trip, not the 57 kB list and then the player. Streamed prices are
   * patched into the screen separately (`tick`), so a few seconds' lag here only touches 24 h figures.
   */
  private async base(fresh = false): Promise<void> {
    const hit = this.marketsLoad;
    const age = hit ? Date.now() - hit.at : Infinity;
    if (
      !fresh &&
      this.markets.size &&
      hit &&
      hit.seq >= this.seenSeq &&
      age < 30_000
    ) {
      if (age > 2_000) void this.loadMarkets().catch(() => {});
      await this.loadOracle().catch(rethrow);
      return;
    }
    await Promise.all([this.loadOracle(), this.loadMarkets()]).catch(rethrow);
  }

  private statusOf(id: PlayerId): PlayerSummary["status"] {
    const m = this.markets.get(this.ids.get(id) ?? -1);
    return !m ? "scheduled" : m.state === "bonded" ? "trading" : "launching";
  }

  private summaryOf(id: PlayerId): PlayerSummary {
    const pr = PLAYERS_BY_ID[id]!;
    const o = this.oraclePlayers.get(id);
    const m = this.markets.get(this.ids.get(id) ?? -1);
    const status = this.statusOf(id);
    const price = m ? px(m.px) : LAUNCH_PRICE;
    const p24 = m ? px(m.px24) : price;
    return {
      id,
      name: pr.name,
      ticker: pr.ticker,
      club: pr.club,
      country: pr.country,
      age: pr.age,
      league: pr.league,
      leagueName: LEAGUE_NAMES[pr.league],
      position: pr.position,
      avgScore: o?.avgScore ?? pr.avgScore,
      inUcl: pr.inUcl,
      status,
      launchAt: m ? (m.listedTs ?? 0) * 1000 : (o?.launchAt ?? null),
      bondedAt: m?.bondedTs ? m.bondedTs * 1000 : null,
      price,
      change24h: p24 > 0 ? price / p24 - 1 : 0,
      volume24h: usd(m?.volume24h),
      raised: m
        ? m.state === "bonded"
          ? PROTOCOL_CONFIG.curve.bondThresholdUsdc
          : usd(m.raised)
        : 0,
      bondProgress: !m
        ? 0
        : m.state === "bonded"
          ? 1
          : Math.min(1, m.raised / m.threshold),
      marketCap: price * tok(m?.minted),
      liquidityUsd: m?.poolUsdc != null ? usd(m.poolUsdc) * 2 : null,
      sparkline: (m?.sparkline ?? []).map(px),
      lastScore: o?.lastScore ?? null,
      lastBoardRank:
        o?.lastBoardRank != null && o.lastBoardRank <= 5
          ? o.lastBoardRank
          : null,
      liveScore: o?.liveScore ?? null,
      playsThisWindow: o?.playsThisWindow ?? true,
    };
  }

  // ------------------------------------------------------------ reads

  async getConfig(): Promise<ProtocolConfigView> {
    return configView();
  }

  async listPlayers(filter?: PlayerFilter): Promise<PlayerSummary[]> {
    await this.base(true);
    const q = filter?.search?.trim().toLowerCase();
    return PLAYERS.map((p) => this.summaryOf(p.id))
      .filter(
        (x) =>
          !filter?.status ||
          filter.status === "all" ||
          x.status === filter.status
      )
      .filter(
        (x) =>
          !filter?.league ||
          filter.league === "all" ||
          x.league === filter.league
      )
      .filter(
        (x) =>
          !filter?.position ||
          filter.position === "all" ||
          x.position === filter.position
      )
      .filter(
        (x) =>
          !q ||
          x.name.toLowerCase().includes(q) ||
          x.ticker.toLowerCase().includes(q) ||
          x.club.toLowerCase().includes(q)
      );
  }

  private impactCache = new Map<
    string,
    { at: number; rows: PlayerDetail["impactLadder"] }
  >();
  private async impactLadder(n: number): Promise<PlayerDetail["impactLadder"]> {
    const key = String(n);
    const hit = this.impactCache.get(key);
    if (hit && Date.now() - hit.at < 8_000) return hit.rows;
    const sizes = [100, 500, 1_000, 5_000];
    const rows = await Promise.all(
      sizes.map(async (u) => {
        const [b, s] = await Promise.all([
          this.node.post<QuoteOut>("/v1/quote", {
            kind: "buy",
            player: n,
            usdc: u * M,
          }),
          this.node.post<QuoteOut>("/v1/quote", {
            kind: "sell",
            player: n,
            usdc: u * M,
          }),
        ]);
        const imp = (q: QuoteOut) =>
          q.ok && q.pxAfter && q.pxBefore
            ? Math.abs(q.pxAfter / q.pxBefore - 1)
            : NaN;
        return { usdc: u, buyImpact: imp(b), sellImpact: imp(s) };
      })
    ).catch(() => null);
    this.impactCache.set(key, { at: Date.now(), rows });
    return rows;
  }

  async getPlayer(id: PlayerId): Promise<PlayerDetail> {
    await this.base();
    const pr = PLAYERS_BY_ID[id];
    if (!pr || !this.ids.has(id))
      throw new ProtocolError("NOT_FOUND", `No player "${id}".`);
    const n = this.engineId(id);
    const summary = this.summaryOf(id);
    const listed = this.markets.has(n);
    // The impact ladder is eight quotes: a player read never waits for them. A fresh ladder is used if cached;
    // otherwise the read returns without one and the ladder, once quoted, asks for a re-read (which hits its cache).
    const cachedLadder = this.impactCache.get(String(n));
    const ladderFresh = !!cachedLadder && Date.now() - cachedLadder.at < 8_000;
    const [d, user, results] = await Promise.all([
      listed
        ? this.node
            .get<MarketDetail>(
              `/v1/view/markets/${n}?${this.after()}${this.me() ? `&user=${this.me()}` : ""}`
            )
            .catch(rethrow)
        : Promise.resolve(null),
      this.loadUser().catch(() => null),
      this.oracleResults(),
    ]);
    const o = this.oraclePlayers.get(id);
    const bondedNow = d?.state === "bonded";
    const ladder = bondedNow ? (cachedLadder?.rows ?? null) : null;
    if (bondedNow && !ladderFresh)
      void this.impactLadder(n)
        .then(() => this.emit({ type: "market", playerIds: [id] }))
        .catch(() => {});
    const sold = tok(d?.sold);
    const emitted = d ? 2_000_000 - tok(d.reserveLeft) : 0;
    const minted = tok(d?.minted);
    const inPool = tok(d?.poolTokens);
    const holding = user ? this.positionOf(user, id, n) : null;
    const lp = user ? this.lpOf(user, id, n) : null;
    const holders: HolderRow[] = [];
    if (d) {
      for (const h of d.holders) {
        const t = tok(h.tokens);
        holders.push({
          label: h.mine ? "You" : short(h.user),
          tokens: t,
          share: minted > 0 ? t / minted : 0,
          isYou: h.mine,
          kind: h.lp ? "lp" : "holder",
        });
      }
      const seed = tok(d.protocolTokens);
      if (seed > 0)
        holders.push({
          label: "Pool · locked protocol seed",
          tokens: seed,
          share: minted > 0 ? seed / minted : 0,
          isYou: false,
          kind: "protocol",
        });
      holders.sort((a, b) => b.tokens - a.tokens);
    }
    const labels = new Map(results.map((r) => [r.round, r.windowLabel]));
    return {
      ...summary,
      competitions: competitionsFor(pr),
      curve: {
        sold: bondedNow ? S_MAX : sold,
        raised: bondedNow
          ? PROTOCOL_CONFIG.curve.bondThresholdUsdc
          : usd(d?.raised),
        threshold: PROTOCOL_CONFIG.curve.bondThresholdUsdc,
        sMax: S_MAX,
        spot: bondedNow ? BOND_PRICE : summary.price,
        launchPrice: LAUNCH_PRICE,
        bondPrice: BOND_PRICE,
        poolOpenPrice: POOL_OPEN_PRICE,
      },
      pool: bondedNow
        ? {
            usdc: usd(d!.poolUsdc),
            tokens: inPool,
            depthUsd: usd(d!.poolUsdc) * 2,
            totalShares: 1,
            protocolShare: d!.protocolShare,
            lpFeeRate: PROTOCOL_CONFIG.pool.lpFeeRate,
            feeAprDemo: d!.poolUsdc
              ? (summary.volume24h * PROTOCOL_CONFIG.pool.lpFeeRate * 365) /
                (usd(d!.poolUsdc) * 2)
              : 0,
          }
        : null,
      supply: {
        max: PROTOCOL_CONFIG.supply.maxSupply,
        curveSold: sold,
        poolSeed: bondedNow ? Math.max(0, minted - sold - emitted) : 0,
        minted: emitted,
        reserveLeft: d ? tok(d.reserveLeft) : PROTOCOL_CONFIG.supply.reserve,
        circulating: minted,
        holderTokens: Math.max(0, minted - inPool),
        inPool,
      },
      dividendsPaid: usd(d?.dividendsPaid),
      form: o?.form ?? [],
      impactLadder: ladder,
      book: bondedNow ? this.bookOf(n, d!) : null,
      recentTrades: (d?.trades ?? []).slice(0, 20).map((t) => this.tradeOf(t)),
      holders,
      dividendHistory: (d?.dividends ?? []).map((x) => ({
        round: x.round,
        label: labels.get(x.round) ?? `Round ${x.round}`,
        playerPayout: usd(x.payout),
        per10kTokens:
          x.circulating > 0 ? (x.payout / x.circulating) * 10_000 : 0,
      })),
      holding,
      lpPosition: lp,
    };
  }

  /** The book: resting orders plus the pool's liquidity near the price, as levels on a fixed price grid. */
  private bookOf(n: number, d: MarketDetail): PlayerDetail["book"] {
    this.details.set(n, d);
    const mid = px(d.px);
    let tick = this.ticks.get(n) ?? 0;
    if (!tickFits(tick, mid)) this.ticks.set(n, (tick = bookTick(mid)));
    // Virtual reserves of the active range: x = L/√P, y = L·√P (Q64.64 sqrt, base units).
    const L = Number(d.activeLiquidity ?? "0");
    const sqrt = Math.sqrt(d.px / PX) * 2 ** 64; // Q64.64 √price (both assets have 6 decimals)
    const tokens =
      L > 0 && sqrt > 0 ? (L * 2 ** 64) / sqrt / M : tok(d.poolTokens);
    const usdcV =
      L > 0 && sqrt > 0 ? (L * sqrt) / 2 ** 64 / M : usd(d.poolUsdc);
    const amm = gridBook(
      {
        usdc: usdcV,
        tokens,
        totalShares: 1,
        protocolShares: 1,
        feeGrowthPerShare: 0,
      } as never,
      10,
      tick
    );
    const asks = amm.asks.map((l) => ({ ...l }));
    const bids = amm.bids.map((l) => ({ ...l }));
    const place = (levels: typeof asks, price: number, t: number) => {
      const i = levels.findIndex((l) =>
        levels === asks ? price <= l.price : price >= l.price
      );
      const at = i < 0 ? levels.length - 1 : i;
      if (at >= 0) {
        levels[at]!.tokens += t;
        levels[at]!.usdc += t * levels[at]!.price;
      }
    };
    for (const a of d.asks) place(asks, px(a.px), tok(a.tokens));
    for (const b of d.bids)
      place(bids, px(b.px), px(b.px) > 0 ? usd(b.usdc) / px(b.px) : 0);
    return { mid, asks, bids };
  }

  private tradeOf(t: TradeRow): TradeRecord {
    const id = this.slugs.get(t.player) ?? String(t.player);
    const tokens = tok(t.tokens);
    const usdc = usd(t.usdc);
    return {
      id: String(t.id),
      playerId: id,
      ticker: PLAYERS_BY_ID[id]?.ticker ?? id,
      side: t.side,
      venue: t.venue,
      usdc,
      tokens,
      price: tokens > 0 ? usdc / tokens : 0,
      fee: usd(t.fee),
      at: t.ts * 1000,
      mine: t.mine,
    };
  }

  async getPriceHistory(
    id: PlayerId,
    range: PriceRange
  ): Promise<PricePoint[]> {
    await this.loadOracle();
    const pts = await this.node
      .get<[number, number, number][]>(
        `/v1/view/markets/${this.engineId(id)}/history?range=${range}`
      )
      .catch(rethrow);
    return pts.map(([t, p, v]) => ({ t: t * 1000, p: px(p), v: usd(v) }));
  }

  /** Settled rounds change once a round, but every player read asks: shared for 10 s (in flight too). */
  private resultsCache = new Map<
    number,
    { at: number; p: Promise<OracleResult[]> }
  >();
  private oracleResults(limit = 20): Promise<OracleResult[]> {
    const hit = this.resultsCache.get(limit);
    if (hit && Date.now() - hit.at < 10_000) return hit.p;
    const p = fetch(`${this.oracle}/v1/rounds?limit=${limit}`)
      .then((x) => x.json() as Promise<OracleResult[]>)
      .catch(() => []);
    this.resultsCache.set(limit, { at: Date.now(), p });
    return p;
  }

  async getRound(): Promise<RoundState> {
    await this.base();
    const [r, user] = await Promise.all([
      this.loadRound().catch(rethrow),
      this.loadUser().catch(() => null),
    ]);
    const me = this.me();
    const snapshotTaken = r.phase !== "open";
    let players: NonNullable<typeof this.myBase>["players"] = [];
    if (me && user) {
      if (snapshotTaken) {
        const snap = await this.node
          .get<{
            players: { player: number; circulating: number; mine: number }[];
          } | null>(`/v1/view/rounds/${r.round}/snapshot?user=${me}`)
          .catch(() => null);
        players = (snap?.players ?? [])
          .filter((p) => p.mine > 0 && this.slugs.has(p.player))
          .map((p) => {
            const id = this.slugs.get(p.player)!;
            return {
              playerId: id,
              ticker: PLAYERS_BY_ID[id]!.ticker,
              name: PLAYERS_BY_ID[id]!.name,
              tokens: tok(p.mine),
              eligibleShare: p.circulating > 0 ? p.mine / p.circulating : 0,
            };
          });
      } else {
        players = user.positions
          .filter(
            (p) =>
              this.markets.get(p.player)?.state === "bonded" &&
              this.slugs.has(p.player)
          )
          .map((p) => {
            const id = this.slugs.get(p.player)!;
            const m = this.markets.get(p.player)!;
            const lpTokens = user.lps
              .filter((l) => l.player === p.player)
              .reduce((a, l) => a + l.tokens, 0);
            const mine = p.amount + p.locked + lpTokens;
            const supply = Math.max(1, m.minted - m.protocolTokens);
            return {
              playerId: id,
              ticker: PLAYERS_BY_ID[id]!.ticker,
              name: PLAYERS_BY_ID[id]!.name,
              tokens: tok(mine),
              eligibleShare: mine / supply,
            };
          })
          .filter((p) => p.tokens > 0);
      }
    }
    const base = { round: r.round, snapshotTaken, signedIn: !!me, players };
    // Your own trades refetch the round (the `user` event), so between them a patch can reuse this.
    this.myBase = base;
    return this.compose(r, base);
  }

  /** The round as the app shows it: the oracle's view plus your holdings, priced at the provisional payouts. */
  private compose(r: OracleRound, base: NonNullable<typeof this.myBase>): RoundState {
    const players = base.players
      .map((p) => ({
        ...p,
        playing: r.scores.some((s) => s.playerId === p.playerId && s.playing),
        provisionalUsd: (r.payouts[p.playerId] ?? 0) * p.eligibleShare,
      }))
      .sort((a, b) => b.provisionalUsd - a.provisionalUsd);
    const mine = new Set(players.map((p) => p.playerId));
    const boards = r.boards.map((b) => ({
      ...b,
      rows: b.rows.map((x) => ({ ...x, mine: mine.has(x.playerId) })),
      others: b.others.map((x) => ({ ...x, mine: mine.has(x.playerId) })),
    }));
    const { payouts: _p, seq: _s, ...rest } = r;
    void _p;
    void _s;
    return {
      ...rest,
      boards,
      my: {
        signedIn: base.signedIn,
        snapshotTaken: base.snapshotTaken,
        players,
        totalTokens: players.reduce((a, x) => a + x.tokens, 0),
        provisionalUsd: players.reduce((a, x) => a + x.provisionalUsd, 0),
      },
    };
  }

  async getRoundHistory(limit: number): Promise<RoundResult[]> {
    await this.loadOracle();
    const me = this.me();
    const [res, mineRows] = await Promise.all([
      this.oracleResults(limit),
      me
        ? this.node
            .get<
              { round: number; mine: { player: number; amount: number }[] }[]
            >(`/v1/view/results?limit=${limit}&user=${me}`)
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    const byRound = new Map(mineRows.map((r) => [r.round, r.mine]));
    return res.slice(0, limit).map((r) => {
      const mine = (byRound.get(r.round) ?? [])
        .filter((x) => this.slugs.has(x.player))
        .map((x) => ({
          playerId: this.slugs.get(x.player)!,
          ticker: PLAYERS_BY_ID[this.slugs.get(x.player)!]!.ticker,
          usd: usd(x.amount),
        }));
      const held = new Set(mine.map((x) => x.playerId));
      return {
        round: r.round,
        windowLabel: r.windowLabel,
        kind: r.kind,
        settledAt: r.settledAt,
        pool: r.pool,
        bps: r.bps,
        effectiveRate: r.effectiveRate,
        boards: r.boards.map((b) => ({
          ...b,
          rows: b.rows.map((x) => ({ ...x, mine: held.has(x.playerId) })),
          others: b.others.map((x) => ({ ...x, mine: held.has(x.playerId) })),
        })),
        myDividends: mine.reduce((a, x) => a + x.usd, 0),
        myRows: mine,
      };
    });
  }

  private positionOf(
    u: UserView,
    id: PlayerId,
    n: number
  ): PositionView | null {
    const p = u.positions.find((x) => x.player === n);
    if (!p || p.amount + p.locked <= 0) return null;
    const pr = PLAYERS_BY_ID[id]!;
    const status = this.statusOf(id);
    const tokens = tok(p.amount + p.locked);
    const price = px(p.px);
    const value = tokens * price;
    const cost = usd(p.cost);
    const age = p.entryTs ? holdAgeDays(p.entryTs * 1000, Date.now()) : 0;
    const trading = status === "trading";
    const tax = trading ? sellTaxRate(age) : PROTOCOL_CONFIG.curve.feeRate;
    return {
      playerId: id,
      ticker: pr.ticker,
      name: pr.name,
      position: pr.position,
      status,
      tokens,
      price,
      value,
      costBasis: cost,
      pnl: value - cost,
      pnlPct: cost > 0 ? value / cost - 1 : 0,
      holdAgeDays: age,
      sellTaxNow: tax,
      // Estimate: tax and the LP fee off the marked value (the sell ticket shows the exact quote).
      realisableUsd:
        value * (1 - tax - (trading ? PROTOCOL_CONFIG.pool.lpFeeRate : 0)),
      curvePurchased: tok(p.capBought),
      snapshotTokens: null,
      countsNextKickoff: trading,
    };
  }

  private lpOf(u: UserView, id: PlayerId, n: number): LpPositionView | null {
    const ls = u.lps.filter((l) => l.player === n);
    if (!ls.length) return null;
    const pr = PLAYERS_BY_ID[id]!;
    const m = this.markets.get(n);
    const price = px(m?.px);
    const value = ls.reduce((a, l) => a + usd(l.value), 0);
    const deposited = ls.reduce((a, l) => a + usd(l.deposited), 0);
    const fees = ls.reduce(
      (a, l) => a + usd(l.feeUsdc) + tok(l.feeTokens) * price,
      0
    );
    const entry = ls[0]!.entryPx ? px(ls[0]!.entryPx) : price;
    const ratio = entry > 0 ? price / entry : 1;
    return {
      playerId: id,
      ticker: pr.ticker,
      name: pr.name,
      shares: ls.reduce((a, l) => a + Number(l.liquidity), 0),
      poolShare: ls.reduce((a, l) => a + l.share, 0),
      usdc: ls.reduce((a, l) => a + usd(l.usdc), 0),
      tokens: ls.reduce((a, l) => a + tok(l.tokens), 0),
      valueUsd: value,
      depositedUsd: deposited,
      feesEarnedUsd: fees,
      pnl: value - deposited,
      impermanentLoss: Math.max(0, 1 - (2 * Math.sqrt(ratio)) / (1 + ratio)),
      entryPrice: entry,
      holdAgeDays: holdAgeDays(ls[0]!.entryTs * 1000, Date.now()),
    };
  }

  private claimableOf(u: UserView): ClaimableView {
    const rows = u.claims
      .filter((c) => this.slugs.has(c.player))
      .map((c) => ({
        roundId: c.round,
        playerId: this.slugs.get(c.player)!,
        usd: usd(c.amount),
        ticker: PLAYERS_BY_ID[this.slugs.get(c.player)!]!.ticker,
      }));
    const latestPx = new Map<string, number>();
    for (const c of u.claims)
      if (c.electionPx && this.slugs.has(c.player))
        latestPx.set(this.slugs.get(c.player)!, px(c.electionPx));
    const market = (id: string) => {
      const m = this.markets.get(this.ids.get(id) ?? -1);
      return {
        price: latestPx.get(id) ?? px(m?.px),
        reserveLeft: tok(m?.reserveLeft),
      };
    };
    return {
      totalUsd: rows.reduce((a, r) => a + r.usd, 0),
      rows,
      usdc: quoteClaim(rows, "usdc", market),
      tokens: quoteClaim(rows, "tokens", market),
    };
  }

  async getPortfolio(): Promise<Portfolio | null> {
    if (!this.session) return null;
    await this.base();
    const u = await this.loadUser().catch(rethrow);
    if (!u) return null;
    const positions = u.positions
      .filter((p) => this.slugs.has(p.player))
      .map((p) => this.positionOf(u, this.slugs.get(p.player)!, p.player))
      .filter((x): x is PositionView => !!x)
      .sort((a, b) => b.value - a.value);
    const lpIds = [...new Set(u.lps.map((l) => l.player))].filter((n) =>
      this.slugs.has(n)
    );
    const lp = lpIds
      .map((n) => this.lpOf(u, this.slugs.get(n)!, n))
      .filter((x): x is LpPositionView => !!x);
    const positionsValue = positions.reduce((a, p) => a + p.value, 0);
    const lpValue = lp.reduce((a, p) => a + p.valueUsd, 0);
    const unrealized =
      positions.reduce((a, p) => a + p.pnl, 0) +
      lp.reduce((a, p) => a + p.pnl, 0);
    const realizedPnl = usd(u.realized);
    const points = emptyPoints();
    // One command can log several rows for the same player (claim-all across rounds), and the node's id is
    // only seq-kind-player, so repeats get a suffix that no other row uses.
    const rowIds = uniqueIds(u.activity.map((a) => a.id));
    const history: ActivityItem[] = u.activity.map((a, i) => {
      const rowId = rowIds[i]!;
      const id = a.player != null ? this.slugs.get(a.player) : undefined;
      const kind = a.kind as ActivityKind;
      if (kind === "buy" && a.detail.startsWith("Launch"))
        points.launch += Math.abs(usd(a.usdc));
      if (kind === "buy" || kind === "sell" || kind === "order-fill")
        points.volume += Math.abs(usd(a.usdc));
      if (kind === "lp-add") points.liquidity += Math.abs(usd(a.usdc));
      if (kind === "dividend") points.dividends += usd(a.usdc);
      return {
        id: rowId,
        at: a.ts * 1000,
        kind,
        playerId: id,
        ticker: id ? PLAYERS_BY_ID[id]?.ticker : undefined,
        usdc: Math.abs(usd(a.usdc)),
        tokens: a.tokens ? Math.abs(tok(a.tokens)) : undefined,
        detail: a.detail,
      };
    });
    points.fees = usd(u.fees);
    const orders: LimitOrder[] = u.orders
      .filter((o) => this.slugs.has(o.player))
      .map((o) => {
        const id = this.slugs.get(o.player)!;
        const placed = u.activity.find(
          (a) => a.kind === "order" && a.player === o.player
        );
        return {
          id: String(o.id),
          playerId: id,
          ticker: PLAYERS_BY_ID[id]!.ticker,
          side: o.side,
          price: px(o.px),
          usdc: o.side === "buy" ? usd(o.remaining) : 0,
          tokens: o.side === "sell" ? tok(o.remaining) : 0,
          createdAt: (placed?.ts ?? 0) * 1000,
        };
      });
    const cash = usd(u.free);
    return {
      user: this.session,
      usdc: cash,
      positionsValue,
      lpValue,
      totalValue:
        cash + usd(u.locked) + usd(u.inOrders) + positionsValue + lpValue,
      pnl: unrealized + realizedPnl,
      realizedPnl,
      dividendsEarned: usd(u.dividends),
      feesPaid: usd(u.fees),
      positions,
      lp,
      claimable: this.claimableOf(u),
      history,
      orders,
      points: { ...points, total: totalPoints(points) },
    };
  }

  async getValueHistory(range: ValueRange): Promise<ValuePoint[]> {
    const me = this.me();
    if (!me) return [];
    const pts = await this.node
      .get<[number, number, number][]>(
        `/v1/view/users/${me}/value?range=${range}`
      )
      .catch(rethrow);
    return pts.map(([t, v, p]) => ({
      t: t * 1000,
      value: usd(v),
      pnl: usd(p),
    }));
  }

  async getProtocolStats(): Promise<ProtocolStats> {
    await this.base();
    const [st, r, results] = await Promise.all([
      this.node.get<any>("/v1/view/stats").catch(rethrow),
      this.lastRound ? Promise.resolve(this.lastRound) : this.loadRound(),
      this.oracleResults(40),
    ]);
    const reg = PLAYERS.map((p) => this.statusOf(p.id));
    const bonded = reg.filter((s) => s === "trading").length;
    const vault = usd(st.vault);
    const tvl = bonded * 17_500 + vault;
    const avgPay = results.length
      ? results.slice(0, 8).reduce((a, x) => a + x.pool, 0) /
        Math.min(8, results.length)
      : 0;
    return {
      tvl,
      vault,
      runwayRounds: avgPay > 0 ? vault / avgPay : Infinity,
      vaultToTvl: tvl > 0 ? vault / tvl : 0,
      roundPool: { ...r.pool, capPerRound: (tvl * 0.12) / 38 },
      bondedCount: bonded,
      launchingCount: reg.filter((s) => s === "launching").length,
      volume24h: usd(st.volume24h),
      totalPaidOut: usd(st.paidOut),
      roundsSettled: results.length,
      feesCollected: usd(st.fees),
    };
  }

  async getRecentTrades(
    id: PlayerId | null,
    limit: number
  ): Promise<TradeRecord[]> {
    await this.loadOracle();
    const me = this.me();
    const q = `limit=${limit}${id ? `&player=${this.engineId(id)}` : ""}${me ? `&user=${me}` : ""}`;
    const rows = await this.node
      .get<TradeRow[]>(`/v1/view/trades?${q}`)
      .catch(rethrow);
    return rows
      .filter((t) => this.slugs.has(t.player))
      .map((t) => this.tradeOf(t));
  }

  // ------------------------------------------------------------ quotes

  private async rawQuote(body: Record<string, unknown>): Promise<QuoteOut> {
    return this.node.post<QuoteOut>("/v1/quote", {
      ...body,
      user: this.me() ?? undefined,
    });
  }

  private emptyQuote(
    side: "buy" | "sell",
    venue: "curve" | "pool",
    id: PlayerId,
    error?: { code: string; message: string }
  ): Quote {
    return {
      ok: false,
      error,
      side,
      venue,
      playerId: id,
      usdc: 0,
      tokens: 0,
      avgPrice: 0,
      spotBefore: 0,
      spotAfter: 0,
      priceImpact: 0,
      fees: [],
      totalFees: 0,
      receive: 0,
      refund: 0,
      bonds: false,
      cap: null,
      holdAgeDays: null,
      warnings: [],
    };
  }

  private quoteKey(side: "buy" | "sell", id: PlayerId, input: unknown): string {
    return `${this.me() ?? "-"}:${side}:${id}:${JSON.stringify(input)}`;
  }

  /** The quote the screen showed for exactly this order, if recent: trading on it saves a round trip. */
  private recentQuote(key: string): Quote | null {
    const hit = this.quotes.get(key);
    return hit && hit.q.ok && Date.now() - hit.at < QUOTE_REUSE_MS
      ? hit.q
      : null;
  }

  private remember(key: string, q: Quote): Quote {
    this.quotes.set(key, { at: Date.now(), q });
    if (this.quotes.size > 32)
      this.quotes.delete(this.quotes.keys().next().value!);
    return q;
  }

  async quoteBuy(id: PlayerId, usdc: number): Promise<Quote> {
    return this.remember(
      this.quoteKey("buy", id, usdc),
      await this.computeQuoteBuy(id, usdc)
    );
  }

  async quoteSell(
    id: PlayerId,
    input: { usdc: number } | { tokens: number }
  ): Promise<Quote> {
    return this.remember(
      this.quoteKey("sell", id, input),
      await this.computeQuoteSell(id, input)
    );
  }

  private async computeQuoteBuy(id: PlayerId, usdc: number): Promise<Quote> {
    await this.base();
    const status = this.statusOf(id);
    const pr = PLAYERS_BY_ID[id]!;
    if (status === "scheduled")
      return this.emptyQuote("buy", "curve", id, {
        code: "NOT_LAUNCHED",
        message: "This player hasn't launched yet.",
      });
    const n = this.engineId(id);
    const venue = status === "launching" ? "curve" : "pool";
    const q = await this.rawQuote({
      kind: "buy",
      player: n,
      usdc: Math.floor(usdc * M),
    }).catch(rethrow);
    const m = this.markets.get(n)!;
    const purchased = tok(q.capBought);
    const cap =
      venue === "curve"
        ? quoteCurveBuy(
            { sold: tok(m.sold), raised: usd(m.raised) },
            usdc,
            purchased
          ).cap
        : null;
    if (!q.ok) {
      const e = engineError(q.error, { ticker: pr.ticker });
      let message = e.message;
      if (cap && (q.error === "AccountLimit" || q.error === "PurchaseLimit"))
        message =
          cap.maxTokensNow > 1
            ? `Launch limit: 240,000 tokens per account. You can buy ${fmtTok(cap.maxTokensNow)} more (up to ${fmtUsd(cap.maxUsdcNow)}).`
            : "You've reached the 240,000-token launch limit for this player.";
      return {
        ...this.emptyQuote("buy", venue, id, { code: e.code, message }),
        cap,
      };
    }
    const o = q.outcome.Bought ?? q.outcome.Traded;
    const tokens = tok(o.tokens);
    const spent = venue === "curve" ? usd(o.cost + o.fee) : usd(o.usdc);
    const fee = usd(o.fee);
    const before = px(q.pxBefore);
    const after = px(q.pxAfter);
    const warnings: string[] = [];
    if (q.graduated)
      warnings.push(
        "This buy completes the launch: the player bonds and the rest of your order buys from the new pool."
      );
    const impact = before > 0 ? after / before - 1 : 0;
    if (venue === "pool" && impact > 0.03)
      warnings.push(`High price impact: ${(impact * 100).toFixed(1)}%.`);
    if (venue === "pool" && this.lastRound && this.lastRound.phase !== "open")
      warnings.push(
        "Kickoff has passed: tokens bought now count from the next round."
      );
    const fees =
      venue === "curve"
        ? [
            {
              label: "Launch fee",
              rate: PROTOCOL_CONFIG.curve.feeRate,
              usd: fee,
              to: "Treasury",
            },
          ]
        : [
            {
              label: "Buy fee",
              rate: PROTOCOL_CONFIG.pool.buyFeeRate,
              usd: fee,
              to: "Treasury",
            },
            {
              label: "LP fee",
              rate: PROTOCOL_CONFIG.pool.lpFeeRate,
              usd: (spent - fee) * PROTOCOL_CONFIG.pool.lpFeeRate,
              to: "Liquidity providers",
            },
          ];
    let quote: Quote = {
      ok: true,
      side: "buy",
      venue,
      playerId: id,
      usdc: spent,
      tokens,
      avgPrice: tokens > 0 ? spent / tokens : 0,
      spotBefore: before,
      spotAfter: after,
      priceImpact: Math.max(0, impact),
      fees,
      totalFees: fees.reduce((a, f) => a + f.usd, 0),
      receive: 0,
      refund: Math.max(0, usdc - spent),
      bonds: !!q.graduated,
      cap: cap ? { ...cap, usedAfter: purchased + tokens } : null,
      holdAgeDays: venue === "pool" ? 0 : null,
      warnings,
    };
    const u = this.user;
    if (u && this.session && spent > usd(u.free) + 1e-9)
      quote = {
        ...quote,
        ok: false,
        error: {
          code: "INSUFFICIENT_USDC",
          message: `Not enough USDC. Balance ${fmtUsd(usd(u.free))}.`,
        },
      };
    return quote;
  }

  private async computeQuoteSell(
    id: PlayerId,
    input: { usdc: number } | { tokens: number }
  ): Promise<Quote> {
    await this.base();
    const status = this.statusOf(id);
    const pr = PLAYERS_BY_ID[id]!;
    if (status === "scheduled")
      return this.emptyQuote("sell", "curve", id, {
        code: "NOT_LAUNCHED",
        message: "This player hasn't launched yet.",
      });
    const n = this.engineId(id);
    const venue = status === "launching" ? "curve" : "pool";
    const body: Record<string, unknown> = { kind: "sell", player: n };
    if ("tokens" in input)
      body.tokens =
        venue === "curve"
          ? Math.floor(input.tokens * 1000) * 1000
          : Math.floor(input.tokens * M);
    else body.usdc = Math.ceil(input.usdc * M);
    const q = await this.rawQuote(body).catch(rethrow);
    const age = q.entryTs ? holdAgeDays(q.entryTs * 1000, Date.now()) : 0;
    const held = tok(q.held);
    if (!q.ok)
      return this.emptyQuote("sell", venue, id, {
        code: engineError(q.error).code,
        message: engineError(q.error, { ticker: pr.ticker }).message,
      });
    const tokensIn = tok(q.tokensIn ?? 0);
    if (this.session && tokensIn > held + 1e-9)
      return this.emptyQuote("sell", venue, id, {
        code: "INSUFFICIENT_TOKENS",
        message: `You hold ${fmtTok(held)} $${pr.ticker}.`,
      });
    const o = q.outcome.Sold ?? q.outcome.Traded;
    const net = venue === "curve" ? usd(o.usdc_out) : usd(o.usdc);
    const fee = venue === "curve" ? usd(o.fee) : usd(o.tax);
    const gross = net + fee;
    const before = px(q.pxBefore);
    const after = px(q.pxAfter);
    const rate =
      venue === "curve" ? PROTOCOL_CONFIG.curve.feeRate : sellTaxRate(age);
    const warnings: string[] = [];
    const impact = before > 0 ? 1 - after / before : 0;
    if (venue === "pool" && impact > 0.03)
      warnings.push(`High price impact: ${(impact * 100).toFixed(1)}%.`);
    return {
      ok: true,
      side: "sell",
      venue,
      playerId: id,
      usdc: gross,
      tokens: tokensIn,
      avgPrice: tokensIn > 0 ? gross / tokensIn : 0,
      spotBefore: before,
      spotAfter: after,
      priceImpact: Math.max(0, impact),
      fees:
        venue === "curve"
          ? [
              {
                label: "Launch fee",
                rate,
                usd: fee,
                to: "90% vault · 10% treasury",
              },
            ]
          : [
              {
                label: `Sell tax (${age.toFixed(0)}-day hold)`,
                rate,
                usd: fee,
                to: "90% vault · 10% treasury",
              },
              {
                label: "LP fee",
                rate: PROTOCOL_CONFIG.pool.lpFeeRate,
                usd: gross * PROTOCOL_CONFIG.pool.lpFeeRate,
                to: "Liquidity providers",
              },
            ],
      totalFees:
        fee + (venue === "pool" ? gross * PROTOCOL_CONFIG.pool.lpFeeRate : 0),
      receive: net,
      refund: 0,
      bonds: false,
      cap: null,
      holdAgeDays: this.session ? age : null,
      warnings,
    };
  }

  async quoteLiquidity(
    id: PlayerId,
    usdc: number,
    mode: "pair" | "zap"
  ): Promise<LiquidityQuote> {
    await this.base();
    const empty: LiquidityQuote = {
      ok: false,
      mode,
      usdc,
      tokens: 0,
      sharesMinted: 0,
      poolShareAfter: 0,
      swapFees: 0,
      leftoverUsdc: 0,
      leftoverTokens: 0,
      lpTokens: 0,
    };
    if (this.statusOf(id) !== "trading")
      return {
        ...empty,
        error: {
          code: "NOT_TRADING",
          message: "Liquidity opens once the player bonds.",
        },
      };
    const pr = PLAYERS_BY_ID[id]!;
    const q = await this.rawQuote({
      kind: mode === "pair" ? "add" : "zap",
      player: this.engineId(id),
      usdc: Math.floor(usdc * M),
    }).catch(rethrow);
    const need = tok(q.needTokens);
    const held = tok(q.held);
    if (mode === "pair" && need > held + 1e-9)
      return {
        ...empty,
        tokens: need,
        error: {
          code: "INSUFFICIENT_TOKENS",
          message: `Pairing needs ${fmtTok(need)} $${pr.ticker}. You hold ${fmtTok(held)}. Use USDC only, or buy more.`,
        },
      };
    if (!q.ok)
      return {
        ...empty,
        error: {
          code: engineError(q.error).code,
          message: engineError(q.error, { ticker: pr.ticker }).message,
        },
      };
    const o = q.outcome.Liquidity;
    const sw = q.swap?.Traded;
    const usedUsdc = usd(o.usdc) + (sw ? usd(sw.usdc) : 0);
    const res: LiquidityQuote = {
      ok: true,
      mode,
      usdc: mode === "pair" ? usd(o.usdc) : usdc,
      tokens: tok(o.tokens),
      sharesMinted: Number(o.liquidity),
      poolShareAfter: q.share ?? 0,
      swapFees: sw
        ? usd(sw.fee) + usd(sw.usdc) * PROTOCOL_CONFIG.pool.lpFeeRate
        : 0,
      leftoverUsdc: Math.max(0, usdc - usedUsdc),
      leftoverTokens: sw ? Math.max(0, tok(sw.tokens) - tok(o.tokens)) : 0,
      lpTokens: tok(o.tokens),
    };
    if (
      this.user &&
      this.session &&
      (mode === "pair" ? usd(o.usdc) : usdc) > usd(this.user.free) + 1e-9
    )
      return {
        ...res,
        ok: false,
        error: { code: "INSUFFICIENT_USDC", message: "Not enough USDC." },
      };
    return res;
  }

  // ------------------------------------------------------------ actions

  private done(seq: number): void {
    this.seenSeq = Math.max(this.seenSeq, seq);
  }

  private key(): Uint8Array {
    return addressBytes(this.session!.address);
  }

  /**
   * Submit an order built from a quote: the quote the screen showed if it's recent (no extra round
   * trip), otherwise a fresh one. If the market changed state since (it bonded, so the curve order is
   * now a pool order), quote again and retry once.
   */
  private async tradeOnQuote<T>(
    key: string,
    quote: () => Promise<Quote>,
    send: (q: Quote) => Promise<T>,
    ticker: string
  ): Promise<T> {
    let q = this.recentQuote(key) ?? (await quote());
    for (let attempt = 0; ; attempt++) {
      if (!q.ok)
        throw new ProtocolError(
          (q.error?.code as ProtocolErrorCode) ?? "INVALID_AMOUNT",
          q.error?.message ?? "Can't trade that."
        );
      try {
        return await send(q);
      } catch (e) {
        // A busy market can move past the 1% limit between the quote and the order landing: quote again and send
        // once more, rather than handing the user an error the app can settle itself.
        if (
          attempt === 0 &&
          e instanceof ApiError &&
          (e.code === "WrongState" || e.code === "Slippage")
        ) {
          q = await quote();
          continue;
        }
        rethrow(e, { ticker });
      }
    }
  }

  async buy(id: PlayerId, usdc: number): Promise<TxResult> {
    const s = await this.needSigner();
    const t0 = performance.now();
    const n = this.engineId(id);
    const ticker = PLAYERS_BY_ID[id]!.ticker;
    const usdcIn = BigInt(Math.floor(usdc * M));
    const { q, r } = await this.tradeOnQuote(
      this.quoteKey("buy", id, usdc),
      () => this.quoteBuy(id, usdc),
      async (q) => {
        const minTokens = BigInt(Math.floor(q.tokens * (1 - SLIPPAGE) * M));
        const r = await this.node.submit(s, (nonce) =>
          q.venue === "curve"
            ? {
                BuyCurve: {
                  user: this.key(),
                  nonce,
                  player: n,
                  usdcIn,
                  minTokens,
                },
              }
            : {
                Buy: {
                  user: this.key(),
                  nonce,
                  player: n,
                  usdcIn,
                  minTokens,
                  limitPx: 0n,
                },
              }
        );
        return { q, r };
      },
      ticker
    );
    this.done(r.seq);
    this.quotes.clear(); // the price just moved
    timing("buy", t0);
    const o = r.outcome.Bought ?? r.outcome.Traded;
    const tokens = tok(o.tokens);
    const spent = q.venue === "curve" ? usd(o.cost + o.fee) : usd(o.usdc);
    return {
      ok: true,
      id: String(r.seq),
      summary: `Bought ${fmtTok(tokens)} $${ticker} for ${fmtUsd(spent)}`,
      tokens,
      usdc: spent,
      bonded: o.graduated ? id : undefined,
    };
  }

  async sell(
    id: PlayerId,
    input: { usdc: number } | { tokens: number }
  ): Promise<TxResult> {
    const s = await this.needSigner();
    const t0 = performance.now();
    const n = this.engineId(id);
    const ticker = PLAYERS_BY_ID[id]!.ticker;
    const { q, r, tokens } = await this.tradeOnQuote(
      this.quoteKey("sell", id, input),
      () => this.quoteSell(id, input),
      async (q) => {
        const tokens =
          q.venue === "curve"
            ? BigInt(Math.floor(q.tokens * 1000)) * 1000n
            : BigInt(Math.floor(q.tokens * M));
        const minUsdc = BigInt(Math.floor(q.receive * (1 - SLIPPAGE) * M));
        const r = await this.node.submit(s, (nonce) =>
          q.venue === "curve"
            ? {
                SellCurve: {
                  user: this.key(),
                  nonce,
                  player: n,
                  tokens,
                  minUsdc,
                },
              }
            : {
                Sell: {
                  user: this.key(),
                  nonce,
                  player: n,
                  tokensIn: tokens,
                  minUsdc,
                  limitPx: 0n,
                },
              }
        );
        return { q, r, tokens };
      },
      ticker
    );
    this.done(r.seq);
    this.quotes.clear();
    timing("sell", t0);
    const o = r.outcome.Sold ?? r.outcome.Traded;
    const got = q.venue === "curve" ? usd(o.usdc_out) : usd(o.usdc);
    return {
      ok: true,
      id: String(r.seq),
      summary: `Sold ${fmtTok(tok(Number(tokens)))} $${ticker} for ${fmtUsd(got)}`,
      tokens: tok(Number(tokens)),
      usdc: got,
    };
  }

  async placeLimit(
    id: PlayerId,
    side: "buy" | "sell",
    amount: number,
    price: number
  ): Promise<TxResult> {
    const s = await this.needSigner();
    await this.base();
    if (this.statusOf(id) !== "trading")
      throw new ProtocolError(
        "NOT_TRADING",
        "Limit orders open once the player bonds."
      );
    if (!(amount > 0) || !(price > 0))
      throw new ProtocolError("INVALID_AMOUNT", "Enter an amount and a price.");
    const n = this.engineId(id);
    const ticker = PLAYERS_BY_ID[id]!.ticker;
    const pxv = BigInt(Math.round(price * PX));
    const amt = BigInt(Math.floor(amount * M));
    const r = await this.node
      .submit(s, (nonce) => ({
        PlaceOrder: {
          user: this.key(),
          nonce,
          player: n,
          side: side === "buy" ? "bid" : "ask",
          px: pxv,
          amount: amt,
          postOnly: false,
        },
      }))
      .catch((e) => rethrow(e, { ticker }));
    this.done(r.seq);
    const o = r.outcome.Traded;
    const filled =
      o && o.tokens > 0 ? ` · ${fmtTok(tok(o.tokens))} filled now` : "";
    const what =
      side === "buy"
        ? `${fmtUsd(amount)} of $${ticker}`
        : `${fmtTok(amount)} $${ticker}`;
    return {
      ok: true,
      id: String(o?.order ?? r.seq),
      summary: `Limit ${side} placed: ${what} at $${price.toFixed(5)}${filled}`,
    };
  }

  async cancelOrder(orderId: string): Promise<TxResult> {
    const s = await this.needSigner();
    const r = await this.node
      .submit(s, (nonce) => ({
        CancelOrder: { user: this.key(), nonce, order: BigInt(orderId) },
      }))
      .catch((e) => rethrow(e));
    this.done(r.seq);
    return {
      ok: true,
      id: String(r.seq),
      summary: "Order cancelled. Funds are back in your balance.",
    };
  }

  async addLiquidity(
    id: PlayerId,
    usdc: number,
    mode: "pair" | "zap"
  ): Promise<TxResult> {
    const s = await this.needSigner();
    const q = await this.quoteLiquidity(id, usdc, mode);
    if (!q.ok)
      throw new ProtocolError(
        (q.error?.code as ProtocolErrorCode) ?? "INVALID_AMOUNT",
        q.error?.message ?? "Can't add that."
      );
    const n = this.engineId(id);
    const ticker = PLAYERS_BY_ID[id]!.ticker;
    let maxUsdc = BigInt(Math.floor(usdc * M));
    let maxTokens = BigInt(Math.ceil(q.tokens * 1.02 * M));
    let bought: number | null = null;
    if (mode === "zap") {
      const half = maxUsdc / 2n;
      const b = await this.node
        .submit(s, (nonce) => ({
          Buy: {
            user: this.key(),
            nonce,
            player: n,
            usdcIn: half,
            minTokens: BigInt(Math.floor(q.tokens * (1 - SLIPPAGE) * M)),
            limitPx: 0n,
          },
        }))
        .catch((e) => rethrow(e, { ticker }));
      this.done(b.seq);
      maxUsdc -= half;
      maxTokens = BigInt(b.outcome.Traded.tokens);
      bought = tok(b.outcome.Traded.tokens);
    }
    const r = await this.node
      .submit(s, (nonce) => ({
        AddLiquidity: {
          user: this.key(),
          nonce,
          player: n,
          lowerPx: 0n,
          upperPx: 0n,
          maxUsdc,
          maxTokens,
          minLiquidity: 0n,
        },
      }))
      .catch((e) => {
        // Zap is two commands (I15). If the buy went through and the add didn't, say what the user
        // now holds instead of a bare error: the tokens are theirs, and they can add them as a pair.
        if (bought === null) rethrow(e, { ticker });
        let err: ProtocolError;
        try {
          rethrow(e, { ticker });
        } catch (x) {
          err = x as ProtocolError;
        }
        throw new ProtocolError(
          err!.code,
          `Bought ${fmtTok(bought)} $${ticker}, but adding them to the pool failed: ${err!.message} They're in your holdings; add them as a pair to try again.`
        );
      });
    this.done(r.seq);
    const o = r.outcome.Liquidity;
    return {
      ok: true,
      id: String(r.seq),
      summary: `Added ${fmtUsd(usd(o.usdc))} + ${fmtTok(tok(o.tokens))} $${ticker} to the pool`,
      usdc: usd(o.usdc),
      tokens: tok(o.tokens),
    };
  }

  async removeLiquidity(id: PlayerId, fraction = 1): Promise<TxResult> {
    const s = await this.needSigner();
    await this.base();
    const n = this.engineId(id);
    const u = await this.loadUser();
    const mine = (u?.lps ?? []).filter((l) => l.player === n);
    if (!mine.length)
      throw new ProtocolError(
        "INSUFFICIENT_SHARES",
        "You have no liquidity in this pool."
      );
    let usdc = 0;
    let tokens = 0;
    for (const l of mine) {
      const L = BigInt(l.liquidity);
      const take =
        fraction >= 0.9999
          ? L
          : (L * BigInt(Math.round(fraction * 1e6))) / 1_000_000n;
      if (take <= 0n) continue;
      const r = await this.node
        .submit(s, (nonce) => ({
          RemoveLiquidity: {
            user: this.key(),
            nonce,
            position: BigInt(l.id),
            liquidity: take,
            minUsdc: 0n,
            minTokens: 0n,
          },
        }))
        .catch((e) => rethrow(e));
      this.done(r.seq);
      usdc += usd(r.outcome.Liquidity.usdc);
      tokens += tok(r.outcome.Liquidity.tokens);
    }
    const ticker = PLAYERS_BY_ID[id]!.ticker;
    return {
      ok: true,
      id: `lp-${Date.now()}`,
      summary: `Removed ${fmtUsd(usdc)} + ${fmtTok(tokens)} $${ticker} (fees included)`,
      usdc,
      tokens,
    };
  }

  /**
   * One signed `ClaimAll` pays every credited row in a single engine step (one signature, one
   * round trip). Rows whose token election can't be filled are paid in USDC by the engine.
   */
  async claim(mode: ClaimMode): Promise<TxResult> {
    const s = await this.needSigner();
    const u = await this.loadUser();
    if (!u?.claims.length)
      throw new ProtocolError("NOTHING_TO_CLAIM", "Nothing to claim yet.");
    const takeTokens = mode === "tokens";
    const r = await this.node
      .submit(s, (nonce) => ({
        ClaimAll: { user: this.key(), nonce, takeTokens },
      }))
      .catch((x) => rethrow(x));
    this.done(r.seq);
    const rows: [number, number, number, number][] = r.outcome.ClaimedAll.rows;
    let usdc = 0;
    let tokens = 0;
    let fellBack = 0;
    for (const [, , c, t] of rows) {
      usdc += usd(c);
      tokens += tok(t);
      if (takeTokens && t === 0) fellBack++;
    }
    const parts = [
      usdc > 0 ? fmtUsd(usdc) : null,
      tokens > 0 ? `${fmtTok(tokens)} tokens` : null,
    ]
      .filter(Boolean)
      .join(" + ");
    return {
      ok: true,
      id: `claim-${Date.now()}`,
      summary: `Claimed ${parts}${fellBack ? ` (${fellBack} as USDC: the player's reserve was low)` : ""}`,
      usdc,
      tokens,
    };
  }

  /** Devnet: mint test USDC to the wallet, then deposit it. Resolves once it's spendable. */
  async faucet(amount = 1_000): Promise<TxResult> {
    const s = await this.needSigner(20_000);
    if (this.funding)
      throw new ProtocolError(
        "INVALID_AMOUNT",
        "Test USDC is already on its way."
      );
    this.funding = true;
    this.emit({
      type: "funds",
      stage: "pending",
      amount,
      message: "Minting test USDC to your wallet",
    });
    // Mint and deposit run in the funds queue like every other movement, so "Add to trading" can't
    // spend the minted USDC in between and fail the faucet's deposit (I14).
    return this.fundsOp(() => this.faucetRun(s, amount)).finally(() => {
      this.funding = false;
    });
  }

  private async faucetRun(s: ScoreSigner, amount: number): Promise<TxResult> {
    try {
      const token = (await this.accessToken?.()) ?? null;
      const r = await fetch(`${this.oracle}/v1/faucet`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ address: s.address }),
      });
      const j = (await r.json().catch(() => ({}))) as {
        error?: string;
        amount?: number;
      };
      if (!r.ok)
        throw new ProtocolError(
          "NETWORK",
          j.error ?? "The faucet couldn't send right now."
        );
      const got = j.amount ?? amount;
      this.emit({
        type: "funds",
        stage: "pending",
        amount: got,
        message: "Depositing it into score",
      });
      const res = await this.depositAndWait(s, got);
      this.emit({
        type: "funds",
        stage: "done",
        amount: got,
        message: `${fmtUsd(got)} test USDC is ready to trade.`,
        signature: res.signature,
      });
      return {
        ...res,
        summary: `${fmtUsd(got)} test USDC added to your balance`,
      };
    } catch (e) {
      const err =
        e instanceof ProtocolError
          ? e
          : new ProtocolError(
              "NETWORK",
              e instanceof Error ? e.message : "Faucet failed."
            );
      this.emit({
        type: "funds",
        stage: "failed",
        amount,
        message: err.message,
      });
      throw err;
    }
  }

  /**
   * Wait for something the server pushes, with a slow poll as the fallback (a dropped stream, a
   * missed event). `pushed` registers a listener that calls `hit(true)` / `hit(false)` and returns
   * its cleanup; `poll` returns true (done), false (failed) or null (not yet). Resolves true when done,
   * false on timeout; `failed` is thrown if either side reports failure.
   */
  private waitFor(opts: {
    pushed: (hit: (ok: boolean) => void) => () => void;
    poll: () => Promise<boolean | null>;
    every: number;
    timeout: number;
    failed: () => Error;
  }): Promise<boolean> {
    return new Promise((resolve, reject) => {
      let over = false;
      const finish = (v: boolean | Error) => {
        if (over) return;
        over = true;
        cleanup();
        clearTimeout(timer);
        clearInterval(tick);
        if (v instanceof Error) reject(v);
        else resolve(v);
      };
      const cleanup = opts.pushed((ok) => finish(ok ? true : opts.failed()));
      let polling = false;
      const tick = setInterval(async () => {
        if (polling || over) return;
        polling = true;
        const r = await opts.poll().catch(() => null);
        polling = false;
        if (r === true) finish(true);
        else if (r === false) finish(opts.failed());
      }, opts.every);
      const timer = setTimeout(() => finish(false), opts.timeout);
    });
  }

  /** A relayed transaction is final (pushed by the node; polled every second as a fallback). */
  private untilFinal(
    sig: string,
    failed: () => Error,
    timeout = 60_000
  ): Promise<boolean> {
    return this.waitFor({
      pushed: (hit) => {
        this.txWaiters.set(sig, (status) => {
          if (status === "finalized") hit(true);
          else if (status === "failed") hit(false);
        });
        return () => this.txWaiters.delete(sig);
      },
      poll: async () => {
        const st = await this.node.get<{ status: string }>(`/v1/tx/${sig}`);
        return st.status === "failed"
          ? false
          : st.status === "confirmed" || st.status === "finalized"
            ? true
            : null;
      },
      every: 1_000,
      timeout,
      failed,
    });
  }

  private async depositAndWait(
    s: ScoreSigner,
    amount: number
  ): Promise<TxResult> {
    const t0 = performance.now();
    const raw = Math.floor(amount * M);
    // The baseline is read while the transaction is being signed: it's answered long before the
    // deposit can be final, so it can't already include it.
    const before = this.node
      .get<UserView>(`/v1/view/users/${s.address}`)
      .then((u) => u.deposits);
    before.catch(() => {});
    const sig = await this.node
      .deposit(s, BigInt(raw))
      .catch((e) => rethrow(e));
    const target = (await before.catch(rethrow)) + raw;
    const failed = () =>
      new ProtocolError(
        "NETWORK",
        "The deposit failed on Solana. Nothing was taken from your wallet."
      );
    // Credited once Solana finalizes it and the watcher reports it: the node pushes that to us.
    const ok = await this.waitFor({
      pushed: (hit) => {
        const w = (m: UserEvent) => {
          if (typeof m.deposits === "number" && m.deposits >= target) {
            this.done(m.seq); // later reads wait for the read model to include it
            hit(true);
          }
        };
        this.userWaiters.add(w);
        this.txWaiters.set(sig, (status) => status === "failed" && hit(false));
        return () => {
          this.userWaiters.delete(w);
          this.txWaiters.delete(sig);
        };
      },
      poll: async () => {
        const u = await this.node.get<UserView>(`/v1/view/users/${s.address}`);
        if (u.deposits >= target) {
          this.done(u.seq);
          return true;
        }
        const st = await this.node
          .get<{ status: string }>(`/v1/tx/${sig}`)
          .catch(() => null);
        return st?.status === "failed" ? false : null;
      },
      every: 1_000,
      timeout: 75_000,
      failed,
    });
    if (!ok)
      throw new ProtocolError(
        "NETWORK",
        "The deposit is taking longer than usual. It will show up in your balance once Solana finalizes it."
      );
    this.emit({ type: "user" });
    timing("deposit", t0);
    return {
      ok: true,
      id: sig,
      signature: sig,
      summary: `${fmtUsd(amount)} moved to trading`,
      usdc: amount,
    };
  }

  /**
   * Money movements run one at a time, so the automatic sweep never races a withdrawal or the faucet
   * over the same wallet USDC. `fundsBusy` counts what's queued or running.
   */
  private fundsBusy = 0;
  private fundsChain: Promise<unknown> = Promise.resolve();
  private fundsOp<T>(fn: () => Promise<T>): Promise<T> {
    this.fundsBusy++;
    const run = this.fundsChain.then(fn);
    this.fundsChain = run.catch(() => {});
    return run.finally(() => {
      this.fundsBusy--;
    });
  }

  private walletRaw(addr: string): Promise<number> {
    return this.node
      .get<{ confirmed: number }>(`/v1/wallet/${addr}`)
      .then((w) => w.confirmed);
  }

  /**
   * Trading → wallet, `raw` base units. Resolves once the USDC is in the wallet, or as soon as the
   * transaction is away when `settle` is false (the caller watches the balance itself).
   */
  private async moveToWallet(
    s: ScoreSigner,
    raw: number,
    opts: { settle?: boolean; nonce?: bigint } = {}
  ): Promise<TxResult & { mode: "instant" | "request" }> {
    const amount = raw / M;
    const t0 = performance.now();
    // The balance check uses what's already on screen when we have it (the engine refuses an
    // overdraw anyway); the wallet's starting balance is only needed for an over-the-cap request.
    const free =
      this.user && this.session?.address === s.address
        ? this.user.free
        : (await this.node.get<UserView>(`/v1/view/users/${s.address}`)).free;
    if (free < raw)
      throw new ProtocolError(
        "INSUFFICIENT_USDC",
        `You have ${fmtUsd(usd(free))} free to move.`
      );
    const w0 = this.walletRaw(s.address).catch(() => 0);
    const r = await this.node
      .withdraw(s, BigInt(raw), { nonce: opts.nonce })
      .catch((e) => rethrow(e));
    this.emit({ type: "user" });
    if (opts.settle === false)
      return {
        ok: true,
        id: r.signature,
        signature: r.signature,
        summary: `${fmtUsd(amount)} moved to your wallet`,
        usdc: amount,
        mode: r.mode,
      };
    const failed = () =>
      new ProtocolError(
        "NETWORK",
        "The withdrawal transaction failed. Your USDC goes back to your balance when the permit expires (a few minutes)."
      );
    let landed: boolean;
    if (r.mode === "instant") {
      // The same transaction pays custody → wallet: once it's final, the USDC is there.
      landed = await this.untilFinal(r.signature, failed);
    } else {
      // A request is paid by the committer after the next batch (seconds): watch the wallet.
      landed = await this.walletReaches(s.address, (await w0) + raw, failed);
    }
    if (!landed) throw slowPayout();
    this.emit({ type: "user" });
    timing(`withdraw (${r.mode})`, t0);
    return {
      ok: true,
      id: r.signature,
      signature: r.signature,
      summary: `${fmtUsd(amount)} moved to your wallet`,
      usdc: amount,
      mode: r.mode,
    };
  }

  /** Poll the wallet until it holds at least `target` base units (a request payout landing). */
  private walletReaches(addr: string, target: number, failed: () => ProtocolError): Promise<boolean> {
    return this.waitFor({
      pushed: () => () => {},
      poll: async () => ((await this.walletRaw(addr)) >= target ? true : null),
      every: 1_000,
      timeout: 60_000,
      failed,
    });
  }

  private async untilWalletHas(addr: string, target: number): Promise<void> {
    const ok = await this.walletReaches(addr, target, () => new ProtocolError("NETWORK", "The withdrawal request failed. Your USDC goes back to your balance when the permit expires (a few minutes)."));
    if (!ok) throw slowPayout();
  }

  /** Wait until a send / pay-out transaction is final: the destination then holds the USDC. */
  private async settle(sig: string): Promise<void> {
    const ok = await this.untilFinal(
      sig,
      () =>
        new ProtocolError(
          "NETWORK",
          "The withdrawal failed on Solana. Your cash is unchanged in your wallet."
        )
    );
    if (!ok)
      throw new ProtocolError(
        "NETWORK",
        "The withdrawal is taking longer than usual. Check the address in a minute before trying again."
      );
  }

  /** Wallet → another address, `raw` base units. Resolves once final. */
  private async sendOut(
    s: ScoreSigner,
    dest: string,
    raw: number,
    opts: { nonce?: bigint; settle?: boolean } = {}
  ): Promise<TxResult> {
    const amount = raw / M;
    const [w, d] = await Promise.all([
      this.walletRaw(s.address).catch(rethrow),
      this.node.get<{ exists: boolean }>(`/v1/wallet/${dest}`).catch(rethrow),
    ]);
    if (w < raw)
      throw new ProtocolError(
        "INSUFFICIENT_USDC",
        `Your wallet holds ${fmtUsd(usd(w))}.`
      );
    const sig = await this.node
      .send(s, dest, BigInt(raw), !d.exists, opts.nonce)
      .catch((e) => rethrow(e));
    if (opts.settle !== false) await this.settle(sig);
    this.emit({ type: "user" });
    return {
      ok: true,
      id: sig,
      signature: sig,
      summary: `${fmtUsd(amount)} sent to ${short(dest)}`,
      usdc: amount,
    };
  }

  private checkDest(s: ScoreSigner, to: string, amount: number): string {
    const dest = to.trim();
    if (!isAddress(dest))
      throw new ProtocolError("INVALID_AMOUNT", "That isn't a Solana address.");
    if (dest === s.address)
      throw new ProtocolError(
        "INVALID_AMOUNT",
        "That's your own deposit address."
      );
    if (!(amount >= 1))
      throw new ProtocolError("INVALID_AMOUNT", "Withdrawals start at $1.");
    return dest;
  }

  readonly funds: FundsClient = {
    getFunds: async (): Promise<FundsView> => {
      const me = this.me();
      if (!me) return { wallet: 0, app: 0, locked: 0, inOrders: 0 };
      const [w, u] = await Promise.all([
        this.node
          .get<{ confirmed: number }>(`/v1/wallet/${me}`)
          .catch(() => ({ confirmed: 0 })),
        this.node
          .get<UserView>(`/v1/view/users/${me}?${this.after()}`)
          .catch(rethrow),
      ]);
      return {
        wallet: usd(w.confirmed),
        app: usd(u.free),
        locked: usd(u.locked),
        inOrders: usd(u.inOrders),
      };
    },
    toTrading: async (amount: number) => {
      const s = await this.needSigner();
      if (!(amount > 0))
        throw new ProtocolError("INVALID_AMOUNT", "Enter an amount.");
      return this.fundsOp(async () => {
        const w = await this.walletRaw(s.address).catch(() => 0);
        if (usd(w) + 1e-9 < amount)
          throw new ProtocolError(
            "INSUFFICIENT_USDC",
            `Your wallet holds ${fmtUsd(usd(w))} USDC.`
          );
        return this.depositAndWait(s, amount);
      });
    },
    toWallet: async (amount: number) => {
      const s = await this.needSigner();
      if (!(amount > 0))
        throw new ProtocolError("INVALID_AMOUNT", "Enter an amount.");
      return this.fundsOp(() => this.moveToWallet(s, Math.round(amount * M)));
    },
    send: async (to: string, amount: number) => {
      const s = await this.needSigner();
      const dest = this.checkDest(s, to, amount);
      return this.fundsOp(() => this.sendOut(s, dest, Math.round(amount * M)));
    },
    withdraw: async (to: string, amount: number) => {
      const s = await this.needSigner();
      const dest = this.checkDest(s, to, amount);
      const raw = Math.round(amount * M);
      return this.fundsOp(async () => {
        const [w, u] = await Promise.all([
          this.walletRaw(s.address).catch(rethrow),
          this.node.get<UserView>(`/v1/view/users/${s.address}`).catch(rethrow),
        ]);
        if (w + u.free < raw)
          throw new ProtocolError(
            "INSUFFICIENT_USDC",
            `You have ${fmtUsd(usd(w + u.free))} free to withdraw.`
          );
        // Trading → wallet → destination. Instant withdrawals do both in one transaction (the relayer
        // accepts a withdraw followed by the transfer that spends it), so this is one round trip; only
        // a withdrawal over the instant cap pays the wallet first and sends from there.
        if (raw > w) {
          // Trading pays only what the wallet can't; the same transaction sends the whole amount on.
          const need = raw - w;
          const r = await this.node
            .withdraw(s, BigInt(need), {
              to: dest,
              send: BigInt(raw),
              createAccount: !(await this.node
                .get<{ exists: boolean }>(`/v1/wallet/${dest}`)
                .then((d) => d.exists)
                .catch(() => true)),
            })
            .catch((e) => rethrow(e));
          if (r.mode === "instant") {
            await this.settle(r.signature);
            return {
              ok: true,
              id: r.signature,
              signature: r.signature,
              summary: `${fmtUsd(amount)} sent to ${short(dest)}`,
              usdc: amount,
            };
          }
          // Over the instant cap: the node filed a request for `need`, paid to the user's own wallet
          // after the next batch (a request can't carry the onward transfer). Wait for it, then send
          // once. Moving it to the wallet a second time here debited trading twice (I13).
          await this.untilWalletHas(s.address, w + need);
          return this.sendOut(s, dest, raw);
        }
        return this.sendOut(s, dest, raw);
      });
    },
    sweep: async (min = 1) => {
      // Never queue behind another movement, and never wait for a signer: the next poll tries again.
      const s = this.signer;
      if (
        !s ||
        this.funding ||
        this.fundsBusy > 0 ||
        s.address !== this.session?.address
      )
        return null;
      return this.fundsOp(async () => {
        const w = await this.walletRaw(s.address).catch(() => 0);
        // Whole cents only; sub-cent dust stays put rather than costing a transaction.
        const amount = Math.floor(w / 10_000) / 100;
        if (amount < min) return null;
        this.emit({
          type: "funds",
          stage: "pending",
          amount,
          message: `Adding ${fmtUsd(amount)} to your cash`,
        });
        try {
          const r = await this.depositAndWait(s, amount);
          this.emit({
            type: "funds",
            stage: "done",
            amount,
            message: `${fmtUsd(amount)} received. Ready to trade.`,
            signature: r.signature,
          });
          return { ...r, summary: `${fmtUsd(amount)} added to your cash` };
        } catch (e) {
          const err =
            e instanceof ProtocolError
              ? e
              : new ProtocolError(
                  "NETWORK",
                  e instanceof Error ? e.message : "The deposit failed."
                );
          this.emit({
            type: "funds",
            stage: "failed",
            amount,
            title: "Couldn't add your deposit",
            message: `${err.message} We'll try again shortly.`,
          });
          throw err;
        }
      });
    },
  };

  // ------------------------------------------------------------ session

  async getSession(): Promise<UserSession | null> {
    return this.session;
  }

  async signIn(input: SignInInput): Promise<UserSession> {
    const country = input.country ?? "";
    if ((RESTRICTED_COUNTRIES as readonly string[]).includes(country))
      throw new ProtocolError(
        "RESTRICTED",
        `score isn't available to people located in ${country}.`
      );
    if (!input.acceptedTerms)
      throw new ProtocolError(
        "TERMS_NOT_ACCEPTED",
        "Accept the Terms to continue."
      );
    let address = input.identity?.address;
    let id = input.identity?.id;
    let handle = input.identity?.handle;
    if (!address) {
      if (!this.opts.burner)
        throw new ProtocolError(
          "NOT_SIGNED_IN",
          "Sign in with Privy to continue."
        );
      const b = await this.burnerSigner();
      this.setSigner(b);
      address = b.address;
      id = `burner:${address}`;
      handle = short(address);
    }
    const label = {
      google: "Google",
      email: "Email",
      phantom: "Phantom",
      demo: "Test wallet",
    }[input.method];
    const same = this.session?.address === address;
    const session: UserSession = same
      ? { ...this.session!, country: input.country }
      : {
          id: id!,
          method: input.method,
          label: `${label} · ${handle}`,
          address,
          country: input.country,
          createdAt: Date.now(),
        };
    this.session = session;
    saveJson(SESSION_KEY, session);
    this.seenSeq = 0;
    this.emit({ type: "session" });
    void (async () => {
      // Record the sign-in (gate answers) until the oracle confirms it's saved; a dropped request
      // would otherwise lose the user's terms acceptance. Runs in the background: never blocks sign-in.
      for (let attempt = 0; attempt < 4; attempt++) {
        const token = (await this.accessToken?.()) ?? null;
        const r = await fetch(`${this.oracle}/v1/profile`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            country: input.country,
            acceptedTerms: input.acceptedTerms,
            address,
          }),
        }).catch(() => null);
        if (r?.ok || r?.status === 401) break; // saved, or signed out meanwhile
        await new Promise((res) => setTimeout(res, 1_000 * 2 ** attempt));
      }
      // First visit: start them with test USDC (the mock's sign-in gift), unless they already have funds.
      const u = await this.node
        .get<UserView>(`/v1/view/users/${address}`)
        .catch(() => null);
      if (u && u.deposits === 0 && u.free === 0)
        await this.faucet().catch(() => {});
    })();
    return session;
  }

  async signOut(): Promise<void> {
    this.session = null;
    this.user = null;
    this.signer = null;
    this.seenSeq = 0;
    removeKey(SESSION_KEY);
    this.emit({ type: "session" });
  }
}

const slowPayout = () =>
  new ProtocolError(
    "NETWORK",
    "Your USDC is taking longer than usual to leave score. It will show up in your balance; try again in a minute."
  );
