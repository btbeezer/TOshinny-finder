// A page for each outdoor rink (/rinks/<slug>), a list of them (/rinks) and the sitemap.
// The HTML is built here, on the server, from the same saved copy the home page uses, so
// search engines can read each rink's name and times without running any JavaScript.

const SITE = "https://torontoodrfinder.ca";
const TZ = "America/Toronto";
const CITY_CLOSURES = "https://www.toronto.ca/explore-enjoy/parks-recreation/places-spaces/parks-recreation-service-alerts/outdoor-rink-closures-service-alerts/";
const DAYS_OPEN = 7; // later dates are folded under "Later dates"

// Web addresses for today's rinks, by Location ID. They are fixed here so a page keeps its
// address (and its Google ranking) if the City rewords a name. New rinks need no entry:
// they get an address made from their name.
const SLUGS = {
  2155: "albert-campbell-square", 31: "alexandra-park", 7: "broadlands-community-recreation-centre",
  813: "buttonwood-park", 1053: "campbell-avenue-park", 629: "cedarvale-park", 196: "christie-pits-park",
  2642: "dennis-flynn-park", 327: "dieppe-park", 87: "dufferin-grove-park", 514: "earlscourt-park",
  638: "glen-long-community-centre", 70: "greenwood-park", 77: "high-park", 1220: "hodgson-public-school",
  1012: "humber-valley-park", 664: "irving-w-chapley-community-centre", 155: "jimmie-simpson-park",
  2715: "joseph-bannon-park", 107: "kew-gardens", 847: "lambton-kingsway-park", 678: "ledbury-park",
  1500: "mccowan-district-park", 956: "mel-lastman-square", 145: "monarch-park", 1089: "nathan-phillips-square",
  189: "north-toronto-memorial-community-centre", 251: "otter-creek-centre", 924: "prince-of-wales-park",
  861: "queensway-park", 167: "ramsden-park", 419: "regent-park-athletic-grounds", 181: "rennie-park",
  355: "rivercrest-junior-public-school", 343: "riverdale-park-east", 210: "rosedale-park", 878: "royal-crest-park",
  1860: "sherbourne-common", 2065: "sir-adam-beck-park", 870: "summerlea-park", 871: "sunnydale-acres-park",
  240: "toronto-metropolitan-university-square", 241: "trinity-bellwoods-park", 812: "valleyfield-park",
  770: "van-horne-park", 260: "wallace-emerson-park", 773: "wedgewood-park", 873: "west-deane-park",
  876: "westgrove-park", 874: "westway-park", 306: "withrow-park",
};
// Other addresses people might type; they forward to the real page.
const ALIASES = { "riverdale-park": "riverdale-park-east", "christie-pits": "christie-pits-park", "dufferin-grove": "dufferin-grove-park" };
// Shorter names for a few rinks whose City name isn't what people call them.
const NAMES = { 306: "Withrow Park", 773: "Wedgewood Park (Etobicoke)", 847: "Lambton-Kingsway Park" };

// ---------- helpers ----------
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const slugify = (s) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/&/g, " and ").replace(/['’.]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

function torontoNow(at = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(at).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: +p.hour * 60 + +p.minute };
}
const fmtTime = (m) => {
  const h = Math.floor(m / 60) % 24;
  return `${((h + 11) % 12) + 1}:${String(m % 60).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
};
const DATE_LONG = new Intl.DateTimeFormat("en-CA", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
const DATE_SHORT = new Intl.DateTimeFormat("en-CA", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
const noon = (iso) => new Date(iso + "T12:00:00Z");
const addDays = (iso, n) => { const d = noon(iso); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const clock = (iso) => new Date(iso).toLocaleTimeString("en-CA", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).replace(/\bp\.m\./, "PM").replace(/\ba\.m\./, "AM");
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function ageLabel(s) {
  if (s.a === null && s.b === null) return "All ages";
  if (s.b === null) return s.a ? `Ages ${s.a}+` : "All ages";
  return `Ages ${s.a ?? 0}–${s.b}`;
}

// Same rule as the home page: some weather closures are posted as an "alert" whose note
// says the rink is closed.
function isClosed(it) {
  return it.closed || (/\bclosed\b|\bclosure\b|not open|unsafe/i.test(`${it.comments} ${it.reason}`) &&
    !/partial|change ?rooms?|washroom|bathroom|lobby|elevator/i.test(it.comments));
}
function why(it) {
  const norm = (t) => (t || "").toLowerCase().replace(/[^a-z]/g, "");
  if (!it.comments || norm(it.comments) === norm(it.reason)) return it.reason;
  if (!it.reason || norm(it.comments).startsWith(norm(it.reason))) return it.comments;
  return `${it.reason}. ${it.comments}`;
}

// Sessions that haven't finished, one per date, in order.
function upcoming(rows, now) {
  const out = [], seen = new Set();
  for (const r of rows) {
    const dates = [];
    if (r.f === r.z) dates.push(r.f);
    else {
      const dow = WEEKDAYS.indexOf(r.w);
      for (let d = r.f, i = 0; d <= r.z && i < 400; d = addDays(d, 1), i++) if (dow < 0 || noon(d).getUTCDay() === dow) dates.push(d);
    }
    for (const date of dates) {
      if (date < now.date || (date === now.date && r.e <= now.minutes)) continue;
      const key = `${date}|${r.s}|${r.e}|${r.t}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...r, date });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.s - b.s);
}

