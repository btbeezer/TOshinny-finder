import { DurableObject } from "cloudflare:workers";
import { EmailMessage } from "cloudflare:email";
import { rinkRoutes } from "./rinks.js";

// Cloudflare Worker: serves the static site from ./public and answers GET /api/schedule.
// /api/schedule pulls every drop-in shinny and pick-up hockey session in the City of
// Toronto open data, adds each rink's name, area and indoor/outdoor type, and caches
// the result for 6 hours. Visitors normally get the saved copy from /api/snapshot instead.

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

const SITE_HOST = "torontoodrfinder.ca";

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
  // Cloudflare runs this every 2 minutes (see "triggers" in wrangler.jsonc).
  async scheduled(event, env, ctx) {
    ctx.waitUntil(refresh(env).catch(async (err) => {
      console.error("refresh failed:", err);
      try { await store(env).putMany({ lastError: { at: new Date().toISOString(), message: String(err?.stack || err) } }); } catch (_) {}
    }));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // One official address for Google: send page visits on www and *.workers.dev to
    // https://torontoodrfinder.ca. API calls are left alone so nothing that uses them breaks.
    if (url.hostname !== SITE_HOST && !url.pathname.startsWith("/api/") &&
        (request.method === "GET" || request.method === "HEAD") &&
        (url.hostname === `www.${SITE_HOST}` || url.hostname.endsWith(".workers.dev"))) {
      return Response.redirect(`https://${SITE_HOST}${url.pathname}${url.search}`, 301);
    }
    if (url.pathname === "/api/schedule" && request.method === "GET") {
      return schedule(request, ctx);
    }
    if (url.pathname === "/api/feedback" && request.method === "POST") {
      return feedback(request, env);
    }
    if (url.pathname === "/api/report" && request.method === "POST") {
      return report(request, env);
    }
    if (url.pathname === "/api/status" && request.method === "GET") {
      const got = await store(env).getMany(["state", "lastError", "meta"]).catch((e) => ({ error: String(e) }));
      return json({ state: got.state || null, lastError: got.lastError || null, metaFetched: got.meta?.fetched || null, error: got.error || null, feedbackEmail: { binding: !!env.FEEDBACK_EMAIL, destinationSet: !!env.FEEDBACK_TO } });
    }
    if (url.pathname === "/api/snapshot" && request.method === "GET") {
      return snapshot(env, ctx);
    }
    if (url.pathname === "/api/live" && request.method === "GET") {
      return live(url);
    }
    if (url.pathname === "/api/closures" && request.method === "GET") {
      return closures(env);
    }
    if (request.method === "GET" || request.method === "HEAD") {
      const res = await rinkRoutes(url, store(env));
      if (res) return res;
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
  const cacheKey = new Request(new URL("/api/schedule?v=6", request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  let payload;
  try {
    payload = await buildSchedule();
  } catch (err) {
    return json({ error: err.message || "Could not reach the City of Toronto data service." }, 502);
  }
  const res = json(payload, 200, { "Cache-Control": `public, max-age=300, s-maxage=${CACHE_SECONDS}` });
  ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

// Rinks (names, areas, indoor/outdoor) plus the open data sessions. Throws on failure.
async function buildSchedule() {
  {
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
          fields: "Location ID,Location Name,District,Intersection,Postal Code,Street No,Street No Suffix,Street Name,Street Type,Street Direction",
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
      rinks[id].addr = clean(r["Street No"]) && clean(r["Street Name"])
        ? clean(r["Street No"]) + ["Street No Suffix", "Street Name", "Street Type", "Street Direction"].map((k) => clean(r[k])).filter(Boolean).map((v) => ` ${v}`).join("")
        : "";
      rinks[id].area = areaFor(id, rinks[id].area, clean(r["Postal Code"]));
    }

    return { fetched: new Date().toISOString(), rinks, sessions };
  }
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

async function closures(env) {
  // Prefer the saved copy the scheduled job keeps fresh; fall back to asking the City.
  let saved = null;
  try { saved = (await store(env).getMany(["closures"])).closures || null; } catch (_) {}
  if (saved && Date.now() - Date.parse(saved.fetched) < 15 * 60 * 1000) {
    return json({ ...saved, saved: true }, 200, { "Cache-Control": "public, max-age=60" });
  }
  try {
    return json(await fetchClosures(), 200, { "Cache-Control": "public, max-age=120" });
  } catch (err) {
    if (saved) return json({ ...saved, saved: true, stale: true }, 200, { "Cache-Control": "public, max-age=60" });
    return json({ error: err.message || "Could not reach the City closures feed." }, 502);
  }
}

async function fetchClosures() {
  {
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
    return { fetched: new Date().toISOString(), items };
  }
}

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extra },
  });
}

