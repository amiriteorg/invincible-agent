/**
 * The metering proxy for paid eval runs on a shared host. It holds the providers' keys (files only its own user can
 * read) and gives each run a random token instead, through a control socket only the runner's group can reach. It
 * forwards each request to its provider unchanged but for the key, reads the provider's own token counts from the
 * reply, prices them, and refuses (HTTP 402) a run past its cap and every run once the day's cap is reached.
 * Standard library only, with Invincible-agent's price table.
 *
 *   node bench/meter/proxy.ts --config meter.json
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { costOf, modelInfo, type Price } from "../../src/providers/models.ts";

export interface Upstream {
  /** The provider's base URL; a request to /<name>/<path> goes to <baseUrl>/<path>. */
  baseUrl: string;
  /** How the key is sent and the usage read: OpenAI-style (Bearer, `usage`) or Anthropic-style (x-api-key). */
  format: "openai" | "anthropic";
  keyFile: string;
  /** A second key, used only once the provider has refused the first (401 or 403). */
  spareKeyFile?: string;
}

export interface MeterConfig {
  /** Where requests come in: "host:port" (127.0.0.1, and the host's address on a task network). */
  listen: string[];
  /** The control socket's path. Its folder's permissions decide who may open runs. */
  control: string;
  /** Where the ledger and the request log go. */
  stateDir: string;
  /** The day's cap in USD (UTC days), over every upstream. */
  dayCapUsd: number;
  upstreams: Record<string, Upstream>;
  /** Prices by model id, over IA's own table (USD per 1M tokens). */
  prices?: Record<string, Price>;
}

interface Run {
  run: string;
  token: string;
  capUsd: number;
  spentUsd: number;
  requests: number;
  upstreams: string[] | null;
  open: boolean;
}

interface Usage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

const MAX_BODY = 64 * 1024 * 1024;
const utcDay = (at = new Date()): string => at.toISOString().slice(0, 10);
const utcMonth = (at = new Date()): string => at.toISOString().slice(0, 7);

/** A key file's content, refused unless only its owner can read it. */
export function readKeyFile(path: string): string {
  const mode = statSync(path).mode & 0o777;
  if (mode & 0o077) throw new Error(`${path} can be read by others (mode ${mode.toString(8)}): a key file must be 600`);
  const key = readFileSync(path, "utf8").trim();
  if (!key) throw new Error(`${path} is empty`);
  return key;
}

/** Reads the provider's own token counts out of a reply, streamed or not. */
export class UsageMeter {
  private readonly format: "openai" | "anthropic";
  private buffer = "";
  private whole = "";
  private usage: Partial<Usage> | null = null;
  private readonly decoder = new TextDecoder();

  constructor(format: "openai" | "anthropic") {
    this.format = format;
  }

  feed(chunk: Uint8Array): void {
    const text = this.decoder.decode(chunk, { stream: true });
    if (this.whole.length < 16 * 1024 * 1024) this.whole += text;
    this.buffer += text;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line.startsWith("data:")) this.read(line.slice(5).trim());
    }
    if (this.buffer.length > 4 * 1024 * 1024) this.buffer = this.buffer.slice(-1024 * 1024);
  }

  private read(data: string): void {
    if (!data.startsWith("{")) return;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    this.take(o);
  }

  private take(o: Record<string, unknown>): void {
    if (this.format === "anthropic") {
      const u = (o.type === "message_start" ? (o.message as Record<string, unknown> | undefined)?.usage : o.usage) as Record<string, number> | undefined;
      if (!u) return;
      const prior = this.usage ?? {};
      this.usage = {
        inputTokens: u.input_tokens ?? prior.inputTokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? prior.cacheReadTokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? prior.cacheWriteTokens ?? 0,
        outputTokens: u.output_tokens ?? prior.outputTokens ?? 0,
      };
      return;
    }
    const u = o.usage as Record<string, unknown> | undefined;
    if (!u || typeof u.prompt_tokens !== "number") return;
    const details = u.prompt_tokens_details as Record<string, number> | undefined;
    const cached = Math.min(u.prompt_tokens, details?.cached_tokens ?? (typeof u.prompt_cache_hit_tokens === "number" ? u.prompt_cache_hit_tokens : 0));
    this.usage = { inputTokens: u.prompt_tokens - cached, cacheReadTokens: cached, cacheWriteTokens: 0, outputTokens: typeof u.completion_tokens === "number" ? u.completion_tokens : 0 };
  }

  /** The counts, or null if the reply carried none. */
  result(): Usage | null {
    if (!this.usage && this.whole.trimStart().startsWith("{")) {
      try {
        this.take(JSON.parse(this.whole) as Record<string, unknown>);
      } catch {
        // not one JSON body
      }
    }
    if (!this.usage) return null;
    return { inputTokens: this.usage.inputTokens ?? 0, cacheReadTokens: this.usage.cacheReadTokens ?? 0, cacheWriteTokens: this.usage.cacheWriteTokens ?? 0, outputTokens: this.usage.outputTokens ?? 0 };
  }
}

