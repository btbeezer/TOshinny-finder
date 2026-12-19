# Magnin's Magic ODR Finder

This is a Cloudflare Worker that serves a static page. It shows City of Toronto drop-in shinny and pick-up hockey at every rink in the City's open data. Outdoor rinks show by default; indoor arenas (any location with an "Indoor Rink" in the Facilities table) are behind a checkbox.

## Layout
- `public/index.html`: the whole front end.
- `src/worker.js`: serves `public/` and answers `/api/schedule`. That route searches the City's "Drop-in" table for shinny and pick-up hockey, adds rink names, areas and indoor/outdoor type from the Locations and Facilities tables, and caches the result for 6 hours. The cache only works on a custom domain; on `*.workers.dev` every visit fetches fresh data, which is fine at low traffic.
- `wrangler.jsonc`: Worker config. `name` must match the Worker's name in the Cloudflare dashboard.

Data source: the "Registered Programs and Drop In Courses Offering" dataset, "Drop-in" resource `c99ec04f-4540-482c-9ee4-efb38774eab4`.

## Deploy
Connect the GitHub repo in Cloudflare under **Workers & Pages → Create → Import a repository**. The default deploy command `npx wrangler deploy` works as is.

## Rinks
Rinks are not hard-coded: any location with a shinny or pick-up hockey session shows up automatically.
