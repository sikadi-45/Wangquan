# 忘荃 · 腾讯云开发 CloudBase

CloudBase is the domestic deployment target for 忘荃: static hosting for the web app,
an HTTP cloud function for the sync API, and CloudBase PostgreSQL for storage.
AI generation is intentionally **not** routed through this backend. The PWA calls a
CORS-enabled provider directly with the user's own API key; the desktop executable keeps
using its local same-origin bridge.

## Resources

- Static hosting: `app/` at `/`
- Cloud function: `cloudbase/functions/wangquan-api`
- PostgreSQL tables: `wangquan_spaces`, `wangquan_events`
- Gateway routes: `/api` → `wangquan-api`, `/` → static hosting
- API: `GET /api/health`, `POST /api/sync/spaces`, `GET|POST /api/sync/events`

The sync protocol is unchanged: codes are hashed with SHA-256 before storage, event
batches are validated before any write, event IDs are idempotent per space, and review,
setting, and AI-cache payloads are rebuilt from allowlisted fields. The backend never
receives API keys because AI requests do not use the sync backend.

## Current deployment

- Environment: `wangquan-d4g7scxwv2d2993e1` (Shanghai, PostgreSQL mode, free trial
  through 2027-06-28)
- Gateway / public web app: <https://wangquan-d4g7scxwv2d2993e1-1583662956.ap-shanghai.app.tcloudbase.com/>
- Static hosting mirror: <https://wangquan-d4g7scxwv2d2993e1-1583662956.tcloudbaseapp.com/>
- API base: `https://wangquan-d4g7scxwv2d2993e1-1583662956.ap-shanghai.app.tcloudbase.com`
- Cloud function: `wangquan-api` (HTTP function, Node.js 24, 1024 MB)
- Environment ID and server API key for local deploys live only in the Git-ignored
  `.env.local`.

The HTTP function listens on port 9000 through `scf_bootstrap`; this is required for
CloudBase V2 HTTP functions. The gateway `/api` route has `EnableSafeDomain` (gateway-level
CORS handling) turned off, because the function itself emits the CORS headers. Enabling
both layers duplicates `Access-Control-Allow-Origin` (`origin,*`) and breaks browser
requests. Keep gateway CORS off on this route, or migrate all CORS handling to the gateway
and remove it from the function.

## First-time setup

Prerequisites: a Tencent Cloud account with real-name verification, Node.js 22+ locally,
and a CloudBase environment. Creating an environment may involve a plan or free-trial
quota shown in the console; review the current price in the console before purchasing.

1. Install project and function dependencies:

   ```powershell
   npm install
   npm install --prefix cloudbase/functions/wangquan-api
   ```

2. Log in with the CloudBase CLI (device authorization or browser callback):

   ```powershell
   npx tcb login
   npx tcb env list
   ```

3. Create an environment if needed. CloudBase CLI 3.9.5+ creates PostgreSQL-mode
   environments:

   ```powershell
   npx tcb env create --alias wangquan --package baas_personal --region ap-shanghai
   ```

   A free experience environment or a paid plan may also be selected in the CloudBase
   console. Put the resulting environment ID into `.env.local` (ignored by Git).

4. Create a server-side environment API key and keep its one-time plaintext value only in
   `.env.local`:

   ```powershell
   npx tcb env apikey create wangquan-server -e <envId>
   ```

   `.env.local`:

   ```dotenv
   TCB_ENV_ID=<envId>
   CLOUDBASE_APIKEY=<server API key>
   ```

   The function receives `CLOUDBASE_APIKEY` through `cloudbaserc.json` using the
   `{{env.CLOUDBASE_APIKEY}}` reference. Never commit `.env.local`.

5. Validate and deploy functions, migrations, static hosting, and gateway routes:

   ```powershell
   npx tcb validate
   npm run cloudbase:deploy
   npx tcb env detail -e <envId> --json
   ```

   If gateway routing, function runtime, or static hosting reports an environment
   prerequisite, follow the error output (for example, enable static hosting in the
   console) and rerun the same deploy command. The first deployment can take a few
   minutes while the cloud installs `@cloudbase/node-sdk`.

   New PostgreSQL environments use Cloud Function V2, which only supports Node.js 24
   and requires at least 1024 MB memory. The checked-in `cloudbaserc.json` already sets
   `Nodejs24.11` and `1024` MB.

   If clients will call the gateway from the static hosting mirror or GitHub Pages
   (cross-origin), turn off gateway-level CORS on the API route once so the function's
   CORS headers are not duplicated:

   ```powershell
   npx tcb gateway route update --path /api --no-cors-check
   ```

## URLs and production domain

`tcb deploy` prints the static website URL, gateway URL, and each route's URL. Put the
gateway origin (the HTTPS origin serving `/` and `/api`) into `app/cloud-config.js` as
`apiBase`, deploy the frontend again, and verify:

```powershell
Invoke-WebRequest https://<gateway-host>/api/health
```

CloudBase default domains (`*.tcloudbaseapp.com`, `*.app.tcloudbase.com`) are suitable
for development but show a browser notice page on navigation and are not intended for
production distribution. To remove the notice and use a stable production address,
bind a custom domain in CloudBase; a domain accelerated from mainland China requires ICP
filing. This repository keeps the CloudBase environment ID and API key out of source
files so a self-hosted deployment can use its own environment.

## Local tests

```powershell
npx tcb validate
npm run test:cloudbase
```

`cloudbase/test/api.test.mjs` exercises the HTTP request handler with an in-memory adapter:
health/CORS, method limits, hashed sync codes, canonical authorization variants, event
normalization, atomic batch validation, idempotency, per-space isolation, pagination,
base64 bodies, and request limits. The Cloudflare Worker test suite remains available
for the previous optional backend.

## Operational notes

- Deleting a space and its events can be done in the CloudBase database console or via a
  one-off `ExecutePGSql` command; no public delete endpoint exists.
- The sync code is a bearer credential. Anyone with it can read and append to that one
  space. There is no account recovery or rate-limit endpoint in this MVP.
- Keep `CLOUDBASE_APIKEY` only in the function environment. Do not expose it to the
  browser or put it in `app/cloud-config.js`.
