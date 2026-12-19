# East End Shinny Finder

This is a Cloudflare Worker that serves a static page. It shows City of Toronto drop-in shinny at eight east-end outdoor rinks.

## Layout
- `public/index.html`: the whole front end.
- `src/worker.js`: serves `public/` and answers `/api/schedule`. That route pulls the City's "Drop-in" table, keeps only shinny rows and caches them for 6 hours. The cache only works on a custom domain; on `*.workers.dev` every visit fetches fresh data, which is fine at low traffic.
- `wrangler.jsonc`: Worker config. `name` must match the Worker's name in the Cloudflare dashboard.

Data source: the "Registered Programs and Drop In Courses Offering" dataset, "Drop-in" resource `c99ec04f-4540-482c-9ee4-efb38774eab4`.

## Deploy
Connect the GitHub repo in Cloudflare under **Workers & Pages → Create → Import a repository**. The default deploy command `npx wrangler deploy` works as is.

## Changing rinks
Edit the Location IDs in both `RINK_IDS` (worker) and `RINKS` (index.html).
