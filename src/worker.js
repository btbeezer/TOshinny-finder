// Cloudflare Worker: serves the static site from ./public and answers GET /api/schedule.
// /api/schedule pulls every drop-in shinny and pick-up hockey session in the City of
// Toronto open data, adds each rink's name, area and indoor/outdoor type, and caches
// the result for 6 hours (the cache only works on a custom domain, not *.workers.dev).

const API = "https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/datastore_search";
// "Registered Programs and Drop In Courses Offering" dataset
const DROP_IN = "c99ec04f-4540-482c-9ee4-efb38774eab4";
const LOCATIONS = "f23ac1ad-6f46-4b59-811f-eb34be9b1f7a";
const FACILITIES = "e16505dc-f106-4b58-a689-ed0a2b8b0b69";

const SESSION_FIELDS = [
  "Location ID", "Course Title", "Age Min", "Age Max",
  "Start Hour", "Start Minute", "End Hour", "End Min",
  "First Date", "Last Date", "DayOftheWeek",
];

// Ice hockey drop-ins only: shinny and "Pick Up Hockey", not ball hockey.
const IS_ICE_HOCKEY = /shinny|pick[\s-]?up hockey/i;

const CACHE_SECONDS = 6 * 60 * 60;

// The City lumps "Toronto and East York" together. We split it at the Don Valley
// Parkway. Rinks are sorted by Location ID (checked by hand), with postal codes as
// a fallback for rinks added later.
const TEY = "Toronto and East York";
const EAST_AREA = "East End & East York (east of the DVP)";
const WEST_AREA = "Toronto (west of the DVP)";
const EAST_IDS = new Set([
  327,  // Dieppe Park
  70,   // Greenwood Park
  155,  // Jimmie Simpson Park
  107,  // Kew Gardens
  145,  // Monarch Park
  343,  // Riverdale Park East
  306,  // Withrow Park
  330,  // East York Memorial Arena (indoor)
]);
const EAST_POSTAL = /^M4[BCEJKLM]/i;
function areaFor(id, district, postal) {
  if (district !== TEY) return district;
  return EAST_IDS.has(id) || EAST_POSTAL.test(postal || "") ? EAST_AREA : WEST_AREA;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/schedule" && request.method === "GET") {
      return schedule(request, ctx);
    }
    if (url.pathname === "/api/closures" && request.method === "GET") {
      return closures();
    }
    return env.ASSETS.fetch(request);
  },
};

