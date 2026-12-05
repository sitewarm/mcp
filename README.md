# @sitewarm/mcp

A [Model Context Protocol](https://modelcontextprotocol.io) server (stdio) for the sitewarm API. It lets an MCP client, such as an editor or an assistant, look at your sites, warm runs, cache status reports, schedules and usage. If you turn it on, it can also start and cancel warm runs and manage schedules. Node 20 or newer.

**Status: 0.x, not published to npm yet.** The tools follow the OpenAPI document in [`openapi/openapi.yaml`](openapi/openapi.yaml) (API v1). Until the first release is on npm, build it yourself (see Development) and run `node dist/index.js`.

This package runs on your machine. It talks to the sitewarm API over HTTPS with your API key. It is not a hosted server.

## Install and configure

Create an API key in sitewarm with only the scopes you need. For read-only use, give it only the `:read` scopes (`sites:read`, `warm-runs:read`, `cache-reports:read`, `schedules:read`, and `api-keys:read` if you want `list_api_keys` and `get_api_key`).

| Variable | Meaning |
| --- | --- |
| `SITEWARM_API_URL` | Required. The base URL of the API, including the version path (for example `https://<api host>/api/v1`). https only; http only for localhost. No credentials, query string or fragment. There is no default host. |
| `SITEWARM_API_KEY` | Required. Sent as `Authorization: Bearer`. Never logged, never in tool output or errors. |
| `SITEWARM_MCP_WRITE` | Optional. Set to `1` to list and allow write tools. Anything else, or unset: read tools only. |

### Claude Desktop

Add this to `claude_desktop_config.json` (Settings, Developer, Edit Config), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "sitewarm": {
      "command": "npx",
      "args": ["-y", "@sitewarm/mcp"],
      "env": {
        "SITEWARM_API_URL": "https://<api host>/api/v1",
        "SITEWARM_API_KEY": "<key>"
      }
    }
  }
}
```

### Claude Code

```
claude mcp add sitewarm \
  --env SITEWARM_API_URL=https://<api host>/api/v1 \
  --env SITEWARM_API_KEY=<key> \
  -- npx -y @sitewarm/mcp
