# Uptime Sentinel

A self-hosted status monitor for my apps that also repairs them. It runs entirely on GitHub, with no server to keep alive:

- **GitHub Actions** runs every 10 minutes. It checks every monitor in `monitors.json`, tries the configured auto-repair when something is down, and commits the results to `data/`.
- **GitHub Issues** are the alerts. An issue opens when a monitor goes down, and GitHub emails you. It gets a comment for each repair attempt and closes when the monitor recovers.
- **GitHub Pages** serves the dashboard (`index.html`): current status, the last 90 checks, 24h/7d uptime and incident history.

The checks also keep free-tier apps from going to sleep. Render sleeps after 15 minutes with no traffic, and Supabase pauses after about 7 days of low activity.

## Monitor types

| type | What it checks | Fields |
|---|---|---|
| `http` | Status is 2xx (or `expectStatus`) and the body contains `expectText` | `url`, `expectText`, `expectStatus`, `timeoutMs`, `attempts` |
| `supabase` | The project status is `ACTIVE_HEALTHY`, via the Supabase Management API | `projectRef`, `secret` (name of the env var holding the access token) |

## Repair types

| type | What it does | Needs |
|---|---|---|
| `render-deploy-hook` | Calls a Render deploy hook, which redeploys the service | `secret`: env var holding the hook URL |
| `supabase-restore` | Restores a project if it's `INACTIVE` (paused) | the monitor's `secret` |

A repair runs at most once per `cooldownMinutes`, and only after `alertAfterFailures` failed checks in a row.

## Setup

1. Add these **repository secrets** (*Settings → Secrets and variables → Actions*):
   - `RENDER_DEPLOY_HOOK_FIN_OCR_BACKEND`: in Render, go to *Service → Settings → Deploy Hook*
   - `SUPABASE_ACCESS_TOKEN`: create one at https://supabase.com/dashboard/account/tokens
2. Make sure **GitHub Pages** is enabled: *Settings → Pages → Deploy from branch → `main` / root*.
3. Run the workflow once by hand: *Actions → Check monitors → Run workflow*.

Without these secrets, the HTTP checks still run. Supabase shows as `unknown` and no repairs are attempted.

## Adding an app

Add an entry to `monitors.json` and push. For a Render API, point the check at an endpoint that queries the database (for example `/health`). Pinging `/` keeps Render awake, but it doesn't count as database activity for Supabase.

## Local run

```bash
node scripts/check.mjs --dry-run   # no issues, no repairs; writes data/
```
