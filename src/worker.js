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
    if (url.pathname === "/api/live" && request.method === "GET") {
      return live(url);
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
  const cacheKey = new Request(new URL("/api/schedule?v=5", request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let payload;
  try {
    const [shinny, hockey, indoor, outdoor] = await Promise.all([
      searchSessions("shinny"),
      searchSessions("hockey"),
      ckan({
        resource_id: FACILITIES,
        filters: JSON.stringify({ "Facility Type (Display Name)": "Indoor Rink" }),
        fields: "Location ID",
        limit: "5000",
      }),
      ckan({
        resource_id: FACILITIES,
        filters: JSON.stringify({ "Facility Type (Display Name)": "Outdoor Rink" }),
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

    // Every rink the City lists, plus any location with shinny in the open data. The page
    // asks /api/live for each one's current schedule from toronto.ca.
    const ids = [...new Set([...sessions.map((s) => s.l), ...indoor.map((r) => +r["Location ID"]), ...outdoor.map((r) => +r["Location ID"])])];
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

// ---------- live schedule ----------
// The same feed the City's rink pages (and the original Apps Script tool) read. It is
// fresher than the open data table. Each rink has info.json listing 4 weeks of
// weekN.json files. Workers on the free plan may make 50 outside requests per visit,
// so the page asks for at most LIVE_BATCH rinks at a time (1 + 4 files each).
const LIVE = "https://www.toronto.ca/data/parks/live/locations";
const LIVE_BATCH = 9;
const DAY_INDEX = { monday: 0, tuesday: 1, wednesday: 2, thursday: 3, friday: 4, saturday: 5, sunday: 6 };

async function liveJson(path) {
  const r = await fetch(`${LIVE}/${path}`, {
    headers: { Accept: "application/json" },
    cf: { cacheTtl: 600, cacheEverything: true },
  });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`toronto.ca returned ${r.status}`);
  return r.json();
}

function parseAge(text) {
  const t = String(text || "").toLowerCase();
  let m = t.match(/(\d+)\s*-\s*(\d+)/);
  if (m) return [+m[1], +m[2] >= 90 ? null : +m[2]];
  m = t.match(/(\d+)\s*years?\s*and\s*(over|up)/);
  if (m) return [+m[1], null];
  m = t.match(/(\d+)/);
  return m ? [+m[1], null] : [null, null];
}

function parseTimes(text) {
  const m = String(text || "").match(/(\d{1,2}):(\d{2})\s*([AP]M)\s*-\s*(\d{1,2}):(\d{2})\s*([AP]M)/i);
  if (!m) return null;
  const mins = (h, mm, ap) => ((+h % 12) + (/p/i.test(ap) ? 12 : 0)) * 60 + +mm;
  return [mins(m[1], m[2], m[3]), mins(m[4], m[5], m[6])];
}

const addDaysIso = (iso, n) => {
  const d = new Date(iso + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

async function liveRink(id) {
  const info = await liveJson(`${id}/skate/info.json`);
  if (!info) return []; // no skating schedule at this location
  // Weeks marked hasPrograms "false" have no file (or an empty one), so skip them.
  const weeks = (info.weeks || [])
    .filter((w) => w.json && /^\d{4}-\d{2}-\d{2}$/.test(w.title || "") && String(w.hasPrograms) !== "false")
    .slice(0, 4);
  const files = await Promise.all(weeks.map((w) => liveJson(`${id}/skate/${w.json}`)));
  const out = [];
  weeks.forEach((w, i) => {
    for (const prog of files[i]?.programs || []) {
      for (const course of prog.days || []) {
        const title = String(course.title || "").trim();
        if (!IS_ICE_HOCKEY.test(title)) continue;
        const [a, b] = parseAge(course.age);
        for (const t of course.times || []) {
          const se = parseTimes(t.title);
          const off = DAY_INDEX[String(t.day || "").toLowerCase()];
          if (!se || off === undefined) continue;
          const date = addDaysIso(w.title, off);
          out.push({
            l: id, t: title, a, b, s: se[0], e: se[1], f: date, z: date, w: "",
            x: String(t.status || "active").toLowerCase() !== "active" ? 1 : 0,
            c: String(t.comment || course.comment || "").trim(),
          });
        }
      }
    }
  });
  return out;
}

async function live(url) {
  const ids = [...new Set((url.searchParams.get("ids") || "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length || ids.length > LIVE_BATCH) return json({ error: `Ask for 1 to ${LIVE_BATCH} rinks.` }, 400);
  const results = await Promise.allSettled(ids.map(liveRink));
  const ok = [], failed = [], sessions = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") { ok.push(ids[i]); sessions.push(...r.value); }
    else failed.push(ids[i]);
  });
  return json({ fetched: new Date().toISOString(), ok, failed, sessions }, 200, { "Cache-Control": "public, max-age=300" });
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