const dayName = (iso, now, fmt = DATE_LONG) =>
  iso === now.date ? "Today" : iso === addDays(now.date, 1) ? "Tomorrow" : fmt.format(noon(iso));

// Every outdoor rink with a real name. (The City also lists a few nameless locations.)
function outdoorRinks(meta) {
  const used = new Set(Object.values(SLUGS));
  return Object.entries(meta.rinks)
    .filter(([, r]) => !r.indoor && !/^Location \d+$/.test(r.name))
    .map(([id, r]) => {
      let slug = SLUGS[id];
      if (!slug) {
        slug = slugify(r.name);
        if (used.has(slug)) slug += `-${id}`;
        used.add(slug);
      }
      return { ...r, id: +id, slug, name: NAMES[id] || r.name };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ---------- saved copy ----------
// Schedules for these rinks: the saved live copy, or the open data for any without one.
async function loadRows(db, meta, ids) {
  const got = await db.getMany(ids.map((id) => `live:${id}`));
  const rows = {}, checked = {};
  const without = [];
  for (const id of ids) {
    const saved = got[`live:${id}`];
    if (saved) { rows[id] = saved.rows; checked[id] = saved.fetched; } else { rows[id] = []; without.push(id); }
  }
  if (without.length && meta.chunks) {
    const open = await db.getMany(Array.from({ length: meta.chunks }, (_, i) => `od:${i}`));
    for (const chunk of Object.values(open)) for (const r of chunk) if (without.includes(r.l)) rows[r.l].push(r);
  }
  return { rows, checked };
}

// ---------- pages ----------
const PUCK = `<svg class="puck" aria-hidden="true" viewBox="0 0 110 80"><g stroke="#16181d" stroke-width="4" stroke-linecap="round" fill="none"><path d="M6 30 L20 30 M2 44 L18 44 M8 58 L22 58"/></g><g stroke="#16181d" stroke-width="4" stroke-linejoin="round"><path d="M30 34 L30 52 A36 14 0 0 0 102 52 L102 34 Z" fill="#23262b"/><ellipse cx="66" cy="34" rx="36" ry="14" fill="#3a3f47"/></g><ellipse cx="56" cy="31" rx="14" ry="4" fill="#fff" fill-opacity=".35"/></svg>`;

const CSS = `
:root{color-scheme:light;--bg:#f6f7f9;--card:#fff;--ink:#16181d;--muted:#5f6672;--line:#e3e6eb;--accent:#1d5fd1;--accent-soft:#e8f0fd;--chip:#eef0f3;--now:#0f8a4b;--now-soft:#e3f5ea;--bad:#c62828;--bad-soft:#fde8e8;--warn:#8a5a00;--warn-soft:#fff4d6}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:640px;margin:0 auto;padding:16px 16px 48px}
a{color:var(--accent)}
.brand{display:flex;align-items:center;gap:8px;font-weight:700;color:var(--ink);text-decoration:none;margin-bottom:12px;min-height:44px}
.brand .puck{height:32px;width:auto}
.brand b{color:var(--accent)}
.hero{background:linear-gradient(180deg,#dff1ff,#f7fbff);border:1px solid var(--line);border-radius:18px;padding:18px 16px;margin-bottom:14px}
h1{font-size:1.7rem;margin:0;letter-spacing:-.01em;line-height:1.15}
.hero p{margin:6px 0 0;color:var(--muted);font-size:.95rem}
.hero .next{color:var(--ink);font-size:1rem;margin-top:12px}
h2{font-size:1.1rem;margin:30px 0 8px}
h3{font-size:1rem;margin:22px 0 8px}
h3 small{color:var(--muted);font-weight:500;margin-left:6px}
.sub{color:var(--muted);font-size:.85rem;margin:0 0 10px}
.banner{border-radius:12px;padding:12px 14px;margin:0 0 12px;font-size:.92rem;border:1px solid}
.banner.bad{background:var(--bad-soft);color:var(--bad)}
.banner.warn{background:var(--warn-soft);color:var(--warn)}
.banner strong{display:block;margin-bottom:2px}
.banner a{color:inherit;font-weight:700}
.warnline{font-weight:700;font-size:.9rem;margin:0 0 12px;text-align:center}
.session{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-bottom:8px}
.session.now{border-color:var(--now);box-shadow:0 0 0 1px var(--now) inset}
.session.closed{border-color:var(--bad);box-shadow:0 0 0 1px var(--bad) inset}
.time{font-weight:700;font-variant-numeric:tabular-nums}
.tags{margin-top:6px;display:flex;flex-wrap:wrap;gap:6px}
.tag{background:var(--chip);color:var(--muted);border-radius:999px;padding:2px 9px;font-size:.8rem}
.tag.live{background:var(--now-soft);color:var(--now);font-weight:700}
.tag.bad{background:var(--bad-soft);color:var(--bad);font-weight:700}
.btn{display:block;text-align:center;font-weight:600;padding:11px 18px;border-radius:12px;border:1px solid var(--accent);background:var(--accent-soft);text-decoration:none;margin:14px 0}
details{margin-top:18px}
summary{cursor:pointer;font-weight:600;color:var(--accent);padding:10px 0}
.list{list-style:none;margin:0;padding:0;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
.list li+li{border-top:1px solid var(--line)}
.list a{display:block;padding:11px 14px;font-weight:600;text-decoration:none}
.list small{display:block;color:var(--muted);font-weight:400;font-size:.85rem}
.list small.bad{color:var(--bad);font-weight:600}
footer{color:var(--muted);font-size:.8rem;margin-top:28px;text-align:center}
footer a{color:var(--muted)}
@media (max-width:420px){h1{font-size:1.45rem}}`;

function page({ title, description, path, body, ld, status = 200, index = true }) {
  const html = `<!DOCTYPE html>
<html lang="en-CA">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
${index ? `<link rel="canonical" href="${SITE}${path}">` : `<meta name="robots" content="noindex">`}
<meta name="theme-color" content="#1d5fd1">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Magnin&#39;s Magic ODR Finder">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${SITE}${path}">
<meta property="og:image" content="${SITE}/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:locale" content="en_CA">
<meta name="twitter:card" content="summary_large_image">
${ld ? `<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, "\\u003c")}</script>` : ""}
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🏒</text></svg>">
<style>${CSS}</style>
</head>
<body>
<main>
<a class="brand" href="/">${PUCK}<span>Magnin's <b>Magic</b> ODR Finder</span></a>
${body}
<footer>
Questions or feedback: <a href="mailto:feedback@torontoodrfinder.ca">feedback@torontoodrfinder.ca</a><br>
Data: <a href="https://open.toronto.ca/dataset/registered-programs-and-drop-in-courses-offering/" target="_blank" rel="noopener">City of Toronto Open Data</a>
(Open Government Licence – Toronto). Not affiliated with the City.
</footer>
</main>
<script>
// Coming back to a tab left open for a while: load the latest times.
(() => { const t = Date.now(); document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - t > 600000) location.reload(); }); })();
</script>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": status === 200 ? "public, max-age=60" : "no-store", ...(status === 503 ? { "Retry-After": "120" } : {}) },
  });
}

const problem = (status, heading, text) => page({
  status, index: false, path: "/rinks", title: `${heading} | Magnin's Magic ODR Finder`, description: text,
  body: `<header class="hero"><h1>${esc(heading)}</h1><p>${esc(text)}</p></header><a class="btn" href="/rinks">See all outdoor rinks</a><a class="btn" href="/">Go to the finder</a>`,
});

