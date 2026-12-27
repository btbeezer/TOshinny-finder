# Magnin's Magic ODR Finder

This is a Cloudflare Worker that serves a static page. It shows City of Toronto drop-in shinny and pick-up hockey at every rink in the City's open data. Outdoor rinks show by default; indoor arenas (any location with an "Indoor Rink" in the Facilities table) are behind a checkbox.

## Layout
- `public/index.html`: the whole front end.
- `src/worker.js`: serves `public/` and the API.
  - `/api/snapshot`: the saved copy the page reads first. A cron trigger (every 2 minutes) and, as a backup, visits refresh it a slice at a time: the closures feed plus the live toronto.ca schedule for 8 rinks per run, so every rink is refreshed about every 30 minutes. Every 6 hours a run refreshes the rink list and open data. Stored in a Durable Object (`Store`), which needs no dashboard setup. `/api/status` shows the job's progress and last error.
  - `/api/live?ids=…`: live toronto.ca schedule for up to 9 rinks, used only for rinks with no saved copy yet.
  - `/api/schedule`: rinks plus the City's open data "Drop-in" table (the final fallback; it lags a few days).
  - `/api/closures`: rink closures and alerts (saved copy first, then the City feed).
- `src/rinks.js`: a server-built page for each outdoor rink (`/rinks/<slug>`), the list at `/rinks`, and `/sitemap.xml`. It reads the same saved copy. Page addresses are fixed by Location ID in `SLUGS`; new rinks get one from their name.
- `wrangler.jsonc`: Worker config. `name` must match the Worker's name in the Cloudflare dashboard.

Live site: https://torontoodrfinder.ca (also https://toshinny-finder.btbeesley.workers.dev).

Data source: the "Registered Programs and Drop In Courses Offering" dataset, "Drop-in" resource `c99ec04f-4540-482c-9ee4-efb38774eab4`.

## Deploy
Connect the GitHub repo in Cloudflare under **Workers & Pages → Create → Import a repository**. The default deploy command `npx wrangler deploy` works as is.

## Rinks
Rinks are not hard-coded: any location with a shinny or pick-up hockey session shows up automatically.

## Feedback form
`/api/feedback` emails notes through Cloudflare Email Routing (`send_email` binding `FEEDBACK_EMAIL`). The recipient is the `FEEDBACK_TO` **secret** set on the Worker in the Cloudflare dashboard (Settings → Variables and Secrets). Secrets survive Git deploys; never put the address in this repo.