const HOP = new Set(["host", "connection", "keep-alive", "transfer-encoding", "content-length", "authorization", "x-api-key", "x-goog-api-key", "accept-encoding", "proxy-authorization", "upgrade"]);
const BACK_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "content-length", "content-encoding"]);

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

export class Meter {
  private readonly config: MeterConfig;
  private readonly keys = new Map<string, { primary: string; spare: string | null; useSpare: boolean }>();
  private readonly runs = new Map<string, Run>();
  private spentToday = 0;
  private day = utcDay();
  private readonly monthByUpstream = new Map<string, number>();
  private servers: Server[] = [];
  private control: Server | null = null;
  readonly ledgerPath: string;
  readonly requestsPath: string;

  constructor(config: MeterConfig, keyCheck: (key: string, file: string) => void = () => {}) {
    this.config = config;
    for (const [name, u] of Object.entries(config.upstreams)) {
      const primary = readKeyFile(u.keyFile);
      keyCheck(primary, u.keyFile);
      const spare = u.spareKeyFile ? readKeyFile(u.spareKeyFile) : null;
      if (spare) keyCheck(spare, u.spareKeyFile!);
      this.keys.set(name, { primary, spare, useSpare: false });
    }
    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
    this.ledgerPath = join(config.stateDir, "ledger.jsonl");
    this.requestsPath = join(config.stateDir, "requests.jsonl");
    this.loadLedger();
  }

  /** Today's spend and this month's per upstream, from the ledger (a restart keeps them; open runs end with it). */
  private loadLedger(): void {
    if (!existsSync(this.ledgerPath)) return;
    const day = utcDay();
    const month = utcMonth();
    for (const line of readFileSync(this.ledgerPath, "utf8").split("\n")) {
      if (!line.startsWith("{")) continue;
      try {
        const e = JSON.parse(line) as { kind: string; day: string; month: string; usd: number; upstream?: string };
        if (e.kind !== "spend") continue;
        if (e.day === day) this.spentToday += e.usd;
        if (e.month === month && e.upstream) this.monthByUpstream.set(e.upstream, (this.monthByUpstream.get(e.upstream) ?? 0) + e.usd);
      } catch {
        // a torn line
      }
    }
  }

  private rollDay(): void {
    const day = utcDay();
    if (day !== this.day) {
      this.day = day;
      this.spentToday = 0;
    }
  }

  /** The day's spend plus what open runs could still spend. */
  committed(): number {
    this.rollDay();
    let open = 0;
    for (const r of this.runs.values()) if (r.open) open += Math.max(0, r.capUsd - r.spentUsd);
    return this.spentToday + open;
  }

  status(): Record<string, unknown> {
    return {
      day: this.day,
      dayCapUsd: this.config.dayCapUsd,
      spentTodayUsd: this.spentToday,
      committedUsd: this.committed(),
      openRuns: [...this.runs.values()].filter((r) => r.open).length,
      monthToDateUsd: Object.fromEntries(this.monthByUpstream),
    };
  }