async function ckan(params) {
  const qs = new URLSearchParams(params);
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(`${API}?${qs}`, { headers: { Accept: "application/json" } });
      if (!r.ok) throw new Error(`City of Toronto data service returned ${r.status}.`);
      const body = await r.json();
      if (!body?.success) throw new Error("City of Toronto data service returned an error.");
      return body.result.records || [];
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

const searchSessions = (word) =>
  ckan({
    resource_id: DROP_IN,
    q: JSON.stringify({ "Course Title": word }),
    fields: SESSION_FIELDS.join(","),
    limit: "32000",
  });

const ageNum = (v) => {
  if (v === null || v === undefined || v === "" || /none/i.test(String(v))) return null;
  const n = parseFloat(v);
  return Number.isFinite(n) && n < 90 ? n : null; // the City uses 98 to mean "no upper limit"
};

async function schedule(request, ctx) {
  const cache = caches.default;
  const cacheKey = new Request(new URL("/api/schedule?v=4", request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let payload;
  try {
    const [shinny, hockey, indoor] = await Promise.all([
      searchSessions("shinny"),
      searchSessions("hockey"),
      ckan({
        resource_id: FACILITIES,
        filters: JSON.stringify({ "Facility Type (Display Name)": "Indoor Rink" }),
        fields: "Location ID",
        limit: "5000",
      }),
    ]);

    const seen = new Set();
    const sessions = [];
    for (const r of [...shinny, ...hockey]) {
      const title = (r["Course Title"] || "").trim();
      if (!IS_ICE_HOCKEY.test(title)) continue;
      const s = {
        l: +r["Location ID"],
        t: title,
        a: ageNum(r["Age Min"]),
        b: ageNum(r["Age Max"]),
        s: (+r["Start Hour"]) * 60 + (+r["Start Minute"] || 0),
        e: (+r["End Hour"]) * 60 + (+r["End Min"] || 0),
        f: String(r["First Date"] || "").slice(0, 10),
        z: String(r["Last Date"] || r["First Date"] || "").slice(0, 10),
        w: r["DayOftheWeek"] || "",
      };
      if (!s.f) continue;
      const key = `${s.l}|${s.t}|${s.s}|${s.e}|${s.f}|${s.z}`;
      if (seen.has(key)) continue;
      seen.add(key);
      sessions.push(s);
    }

    const ids = [...new Set(sessions.map((s) => s.l))];
    const indoorIds = new Set(indoor.map((r) => +r["Location ID"]));
    const locs = ids.length
      ? await ckan({
          resource_id: LOCATIONS,
          filters: JSON.stringify({ "Location ID": ids }),
          fields: "Location ID,Location Name,District,Intersection,Postal Code",
          limit: "5000",
        })
      : [];

    const clean = (v) => (v && !/^none$/i.test(String(v).trim()) ? String(v).trim() : "");
    const rinks = {};
    for (const id of ids) rinks[id] = { name: `Location ${id}`, area: "", where: "", indoor: indoorIds.has(id) };
    for (const r of locs) {
      const id = +r["Location ID"];
      if (!rinks[id]) continue;
      rinks[id].name = clean(r["Location Name"]) || rinks[id].name;
      rinks[id].area = clean(r["District"]);
      rinks[id].where = clean(r["Intersection"]);
      rinks[id].area = areaFor(id, rinks[id].area, clean(r["Postal Code"]));
    }

    payload = { fetched: new Date().toISOString(), rinks, sessions };
  } catch (err) {
    return json({ error: err.message || "Could not reach the City of Toronto data service." }, 502);
  }

  const res = json(payload, 200, { "Cache-Control": `public, max-age=300, s-maxage=${CACHE_SECONDS}` });
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

// Live rink closures and alerts, from the feed behind the City's
// "Ice Rink Closures & Service Alerts" page. Status 0 = closed, 2 = alert.
const CLOSURES_FEED = "https://www.toronto.ca/data/parks/live/skate.json";

async function closures() {
  try {
    const r = await fetch(CLOSURES_FEED, {
      headers: { Accept: "application/json" },
      cf: { cacheTtl: 120, cacheEverything: true },
    });
    if (!r.ok) throw new Error(`City closures feed returned ${r.status}.`);
    const body = await r.json();
    const clean = (v) => (v && !/^none$/i.test(String(v).trim()) ? String(v).trim().replace(/\s+/g, " ") : "");
    const items = (body?.assets || []).map((a) => ({
      loc: +a.LocationID,
      name: clean(a.AssetName),
      reason: clean(a.Reason),
      comments: clean(a.Comments),
      posted: clean(a.PostedDate),
      closed: +a.Status === 0,
      indoor: /indoor|arena/i.test(a.AssetName || ""),
      area: "",
    }));
    // Look up each location's area so the page can filter closures like it filters rinks.
    const ids = [...new Set(items.map((i) => i.loc))];
    if (ids.length) {
      try {
        const locs = await ckan({
          resource_id: LOCATIONS,
          filters: JSON.stringify({ "Location ID": ids }),
          fields: "Location ID,District,Postal Code",
          limit: "1000",
        });
        const area = {};
        for (const l of locs) area[+l["Location ID"]] = areaFor(+l["Location ID"], clean(l["District"]), clean(l["Postal Code"]));
        for (const i of items) i.area = area[i.loc] || "";
      } catch (_) { /* areas are a nice-to-have; closures still show */ }
    }
    items.sort((a, b) => (b.closed - a.closed) || b.posted.localeCompare(a.posted));
    return json({ fetched: new Date().toISOString(), items }, 200, { "Cache-Control": "public, max-age=120" });
  } catch (err) {
    return json({ error: err.message || "Could not reach the City closures feed." }, 502);
  }
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}