// ---------- saved copy (scheduled job + Durable Object storage) ----------
// A cron trigger runs refresh() every 2 minutes. Each run stays under the free plan's
// 50 outside requests: it saves the closures feed and the live schedule for the next
// RINKS_PER_RUN rinks, so all ~110 rinks are refreshed about every half hour. Every
// 6 hours a run refreshes the rink list and open data instead. Visitors read the saved
// copy from /api/snapshot. If the City doesn't answer, the last good copy is kept.
const RINKS_PER_RUN = 8;
const META_MAX_AGE = 6 * 60 * 60 * 1000;
const META_VERSION = 2; // raise this when the saved rink details change, to refresh them right away
const CHUNK = 1500; // open data rows per stored value

export class Store extends DurableObject {
  async getMany(keys) { return Object.fromEntries(await this.ctx.storage.get(keys)); }
  async putMany(entries) { await this.ctx.storage.put(entries); }
  async deleteMany(keys) { await this.ctx.storage.delete(keys); }
  async all() { return Object.fromEntries(await this.ctx.storage.list()); }
  // Count one hit for this key in the current hour; true if still under the limit.
  async allow(key, limit) {
    const hour = new Date().toISOString().slice(0, 13);
    const k = `rl:${key}:${hour}`;
    const n = ((await this.ctx.storage.get(k)) || 0) + 1;
    await this.ctx.storage.put(k, n);
    if (n === 1) await this.ctx.storage.setAlarm(Date.now() + 2 * 60 * 60 * 1000);
    return n <= limit;
  }
  async alarm() {
    const hour = new Date().toISOString().slice(0, 13);
    const old = [...(await this.ctx.storage.list({ prefix: "rl:" })).keys()].filter((k) => !k.endsWith(`:${hour}`));
    if (old.length) await this.ctx.storage.delete(old.slice(0, 128));
  }
}

const store = (env) => env.STORE.get(env.STORE.idFromName("main"));

async function refresh(env) {
  const db = store(env);
  const now = new Date().toISOString();
  const got = await db.getMany(["state", "meta"]);
  const state = got.state || { cursor: 0 };
  let meta = got.meta;

  if (!meta || meta.version !== META_VERSION || Date.now() - Date.parse(meta.fetched) > META_MAX_AGE) {
    try {
      const fresh = await buildSchedule();
      const entries = { meta: { version: META_VERSION, fetched: fresh.fetched, rinks: fresh.rinks, chunks: Math.ceil(fresh.sessions.length / CHUNK) } };
      for (let i = 0; i * CHUNK < fresh.sessions.length; i++) entries[`od:${i}`] = fresh.sessions.slice(i * CHUNK, (i + 1) * CHUNK);
      entries.state = { ...state, metaRun: now };
      await db.putMany(entries);
      return; // one job per run keeps us under the request limit
    } catch (err) {
      console.error("Open data refresh failed:", err.message);
      await db.putMany({ lastError: { at: now, message: `open data: ${err?.stack || err}` } });
      if (!meta) return;
    }
  }

  const entries = {};
  try {
    entries.closures = await fetchClosures();
  } catch (err) {
    console.error("Closures refresh failed:", err.message);
  }

  const ids = Object.keys(meta.rinks).map(Number).sort((a, b) => a - b);
  const start = (state.cursor || 0) % ids.length;
  const batch = ids.slice(start, start + RINKS_PER_RUN);
  const results = await Promise.allSettled(batch.map(liveRink));
  results.forEach((r, i) => {
    if (r.status === "fulfilled") entries[`live:${batch[i]}`] = { fetched: now, rows: r.value };
    else console.error(`Live schedule for ${batch[i]} failed:`, r.reason?.message);
  });
  const next = start + RINKS_PER_RUN >= ids.length ? 0 : start + RINKS_PER_RUN;
  entries.state = { ...state, cursor: next, lastRun: now, ...(next === 0 ? { lastCycle: now } : {}) };
  await db.putMany(entries);
}