  openRun(run: string, capUsd: number, upstreams: string[] | null): { token: string } | { refused: string } {
    if (!(capUsd > 0)) return { refused: "a run needs a cap above 0" };
    if (this.committed() + capUsd > this.config.dayCapUsd + 1e-9) return { refused: `the day's cap ($${this.config.dayCapUsd}) can't hold another $${capUsd}` };
    const token = `meter-${randomBytes(24).toString("hex")}`;
    this.runs.set(token, { run, token, capUsd, spentUsd: 0, requests: 0, upstreams, open: true });
    this.ledger({ kind: "open", run, usd: capUsd });
    return { token };
  }

  closeRun(token: string): Run | null {
    const r = this.runs.get(token);
    if (!r || !r.open) return null;
    r.open = false;
    this.ledger({ kind: "close", run: r.run, usd: r.spentUsd });
    return r;
  }

  private ledger(e: Record<string, unknown>): void {
    const at = new Date();
    appendFileSync(this.ledgerPath, `${JSON.stringify({ t: at.toISOString(), day: utcDay(at), month: utcMonth(at), ...e })}\n`, { mode: 0o600 });
  }

  private price(model: string): Price | null {
    return this.config.prices?.[model] ?? modelInfo(model, {}).price;
  }

  /** A request on the listening side: /<upstream>/<path>, with a run's token as its key. */
  async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://meter");
    const [, name, ...rest] = url.pathname.split("/");
    const upstream = name ? this.config.upstreams[name] : undefined;
    if (!name || !upstream) return send(res, 404, { error: { message: `meter: no upstream "${name ?? ""}"` } });
    const auth = String(req.headers.authorization ?? "");
    const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : String(req.headers["x-api-key"] ?? "").trim();
    const run = this.runs.get(token);
    if (!run || !run.open) return send(res, 401, { error: { message: "meter: not an open run's token" } });
    if (run.upstreams && !run.upstreams.includes(name)) return send(res, 403, { error: { message: `meter: this run may not use ${name}` } });
    this.rollDay();
    if (this.spentToday >= this.config.dayCapUsd) return send(res, 402, { error: { message: `meter: the day's cap ($${this.config.dayCapUsd}) is reached` } });
    if (run.spentUsd >= run.capUsd) return send(res, 402, { error: { message: `meter: this run's cap ($${run.capUsd}) is reached` } });
    const body = await readBody(req);
    if (body === null) return send(res, 413, { error: { message: "meter: request too large" } });
    let model = "";
    try {
      model = String((JSON.parse(body.toString("utf8") || "{}") as { model?: unknown }).model ?? "");
    } catch {
      // not JSON: no model
    }
    const price = this.price(model);
    if (!price) return send(res, 400, { error: { message: `meter: no price known for model "${model}", so no cap could hold on it` } });

