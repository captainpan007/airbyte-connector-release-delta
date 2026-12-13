# Airbyte Connector Release Delta MCP

For self-managed Airbyte operators: poll published source-connector versions and migration deadlines against a private watch baseline, without providing production credentials.

External replay through the same Worker bundle + Miniflare D1, with a real Node HTTPS outbound bridge: 10/10 sources passed both rounds, second round averaged **330 B (~83 heuristic tokens)** from **6,094 B** of official YAML per source (~18.5× fewer bytes). Native local Wrangler could not reach public HTTPS in this sandbox; see the evidence and exact scope in [LIVE_SMOKE.md](LIVE_SMOKE.md).

MCP configuration after the Worker is deployed at the intended origin:

```json
{"mcpServers":{"airbyteReleaseDelta":{"url":"https://airbyte-connector-release-delta.xiongmaopan7.workers.dev/mcp"}}}
```

Fail closed: invalid requests, provider blocks, missing or malformed data, oversize documents, redirects and timeouts do not modify the prior watch or debit credits. No upgrade is declared safe. This package is validated locally; it is not currently published by this run.

## Tool surface

- `check_connector_release` via MCP or `POST /v1/check`: `connector` like `source-shopify` and a private random lowercase UUID v4 `watch_key`. Reuse that watch key only for the same connector. This builds your baseline, then returns only image/record changes. Initial and unchanged validated checks are billable.
- `list_connector_watches` via MCP or `POST /v1/status`: free. Supply `watch_key` in the body when anonymous. Authenticated callers can omit it to list up to 32 of their watches.
- `GET /health`, `GET /openapi.json`, `GET /.well-known/mcp.json` and `GET /llms.txt` are public and free.
- Currency is not part of results. Comparison uses version/date text and change digests. When the answer has more than eight changes, `truncated:true` marks a bounded response. The included official source is the evidence; do not treat missing rows as proof of compatibility.

## Reproduce

```sh
npm ci
npm run typecheck && npm test
(cd apify-wrapper && npm ci && npm run typecheck && npm run build && npm test)
npm run db:migrate:local
npm run dev -- --port 8788 --ip 127.0.0.1
```

In a second terminal on the same machine, run `node scripts/live_smoke.mjs http://127.0.0.1:8788` against fresh D1 state. If the local Worker runtime cannot make a permitted outbound HTTPS request, use `node scripts/live_smoke.mjs --dispatch LIVE_SMOKE_RAW.json`, which sends the same Worker bundle's allowlisted GETs to live Airbyte over Node HTTPS. This mode is local smoke evidence, not production networking proof. Never run the smoke against a publicly deployed Worker.

The intended Apify event is `airbyte-release-check` at a provisional US$0.02 per successful observation. This price is an experiment, not verified demand. API and anonymous ledger counts are not money; the anonymous Workers allowance is 20 successful observations per UTC day. Keep the Actor's secret and Worker authentication material in runtime configuration only. See [LAUNCH.md](LAUNCH.md) for the publish gate.
