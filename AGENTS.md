# MCP Worker engineering rules

1. Zero credential leakage. Never write API keys, tokens, secrets, .env or .dev.vars files into source, history, artifacts, or synced folders. Bind credentials at runtime; never log request payloads or authorization headers.
2. No unresolved implementation markers, dummy success, disabled checks, omitted branches, or unverified claims. Run the root and Actor commands in README before handoff.
3. No floating-point money. Use BigInt integer minor units for prices, amounts and deltas and text for persisted monetary values. API credit counters are integer usage counts, not currency. Apify's catalog JSON price declaration is static metadata, not arithmetic.
4. Fail closed with zero debit on invalid, blocked, unreadable, failed, or timed-out calls. Every tool failure returns ok:false, billable:false, error_code, fix_hint and retryable; protocol-level errors carry this in JSON-RPC error data when available. Only a validated, serializable success can reach the atomic credit statement or one custom Apify event. A provider acknowledgement of unknown status is not a safe automatic retry.
5. No headless Puppeteer, Playwright, residential proxy, or equivalent heavy dependency.

## Engineering guardrails
- Use DB.batch in chunks of at most 8 prepared statements. A sequence of chunks is not atomic; use conditional watch CAS and exact write-marker debit in the same D1 transaction.
- Never scan the complete body for HTML words and classify arbitrary legal JSON strings as a block. Gate on expected content type and size, parse YAML strictly before canonicalization and validate caller JSON, then validate the concrete response schema. Treat real HTML, malformed, rejected, or unreadable responses as unbillable.
- Never duplicate the Actor custom success event with synthetic startup, default dataset, platform usage pass-through, or a paid minimum. Verify a failed sandbox run event ledger before asserting zero platform cost.
- Do not provision, deploy, publish, or change a production account in this repository's offline validation.
