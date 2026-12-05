import { createHash } from "node:crypto";
import { inspect } from "node:util";
import type { ToolDef } from "./spec.js";
import { validateArgs } from "./validate.js";
import { VERSION } from "./version.js";

/** Holds the API key so that logging, JSON.stringify, string interpolation or util.inspect of a config never shows it. */
export class Secret {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return "[redacted]";
  }
  toJSON(): string {
    return "[redacted]";
  }
  [inspect.custom](): string {
    return "[redacted]";
  }
}

export const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
export const USER_AGENT = `sitewarm-mcp/${VERSION} (+https://github.com/sitewarm/mcp)`;

/** Write calls allowed per server session (one process), and the lower cap for re-scans, which count in both. */
export const WRITE_CAP = 5;
export const RESCAN_CAP = 3;
const RESCAN_OPERATION = "rescanUrl";

/**
 * Counts the write calls of one session. A call is counted when it is about to be sent, whatever the API
 * answers, because a request that timed out may still have started work. Calls refused before sending
 * (writes off, no confirm, invalid arguments) are not counted.
 */
export class WriteBudget {
  writes = 0;
  rescans = 0;
  constructor(
    readonly cap = WRITE_CAP,
    readonly rescanCap = RESCAN_CAP,
  ) {}

  /** Reserves one write for the tool. Returns a refusal text, or undefined when the call may go on. */
  reserve(tool: Pick<ToolDef, "name" | "operationId">): string | undefined {
    const rescan = tool.operationId === RESCAN_OPERATION;
    if (this.writes >= this.cap) {
      return `${tool.name} was not sent: this session already made ${this.cap} write calls, which is the limit. Tell the user. Only the user can start a new session.`;
    }
    if (rescan && this.rescans >= this.rescanCap) {
      return `${tool.name} was not sent: this session already made ${this.rescanCap} re-scans, which is the limit for re-scans. Other write tools may still be used. Tell the user.`;
    }
    this.writes += 1;
    if (rescan) this.rescans += 1;
    return undefined;
  }
}

export interface Config {
  baseUrl: string;
  apiKey: string | Secret;
  writes: boolean;
  timeoutMs: number;
  /** Per-session write counters. Created on the first write when absent; configFromEnv sets one. */
  budget?: WriteBudget;
}

export interface ToolResult {
  isError: boolean;
  text: string;
}

const IDEMPOTENCY_BUCKET_MS = 10 * 60 * 1000;

export function configFromEnv(env: Record<string, string | undefined>): Config {
  const baseUrl = env.SITEWARM_API_URL?.trim();
  const apiKey = env.SITEWARM_API_KEY?.trim();
  if (!baseUrl) throw new Error("SITEWARM_API_URL is not set (the API base URL you were given, https).");
  if (!apiKey) throw new Error("SITEWARM_API_KEY is not set.");
  if (!/^[\x21-\x7e]+$/.test(apiKey)) throw new Error("SITEWARM_API_KEY must be printable ASCII without whitespace.");
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new Error("SITEWARM_API_URL is not a valid URL.");
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) throw new Error("SITEWARM_API_URL must be https.");
  if (u.username || u.password) throw new Error("SITEWARM_API_URL must not contain credentials.");
  if (u.search || u.hash || baseUrl.includes("?") || baseUrl.includes("#")) {
    throw new Error("SITEWARM_API_URL must not contain a query string or a fragment.");
  }
  return {
    baseUrl: baseUrl.replace(/\/+$/, ""),
    apiKey: new Secret(apiKey),
    writes: env.SITEWARM_MCP_WRITE === "1",
    timeoutMs: DEFAULT_TIMEOUT_MS,
    budget: new WriteBudget(),
  };
}

/** `limit` must be an integer in 1..100; undefined, null or 0 mean the server default and are not sent. */
function limitError(v: unknown): string | undefined {
  if (v === undefined || v === null || v === 0) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 100) return "Argument limit must be an integer between 1 and 100.";
  return undefined;
}

