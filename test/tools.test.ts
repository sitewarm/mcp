import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { RESCAN_CAP, WRITE_CAP, WriteBudget, callTool, configFromEnv, type Config } from "../src/call.js";
import { buildTools, loadAllowlist, loadSpec } from "../src/spec.js";

const spec = loadSpec(new URL("../openapi/openapi.yaml", import.meta.url));
const allow = loadAllowlist(new URL("../tools/allowlist.json", import.meta.url));
const excluded = JSON.parse(readFileSync(new URL("../tools/excluded.json", import.meta.url), "utf8")) as Record<string, string>;
const tools = buildTools(spec, allow);
const byName = (n: string) => tools.find((t) => t.name === n)!;

const KEY = "swk_fake_key_for_tests";
const base = "https://api.example.test/api/v1";
const mkCfg = (over: Partial<Config> = {}): Config => ({ baseUrl: base, apiKey: KEY, writes: true, timeoutMs: 1000, budget: new WriteBudget(), ...over });

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const fake = (status = 200, body: unknown = { ok: true }) => vi.fn(async () => json(status, body));
type Call = [URL, RequestInit & { headers: Record<string, string> }];
const lastCall = (f: ReturnType<typeof fake>) => f.mock.calls.at(-1) as unknown as Call;

const SM = "5f0c1c1e-2f64-4a43-9a55-0f6a2f1d9b10";

