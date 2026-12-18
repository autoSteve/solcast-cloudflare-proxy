# JavaScript Solcast Solar hobbyist API Proxy

This is a JavaScript Worker proxy for the Solcast Solar hobbyist API.

Originally designed to run on the Cloudflare Workers free tier, it can also be run locally with Wrangler.

It is compatible with the Home Assistant custom component integration Solcast Solar, which is available via the Marketplace for 3rd party components. See the [ADVOPTIONS.md](https://github.com/BJReplay/ha-solcast-solar/blob/main/ADVOPTIONS.md) file there for the way to configure it to use a proxy. The minimum supportable version of the Solcast Solar integration is v4.7.0, with specific proxy-aware capabilities added in that release to match this repository reference implementation.

The proxy runs independently and can serve any Solcast API client.

The worker provides forecasts, estimated actuals, scheduling guidance and cached rooftop resource serving, allowing multiple consumers to utilise a limited number of hobbyist API calls for more than one API consumer. Multiple Solcast API keys will also be proxied by a single instance.

**Contents**

- [Architecture](#architecture)
- [Behaviour](#behaviour)
- [Home Assistant: Switching between direct API access and the proxy](#home-assistant-switching-between-direct-api-access-and-the-proxy)
- [Runtime controls (`wrangler.toml` `[vars]`)](#runtime-controls-wranglertoml-vars)
- [Replacing a Solcast API key](#replacing-a-solcast-api-key)
- [Forced updates](#forced-updates)
- [Initial resource bootstrap](#initial-resource-bootstrap)
- [Endpoints](#endpoints)
- [Example `wrangler.toml`](#example-wranglertoml)
- [Deployment](#deployment)
- [Local simulator workflow](#local-simulator-workflow)
- [Verification examples](#verification-examples)
- [Home Assistant integration notes](#home-assistant-integration-notes)
- [Durable Object storage notes](#durable-object-storage-notes)
- [Troubleshooting](#troubleshooting)
- [Prerequisites](#prerequisites)
- [Response headers issued](#response-headers-issued)

## Architecture

- Runtime: Cloudflare Worker (`proxy_cloudflare.js`), but will run in Wrangler with a Python launcher.
- Coordinator: one Durable Object (`ProxyCoordinator`).
- State store: SQLite-backed Durable Object storage.
- Scheduler model:
  - Worker cron trigger is a fixed per-minute tick (`* * * * *`) with light runtime.
  - Coordinator computes due forecast/actual update times from its schedule.
  - Retries are alarm-driven for efficiency and effective back-off delay between attempts.

For local deployment, see [Local simulator workflow](#local-simulator-workflow) and the example `wrangler.toml`. Set the Solcast host/port to `api.solcast.com.au`/`443` to use the live API. The Python launcher runs the worker using Wrangler and binds to all interfaces by default, or a specific interface when configured.

An alternative Docker deployment is also templated in this repository. Set up the `wrangler.toml` to point at api.solcast.com.au with desired scheduling and then `docker compose up -d --build`. It will have a self-signed certificate, so test (and bootstrap) with something like `curl -ksS "https://localhost:9443/rooftop_sites?format=json&api_key=my2E8APIykeysgoesxaheregkblahPuv"`.

## Behaviour

- There are three schedule modes:
  - `cron`, fetching updates at specific times of the UTC-based day.
  - `daylight`, dividing sunrise-to-sunset into `UPDATE_DIVISIONS` equal intervals and fetching at the start of each interval. The first update is at sunrise; the last is one interval before sunset, closely matching the Home Assistant integration's interval approach, but rounded to whole minutes.
  - `all_day`, spreading updates over 24 hours, with optional additional updates at specific times.
- A schedule for the day ahead, rebuilt on startup and the first cron tick of the new UTC day.
- Discovery-backed site registration and stale-site cleanup. Requesting rooftop sites registers an API key's sites without collecting resources.
- Forecast collection is scheduled; recurring estimated-actuals collection is optional and disabled by default. Explicit initial resource bootstrap is available independently of these schedules.
- Home Assistant integration retry model is lock-step: one retryable failure puts participating resources into coordinated retry where they follow the proxy retry delay advice.
- While retry is active, scheduled tick forecast collection is suppressed and retries are handled by the Durable Object alarm.

## Home Assistant: Switching between direct API access and the proxy

Coordinate the switch so direct collection stops before proxy collection starts. Switching at the UTC midnight quota reset gives the proxy a fresh daily allowance.

The integration and proxy track API usage separately. When switching during a UTC day, allow for calls already made directly plus the proxy's remaining scheduled collections. Clients share the proxy's cached data, so repeated reads use the same upstream collection.

Keep the integration's existing sites, usage, forecasts and other cache files, as they will be compatible.

### Direct access to proxy

1. Deploy and configure the Worker, allowing for the number of sites, API keys and enabled resources when choosing its collection schedule. Verify the per-minute cron in the Cloudflare Observability logs; it usually starts within 5-10 minutes. Rooftop sites discovery registers sites for collection.
2. Stop direct collection by every consumer that will share the proxy's API key, then change the integration's advanced Solcast URL and port settings to the proxy endpoint as described in the integration's [advanced options](https://github.com/BJReplay/ha-solcast-solar/blob/main/ADVOPTIONS.md). Keep the same API key and existing caches, and reload the integration. Successful rooftop sites discovery registers its sites for scheduled collection, and the integration loads the proxy schedule on startup. Ordinary reads wait for the proxy's first successful scheduled collection; history-seeding requests can instead use [initial resource bootstrap](#initial-resource-bootstrap).
3. Check `/proxy_status` and the integration logs to verify collection and scheduling. The integration's `allow_exceed_api_limit_maximum` advanced option is enabled by default for a custom `solcast_url`, allowing cache reads beyond its local API usage limit.

### Proxy to direct access

1. Stop upstream proxy collection for the API key before restoring direct access. This includes scheduled cron collection and any pending alarm-driven retries; removing cron alone does not cancel an existing retry alarm, so deleting the worker is advised.
2. Restore the integration's default Solcast URL and port settings, or remove the advanced options and reload it. Direct discovery clears proxy mode, and the integration resumes its own scheduling using its existing caches. Stopping proxy collection before UTC midnight and resuming direct collection after the reset gives direct collection a fresh daily allowance.

## Runtime controls (`wrangler.toml` `[vars]`)

- `SCHEDULE_MODE`: `cron`, `daylight`, `all_day`.
- `FORECAST_CRONS`, `ACTUALS_CRONS`: semicolon-separated cron list (used in `cron` mode).
- `UPDATE_DIVISIONS`: number of forecast slots for `daylight`/`all_day`.
- `SCHEDULE_EXCEPTIONS_UTC`: JSON array or CSV of additional forecast collection times in UTC, in any schedule mode. `HH:MM` entries repeat daily; full ISO timestamps apply only on their UTC date. Duplicate times are collected once, and the estimated-actuals schedule is unchanged. For example, `SCHEDULE_EXCEPTIONS_UTC = '["07:40"]'` adds a forecast collection at 07:40 UTC, even outside daylight hours. Each additional time uses extra upstream quota per registered key/site pair.
- `SCHEDULE_EXCEPTIONS_LOCAL_TZ`: JSON array or CSV of additional forecast collection times in `TIMEZONE`, which must be configured when this list is nonempty, including in `cron` mode. `HH:MM` entries repeat daily; local ISO timestamps without an offset or `Z` (for example, `2026-12-01T18:40:00`) apply only on their local date. Times are converted to UTC using that date's DST offset and rounded down to whole minutes. On a backward clock change only the first occurrence is used; times skipped by a forward clock change are omitted. Converted slots are combined with `SCHEDULE_EXCEPTIONS_UTC` and the base forecast schedule, then deduplicated. For example, `SCHEDULE_EXCEPTIONS_LOCAL_TZ = '["18:40"]'` with `TIMEZONE = "Australia/Melbourne"` adds 07:40 UTC in summer or 08:40 UTC in winter.
- `ENABLE_ESTIMATED_ACTUALS`: `true`/`false` toggle for scheduled estimated-actuals fetching (default: `false`).
- `LATITUDE`, `LONGITUDE`, `TIMEZONE`: required for `daylight`/`all_day`. `TIMEZONE` is also required for nonempty `SCHEDULE_EXCEPTIONS_LOCAL_TZ` in any mode.
- `ACTUALS_DELAY`: minutes after local midnight baseline for actuals in `daylight`/`all_day` (mimics the HA integration advanced option `estimated_actuals_fetch_delay`).
- `POLL_DELAY_SECONDS`: fixed follow delay in `cron` mode; configured/default reference for adaptive modes.
- `POLL_DELAY_MIN_SECONDS`: adaptive floor delay for `daylight`/`all_day` polling advice.
- `MAX_ATTEMPTS`: maximum retry failure cycles before `give_up` is reported to downstream consumers.
- `RETRY_BACKOFF_SECONDS`: retry backoff base for alarm scheduling.

## Replacing a Solcast API key

1. Generate the replacement API key in the Solcast API toolkit (https://toolkit.solcast.com.au/).
2. In Home Assistant, reconfigure the Solcast Solar integration with the replacement key, or supply it in the reauthentication flow. Keep its advanced Solcast URL pointed at the proxy. The integration validates the key by requesting `/rooftop_sites` through the proxy; a successful discovery performs migration before the integration resumes fetching resources.
3. Update every other consumer of that proxy to use the replacement key. The retired key returns HTTP `403`.

For clients other than Home Assistant, explicitly request discovery with the replacement key before resuming resource reads:

```bash
curl -sS "https://YOUR_PROXY/rooftop_sites?format=json&api_key=NEW_API_KEY"
```

Confirm HTTP `200` and the expected rooftop IDs.

When authenticated discovery returns a site already registered under another key, the proxy treats that key as replaced. It transfers the matching sites' forecast and estimated-actuals caches, preserving their last successful collection times and coverage, and retires the old account registration.

The new key can immediately read the transferred caches and collection resumes using the replacement key.

The Home Assistant integration reads a resource HTTP `403` as requiring reauthentication.

## Forced updates

In proxy mode, the Home Assistant Solcast Solar integration accepts both `update_forecasts` and `force_update_forecasts` regardless of its local auto-update setting. Both are treated as manual forced refreshes of the proxy cache.

For additional Solcast collections outside the regular schedule, configure `SCHEDULE_EXCEPTIONS_UTC` or `SCHEDULE_EXCEPTIONS_LOCAL_TZ`. The integration follows these additional collection times automatically. Manual updates read the latest cached data.

## Initial resource bootstrap

The Home Assistant Solcast Solar integration needs both estimated actuals and forecasts when initialising a site for a new install. Its history-seeding requests (if required) add `&bootstrap=true` in proxy mode, allowing a new installation to initialise without waiting for a scheduled forecast or enabling recurring estimated-actuals collection.

Bootstrap can use additional API calls outside the configured schedule, potentially exhausting the remaining daily quota until its next UTC midnight reset. It attempts initial estimated-actuals and forecasts collection where needed, even without an estimated-actuals schedule. Retries are bounded; repeated requests do not renew the bootstrap allowance.

Other clients can opt in by adding `&bootstrap=true` to either resource endpoint, for example:

```bash
curl "https://your-proxy/rooftop_sites/YOUR_SITE_ID/estimated_actuals?format=json&api_key=YOUR_API_KEY&hours=168&bootstrap=true"
```

## Endpoints

- `GET /rooftop_sites?format=json&api_key=...`
- `GET /rooftop_sites/<site_id>/forecasts?format=json&api_key=...&hours=...`
- `GET /rooftop_sites/<site_id>/estimated_actuals?format=json&api_key=...&hours=...`
- `GET /proxy_schedule` (alias `/schedule`)
- `GET /proxy_status` (alias `/proxy-status`)
- `POST /__scheduled` (internal/manual scheduler entrypoint)

The proxy supports multiple API keys and learns which sites belong to each key when a client calls `GET /rooftop_sites` through the proxy for that key. It forwards the request to Solcast and stores the successful discovery response, including site metadata.

Successful discovery registers every returned site for scheduled forecast collection and, when enabled, estimated-actuals collection.

Client resource requests and successful Solcast collections keep each key/site pair active. Activity on forecasts or estimated actuals keeps both resources active for that site. After 24 hours of inactivity, the site's resource state and cached data expire and collection stops.

Discovery refreshes the API key's site list, registers new sites and removes sites that are no longer returned by Solcast. Keys and their discovery data remain active through successful discovery, client resource requests or successful Solcast collections, and expire after 24 hours of inactivity.

### Forced cached responses

Add `&force=true` to any of the three `/rooftop_sites` requests above to read the last successful cached response during collection failures or retries. Authentication failures (`401`/`403`) and retired keys still return an error.

- `force` is a proxy-only parameter.
- Bare `force` and the values `true`, `1`, `yes` and `on` enable it; values are case-insensitive.
- Forced sites discovery attempts to refresh the site list from Solcast, with the cached list available if collection fails.
- Forced forecast and estimated-actuals reads use cached data filtered to the requested time window.
- With no successful response cached, the proxy returns HTTP `503`.
- Collection/retry headers remain true to present state, even with HTTP `200`: inspect `x-proxy-last-success-at`, `x-proxy-upstream-status` and `x-proxy-last-fetch-status` to assess freshness and collection failures.

The Home Assistant Solcast Solar integration uses ordinary proxy requests and maintains its own cache. The `force` parameter is available to other clients that need cached responses during collection failures.

## Example `wrangler.toml`

Cloudflare workers are deployed using wrangler being installed on a remote system like a laptop, with the JavaScript code in the same folder as the `wrangler.toml`. All files in that folder generally get packaged up in the upload compressed package, so keep that folder slim.

This is an example configuration.

```toml
name = "solcast-proxy"
main = "proxy_cloudflare.js"
compatibility_date = "2026-11-10"

[triggers]
crons = ["* * * * *"]

[[durable_objects.bindings]]
name = "PROXY_COORDINATOR"
class_name = "ProxyCoordinator"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["ProxyCoordinator"]

[vars]
SOLCAST_HOST = "localhost"
SOLCAST_PORT = "8443"
#SOLCAST_HOST = "api.solcast.com.au"
#SOLCAST_PORT = "443"

# Schedule modes: cron | daylight | all_day
SCHEDULE_MODE = "all_day"

# cron mode supports one or more cron expressions separated by semicolons (free tier has a number of crons limit)
#FORECAST_CRONS = "30 11,0,1,2,3,4 * * *"
#ACTUALS_CRONS = "05 14 * * *"

# daylight/all_day mode: number of spread updates per day
UPDATE_DIVISIONS = "9"

# Additional forecasts: JSON array or comma-separated HH:MM or full ISO timestamps in UTC
SCHEDULE_EXCEPTIONS_UTC = '["07:40"]'

# Additional forecasts in TIMEZONE: JSON array or CSV of HH:MM or local ISO timestamps without an offset
SCHEDULE_EXCEPTIONS_LOCAL_TZ = '[]'

# Required for daylight/all_day modes and nonempty SCHEDULE_EXCEPTIONS_LOCAL_TZ
LATITUDE = "-33.856784"
LONGITUDE = "151.215297"
TIMEZONE = "Australia/Sydney"

# Enable estimated actuals collection/scheduling.
# Default is off; set true to collect /estimated_actuals on schedule.
ENABLE_ESTIMATED_ACTUALS = "true"

# Minutes after local midnight for estimated actuals collection when using daylight/all_day mode.
# Proxy adds a daily randomised +1..14 minute offset.
ACTUALS_DELAY = "0"

# Poll delay behaviour:
# - cron mode: fixed POLL_DELAY_SECONDS used as-is.
# - daylight/all_day: adaptive delay is advertised from observed tick timing; this value is kept as configured/default reference.
#POLL_DELAY_SECONDS = "30"
POLL_DELAY_MIN_SECONDS = "15"
MAX_ATTEMPTS = "5"
RETRY_BACKOFF_SECONDS = "45"

[observability.logs]
enabled = true
invocation_logs = true
```

## Deployment

After deployment, the per-minute schedule usually starts within five minutes. With Worker observability logs enabled, look for the `* * * * *` cron entry to confirm it is running.

The proxy checks for scheduled collections every minute and creates each day's schedule on its first check after UTC midnight. Once sites are registered, collection runs automatically, independently of any client requests. Cloudflare may run these checks partway through the minute rather than exactly at second zero.

Redeploying the same Worker preserves its registered sites, cached data and collection history. Changes to schedule settings, including `POLL_DELAY_SECONDS` and `POLL_DELAY_MIN_SECONDS`, take effect on the next schedule check or client request that reads the schedule.

## Local simulator workflow

For development purposes, this repo includes a local Python launcher that wires Wrangler HTTPS to the Solcast Solar integration simulator certificate and emulates the per-minute cron locally. To run the JavaScript proxy under wrangler it can be mounted at /workspaces/homeAssistant-core/tests/components/solcast_solar/proxy_js or copied there. The `.gitignore` file for the Solcast integration ignores its presence at a `proxy_js` location.

### 0) Set-up in the dev. container if required

Install Node.js, npm and Wrangler.

```
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
nvm install 26
nvm alias default 26
npm install -g wrangler
rehash
node --version
npm --version
wrangler --version
```

### 1) Start the simulator

In a discrete zsh shell.

```bash
cd /workspaces/homeAssistant-core/tests/components/solcast_solar
python -u wsgi_sim.py --limit 5000 --port 8443 --use-guidance --bomb429 10-12
```

### 2) Validate simulator trust (optional)

In another zsh shell.

```bash
cd /workspaces/homeAssistant-core/tests/components/solcast_solar/proxy_js
python run_proxy_js.py --check-only
```

### 3) Launch local JS proxy

In that same shell.

```bash
cd /workspaces/homeAssistant-core/tests/components/solcast_solar/proxy_js
python run_proxy_js.py
```

What `run_proxy_js.py` does:

- Verifies simulator TLS using its live in-memory certificate. It expects the simulator at TCP 8443.
- Starts `wrangler dev` with HTTPS on `127.0.0.1:9443`.
- Primes discovery for default accounts (`1`, `2`) unless overridden with `--api-key`.
- Dispatches one immediate `__scheduled` tick.
- Emulates configured cron triggers against `__scheduled`, using one logged random delay of 0-59 seconds selected at launch and retained for every tick.

Use `--simulator-port` and `--port` to override defaults.

## Verification examples

Direct Worker regression tests (Node.js 22+):

```bash
node --test proxy_cloudflare.test.mjs
```

### Local (`wrangler dev`)

In yet another zsh shell.

```bash
BASE_URL="https://127.0.0.1:9443"
API_KEY="1"
SITE_ID="1111-1111-1111-1111"

curl -k -sS "$BASE_URL/proxy_status"
curl -k -sS -D - "$BASE_URL/rooftop_sites?format=json&api_key=$API_KEY" -o /dev/null
curl -k -sS -D - "$BASE_URL/rooftop_sites/$SITE_ID/forecasts?format=json&api_key=$API_KEY&hours=336" -o /dev/null
curl -k -sS -D - "$BASE_URL/rooftop_sites/$SITE_ID/estimated_actuals?format=json&api_key=$API_KEY&hours=168" -o /dev/null
```

Manual tick trigger:

```bash
curl -k --get --data-urlencode 'cron=* * * * *' "$BASE_URL/__scheduled"
```

### Cloud (`workers.dev`)

If testing against a Cloudflare deployment...

```bash
BASE_URL="https://<worker>.<subdomain>.workers.dev"
API_KEY="<solcast-api-key>"

curl -sS "$BASE_URL/proxy_status"
curl -sS -D - "$BASE_URL/rooftop_sites?format=json&api_key=$API_KEY" -o /dev/null
```

## Home Assistant integration notes

- For local dev (`https://127.0.0.1:9443`), Wrangler uses a development certificate. Trust that certificate in Home Assistant, or set `ssl_verify` to `false` in `solcast-advanced.json` for local testing.
- `x-proxy-poll-delay-seconds` behaviour:
  - `cron` mode: fixed from `POLL_DELAY_SECONDS`.
  - `daylight`/`all_day`: adaptive from observed tick timing, floored by `POLL_DELAY_MIN_SECONDS`.
  - The integration refreshes proxy schedule headers five seconds before the next forecast collection to use the latest polling delay.
- Estimated actuals schedule behaviour:
  - `ENABLE_ESTIMATED_ACTUALS=false` (default): no estimated-actuals slots are scheduled.
  - `ENABLE_ESTIMATED_ACTUALS=true`: estimated-actuals slots are scheduled per mode (`ACTUALS_CRONS` or `ACTUALS_DELAY`).

## Durable Object storage notes

The proxy uses Cloudflare Durable Object storage to retain registered sites, cached responses and scheduling information across restarts and deployments.

To retain this data when updating the proxy, deploy to the existing Worker and keep its Durable Object configuration and migration history in `wrangler.toml`.

## Troubleshooting

- `ReferenceError ... is not defined` after edits:
  - Wrangler hot-reload can lag; restart `run_proxy_js.py`.
- `SSL: WRONG_VERSION_NUMBER` from HA:
  - Verify HA URL is `https://...`, not `http://...`.
- `No simulator is listening on port ...`:
  - Start `wsgi_sim.py` first, then `run_proxy_js.py`.
- `not_fetched` responses:
  - Check `/proxy_status` and launcher logs (`[local-cron:info]`) to ensure scheduler is dispatching.

## Prerequisites

- Local launcher needs: Python 3.14+, Node.js 20+, `wrangler`, and `lsof`.
- Quick install (Debian/Ubuntu): `sudo apt install -y lsof nodejs npm && npm install -g wrangler`.
- Quick install (macOS/Homebrew): `brew install lsof node && npm install -g wrangler`.
- Verify tools: `python --version && node --version && npm --version && wrangler --version && lsof -v | head -n 1`.
- Optional for cloud deploy only: `wrangler login`, then `wrangler deploy`.
- Windows: `run_proxy_js.py` is Linux/dev-container oriented (`/proc` + `lsof`); use WSL/dev-container, or run Wrangler manually.

## Response headers issued

The Home Assistant integration reacts to a small, explicit subset of proxy response headers, and other things can too.

### Discovery and scheduling headers

These are emitted on `/rooftop_sites` discovery responses and on the dedicated schedule refresh endpoint (`/proxy_schedule`, alias `/schedule`). They tell the integration how to follow the proxy schedule. They are mode-specific, and the useful set depends on whether the proxy is running in cron mode or daylight/all_day mode.

#### Shared discovery headers

These are always relevant regardless of schedule mode.

- `x-solcast-proxy: true` — discovery marker identifying the response as coming from a Solcast-compatible proxy.
- `x-proxy-name` / `x-proxy-version` — human-readable proxy identity and version metadata.
- `x-proxy-status-url` — status endpoint that can be used to inspect runtime health and scheduler state.
- `x-proxy-timezone` — schedule timezone; the integration expects UTC.
- `x-proxy-forecast-mode` — current forecast mode (`cron`, `daylight`, or `all_day`), established during discovery. Schedule refreshes retain the discovered mode and do not require this header.
- `x-proxy-estimated-actuals-enabled: true|false` — whether scheduled estimated-actuals collection is active.

#### Cron mode headers

These are the headers that matter when the proxy is following a cron-driven forecast schedule.

- `x-proxy-forecast-cron` / `x-proxy-estimated-actuals-cron` — cron expressions the integration should use for scheduled follow-up.
- `x-proxy-poll-delay-seconds` — fixed per-collection follow delay used by the integration while polling a cron schedule.

#### Daylight and all_day mode headers

These are the headers that describe the adaptive schedule used for daylight and all-day collection. The tick statistics are emitted in every mode, but they are only materially used to drive the adaptive delay in daylight/all_day mode.

The proxy remembers observed collection timing across restarts and adjusts its polling advice as Cloudflare's dispatch timing changes.

- `x-proxy-poll-delay-seconds` — adaptive follow delay recommended from observed tick timing.
- `x-proxy-poll-delay-confidence`: optional confidence indicator for the adaptive polling estimate.
- `x-proxy-observed-tick-second-p90` — observed tick timing percentile used to estimate safe follow delays in adaptive scheduling.
- `x-proxy-schedule-day-utc` — the currently active UTC schedule day in the proxy.
- `x-proxy-forecast-times-utc`: comma-separated forecast collection times in UTC as `HH:MM`. Clients add the polling delay when following these times.
- `x-proxy-estimated-actuals-times-utc` — comma-separated estimated-actuals collection times in UTC.

> In other words: `cron` mode is driven by the cron headers and fixed delay, while `daylight` and `all_day` are driven by the time-slot and adaptive polling headers rather than a fixed cron expression.

### Per-resource state and retry headers

These are emitted on individual resource responses, and the integration interprets them to decide whether to keep polling, retry, or wait on a shared upstream failure.

- `x-proxy-upstream-status` — most recent upstream HTTP status for this resource.
- `x-proxy-last-fetch-at` — timestamp of the last completed upstream attempt in ISO 8601 UTC format.
- `x-proxy-last-success-at` — timestamp of the last successful upstream fetch in ISO 8601 UTC format.
- `x-proxy-last-fetch-status` — current resource state, one of `not_fetched`, `clean_success`, `retry_success`, `retrying`, `give_up`, `budget_exhausted`, or `permanent_error`.
- `x-proxy-consecutive-failures` — number of consecutive failed attempts since the last success.
- `x-proxy-retries-used` — number of retry attempts used in the current cycle.
- `x-proxy-next-attempt-at` — ISO 8601 UTC timestamp for the next retry; empty when the resource is not retrying.
- `x-proxy-give-up` — boolean indicating the current retry cycle ended unsuccessfully.
- `x-proxy-halted` — boolean indicating a permanent resource failure that should stop retry scheduling.
- `x-proxy-fetch-in-progress` — boolean indicating a collection is still running and the next poll may be too soon.
- `x-proxy-collection-deferred` — boolean indicating the read was deferred because a shared collection gate is active.

### Cache and truncation headers

These are read when the proxy is serving cached data and when it is responding to truncated requests.

- `x-proxy-requested-hours` — client-requested forecast or actuals horizon.
- `x-proxy-cache-hours` — currently available cache coverage, in hours.
- `x-proxy-hours-truncated` — boolean indicating the cached response was truncated against the number of hours asked for.

### Notes for custom proxy authors

This proxy code is a "reference" implementation. Should you wish to create your own proxy that is compatible with the Solcast Solar Home Assistant integration then note the following.

- The integration treats `x-proxy-next-attempt-at` as the authoritative retry schedule while a resource is retrying.
- `x-proxy-halted` is a hard stop: once it is true, the integration should stop queueing retries for that resource.
- `x-proxy-give-up` is not the same as a permanent halt; it tells the integration a retry cycle exhausted but the resource may recover on the next cycle.
- `x-proxy-collection-deferred` tells the integration that a shared upstream failure is blocking other resources even though they may have valid local cache data.
- When a resource is in flight, a short follow delay may still be too aggressive; `x-proxy-fetch-in-progress` is the indicator to honour.

A compatible proxy does not need to emit every header in the wider worker implementation, but these are the ones that matter for timing, retries, and schedule-follow behaviour.