    const target = `${upstream.baseUrl.replace(/\/+$/, "")}/${rest.join("/")}${url.search}`;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && typeof v === "string") headers[k] = v;
    const keys = this.keys.get(name)!;
    const started = Date.now();
    const call = (key: string): Promise<Response> =>
      fetch(target, {
        method: req.method ?? "POST",
        headers: { ...headers, ...(upstream.format === "anthropic" ? { "x-api-key": key } : { authorization: `Bearer ${key}` }) },
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        redirect: "manual",
      });
    let reply: Response;
    try {
      reply = await call(keys.useSpare && keys.spare ? keys.spare : keys.primary);
      if ((reply.status === 401 || reply.status === 403) && keys.spare && !keys.useSpare) {
        keys.useSpare = true;
        this.log({ run: run.run, upstream: name, note: "the provider refused the first key; using the spare from now on" });
        await reply.body?.cancel();
        reply = await call(keys.spare);
      }
    } catch (error) {
      return send(res, 502, { error: { message: `meter: ${name} unreachable: ${error instanceof Error ? error.message : String(error)}` } });
    }
    const back: Record<string, string> = {};
    reply.headers.forEach((v, k) => {
      if (!BACK_HOP.has(k)) back[k] = v;
    });
    res.writeHead(reply.status, back);
    const meter = new UsageMeter(upstream.format);
    try {
      if (reply.body) for await (const chunk of reply.body) {
        meter.feed(chunk as Uint8Array);
        res.write(chunk);
      }
    } catch {
      // the stream broke: what it carried is counted below
    }
    res.end();
    const usage = meter.result();
    // A failed request is not billed; a successful one without counts is charged what the run had left.
    const cost = usage ? (costOf(usage, price) ?? 0) : reply.ok ? Math.max(0, run.capUsd - run.spentUsd) : 0;
    run.spentUsd += cost;
    run.requests++;
    this.spentToday += cost;
    this.monthByUpstream.set(name, (this.monthByUpstream.get(name) ?? 0) + cost);
    this.ledger({ kind: "spend", run: run.run, upstream: name, model, usd: cost });
    this.log({ run: run.run, upstream: name, host: new URL(upstream.baseUrl).host, model, status: reply.status, ...(usage ?? {}), usageKnown: usage !== null, costUsd: cost, ms: Date.now() - started });
  }

  private log(e: Record<string, unknown>): void {
    appendFileSync(this.requestsPath, `${JSON.stringify({ t: new Date().toISOString(), ...e })}\n`, { mode: 0o600 });
  }

  /** The control socket: POST /runs {run, capUsd, upstreams?}, DELETE /runs/<token>, GET /status. */
  private async controlRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://control").pathname;
    if (req.method === "GET" && path === "/status") return send(res, 200, this.status());
    if (req.method === "POST" && path === "/runs") {
      const body = await readBody(req);
      let o: { run?: unknown; capUsd?: unknown; upstreams?: unknown } = {};
      try {
        o = JSON.parse(body?.toString("utf8") || "{}") as typeof o;
      } catch {
        return send(res, 400, { error: "the body must be JSON" });
      }
      const upstreams = Array.isArray(o.upstreams) ? o.upstreams.map(String) : null;
      if (upstreams?.some((u) => !this.config.upstreams[u])) return send(res, 400, { error: "an unknown upstream" });
      const opened = this.openRun(String(o.run ?? ""), Number(o.capUsd), upstreams);
      return "token" in opened ? send(res, 200, { token: opened.token }) : send(res, 402, { error: opened.refused });
    }
    if (req.method === "DELETE" && path.startsWith("/runs/")) {
      const r = this.closeRun(decodeURIComponent(path.slice(6)));
      return r ? send(res, 200, { run: r.run, spentUsd: r.spentUsd, requests: r.requests }) : send(res, 404, { error: "no open run with that token" });
    }
    send(res, 404, { error: "unknown" });
  }

  async start(): Promise<{ addresses: string[] }> {
    const addresses: string[] = [];
    for (const l of this.config.listen) {
      const i = l.lastIndexOf(":");
      const host = l.slice(0, i);
      const port = Number(l.slice(i + 1));
      const server = createServer((req, res) => {
        this.forward(req, res).catch((e: unknown) => {
          if (!res.headersSent) send(res, 500, { error: { message: `meter: ${e instanceof Error ? e.message : String(e)}` } });
          else res.end();
        });
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      const a = server.address();
      addresses.push(typeof a === "object" && a ? `${host}:${a.port}` : l);
      this.servers.push(server);
    }
    if (existsSync(this.config.control)) rmSync(this.config.control);
    const control = createServer((req, res) => {
      this.controlRequest(req, res).catch(() => send(res, 500, { error: "control failed" }));
    });
    await new Promise<void>((resolve, reject) => {
      control.once("error", reject);
      control.listen(this.config.control, resolve);
    });
    chmodSync(this.config.control, 0o660);
    this.control = control;
    return { addresses };
  }

  async stop(): Promise<void> {
    for (const s of [...this.servers, ...(this.control ? [this.control] : [])]) {
      s.closeAllConnections();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const i = process.argv.indexOf("--config");
  const path = i === -1 ? undefined : process.argv[i + 1];
  if (!path) {
    process.stderr.write("usage: node bench/meter/proxy.ts --config meter.json\n");
    process.exit(2);
  }
  const config = JSON.parse(readFileSync(path, "utf8")) as MeterConfig;
  const meter = new Meter(config);
  meter.start().then(
    ({ addresses }) => process.stderr.write(`meter: listening on ${addresses.join(", ")}; control at ${config.control} (${dirname(config.control)})\n`),
    (e: unknown) => {
      process.stderr.write(`meter: ${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
  const stop = (): void => {
    meter.stop().then(() => process.exit(0));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
