# Live smoke evidence

## Accepted local Worker + actual public HTTPS bridge run

`node scripts/live_smoke.mjs --dispatch LIVE_SMOKE_RAW.json` exited 0 at 2026-12-10T10:13:20.657Z. The built Worker code ran under real local Miniflare/workerd with fresh D1 migrations. Its outbound service checked the exact HTTPS allowlist, then made live Node GETs to Airbyte without credentials. No metadata content was prerecorded or mocked. The bridge applies only to this local smoke runner; it is not production code.

All 10 targets created an isolated first-round baseline; all 10 yielded unchanged observations on round two. Round 2 average: **190 ms, 330 B, ~83 tokens** (UTF-8 bytes / 4 rounded per response; not tokenizer telemetry). Raw official inputs averaged 6093.7 bytes; ~18.5× size reduction using both averages. Timing includes local dispatch, bridge network, YAML normalization and D1. It is not a production SLA.

| Public Airbyte slug | Raw upstream bytes | Round 1 status/state/ms | Round 2 status/state/ms | Round 2 bytes / estimated tokens |
|---|---:|---|---|---:|
| `source-postgres` | 3743 | 200/baseline/2923 | 200/unchanged/159 | 331 / 83 |
| `source-mysql` | 3992 | 200/baseline/2910 | 200/unchanged/205 | 327 / 82 |
| `source-mssql` | 4658 | 200/baseline/185 | 200/unchanged/161 | 323 / 81 |
| `source-stripe` | 7293 | 200/baseline/180 | 200/unchanged/203 | 325 / 82 |
| `source-shopify` | 8837 | 200/baseline/211 | 200/unchanged/165 | 327 / 82 |
| `source-salesforce` | 4070 | 200/baseline/168 | 200/unchanged/169 | 335 / 84 |
| `source-github` | 4669 | 200/baseline/162 | 200/unchanged/217 | 325 / 82 |
| `source-s3` | 14681 | 200/baseline/178 | 200/unchanged/211 | 319 / 80 |
| `source-google-sheets` | 3193 | 200/baseline/172 | 200/unchanged/209 | 341 / 86 |
| `source-zendesk-support` | 5801 | 200/baseline/202 | 200/unchanged/204 | 343 / 86 |

Negatives: nonexistent official slug returned HTTP 404 `UPSTREAM_NOT_FOUND`; URL-shaped input returned HTTP 400 `INVALID_INPUT` without outbound request. Both returned `ok:false,billable:false`.

D1 reconciliation: 22 attempts, 20 billable successes, 20 charged units, 2 failures, 0 failure charges, one UTC caller quota row with 20 used and 10 persisted watch rows. Local logs contain no watch keys or raw source. See `LIVE_SMOKE_RAW.json`.

## Native Wrangler attempt and first bridge run

- A new local D1 received both migrations, and `wrangler dev` accepted loopback REST traffic. The sandbox workerd network transport could not reach the public endpoint: 0/20 real-input acceptances, 21 upstream transport failures including nonexistent slug, one rejected URL-shaped input. All 22 outcomes stayed unbillable; 0 debits and 0 stored watches. This run did not pass the native outbound gate. See `LIVE_WRANGLER_RAW.json` and `LIVE_WRANGLER_LEDGER_RAW.json`.
- The first separate bridge run was 16/20 with 4 underlying Node fetch timeouts (3,850 ms bridge deadline); it correctly charged only 16 and billed no errors. Four later valid observations were first baselines, not genuine unchanged comparisons. The above is a new-database two-round run, not a suppressed first failure. See `LIVE_BRIDGE_FIRST_RAW.json`.

No production, marketplace, or real payment action was executed. The production networking and billing canary must pass before publication.