/** Reads at most MAX_BODY_BYTES; a larger body is cancelled and reported, never buffered whole. */
async function readBody(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

class BodyTooLargeError extends Error {}

/** Write tools are not even listed unless the operator turned them on. */
export function visibleTools(tools: ToolDef[], cfg: Pick<Config, "writes">): ToolDef[] {
  return cfg.writes ? tools : tools.filter((t) => t.kind === "read");
}

export function deriveIdempotencyKey(tool: string, args: Record<string, unknown>, now = Date.now()): string {
  const { idempotency_key: _k, confirm: _c, ...rest } = args;
  const h = createHash("sha256")
    .update(JSON.stringify([tool, sortKeys(rest), Math.floor(now / IDEMPOTENCY_BUCKET_MS)]))
    .digest("hex");
  return `mcp-${h.slice(0, 32)}`;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, sortKeys(x)]),
    );
  }
  return v;
}

/** Path ids: no slash, backslash, whitespace or control character. "." and ".." are refused separately. */
const SAFE_ID = /^[^/\\\s\x00-\x1f\x7f]{1,255}$/;

const fail = (text: string): ToolResult => ({ isError: true, text });

const keyOf = (cfg: Config): string => (typeof cfg.apiKey === "string" ? cfg.apiKey : cfg.apiKey.reveal());

/** Defense in depth: an API that echoes the credential back never gets it into tool output. */
function redactText(input: string, key: string): string {
  if (!key) return input;
  // The key as is, as JSON string content (escaped), and percent-encoded.
  const forms = new Set([key, JSON.stringify(key).slice(1, -1), encodeURIComponent(key)]);
  let text = input;
  for (const f of forms) if (f && text.includes(f)) text = text.split(f).join("[redacted]");
  return text;
}

function redact(r: ToolResult, key: string): ToolResult {
  const text = redactText(r.text, key);
  return text === r.text ? r : { ...r, text };
}

export async function callTool(
  tool: ToolDef,
  rawArgs: unknown,
  cfg: Config,
  fetchImpl: typeof fetch = fetch,
): Promise<ToolResult> {
  try {
    return redact(await run(tool, rawArgs, cfg, fetchImpl), keyOf(cfg));
  } catch {
    return fail("The request failed.");
  }
}