// Backup for the cron trigger: if no run has happened in the last 3 minutes, a visit
// starts one in the background (the visit's own request budget covers it).
const RUN_EVERY_MS = 3 * 60 * 1000;
function maybeRefresh(env, ctx, state) {
  const last = Date.parse(state?.lastRun || state?.metaRun || 0) || 0;
  const started = Date.parse(state?.startedAt || 0) || 0;
  if (Date.now() - Math.max(last, started) < RUN_EVERY_MS) return;
  ctx.waitUntil((async () => {
    const db = store(env);
    await db.putMany({ state: { ...(state || {}), startedAt: new Date().toISOString() } });
    await refresh(env);
  })().catch(async (err) => {
    try { await store(env).putMany({ lastError: { at: new Date().toISOString(), message: String(err?.stack || err) } }); } catch (_) {}
  }));
}

async function snapshot(env, ctx) {
  let all;
  try {
    all = await store(env).all();
  } catch (err) {
    return json({ error: "Saved copy unavailable." }, 503);
  }
  maybeRefresh(env, ctx, all.state);
  if (!all.meta) return json({ error: "Saved copy not ready yet." }, 503);
  const open = [];
  for (let i = 0; i < (all.meta.chunks || 0); i++) open.push(...(all[`od:${i}`] || []));
  const liveAt = {};
  const sessions = [];
  for (const id of Object.keys(all.meta.rinks)) {
    const saved = all[`live:${id}`];
    if (saved) { liveAt[id] = saved.fetched; sessions.push(...saved.rows); }
  }
  for (const r of open) if (!liveAt[r.l]) sessions.push(r);
  const missing = Object.keys(all.meta.rinks).filter((id) => !liveAt[id]).map(Number);
  const times = Object.values(liveAt).sort();
  return json({
    fetched: all.meta.fetched,
    rinks: all.meta.rinks,
    sessions,
    missing,
    oldestLive: times[0] || null,
    newestLive: times[times.length - 1] || null,
    closures: all.closures || null,
  }, 200, { "Cache-Control": "public, max-age=60" });
}

// ---------- feedback form ----------
// Sends the visitor's note through Cloudflare Email Routing (the FEEDBACK_EMAIL
// send_email binding) to the address in the FEEDBACK_TO secret, which is set in the
// Cloudflare dashboard and never stored in this repo. Spam protection: a hidden
// honeypot field, a minimum time on the form, length limits and an hourly limit per IP.
const FEEDBACK_FROM = "form@torontoodrfinder.ca";