const breadcrumbs = (...items) => ({
  "@type": "BreadcrumbList",
  itemListElement: items.map(([name, path], i) => ({ "@type": "ListItem", position: i + 1, name, item: SITE + path })),
});

function sessionCard(s, now, closed) {
  const on = s.date === now.date && s.s <= now.minutes && !s.x;
  const tags = [
    closed ? '<span class="tag bad">⛔ Rink closed</span>' : on ? '<span class="tag live">On now</span>' : "",
    s.x ? '<span class="tag bad">Cancelled</span>' : "",
    `<span class="tag">${esc(s.t)}</span>`, `<span class="tag">${ageLabel(s)}</span>`,
    s.c ? `<span class="tag">${esc(s.c)}</span>` : "",
  ].join("");
  return `<div class="session${closed ? " closed" : on ? " now" : ""}"><span class="time">${fmtTime(s.s)} – ${fmtTime(s.e)}</span><div class="tags">${tags}</div></div>`;
}

function dayBlocks(sessions, now, closedToday) {
  const byDay = Map.groupBy(sessions, (s) => s.date);
  return [...byDay].map(([date, list]) => {
    const rel = dayName(date, now);
    const full = DATE_LONG.format(noon(date));
    return `<h3>${full}${rel !== full ? `<small>${rel}</small>` : ""}</h3>` + list.map((s) => sessionCard(s, now, closedToday && date === now.date)).join("");
  }).join("\n");
}

