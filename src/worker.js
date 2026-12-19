// Cloudflare Worker: serves the static site from ./public and answers GET /api/schedule.
// /api/schedule pulls drop-in sessions for the east-end outdoor rinks from the
// City of Toronto open data API, keeps only shinny, and caches the result for 6 hours.

const RESOURCE_ID = "c99ec04f-4540-482c-9ee4-efb38774eab4"; // "Drop-in" table
const API = "https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/datastore_search";

// City of Toronto Location IDs (Locations table, same dataset)
const RINK_IDS = [327, 70, 1220, 155, 107, 145, 343, 306];

const FIELDS = [
  "Location ID", "Course Title", "Age Min", "Age Max",
  "Start Hour", "Start Minute", "End Hour", "End Min",
  "First Date", "Last Date", "DayOftheWeek",
];

const CACHE_SECONDS = 6 * 60 * 60;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/schedule" && request.method === "GET") {
      return schedule(request, ctx);
    }
    return env.ASSETS.fetch(request);
  },
};

async function schedule(request, ctx) {
  const cache = caches.default;
  const cacheKey = new Request(new URL("/api/schedule?v=1", request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  const params = new URLSearchParams({
    resource_id: RESOURCE_ID,
    filters: JSON.stringify({ "Location ID": RINK_IDS }),
    fields: FIELDS.join(","),
    limit: "20000",
  });

  let upstream;
  try {
    upstream = await fetch(`${API}?${params}`, { headers: { Accept: "application/json" } });
  } catch (err) {
    return json({ error: "Could not reach the City of Toronto data service." }, 502);
  }
  if (!upstream.ok) {
    return json({ error: `City of Toronto data service returned ${upstream.status}.` }, 502);
  }

  const body = await upstream.json();
  const records = (body?.result?.records || []).filter((r) =>
    /shinny/i.test(r["Course Title"] || "")
  );

  const res = json(
    { fetched: new Date().toISOString(), records },
    200,
    { "Cache-Control": `public, max-age=900, s-maxage=${CACHE_SECONDS}` }
  );
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}