async function run(tool: ToolDef, rawArgs: unknown, cfg: Config, fetchImpl: typeof fetch): Promise<ToolResult> {
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  if (typeof args !== "object" || Array.isArray(args)) return fail("Arguments must be an object.");
  if (tool.kind === "write") {
    if (!cfg.writes) return fail(`${tool.name} is disabled. The operator must start this server with SITEWARM_MCP_WRITE=1.`);
    if (args.confirm !== true) {
      return fail(`${tool.name} changes data or consumes quota. Ask the user, then call again with confirm: true.`);
    }
  }
  const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(args).filter((k) => !(k in props));
  if (unknown.length) return fail(`Unknown argument(s): ${unknown.join(", ")}.`);
  for (const r of (tool.inputSchema.required ?? []) as string[]) {
    if (args[r] === undefined && r !== "idempotency_key") return fail(`Missing required argument: ${r}.`);
  }

  if (tool.queryParams.includes("limit")) {
    const bad = limitError(args.limit);
    if (bad) return fail(bad);
  }

  // Optional members sent as null, and limit 0, mean "not set". The idempotency key is given or derived before checking.
  const checked: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || (v === null && !tool.pathParams.includes(k) && k !== "body") || (k === "limit" && v === 0)) continue;
    checked[k] = v;
  }
  let idemKey: string | undefined;
  if (tool.idempotency !== "none") {
    const given = args.idempotency_key;
    if (given !== undefined && given !== null) {
      idemKey = typeof given === "string" ? given : undefined; // a non-string fails validation below
      checked.idempotency_key = given;
    } else if (tool.idempotency === "required") {
      // Derived only where the spec requires the header (a warm run or a re-scan). Elsewhere none is sent,
      // so two different changes in a row (pause, resume, pause) are never replayed as the first one.
      idemKey = deriveIdempotencyKey(tool.name, args);
      checked.idempotency_key = idemKey;
    }
  }
  for (const p of tool.pathParams) {
    const v = args[p];
    // Ids are opaque, but never a path segment that URL parsing would resolve or split.
    if (typeof v !== "string" || !SAFE_ID.test(v) || v === "." || v === "..") {
      return fail(`Argument ${p} must be an id: a non-empty string without "/", "\\" or whitespace, and not "." or "..".`);
    }
  }
  const invalid = validateArgs(tool, checked);
  if (invalid) return fail(invalid);

  let path = tool.path;
  for (const p of tool.pathParams) {
    const v = args[p];
    // Ids are opaque, but never a path segment that URL parsing would resolve or split.
    if (typeof v !== "string" || !SAFE_ID.test(v) || v === "." || v === "..") {
      return fail(`Argument ${p} must be an id: a non-empty string without "/", "\\" or whitespace, and not "." or "..".`);
    }
    path = path.replace(`{${p}}`, encodeURIComponent(v));
  }
  const url = new URL(cfg.baseUrl + path);
  const basePath = new URL(cfg.baseUrl).pathname.replace(/\/+$/, "");
  if (!url.pathname.startsWith(`${basePath}/`) && url.pathname !== basePath) return fail("The request path is not valid.");
  for (const q of tool.queryParams) {
    const v = args[q];
    if (v === undefined || v === null || (q === "limit" && v === 0)) continue;
    if (Array.isArray(v)) for (const x of v) url.searchParams.append(q, String(x));
    else url.searchParams.set(q, String(v));
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${keyOf(cfg)}`,
    Accept: "application/json, application/problem+json",
    "User-Agent": USER_AGENT,
  };
  let body: string | undefined;
  if (tool.hasBody && args.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(args.body);
  }
  if (idemKey) headers["Idempotency-Key"] = idemKey;

  if (tool.kind === "write") {
    cfg.budget ??= new WriteBudget();
    const refused = cfg.budget.reserve(tool);
    if (refused) return fail(refused);
  }

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: tool.method,
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : DEFAULT_TIMEOUT_MS),
    });
  } catch (e) {
    const name = (e as Error).name;
    return fail(name === "TimeoutError" ? "The request timed out." : "Could not reach the API.");
  }

  // redirect: "error" stops a real fetch. A caller-supplied fetch may have followed one anyway; never use that answer.
  if (res.redirected || (res.status >= 300 && res.status < 400) || (res.url && new URL(res.url).origin !== url.origin)) {
    return fail("The API answered with a redirect. Redirects are not followed.");
  }

  let text: string;
  try {
    text = await readBody(res);
  } catch (e) {
    return fail(
      e instanceof BodyTooLargeError
        ? "The response is larger than 32 MiB and was not read."
        : (e as Error).name === "TimeoutError"
          ? "The request timed out."
          : "The response body could not be read.",
    );
  }
  let json: unknown;
  let parsed = true;
  try {
    json = text.trim() ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
    parsed = false;
  }
  if (res.ok) {
    // A 2xx body that is not JSON (an HTML page from a proxy, say) is an error that names the status, never the body.
    if (!parsed && res.status !== 204) return fail(`The API answered HTTP ${res.status} with a body that is not valid JSON.`);
    const out = json === undefined ? (text || "OK") : JSON.stringify(json, null, 2);
    return { isError: false, text: out };
  }
  return fail(describeProblem(res, json, keyOf(cfg)));
}

/** Problem members are data: control characters are dropped and the length is capped. */
function clipText(v: unknown): string {
  return String(v ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ").slice(0, 500);
}

/** RFC 9457 problem to a message the model can act on. The API key is never part of it. */
export function describeProblem(res: Response, json: unknown, key = ""): string {
  // Redact first, then clip, so a cut can never leave a piece of the key behind.
  const clip = (v: unknown): string => clipText(redactText(String(v ?? ""), key));
  const p = (json && typeof json === "object" ? json : {}) as Record<string, unknown>;
  const parts = [`HTTP ${res.status}${typeof p.title === "string" ? ` ${clip(p.title)}` : ""}`];
  if (typeof p.detail === "string") parts.push(clip(p.detail));
  if (typeof p.code === "string") parts.push(`code: ${clip(p.code)}`);
  if (typeof p.type === "string") parts.push(`type: ${clip(p.type)}`);
  for (const k of ["limit", "current", "max", "scope", "daily_limit", "resets_at"]) {
    if (typeof p[k] === "string" || typeof p[k] === "number") parts.push(`${k}: ${clip(p[k])}`);
  }
  const ra = res.headers.get("retry-after");
  if (ra) parts.push(`retry after: ${clip(ra)}`);
  if (Array.isArray(p.errors)) {
    const lines = p.errors
      .slice(0, 10)
      .map((e) => (e && typeof e === "object" ? `${clip((e as Record<string, unknown>).pointer)}: ${clip((e as Record<string, unknown>).detail)}` : ""))
      .filter(Boolean);
    if (lines.length) parts.push(`errors:\n${lines.join("\n")}`);
  }
  return parts.join("\n");
}
