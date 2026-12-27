# wangquan-cloud

> Legacy optional backend. The current 忘荃 web deployment uses Tencent CloudBase
> PostgreSQL + HTTP cloud function and points `app/cloud-config.js` at that gateway.
> This directory is kept for reference and its test suite remains runnable.

Cloudflare Workers + D1 backend for the optional paired-device sync and AI relay in 忘荃.
It has no accounts or OAuth: creating a space returns a high-entropy sync code, and that code
is the bearer credential shared by the paired devices. Only `cloudflare/` is part of this
backend; its Worker imports the shared generators from `../scripts/ai-service.mjs`.

## Deploy

You need a Cloudflare account and network access for Wrangler. Wrangler is already a
devDependency, and the root `package.json` provides `cloud:dev`, `cloud:deploy`, and
`test:cloud`. Run these commands from the repository root:

```powershell
npm install
npx wrangler login
npx wrangler d1 create wangquan-cloud
```

The checked-in `wrangler.toml` and `app/cloud-config.js` already point at the 忘荃
deployment. To deploy your own independent backend, create a database as above, copy the
printed `database_id` into `cloudflare/wrangler.toml`, and update `apiBase` in
`app/cloud-config.js` after deploying. Then apply the schema and deploy:

```powershell
# Required: creates spaces/events and the events(space_key, seq) index in remote D1.
npx wrangler d1 execute wangquan-cloud --remote --config cloudflare/wrangler.toml --file=cloudflare/schema.sql

npm run cloud:deploy
```

Wrangler prints the deployed URL (`https://wangquan-cloud.<your-subdomain>.workers.dev` when
`workers_dev = true`). Check it with `GET /api/health`; it should return
`{"ok":true,"service":"wangquan-cloud","version":1}`.

For local development, initialize the local D1 database first:

```powershell
npx wrangler d1 execute wangquan-cloud --local --config cloudflare/wrangler.toml --file=cloudflare/schema.sql
npm run cloud:dev
```

## API

| Method | Path | Auth | Result |
| --- | --- | --- | --- |
| `GET` | `/api/health` | none | `200 {ok, service, version}` |
| `POST` | `/api/sync/spaces` | none | `201 {code, createdAt}` |
| `GET` | `/api/sync/events?after=0&limit=200` | Bearer | `200 {events, cursor, hasMore}` |
| `POST` | `/api/sync/events` | Bearer | `200 {accepted, duplicates}` |
| `POST` | `/api/ai/memory-hook` | Bearer | `200 {memory_hook, model}` |
| `POST` | `/api/ai/origin-explanation` | Bearer | `200 {explanation, model}` |

Every response has `Content-Type: application/json; charset=utf-8`, the CORS headers for
`GET, POST, OPTIONS`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`.
`OPTIONS` returns `204` for any path. Errors are `{ "error": { "code": "...", "message": "..." } }`;
other requests to unknown routes return `404`, and unsupported methods on known routes return `405`.

Sync details:

- Codes are `WQ-` plus six groups of four characters from the base32 alphabet without
  `I`, `O`, `0`, or `1`, generated from 15 random bytes (120 bits). Auth accepts lowercase,
  missing/gapped hyphens, and extra whitespace, then canonicalizes before hashing. Only the
  SHA-256 hex digest of the canonical code is stored in `spaces`; the plaintext code is shown
  once by the create response and cannot be recovered.
- `after` defaults to `0` and must be a non-negative safe integer; `limit` defaults to `200`,
  must be a positive safe integer, and clamps to `500`. Events are returned in ascending `seq`
  order with a `limit + 1` probe to set `hasMore`.
- Event batches allow at most 200 events and 1,000,000 JSON bytes. `review`, `setting`, and
  `ai_cache` data are rebuilt from their exact allowlisted fields and stored as canonical
  JSON; unknown or missing data fields are rejected. Unknown top-level event/body keys are
  ignored. The whole batch is validated before the first insert; duplicate
  `(space_key, event_id)` pairs are ignored and counted. Empty batches are accepted as
  `{accepted: 0, duplicates: 0}`.
- `setting.key` rejects `aiServiceConfig` and API-key / sync-credential-like names
  (including the client rule that rejects keys starting with `api?key` or `sync`), so
  credentials never enter synced settings. Review events require all six normalized fields.
- A code is a personal bearer credential: anyone holding it can read and append to that
  space. There is no recovery, revocation, or rate-limiting endpoint. To revoke a leaked
  code, delete its `spaces` row and its `events` rows from D1 and pair fresh devices with a
  new space.

AI details:

- Both AI routes require a valid sync space token. The body (max 64 KB) carries the user's
  own `config`; `enabled` must be `true`, `baseUrl` must be HTTPS, and its hostname must be in
  `AI_ALLOWED_HOSTS`. The checked-in default is `api.deepseek.com,api.openai.com`; edit the
  `[vars]` entry and redeploy to change it (an empty value blocks all upstream hosts).
- Worker code never persists or logs API keys, request bodies, or sync codes. The API key is
  sent only in the upstream `Authorization` header; the client's sync token is never forwarded.
  Upstream requests use `redirect: "error"` and the retry budgets, prompt handling, sanitization,
  and `AiServiceError` messages already implemented in `scripts/ai-service.mjs`.
- Non-allowlisted hosts return `400 AI_HOST_NOT_ALLOWED`; the other generators' config checks
  (disabled service, missing/oversized key, model, base URL) keep their existing status/code.
  AI output is returned to the caller and not stored server-side. Origin explanations require
  a non-empty `chain` or return `400 MISSING_ETYMOLOGY_CHAIN`.
- Known HTTP/LLM errors keep the status/code/message from `AiServiceError`; unexpected failures
  return a generic `500 INTERNAL_ERROR` without details. Request bodies too large return `413`.

## Tests

From the repository root after `npm install`:

```powershell
node --check cloudflare/src/worker.mjs
npm run test:cloud
```

The 12 tests use an in-memory sql.js D1 adapter, run the schema, mock the upstream AI
`fetch` through `env.__testFetch`, and never start a server or make a network request.