// Who the listed sessions are for, e.g. "adult, youth, kids and women's".
function kinds(sessions) {
  const all = sessions.map((s) => s.t).join("\n");
  const found = [[/(?<!older )adult/i, "adult"], [/youth/i, "youth"], [/child|early years|family/i, "kids"], [/women|girls/i, "women's"], [/older adult/i, "older adult"]]
    .filter(([re]) => re.test(all)).map(([, w]) => w);
  return found.length > 1 ? `${found.slice(0, -1).join(", ")} and ${found.at(-1)}` : found[0] || "";
}

export function rinkPage({ rink, rinks, meta, rows, checked, closures, at = new Date() }) {
  const now = torontoNow(at);
  const sessions = upcoming(rows[rink.id] || [], now);
  const items = (closures?.items || []).filter((i) => i.loc === rink.id);
  const closed = items.some(isClosed);
  const next = sessions.find((s) => !s.x);
  const cityUrl = `https://www.toronto.ca/data/parks/prd/facilities/complex/${rink.id}/index.html`;
  const alertUrl = `https://www.toronto.ca/explore-enjoy/parks-recreation/places-spaces/parks-and-recreation-facilities/location/?id=${rink.id}`;
  const place = rink.addr || rink.where;
  const mapUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${rink.name}, ${rink.addr ? rink.addr + ", " : ""}Toronto, ON`)}`;
  const kind = kinds(sessions);

  const banners = items.sort((a, b) => isClosed(b) - isClosed(a)).map((it) => {
    const shut = isClosed(it), text = (why(it) || "").replace(/[.\s]+$/, "");
    const posted = /^\d{4}-\d{2}-\d{2}/.test(it.posted) ? ` Posted ${DATE_SHORT.format(noon(it.posted.slice(0, 10)))}.` : "";
    return `<div class="banner ${shut ? "bad" : "warn"}"><strong>${shut ? `⛔ ${esc(rink.name)} is closed right now` : `⚠️ City alert for ${esc(rink.name)}`}</strong>${text ? `${esc(text)}.` : ""}${shut ? " Don't make the trip until the City reopens it." : ""}${posted} <a href="${alertUrl}" target="_blank" rel="noopener">View Alerts and Closures</a></div>`;
  }).join("");

  const cutoff = addDays(now.date, DAYS_OPEN - 1);
  let soon = sessions.filter((s) => s.date <= cutoff), later = sessions.filter((s) => s.date > cutoff);
  if (!soon.length) { soon = later; later = []; }

  const nextLine = !sessions.length ? ""
    : closed ? `<p class="next">The times below are the City's regular schedule, for when the rink reopens.</p>`
    : next ? `<p class="next"><strong>${next.date === now.date && next.s <= now.minutes ? "On now" : "Next shinny"}:</strong> ${next.date === now.date && next.s <= now.minutes ? `until ${fmtTime(next.e)}` : `${dayName(next.date, now)}, ${fmtTime(next.s)} – ${fmtTime(next.e)}`} (${esc(next.t)}, ${ageLabel(next).toLowerCase()})</p>` : "";

  const near = rinks.filter((r) => r.area === rink.area && r.id !== rink.id);
  const withShinny = near.filter((r) => upcoming(rows[r.id] || [], now).length);
  const closedIds = new Set((closures?.items || []).filter(isClosed).map((i) => i.loc));

  const schedule = sessions.length
    ? `<h2>Upcoming shinny at ${esc(rink.name)}</h2>
<p class="sub">${checked[rink.id] ? `From the City's live schedule, last checked ${clock(checked[rink.id])}${torontoNow(new Date(checked[rink.id])).date === now.date ? "" : ` on ${DATE_SHORT.format(noon(torontoNow(new Date(checked[rink.id])).date))}`}.` : "From the City's open data, which can lag a few days."}</p>
${dayBlocks(soon, now, closed)}
${later.length ? `<details><summary>Later dates (${later.length} more session${later.length === 1 ? "" : "s"})</summary>${dayBlocks(later, now, false)}</details>` : ""}
<a class="btn" href="/?rink=${rink.id}">Filter these times by age or date</a>`
    : `<h2>Shinny at ${esc(rink.name)}</h2>
<p>The City isn't listing any drop-in shinny or pick-up hockey here right now. It may still have leisure skating, so check the <a href="${cityUrl}" target="_blank" rel="noopener">City's page for this rink</a>.${withShinny.length ? " The rinks below do have shinny." : ""}</p>`;

  return page({
    path: `/rinks/${rink.slug}`,
    title: sessions.length ? `${rink.name} Shinny Times | Toronto Outdoor Rink` : `${rink.name} Outdoor Rink: Shinny and Closures | Toronto`,
    description: sessions.length
      ? `Drop-in shinny times at ${rink.name}${place ? ` (${place})` : ""} in Toronto${kind ? `: ${kind} sessions` : ""}, by date, from the City's live schedule. See rink closures before you go.`
      : `Is there shinny at ${rink.name}${place ? ` (${place})` : ""} in Toronto? See what the City lists, current closures, and other outdoor rinks in the area with drop-in shinny.`,
    ld: {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "SportsActivityLocation", name: `${rink.name} outdoor rink`, url: `${SITE}/rinks/${rink.slug}`, sameAs: cityUrl,
          address: { "@type": "PostalAddress", ...(rink.addr ? { streetAddress: rink.addr } : {}), addressLocality: "Toronto", addressRegion: "ON", addressCountry: "CA" },
        },
        breadcrumbs(["Toronto ODR Finder", "/"], ["Outdoor rinks", "/rinks"], [rink.name, `/rinks/${rink.slug}`]),
      ],
    },
    body: `<header class="hero">
<h1>${esc(rink.name)} ${sessions.length ? "shinny times" : "outdoor rink"}</h1>
<p>${[place, rink.area].filter(Boolean).map(esc).join(" · ")}</p>
<p><a href="${mapUrl}" target="_blank" rel="noopener">Map</a> · <a href="${cityUrl}" target="_blank" rel="noopener">City's page for this rink</a></p>
${nextLine}
</header>
${banners}
<p class="warnline">⚠ Always check the City's site before heading out.</p>
${!items.length && closures ? `<p class="sub">No closures or alerts posted for this rink as of ${clock(closures.fetched)}. <a href="${CITY_CLOSURES}" target="_blank" rel="noopener">City's closures page</a></p>` : ""}
${schedule}
${withShinny.length ? `<h2>More outdoor shinny: ${esc(rink.area)}</h2>
<ul class="list">${withShinny.map((r) => `<li><a href="/rinks/${r.slug}">${esc(r.name)}${closedIds.has(r.id) ? '<small class="bad">⛔ Closed right now</small>' : ""}</a></li>`).join("")}</ul>` : ""}
<a class="btn" href="/rinks">See all outdoor rinks</a>`,
  });
}

export function rinkList({ rinks, rows, closures, at = new Date() }) {
  const now = torontoNow(at);
  const closedIds = new Set((closures?.items || []).filter(isClosed).map((i) => i.loc));
  const areas = [...Map.groupBy(rinks, (r) => r.area || "Other")].sort((a, b) => a[0].localeCompare(b[0]));
  const row = (r) => {
    const next = upcoming(rows[r.id] || [], now).find((s) => !s.x);
    const note = closedIds.has(r.id) ? '<small class="bad">⛔ Closed right now</small>'
      : next ? `<small>${next.date === now.date && next.s <= now.minutes ? `On now until ${fmtTime(next.e)}` : `Next: ${dayName(next.date, now, DATE_SHORT)}, ${fmtTime(next.s)}`} (${esc(next.t)})</small>`
      : "<small>No shinny listed right now</small>";
    return `<li><a href="/rinks/${r.slug}">${esc(r.name)}${note}</a></li>`;
  };
  return page({
    path: "/rinks",
    title: "Toronto Outdoor Rinks: Shinny Times by Rink",
    description: `Shinny times for each of Toronto's ${rinks.length} City-run outdoor rinks, listed by area, with the next drop-in session and current closures.`,
    ld: { "@context": "https://schema.org", "@graph": [breadcrumbs(["Toronto ODR Finder", "/"], ["Outdoor rinks", "/rinks"])] },
    body: `<header class="hero"><h1>Toronto outdoor rinks</h1><p>Pick a rink to see its upcoming shinny times and any closures.</p></header>
<p class="warnline">⚠ Always check the City's site before heading out.</p>
${areas.map(([area, list]) => `<h2>${esc(area)}</h2><ul class="list">${list.map(row).join("")}</ul>`).join("\n")}
<a class="btn" href="/">Search all rinks by age, area or date</a>`,
  });
}

