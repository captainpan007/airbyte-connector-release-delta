# Airbyte Connector Release Delta: launch copy and gate

## Registry
Copy the adjacent `server.json` after the intended origin serves the manifest and the publisher has verified the corresponding `io.github.captainpan007` namespace.

```json
{
  "$schema": "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
  "name": "io.github.captainpan007/airbyte-connector-release-delta",
  "title": "airbyte-connector-release-delta",
  "description": "Check published Airbyte connector release revisions and migration deadlines.",
  "version": "0.1.0",
  "remotes": [
    {
      "type": "streamable-http",
      "url": "https://airbyte-connector-release-delta.xiongmaopan7.workers.dev/mcp",
      "headers": [
        {
          "name": "Authorization",
          "description": "Optional Bearer API key for prepaid credits.",
          "isRequired": false,
          "isSecret": true
        }
      ]
    }
  ]
}
```

## Glama description

Airbyte Connector Release Delta tracks public Airbyte source-connector metadata independent of private Airbyte credentials. Make a private watch for a connector to see new image versions, breaking-version records, date changes and removed records on later checks. Each answer cites its canonical publication and only returns typed facts and change digests. A quiet check is not evidence of upgrade safety.

## Smithery description

Monitor public Airbyte connector maintenance metadata from an MCP client. Use a connector slug and your private watch key to record an isolated baseline, then retrieve compact release changes. Read existing watch status free. No production login, no connector change, no automatic migration.

## Apify Store draft

Title: Airbyte Connector Release Watch (Public Sources)

Tell your agent which published Airbyte source connector to watch, then reuse the same private random UUID for that connector. A small response shows published image changes and added, changed, or removed breaking-release metadata. It never reads or mutates your installation. Raw migration text is never passed through. Use the official source to plan each upgrade.

Input: `connector`, `watch_key`. Output: observed version, prior version, state, dated deltas, source reference and truncation status. Tests cover source errors and state isolation. There is no coverage guarantee for private, archived, or enterprise-only connectors.

Suggested experiment: one custom Pay-per-Event `airbyte-release-check`, US$0.02 per validated successful check, including baseline/unchanged. Do not configure paid start/row events; they could bill failed runs. Proposed price is not a confirmed sale or platform setting.

## Production gate

No production resources were created by this run. Before publication, provision a fresh Worker D1 database, put its real ID in `wrangler.toml`, apply migrations remotely, bind runtime-only authentication, and explicitly enable the intended Cloudflare routing (local config keeps `workers_dev=false`). Deploy only under authorized account setup. Verify discovery and one intentional live real-data check at the own Worker, and compare usage_events, free_quota and Apify's custom event in a private low-cost canary before exposing the public listing. Cloud source delivery latency, sandbox-native fetch, permissions, storefront approvals, and exact event billing have not been verified at production. Do not advertise validated sell-through or live billing.