describe("contract: every operationId of the spec is a tool or is excluded", () => {
  const ids: string[] = [];
  for (const section of [spec.paths, spec.webhooks ?? {}]) {
    for (const item of Object.values<any>(section)) {
      for (const m of ["get", "put", "post", "patch", "delete"]) if (item[m]?.operationId) ids.push(item[m].operationId);
    }
  }

  it("finds the operations", () => {
    expect(ids.length).toBeGreaterThan(30);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("maps each operationId to exactly one of: a tool, an exclusion with a reason", () => {
    const missing = ids.filter((id) => !(id in allow) && !(id in excluded));
    expect(missing, `operations neither mapped nor excluded: ${missing.join(", ")}`).toEqual([]);
    expect(ids.filter((id) => id in allow && id in excluded)).toEqual([]);
  });

  it("has no stale entries and every exclusion states a reason", () => {
    for (const id of [...Object.keys(allow), ...Object.keys(excluded)]) expect(ids, id).toContain(id);
    for (const [id, why] of Object.entries(excluded)) expect(why.length, id).toBeGreaterThan(10);
  });

  it("never exposes an operation that creates or reveals a secret", () => {
    for (const id of ["createApiKey", "rotateWebhookSecret", "createWebhook"]) expect(id in allow).toBe(false);
    for (const t of tools) expect(t.name).not.toMatch(/webhook|secret/);
  });

  it("has one tool per allowlisted operation and the expected read and write sets", () => {
    expect(tools.filter((t) => t.kind === "read").map((t) => t.name)).toEqual(
      [
        "get_api_key", "get_cache_status_report", "get_schedule", "get_site", "get_sitemap", "get_url_set", "get_usage", "get_warm_run",
        "list_api_keys", "list_cache_status_reports", "list_schedules", "list_sitemaps", "list_sites", "list_url_sets", "list_warm_run_results", "list_warm_runs",
      ],
    );
    expect(tools.filter((t) => t.kind === "write").map((t) => t.name)).toEqual([
      "cancel_warm_run", "create_schedule", "delete_schedule", "rescan_url", "trigger_warm_run", "update_schedule",
    ]);
  });
});

describe("annotations", () => {
  it("marks reads read-only and only delete_schedule destructive", () => {
    for (const t of tools) {
      expect(t.annotations.readOnlyHint).toBe(t.kind === "read");
      expect(t.annotations.destructiveHint).toBe(t.name === "delete_schedule");
    }
  });
});

// One valid call per tool: the expected request is checked field by field.
const cases: Array<{ tool: string; args: Record<string, unknown>; method: string; path: string; query?: Record<string, string>; body?: unknown; idem?: boolean }> = [
  { tool: "list_sites", args: { limit: 5, cursor: "c1" }, method: "GET", path: "/sites", query: { limit: "5", cursor: "c1" } },
  { tool: "get_site", args: { siteId: "s1" }, method: "GET", path: "/sites/s1" },
  { tool: "list_sitemaps", args: { siteId: "s1" }, method: "GET", path: "/sites/s1/sitemaps" },
  { tool: "get_sitemap", args: { siteId: "s1", sitemapId: SM }, method: "GET", path: `/sites/s1/sitemaps/${SM}` },
  { tool: "list_url_sets", args: { siteId: "s1" }, method: "GET", path: "/sites/s1/url-sets" },
  { tool: "get_url_set", args: { siteId: "s1", urlSetId: SM }, method: "GET", path: `/sites/s1/url-sets/${SM}` },
  { tool: "list_warm_runs", args: { siteId: "s1", status: "completed" }, method: "GET", path: "/sites/s1/warm-runs", query: { status: "completed" } },
  { tool: "get_warm_run", args: { runId: "r1" }, method: "GET", path: "/warm-runs/r1" },
  { tool: "list_warm_run_results", args: { runId: "r1", final_state: "miss", limit: 10 }, method: "GET", path: "/warm-runs/r1/results", query: { final_state: "miss", limit: "10" } },
  { tool: "list_cache_status_reports", args: { siteId: "s1", warm_run_id: "r1" }, method: "GET", path: "/sites/s1/cache-status-reports", query: { warm_run_id: "r1" } },
  { tool: "get_cache_status_report", args: { reportId: "c1" }, method: "GET", path: "/cache-status-reports/c1" },
  { tool: "list_schedules", args: { siteId: "s1" }, method: "GET", path: "/sites/s1/schedules" },
  { tool: "get_schedule", args: { scheduleId: "sc1" }, method: "GET", path: "/schedules/sc1" },
  { tool: "list_api_keys", args: {}, method: "GET", path: "/api-keys" },
  { tool: "get_api_key", args: { apiKeyId: "k1" }, method: "GET", path: "/api-keys/k1" },
  { tool: "get_usage", args: {}, method: "GET", path: "/usage" },
  {
    tool: "trigger_warm_run",
    args: { siteId: "s1", confirm: true, idempotency_key: "run-1", body: { source: { type: "sitemap", sitemap_id: SM }, options: { fail_on: ["miss", "noindex"] } } },
    method: "POST", path: "/sites/s1/warm-runs", idem: true,
    body: { source: { type: "sitemap", sitemap_id: SM }, options: { fail_on: ["miss", "noindex"] } },
  },
  {
    tool: "rescan_url",
    args: { siteId: "s1", confirm: true, idempotency_key: "rs-1", body: { url: "https://example.com/pricing" } },
    method: "POST", path: "/sites/s1/url-rescans", idem: true, body: { url: "https://example.com/pricing" },
  },
  { tool: "cancel_warm_run", args: { runId: "r1", confirm: true }, method: "POST", path: "/warm-runs/r1/cancel", idem: true },
  {
    tool: "create_schedule",
    args: { siteId: "s1", confirm: true, body: { cadence: { unit: "hour", every: 6 }, source: { type: "sitemap", sitemap_id: SM } } },
    method: "POST", path: "/sites/s1/schedules", idem: true, body: { cadence: { unit: "hour", every: 6 }, source: { type: "sitemap", sitemap_id: SM } },
  },
  { tool: "update_schedule", args: { scheduleId: "sc1", confirm: true, body: { enabled: false } }, method: "PATCH", path: "/schedules/sc1", idem: true, body: { enabled: false } },
  { tool: "delete_schedule", args: { scheduleId: "sc1", confirm: true }, method: "DELETE", path: "/schedules/sc1", idem: false },
];

describe("request shape per tool", () => {
  it("covers every tool", () => {
    expect(cases.map((c) => c.tool).sort()).toEqual(tools.map((t) => t.name).sort());
  });

  it.each(cases)("$tool builds the right request", async (c) => {
    const f = fake(c.method === "POST" ? 202 : 200);
    const r = await callTool(byName(c.tool), c.args, mkCfg(), f as any);
    expect(r.isError, r.text).toBe(false);
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = lastCall(f);
    expect(init.method).toBe(c.method);
    expect(url.origin + url.pathname).toBe(`https://api.example.test/api/v1${c.path}`);
    expect(Object.fromEntries(url.searchParams)).toEqual(c.query ?? {});
    expect(init.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(init.headers["User-Agent"]).toMatch(/^sitewarm-mcp\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/sitewarm\/mcp\)$/);
    expect(init.redirect).toBe("error");
    if (c.body !== undefined) {
      expect(JSON.parse(init.body as string)).toEqual(c.body);
      expect(init.headers["Content-Type"]).toBe("application/json");
    } else {
      expect(init.body).toBeUndefined();
    }
    const hasIdem = "Idempotency-Key" in init.headers;
    expect(hasIdem).toBe(byName(c.tool).idempotency !== "none");
    if (c.args.idempotency_key) expect(init.headers["Idempotency-Key"]).toBe(c.args.idempotency_key);
    expect(init.body === undefined || !String(init.body).includes(KEY)).toBe(true);
  });
});

describe("input validation against the spec", () => {
  const bad: Array<[string, string, Record<string, unknown>, RegExp]> = [
    ["list_warm_runs", "status outside the enum", { siteId: "s1", status: "bogus" }, /status/],
    ["list_warm_run_results", "final_state outside the enum", { runId: "r1", final_state: "bogus" }, /final_state/],
    ["list_sites", "limit over the maximum", { limit: 101 }, /limit/],
    ["get_site", "siteId of the wrong type", { siteId: 5 }, /siteId/],
    ["trigger_warm_run", "sitemap_id that is not a uuid", { siteId: "s1", confirm: true, body: { source: { type: "sitemap", sitemap_id: "nope" } } }, /uuid|format/],
    ["trigger_warm_run", "fail_on state that does not exist", { siteId: "s1", confirm: true, body: { options: { fail_on: ["warm"] } } }, /fail_on|match|one of/],
    ["trigger_warm_run", "top below the minimum", { siteId: "s1", confirm: true, body: { options: { top: 0 } } }, /top/],
    ["rescan_url", "extra member in the body", { siteId: "s1", confirm: true, body: { url: "https://example.com/a", extra: 1 } }, /extra/],
    ["rescan_url", "missing url", { siteId: "s1", confirm: true, body: {} }, /url/],
    ["rescan_url", "missing body", { siteId: "s1", confirm: true }, /body/],
    ["create_schedule", "cadence unit outside the enum", { siteId: "s1", confirm: true, body: { cadence: { unit: "week", every: 1 }, source: { type: "sitemap", sitemap_id: SM } } }, /unit|one of/],
    ["create_schedule", "cadence every of zero", { siteId: "s1", confirm: true, body: { cadence: { unit: "hour", every: 0 }, source: { type: "sitemap", sitemap_id: SM } } }, /every/],
    ["update_schedule", "enabled that is not a boolean", { scheduleId: "sc1", confirm: true, body: { enabled: "no" } }, /enabled/],
    ["cancel_warm_run", "confirm that is false", { runId: "r1", confirm: false }, /confirm/],
    ["trigger_warm_run", "an idempotency key over 255 characters", { siteId: "s1", confirm: true, idempotency_key: "k".repeat(256) }, /idempotency_key/],
    ["get_sitemap", "a sitemapId that is not a uuid", { siteId: "s1", sitemapId: "m1" }, /sitemapId/],
  ];

  it.each(bad)("%s: rejects %s before any request and does not use up a write", async (tool, _why, args, re) => {
    const f = fake();
    const cfg = mkCfg();
    const r = await callTool(byName(tool), args, cfg, f as any);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(re);
    expect(f).not.toHaveBeenCalled();
    expect(cfg.budget!.writes).toBe(0);
  });

  it("accepts a missing idempotency_key by deriving one", async () => {
    const f = fake(202);
    const r = await callTool(byName("trigger_warm_run"), { siteId: "s1", confirm: true }, mkCfg(), f as any);
    expect(r.isError).toBe(false);
    expect(lastCall(f)[1].headers["Idempotency-Key"]).toMatch(/^mcp-[0-9a-f]{32}$/);
  });
});

describe("confirmation and the write opt-in", () => {
  const writes = cases.filter((c) => byName(c.tool).kind === "write");

  it.each(writes)("$tool is refused without confirm", async (c) => {
    const { confirm: _c, ...noConfirm } = c.args;
    const f = fake();
    const r = await callTool(byName(c.tool), noConfirm, mkCfg(), f as any);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/confirm: true/);
    expect(f).not.toHaveBeenCalled();
  });

  it.each(writes)("$tool is refused when writes are off, even with confirm", async (c) => {
    const f = fake();
    const r = await callTool(byName(c.tool), c.args, mkCfg({ writes: false }), f as any);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/SITEWARM_MCP_WRITE=1/);
    expect(f).not.toHaveBeenCalled();
  });

  it("confirm must be exactly true", async () => {
    const f = fake();
    for (const v of ["true", 1, "yes"]) {
      const r = await callTool(byName("cancel_warm_run"), { runId: "r1", confirm: v }, mkCfg(), f as any);
      expect(r.isError).toBe(true);
    }
    expect(f).not.toHaveBeenCalled();
  });
});