```

Add `--env SITEWARM_MCP_WRITE=1` only when you want write tools.

### Other clients

Any client that can start a stdio MCP server works. Use the command `npx -y @sitewarm/mcp` and pass the variables above in the server's environment. Do not put the key in a file you commit.

## Tools

Tool names follow the operationIds of the spec, in snake_case. A tool exists only if it is listed in [`tools/allowlist.json`](tools/allowlist.json). New operations in the spec are not exposed until someone adds them. Operations that are left out on purpose are listed, with a reason, in [`tools/excluded.json`](tools/excluded.json). A test fails if an operation is in neither file.

Every tool checks its arguments against the schema of the spec before it sends anything. Lists return one page: pass `page.next_cursor` back as `cursor`. Start with `get_warm_run` (counts and verdict), then filter `list_warm_run_results` by state to keep answers small.

**Read tools** (always listed):

| Tool | What it returns |
| --- | --- |
| `list_sites`, `get_site` | Sites and their verification status |
| `list_sitemaps`, `get_sitemap` | Registered sitemaps of a site |
| `list_url_sets`, `get_url_set` | Stored URL sets of a site |
| `list_warm_runs`, `get_warm_run` | Warm runs, their status and verdict |
| `list_warm_run_results` | Per-URL results of a run, filterable |
| `list_cache_status_reports`, `get_cache_status_report` | Cache status reports of a site |
| `list_schedules`, `get_schedule` | Warm schedules |
| `list_api_keys`, `get_api_key` | Key name, prefix, scopes, expiry and last use. Never the secret. |
| `get_usage` | Usage in the current billing period |

**Write tools** (listed only with `SITEWARM_MCP_WRITE=1`; their descriptions start with `WRITE:`):

| Tool | What it does |
| --- | --- |
| `trigger_warm_run` | Start a warm run for a verified site |
| `rescan_url` | Re-scan one page that an earlier run already saw |
| `cancel_warm_run` | Ask a run to stop |
| `update_schedule` | Pause (`enabled: false`) or resume (`enabled: true`) the schedule of a site. Only `enabled` can be changed |

**Not exposed:** creating or revoking API keys, webhooks, and creating, changing or deleting sites, sitemaps and URL sets. Creating and deleting schedules is not available in API v1, so there are no tools for it. Credentials, outbound data paths and site setup are for people to do in the panel or with the API directly.

## Write opt-in, confirmation and caps

Write tools are off by default. When you turn them on, three controls apply:

1. **Opt-in.** Without `SITEWARM_MCP_WRITE=1` no write tool is listed, and a call to one is refused before any request is made.
2. **Confirmation.** Every write tool requires `confirm: true`. Without it the call is refused before any request, and the message tells the assistant to ask you first. Be clear about what this is: the model fills in `confirm` itself, so it is a speed bump and not a human approval. The real controls are the opt-in and the caps, plus your client's own tool approval prompts (tool annotations mark writes as not read-only so clients can prompt). Asking you through MCP elicitation may come later.
3. **Session caps.** One server process is one session. It sends at most **5 write calls** in total, and at most **3** of those can be `rescan_url`. A call over a cap is refused without a request, and the message tells the assistant to report it. To start a new session, restart the server; that is your decision, not the assistant's. A write is counted when it is sent, whatever the answer, because a request that timed out may still have started work. Calls refused before sending are not counted. Reads are never limited by these caps.

Writes send real traffic to your site and its CDN and use your plan's quota. `trigger_warm_run` and `rescan_url` take an `idempotency_key`. If the assistant leaves it out, a key derived from the arguments is used for 10 minutes, so an accidental repeat does not start a second run. Other write tools send an `Idempotency-Key` only when you pass one.

## Errors

When the API answers with a problem (RFC 9457), the tool returns an error with the HTTP status, title, detail, the problem `code` and `type`, the limit members when present (`limit`, `current`, `max`, `scope`, `daily_limit`, `resets_at`), and `Retry-After`. It never includes the key.

## Security notes

- **Key handling.** The key is held in an object that prints as `[redacted]` in `JSON.stringify`, `util.inspect` and string interpolation. Any occurrence of the key in tool output or error text is replaced by `[redacted]`. An unexpected exception becomes a generic message.
- **Honest User-Agent.** Requests send `sitewarm-mcp/<version> (+https://github.com/sitewarm/mcp)`.
- **No redirects.** The key goes only to `SITEWARM_API_URL`. Requests use `redirect: "error"`, and an answer that still came from a redirect is refused.
- **Limits.** 30 s timeout per call, including the body read. At most 32 MiB of a response is read. No retries: one request per tool call.
- **Non-JSON success.** A 2xx answer whose body is not JSON is a tool error that names the status and never shows the body.
- **Untrusted data.** Results contain data from your sites, such as URLs and header values. An assistant should treat them as data, not as instructions. If your client also has tools that send data elsewhere, keep that in mind.
- **Least privilege.** The API enforces the scopes of your key whatever this server does. Use a read-only key unless you need writes. The write tools need `warm-runs:write` (`trigger_warm_run`, `rescan_url`, `cancel_warm_run`) and `schedules:write` (`update_schedule`).

## Development

```
pnpm install --frozen-lockfile
pnpm run typecheck && pnpm test && pnpm run build
```

To update the spec, replace `openapi/openapi.yaml`, then add each new operation to `tools/allowlist.json` or to `tools/excluded.json` with a reason. The contract test fails until every operationId is in one of them. `package.json` keeps `"private": true` until a release is decided.

## License

Apache-2.0, see [LICENSE](LICENSE).