async function feedback(request, env) {
  let body;
  try { body = await request.json(); } catch (_) { return json({ error: "Couldn't read that." }, 400); }
  const oneLine = (v, max) => String(v || "").replace(/[\r\n\t]+/g, " ").trim().slice(0, max);
  const message = String(body.message || "").trim().slice(0, 2000);
  const email = oneLine(body.email, 200);
  const rinkName = oneLine(body.rinkName, 120);
  const rinkId = oneLine(body.rinkId, 12);

  // Bots fill the hidden field or submit instantly; pretend it worked.
  if (body.website || Number(body.elapsed) < 3000) return json({ ok: true });
  if (message.length < 3) return json({ error: "Please write a few words first." }, 400);
  if (email && !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email)) return json({ error: "That email doesn't look right." }, 400);
  if ((message.match(/https?:\/\//g) || []).length > 3) return json({ error: "Please leave out the links." }, 400);

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  try {
    if (!(await store(env).allow(ip, 5))) return json({ error: "That's a lot of notes in a short time. Please try again later." }, 429);
  } catch (_) {}

  if (!env.FEEDBACK_EMAIL || !env.FEEDBACK_TO) {
    return json({ error: "The form isn't connected to email yet." }, 503);
  }

  const subject = `ODR Finder feedback${rinkName ? `: ${rinkName}` : ""}`;
  const text = [
    message,
    "",
    "---",
    `Rink: ${rinkName ? `${rinkName} (Location ${rinkId})` : "not specified"}`,
    `Reply to: ${email || "no email given"}`,
    `Page: ${oneLine(body.page, 300)}`,
    `Sent: ${new Date().toISOString()}`,
  ].join("\r\n");
  const headers = [
    `From: Toronto ODR Finder <${FEEDBACK_FROM}>`,
    `To: <${env.FEEDBACK_TO}>`,
    ...(email ? [`Reply-To: <${email}>`] : []),
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Message-ID: <${crypto.randomUUID()}@torontoodrfinder.ca>`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  ];
  const raw = headers.join("\r\n") + "\r\n\r\n" + b64(text).replace(/.{76}/g, "$&\r\n");
  try {
    await env.FEEDBACK_EMAIL.send(new EmailMessage(FEEDBACK_FROM, env.FEEDBACK_TO, raw));
  } catch (err) {
    console.error("Feedback email failed:", err);
    return json({ error: "Couldn't send that just now." }, 502);
  }
  return json({ ok: true });
}

// ---------- private weekly report ----------
// The weekly visitor summary (run by a scheduled Claude task) posts its text here and
// it is emailed to the same private address as the feedback form. Only a caller with
// the private key can use it; this file holds just the key's SHA-256 fingerprint.
const REPORT_KEY_SHA256 = "e9786465d2c362d2cbf8a94e2f515f1c58c2a275e705a7ea05cdad8f39871571";

async function report(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  const want = Uint8Array.from(REPORT_KEY_SHA256.match(/../g), (h) => parseInt(h, 16));
  if (!token || !crypto.subtle.timingSafeEqual(digest, want)) {
    return json({ error: "Not allowed." }, 403);
  }
  let body;
  try { body = await request.json(); } catch (_) { return json({ error: "Couldn't read that." }, 400); }
  const subject = String(body.subject || "ODR Finder weekly visitors").replace(/[\r\n\t]+/g, " ").trim().slice(0, 150);
  const text = String(body.text || "").trim().slice(0, 5000);
  if (!text) return json({ error: "No text." }, 400);
  if (!env.FEEDBACK_EMAIL || !env.FEEDBACK_TO) return json({ error: "Email isn't set up." }, 503);
  const headers = [
    `From: Toronto ODR Finder <${FEEDBACK_FROM}>`,
    `To: <${env.FEEDBACK_TO}>`,
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    `Message-ID: <${crypto.randomUUID()}@torontoodrfinder.ca>`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  ];
  const raw = headers.join("\r\n") + "\r\n\r\n" + b64(text.replace(/\r?\n/g, "\r\n")).replace(/.{76}/g, "$&\r\n");
  try {
    await env.FEEDBACK_EMAIL.send(new EmailMessage(FEEDBACK_FROM, env.FEEDBACK_TO, raw));
  } catch (err) {
    console.error("Report email failed:", err);
    return json({ error: "Couldn't send just now." }, 502);
  }
  return json({ ok: true });
}

function b64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