// ---------- routes ----------
// Answers /rinks, /rinks/<slug> and /sitemap.xml; returns null for anything else.
export async function rinkRoutes(url, db) {
  const path = url.pathname;
  if (path === "/sitemap.xml") return sitemap(db);
  if (path !== "/rinks" && !path.startsWith("/rinks/")) return null;
  const go = (to) => Response.redirect(`${url.origin}${to}`, 301);
  if (path !== "/rinks" && path.endsWith("/")) return go(path.replace(/\/+$/, ""));

  let meta, closures;
  try {
    ({ meta, closures } = await db.getMany(["meta", "closures"]));
    if (!meta) throw new Error("No saved copy yet");
    const rinks = outdoorRinks(meta);
    if (path === "/rinks") {
      const { rows } = await loadRows(db, meta, rinks.map((r) => r.id));
      return rinkList({ rinks, rows, closures });
    }
    const asked = path.slice("/rinks/".length);
    const slug = asked.toLowerCase();
    const to = ALIASES[slug] || rinks.find((r) => String(r.id) === slug)?.slug || slug;
    const rink = rinks.find((r) => r.slug === to);
    if (!rink) return problem(404, "Rink not found", "There's no outdoor rink page at this address.");
    if (to !== asked) return go(`/rinks/${to}`);
    const ids = rinks.filter((r) => r.area === rink.area).map((r) => r.id);
    const { rows, checked } = await loadRows(db, meta, ids);
    return rinkPage({ rink, rinks, meta, rows, checked, closures });
  } catch (err) {
    console.error("Rink page failed:", err);
    return problem(503, "Times aren't loading right now", "Please try again in a couple of minutes.");
  }
}

async function sitemap(db) {
  let slugs = Object.values(SLUGS);
  try {
    const { meta } = await db.getMany(["meta"]);
    if (meta) slugs = outdoorRinks(meta).map((r) => r.slug);
  } catch (_) { /* the fixed list above still covers today's rinks */ }
  const paths = ["/", "/rinks", ...slugs.map((s) => `/rinks/${s}`)];
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${paths.map((p) => `  <url><loc>${SITE}${p}</loc><changefreq>daily</changefreq></url>`).join("\n")}
</urlset>
`, { headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=3600" } });
}