describe("session write caps", () => {
  const cancel = (n: number) => ({ runId: `r${n}`, confirm: true });
  const rescan = (n: number) => ({ siteId: "s1", confirm: true, idempotency_key: `k${n}`, body: { url: `https://example.com/p${n}` } });

  it("uses the decided limits", () => {
    expect(WRITE_CAP).toBe(5);
    expect(RESCAN_CAP).toBe(3);
  });

  it("allows 5 write calls and refuses the 6th without sending it", async () => {
    const f = fake(202);
    const cfg = mkCfg();
    for (let i = 1; i <= 5; i++) expect((await callTool(byName("cancel_warm_run"), cancel(i), cfg, f as any)).isError).toBe(false);
    const r = await callTool(byName("cancel_warm_run"), cancel(6), cfg, f as any);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/5 write calls/);
    expect(f).toHaveBeenCalledTimes(5);
    // every write tool is stopped by the same cap, and the sitewarm key never appears
    for (const c of cases.filter((x) => byName(x.tool).kind === "write")) {
      expect((await callTool(byName(c.tool), c.args, cfg, f as any)).isError).toBe(true);
    }
    expect(f).toHaveBeenCalledTimes(5);
  });

  it("does not limit reads, before or after the cap", async () => {
    const f = fake(200);
    const cfg = mkCfg();
    for (let i = 1; i <= 7; i++) await callTool(byName("cancel_warm_run"), cancel(i), cfg, f as any);
    const r = await callTool(byName("list_sites"), {}, cfg, f as any);
    expect(r.isError).toBe(false);
    for (let i = 0; i < 30; i++) expect((await callTool(byName("get_usage"), {}, cfg, f as any)).isError).toBe(false);
  });

  it("allows 3 re-scans and refuses the 4th, while other writes still work", async () => {
    const f = fake(202);
    const cfg = mkCfg();
    for (let i = 1; i <= 3; i++) expect((await callTool(byName("rescan_url"), rescan(i), cfg, f as any)).isError).toBe(false);
    const r = await callTool(byName("rescan_url"), rescan(4), cfg, f as any);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/3 re-scans/);
    expect(f).toHaveBeenCalledTimes(3);
    expect((await callTool(byName("cancel_warm_run"), cancel(1), cfg, f as any)).isError).toBe(false);
    expect((await callTool(byName("cancel_warm_run"), cancel(2), cfg, f as any)).isError).toBe(false);
    // 5 writes used (3 re-scans and 2 others): the total cap now applies
    expect((await callTool(byName("cancel_warm_run"), cancel(3), cfg, f as any)).isError).toBe(true);
    expect(f).toHaveBeenCalledTimes(5);
  });

  it("counts re-scans in the total, so 2 other writes plus 3 re-scans reach the cap", async () => {
    const f = fake(202);
    const cfg = mkCfg();
    await callTool(byName("cancel_warm_run"), cancel(1), cfg, f as any);
    await callTool(byName("cancel_warm_run"), cancel(2), cfg, f as any);
    for (let i = 1; i <= 3; i++) expect((await callTool(byName("rescan_url"), rescan(i), cfg, f as any)).isError).toBe(false);
    expect((await callTool(byName("trigger_warm_run"), { siteId: "s1", confirm: true }, cfg, f as any)).isError).toBe(true);
    expect(cfg.budget!.writes).toBe(5);
    expect(cfg.budget!.rescans).toBe(3);
  });

  it("counts a call the API refused or that failed in transit, because work may have started", async () => {
    const cfg = mkCfg();
    await callTool(byName("cancel_warm_run"), cancel(1), cfg, fake(409, { type: "/problems/conflict", title: "Conflict", status: 409 }) as any);
    await callTool(byName("cancel_warm_run"), cancel(2), cfg, (async () => { throw new Error("reset"); }) as any);
    expect(cfg.budget!.writes).toBe(2);
  });

  it("does not count calls refused before sending", async () => {
    const cfg = mkCfg();
    const f = fake();
    await callTool(byName("cancel_warm_run"), { runId: "r1" }, cfg, f as any); // no confirm
    await callTool(byName("cancel_warm_run"), { ...cancel(1), bogus: 1 }, cfg, f as any); // unknown argument
    await callTool(byName("cancel_warm_run"), cancel(1), mkCfg({ writes: false, budget: cfg.budget }), f as any); // writes off
    expect(cfg.budget!.writes).toBe(0);
    expect(f).not.toHaveBeenCalled();
  });

  it("is per session: each config has its own counters, and configFromEnv creates them", async () => {
    const a = configFromEnv({ SITEWARM_API_URL: base, SITEWARM_API_KEY: KEY, SITEWARM_MCP_WRITE: "1" });
    const b = configFromEnv({ SITEWARM_API_URL: base, SITEWARM_API_KEY: KEY, SITEWARM_MCP_WRITE: "1" });
    expect(a.budget).toBeInstanceOf(WriteBudget);
    expect(a.budget).not.toBe(b.budget);
    const f = fake(202);
    for (let i = 1; i <= 6; i++) await callTool(byName("cancel_warm_run"), cancel(i), a, f as any);
    expect(f).toHaveBeenCalledTimes(5);
    expect((await callTool(byName("cancel_warm_run"), cancel(1), b, f as any)).isError).toBe(false);
  });

  it("counts even when the config has no budget yet", async () => {
    const cfg = mkCfg();
    delete cfg.budget;
    const f = fake(202);
    for (let i = 1; i <= 6; i++) await callTool(byName("cancel_warm_run"), cancel(i), cfg, f as any);
    expect(f).toHaveBeenCalledTimes(5);
  });
});

