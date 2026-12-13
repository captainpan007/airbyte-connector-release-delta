# Airbyte Connector Release Delta Actor

Provide the public Airbyte source slug and a caller-generated random lowercase UUID v4 watch key. Keep and reuse the key for this connector. The Actor forwards to the pinned Worker and stores the filtered, structured release observation. It never reads a private Airbyte deployment.

Configure private `APIFY_SHARED_SECRET` and the public Worker origin `WORKERS_BASE_URL` in Actor settings. Run `npm ci && npm run typecheck && npm run build && npm test` locally. In the publisher console configure exactly one custom Pay-per-Event named `airbyte-release-check` at proposed US$0.02, without additional start/item events that would charge failures. The included JSON documents event intent; it is not proof of console configuration or launch.

Successful baseline, changed, and unchanged observations are eligible for the event. Invalid inputs, provider failures, and Worker error responses do not invoke the charge method. The Actor never retries a lost charge acknowledgement. The local build does not prove production charging.