describe("errors from the API", () => {
  it("surfaces status, title, detail, code and type, never the key", async () => {
    const f = fake(422, { type: "/problems/site-not-verified", code: "site-not-verified", title: "Site not verified", status: 422, detail: `Verify the site first. ${KEY}` });
    const r = await callTool(byName("trigger_warm_run"), { siteId: "s1", confirm: true }, mkCfg(), f as any);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("HTTP 422 Site not verified");
    expect(r.text).toContain("code: site-not-verified");
    expect(r.text).toContain("type: /problems/site-not-verified");
    expect(r.text).not.toContain(KEY);
  });

  it("surfaces quota and re-scan limit members", async () => {
    const q = fake(422, { type: "/problems/quota-exceeded", code: "quota-exceeded", title: "Quota exceeded", status: 422, limit: "urls", current: 600, max: 500 });
    const r = await callTool(byName("trigger_warm_run"), { siteId: "s1", confirm: true }, mkCfg(), q as any);
    expect(r.text).toMatch(/limit: urls[\s\S]*current: 600[\s\S]*max: 500/);
    const d = fake(429, { type: "/problems/rescan-limit-reached", code: "rescan-limit-reached", title: "Daily re-scan limit reached", status: 429, scope: "url", daily_limit: 20, resets_at: "2026-10-29T00:00:00.000Z" });
    const r2 = await callTool(byName("rescan_url"), { siteId: "s1", confirm: true, idempotency_key: "k", body: { url: "https://example.com/a" } }, mkCfg(), d as any);
    expect(r2.text).toMatch(/code: rescan-limit-reached[\s\S]*scope: url[\s\S]*daily_limit: 20[\s\S]*resets_at/);
  });

  it.each([
    [401, "unauthorized"],
    [403, "insufficient-scope"],
    [404, "not-found"],
    [409, "conflict"],
    [429, "rate-limited"],
    [500, "internal-error"],
    [503, "service-unavailable"],
  ])("maps HTTP %i to an error that names the status and the code", async (status, code) => {
    const f = fake(status, { type: `/problems/${code}`, code, title: "Problem", status });
    const r = await callTool(byName("get_site"), { siteId: "s1" }, mkCfg(), f as any);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`HTTP ${status}`);
    expect(r.text).toContain(`code: ${code}`);
  });

  it("passes Retry-After on to the model", async () => {
    const f = vi.fn(async () => json(429, { type: "/problems/rate-limited", code: "rate-limited", title: "Slow down", status: 429 }, { "Retry-After": "12" }));
    const r = await callTool(byName("get_site"), { siteId: "s1" }, mkCfg(), f as any);
    expect(r.text).toContain("retry after: 12");
  });

  it("does not echo a non-JSON error page", async () => {
    const f = vi.fn(async () => new Response("<html>bad gateway</html>", { status: 502 }));
    const r = await callTool(byName("get_site"), { siteId: "s1" }, mkCfg(), f as any);
    expect(r).toEqual({ isError: true, text: "HTTP 502" });
  });
});

describe("redaction", () => {
  it("removes the key from a successful answer that echoes it", async () => {
    const r = await callTool(byName("get_api_key"), { apiKeyId: "k1" }, mkCfg(), fake(200, { id: "k1", name: `n ${KEY}` }) as any);
    expect(r.isError).toBe(false);
    expect(r.text).not.toContain(KEY);
    expect(r.text).toContain("[redacted]");
  });

  it("removes the key from every error path", async () => {
    const f = vi.fn(async () => {
      throw new Error(`connect failed Bearer ${KEY}`);
    });
    const r = await callTool(byName("get_site"), { siteId: "s1" }, mkCfg(), f as any);
    expect(r.text).not.toContain(KEY);
  });
});

describe("tool schemas", () => {
  it("describe every argument of a write tool in a way a client can validate", () => {
    for (const t of tools.filter((x) => x.kind === "write")) {
      expect((t.inputSchema.properties as any).confirm).toEqual(expect.objectContaining({ const: true }));
      expect(t.inputSchema.additionalProperties).toBe(false);
    }
  });
});
