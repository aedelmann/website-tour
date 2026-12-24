/**
 * Tesla Robotaxi cash helpers.
 * Source: Robotaxi Tracker (https://robotaxitracker.com) — attribution required.
 *
 * Live sync prefers documented public feeds that work from hosting networks
 * (updates RSS for Texas DMV Tesla registrations). App-only /v1/api JSON is
 * attempted when available but often blocked from datacenter IPs.
 */

const { connectLambda, getStore } = require('@netlify/blobs');
const fs = require('fs');
const path = require('path');

const SOURCE_HOME = 'https://robotaxitracker.com';
const UPDATES_RSS = `${SOURCE_HOME}/updates/rss.xml`;
const NEWS_RSS = `${SOURCE_HOME}/news/rss.xml`;
const LLMS_TXT = `${SOURCE_HOME}/llms.txt`;

/** Headline revenue rate the page is built around. */
const USD_PER_MILE = 2;

/**
 * Default utilization when converting fleet → miles.
 * Grounded in Tesla's mid-Oct 2026 weekly pace (~558k miles / ~week) vs
 * then-active fleet scale (~100 mi / robotaxi / day).
 */
const DEFAULT_MILES_PER_DAY = 100;

const BLOB_STORE = 'tesla';
/** Bumped key so production Blobs never serve the pre-baseline 2,117 snapshot. */
const KEY_SNAPSHOT = 'robotaxi-cash-v2';
/** Snapshots below this version are treated as missing (forces rebuild). */
const SCHEMA_VERSION = 2;

/**
 * National tracked-fleet baseline calibrated to Robotaxi Tracker's U.S. count
 * when Texas DMV Tesla registrations were 2,862. Live JSON APIs are behind
 * Cloudflare from hosting IPs, so daily sync advances this baseline with the
 * public TxDMV RSS feed instead of re-deriving from the old city seed.
 */
const BASELINE_TEXAS_DMV = 2862;
const BASELINE_TRACKED = 3451;

/** Scenario monthly growth rates for 6 / 12 / 18 month projections. */
const GROWTH_SCENARIOS = {
  conservative: { id: 'conservative', label: 'Conservative', monthlyRate: 0.15 },
  base: { id: 'base', label: 'Base', monthlyRate: 0.25 },
  aggressive: { id: 'aggressive', label: 'Aggressive', monthlyRate: 0.4 },
};

/** Seeded city breakdown from Robotaxi Tracker public pages (Dec 8, 2026 snapshot). */
const SEED_MARKETS = [
  { name: 'Austin', slug: 'austin', tracked: 833 },
  { name: 'Dallas', slug: 'dallas', tracked: 269 },
  { name: 'Houston', slug: 'houston', tracked: 160 },
  { name: 'San Antonio', slug: 'san-antonio', tracked: 66 },
  { name: 'Fort Worth', slug: 'fort-worth', tracked: 56 },
  { name: 'Tampa', slug: 'tampa', tracked: 28 },
  { name: 'Miami', slug: 'miami', tracked: 21 },
  { name: 'Orlando', slug: 'orlando', tracked: 15 },
];

const OTHER_US_MARKET = {
  name: 'Other U.S. markets (CA/AZ/etc.)',
  slug: 'other-us',
};

/** Tesla Robotaxi Safety Report (via Robotaxi Tracker news, Oct 18, 2026 cutoff). */
const SEED_MILES = {
  reportedCumulative: 3112541,
  reportedThrough: '2026-10-18',
  estimatedBy: '2026-11-17',
  estimatedCumulative: 7000000,
  sourceUrl: `${SOURCE_HOME}/news/tesla-robotaxi-safety-report-driverless-miles`,
  byCity: [
    { name: 'Austin', miles: 2118015 },
    { name: 'Dallas', miles: 608130 },
    { name: 'Houston', miles: 225964 },
    { name: 'Orlando', miles: 61053 },
    { name: 'Tampa', miles: 53117 },
    { name: 'Miami', miles: 46262 },
  ],
};

function jsonResponse(status, body, extraHeaders) {
  return {
    statusCode: status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(extraHeaders || {}),
    },
    body: JSON.stringify(body),
  };
}

function robotaxiStore(event) {
  connectLambda(event);
  return getStore({ name: BLOB_STORE });
}

function isCurrentSchema(snapshot) {
  return Boolean(snapshot) && Number(snapshot.schemaVersion) >= SCHEMA_VERSION;
}

async function getSnapshot(event) {
  const store = robotaxiStore(event);
  const raw = await store.get(KEY_SNAPSHOT, { type: 'text' });
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    // Reject stale schema so a leftover 2,117 blob cannot be served.
    if (!isCurrentSchema(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function setSnapshot(event, snapshot) {
  const store = robotaxiStore(event);
  const withSchema = {
    ...snapshot,
    schemaVersion: SCHEMA_VERSION,
  };
  await store.set(KEY_SNAPSHOT, JSON.stringify(withSchema));
}

function loadStaticFallback() {
  try {
    return require('../../../static/data/robotaxi-cash.json');
  } catch (_) {
    /* continue */
  }
  const candidates = [
    path.join(__dirname, '../../../static/data/robotaxi-cash.json'),
    path.join(process.cwd(), 'static/data/robotaxi-cash.json'),
    path.join(__dirname, 'static/data/robotaxi-cash.json'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        return JSON.parse(fs.readFileSync(p, 'utf8'));
      }
    } catch (_) {
      /* try next */
    }
  }
  return null;
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssItems(xml) {
  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRe.exec(xml))) {
    const block = m[1];
    const get = (tag) => {
      const r = new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/${tag}>|<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
      const hit = block.match(r);
      return hit ? (hit[1] != null ? hit[1] : hit[2] || '').trim() : '';
    };
    items.push({
      title: stripHtml(get('title')),
      description: stripHtml(get('description')),
      link: stripHtml(get('link')),
      pubDate: stripHtml(get('pubDate')),
    });
  }
  return items;
}

/**
 * Parse Robotaxi Tracker updates RSS for Texas DMV Tesla registration totals.
 * Example: "Registered Texas fleet moved from 2,446 to 2,862 vehicles."
 */
function parseTexasDmvHistory(rssXml) {
  const items = parseRssItems(rssXml);
  const points = [];
  for (const item of items) {
    if (!/tesla/i.test(item.title) || !/TxDMV/i.test(item.title)) continue;
    const m = item.description.match(
      /Registered Texas fleet moved from ([\d,]+) to ([\d,]+) vehicles/i
    );
    if (!m) continue;
    const from = Number(m[1].replace(/,/g, ''));
    const to = Number(m[2].replace(/,/g, ''));
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    const at = item.pubDate ? new Date(item.pubDate) : null;
    points.push({
      at: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null,
      from,
      to,
      delta: to - from,
      title: item.title,
      link: item.link || `${SOURCE_HOME}/updates`,
    });
  }
  // Newest first in RSS → sort ascending for charts
  points.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  // Deduplicate by `to` keeping last occurrence
  const byTo = new Map();
  for (const p of points) byTo.set(p.to, p);
  return Array.from(byTo.values()).sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

function parseMarketExpansions(rssXml) {
  const items = parseRssItems(rssXml);
  const out = [];
  for (const item of items) {
    // Require Tesla in the title so "Not Tesla" in a Waymo blurb does not match.
    if (!/\btesla\b/i.test(item.title)) continue;
    if (!/expand/i.test(item.title)) continue;
    const text = `${item.title} ${item.description}`;
    const sq = text.match(/([\d,]+(?:\.\d+)?)\s*square miles/i);
    const city =
      item.title.match(/Tesla expands?\s+([A-Za-z .]+?)(?:\s+Robotaxi|\s+by|\s+\+)/i) ||
      item.title.match(/Tesla expanded\s+([A-Za-z .]+?)(?:\s+\+|$)/i);
    out.push({
      at: item.pubDate ? new Date(item.pubDate).toISOString() : null,
      title: item.title,
      link: item.link,
      city: city ? city[1].trim() : null,
      squareMiles: sq ? Number(String(sq[1]).replace(/,/g, '')) : null,
    });
  }
  return out;
}

/**
 * Cash conversion at a fixed USD/mile rate.
 */
function computeCashMetrics({
  fleet,
  milesPerDay = DEFAULT_MILES_PER_DAY,
  usdPerMile = USD_PER_MILE,
  cumulativeMiles = null,
}) {
  const f = Math.max(0, Number(fleet) || 0);
  const mpd = Math.max(0, Number(milesPerDay) || 0);
  const rate = Number(usdPerMile);
  if (!Number.isFinite(rate) || rate < 0) {
    throw new Error('usdPerMile must be a non-negative number');
  }
  const dailyMiles = f * mpd;
  const dailyCash = dailyMiles * rate;
  const monthlyCash = dailyCash * 30;
  const annualCash = dailyCash * 365;
  const out = {
    usdPerMile: rate,
    milesPerDay: mpd,
    fleet: f,
    dailyMiles: roundMoney(dailyMiles),
    dailyCash: roundMoney(dailyCash),
    monthlyCash: roundMoney(monthlyCash),
    annualCash: roundMoney(annualCash),
  };
  if (cumulativeMiles != null && Number.isFinite(Number(cumulativeMiles))) {
    const cum = Math.max(0, Number(cumulativeMiles));
    out.cumulativeMiles = cum;
    out.cumulativeCash = roundMoney(cum * rate);
  }
  return out;
}

function roundMoney(n) {
  return Math.round(Number(n) * 100) / 100;
}

/**
 * Project fleet + cash for +6 / +12 / +18 months.
 * monthlyRate is a decimal (0.25 = +25% per month, compounded).
 */
function projectGrowth({
  fleet,
  months = [6, 12, 18],
  monthlyRate,
  milesPerDay = DEFAULT_MILES_PER_DAY,
  usdPerMile = USD_PER_MILE,
}) {
  const f0 = Math.max(0, Number(fleet) || 0);
  const r = Number(monthlyRate);
  if (!Number.isFinite(r) || r <= -1) {
    throw new Error('monthlyRate must be > -1');
  }
  return months.map((m) => {
    const fleetRounded = Math.round(f0 * Math.pow(1 + r, m));
    const cash = computeCashMetrics({
      fleet: fleetRounded,
      milesPerDay,
      usdPerMile,
    });
    return {
      months: m,
      fleet: fleetRounded,
      monthlyRate: r,
      dailyCash: cash.dailyCash,
      monthlyCash: cash.monthlyCash,
      annualCash: cash.annualCash,
    };
  });
}

function buildScenarioProjections(fleet, milesPerDay = DEFAULT_MILES_PER_DAY) {
  const scenarios = {};
  for (const [key, sc] of Object.entries(GROWTH_SCENARIOS)) {
    scenarios[key] = {
      ...sc,
      milestones: projectGrowth({
        fleet,
        monthlyRate: sc.monthlyRate,
        milesPerDay,
      }),
    };
  }
  return scenarios;
}

/**
 * Estimate observed monthly growth from a TxDMV history series.
 * Caps the result so extreme short windows don't explode projections.
 */
function estimateMonthlyGrowthFromHistory(history, { cap = 0.5 } = {}) {
  if (!Array.isArray(history) || history.length < 2) return null;
  const first = history[0];
  const last = history[history.length - 1];
  if (!first.at || !last.at || !first.from || !last.to) return null;
  const t0 = new Date(first.at).getTime();
  const t1 = new Date(last.at).getTime();
  if (!(t1 > t0) || first.from <= 0 || last.to <= 0) return null;
  const days = (t1 - t0) / 86400000;
  if (days < 1) return null;
  const factor = last.to / first.from;
  const daily = Math.pow(factor, 1 / days) - 1;
  const monthly = Math.pow(1 + daily, 30.44) - 1;
  if (!Number.isFinite(monthly)) return null;
  return Math.min(cap, Math.max(0, monthly));
}

function scaleMarkets(seedMarkets, scale) {
  return seedMarkets.map((m) => ({
    ...m,
    tracked: Math.max(0, Math.round(m.tracked * scale)),
  }));
}

function sumTracked(markets) {
  return markets.reduce((s, m) => s + (Number(m.tracked) || 0), 0);
}

/**
 * Advance the national tracked fleet from the calibrated baseline as TxDMV moves.
 * Additive keeps CA/AZ/etc. headroom stable: tracked - texasDmv = 589 at baseline.
 */
function trackedFleetFromTexasDmv(texasDmv) {
  const dmv = Number(texasDmv);
  if (!Number.isFinite(dmv) || dmv < 0) return BASELINE_TRACKED;
  return Math.max(0, Math.round(BASELINE_TRACKED + (dmv - BASELINE_TEXAS_DMV)));
}

/**
 * Distribute trackedFleet across known seed cities + an Other U.S. bucket so
 * totals are transparent and always sum to the national tracked figure.
 * Known cities scale to fill (trackedFleet - other), where other is the
 * non-Texas national residual (stable under the additive baseline).
 */
function allocateMarkets(trackedFleet, texasDmv, seedMarkets = SEED_MARKETS) {
  const target = Math.max(0, Math.round(Number(trackedFleet) || 0));
  const dmv = Number.isFinite(Number(texasDmv)) ? Math.max(0, Math.round(Number(texasDmv))) : 0;
  // Non-Texas residual: at baseline 3451 - 2862 = 589; stays flat under additive updates.
  const otherFleet = Math.max(0, target - dmv);
  const knownTarget = Math.max(0, target - otherFleet);
  const seedSum = sumTracked(seedMarkets) || 1;
  const scale = knownTarget / seedSum;
  const markets = scaleMarkets(seedMarkets, scale);
  // Absorb rounding drift into the largest known market so the table sums exactly.
  const drift = knownTarget - sumTracked(markets);
  if (drift !== 0 && markets.length) {
    let largest = 0;
    for (let i = 1; i < markets.length; i += 1) {
      if (markets[i].tracked > markets[largest].tracked) largest = i;
    }
    markets[largest] = {
      ...markets[largest],
      tracked: Math.max(0, markets[largest].tracked + drift),
    };
  }
  markets.push({
    ...OTHER_US_MARKET,
    tracked: otherFleet,
  });
  return markets;
}

/**
 * Build a full public snapshot from live RSS (+ optional API enrichment).
 */
function buildSnapshotFromLive({
  dmvHistory,
  expansions = [],
  fetchedAt = new Date().toISOString(),
  apiEnrichment = null,
}) {
  const history = Array.isArray(dmvHistory) ? dmvHistory : [];
  const latestDmv = history.length ? history[history.length - 1].to : BASELINE_TEXAS_DMV;

  // National tracked fleet: calibrated baseline (3,451 @ TxDMV 2,862), advanced
  // daily with RSS — not re-derived from the Dec 8 city seed (that path produced 2,117).
  let trackedFleet = trackedFleetFromTexasDmv(latestDmv);
  let markets = allocateMarkets(trackedFleet, latestDmv);
  let trackedSource = 'baseline_txdmv';

  if (apiEnrichment && Number.isFinite(apiEnrichment.trackedFleet) && apiEnrichment.trackedFleet > 0) {
    trackedFleet = apiEnrichment.trackedFleet;
    trackedSource = 'api';
    if (Array.isArray(apiEnrichment.markets) && apiEnrichment.markets.length) {
      markets = apiEnrichment.markets;
    } else {
      markets = allocateMarkets(trackedFleet, latestDmv);
    }
  }

  const fleetForCash = trackedFleet || latestDmv || 0;
  const cash = computeCashMetrics({
    fleet: fleetForCash,
    milesPerDay: DEFAULT_MILES_PER_DAY,
    usdPerMile: USD_PER_MILE,
    cumulativeMiles: SEED_MILES.estimatedCumulative,
  });

  const observedMonthly = estimateMonthlyGrowthFromHistory(history);
  const projections = buildScenarioProjections(fleetForCash, DEFAULT_MILES_PER_DAY);

  // Chart series: historical TxDMV + optional tracked marker
  const series = history.map((p) => ({
    at: p.at,
    texasDmv: p.to,
    delta: p.delta,
  }));

  return {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    updatedAt: fetchedAt,
    source: {
      name: 'Robotaxi Tracker',
      url: SOURCE_HOME,
      attribution: 'Data and fleet figures from Robotaxi Tracker (https://robotaxitracker.com).',
      feeds: [UPDATES_RSS, NEWS_RSS, LLMS_TXT],
      notes:
        'National tracked fleet baseline (3,451) is calibrated to Robotaxi Tracker’s U.S. fleet count ' +
        'at Texas DMV 2,862 and advances daily with Robotaxi Tracker’s Texas DMV RSS feed because the ' +
        'JSON API (/v1/api/*, /data/*.json, /vehicles) is behind Cloudflare from hosting IPs. ' +
        'Known city counts scale to the Texas DMV total; the remainder is listed as Other U.S. markets (CA/AZ/etc.). ' +
        'Cash uses $2 USD per mile with an adjustable miles-per-robotaxi-per-day assumption.',
    },
    rates: {
      usdPerMile: USD_PER_MILE,
      defaultMilesPerDay: DEFAULT_MILES_PER_DAY,
    },
    fleet: {
      tracked: trackedFleet,
      trackedSource,
      texasDmv: latestDmv,
      baselineTracked: BASELINE_TRACKED,
      baselineTexasDmv: BASELINE_TEXAS_DMV,
      activeMarkets: markets.length,
      markets,
    },
    miles: {
      ...SEED_MILES,
      note:
        'Cumulative miles from Tesla Robotaxi Safety Report (via Robotaxi Tracker). ' +
        'Estimated cumulative (~7M by Nov 17, 2026) is Robotaxi Tracker’s published estimate; not refreshed live.',
    },
    cash,
    history: {
      texasDmv: series,
      expansions,
      observedMonthlyGrowth: observedMonthly,
    },
    projections: {
      defaultScenario: 'base',
      scenarios: projections,
      explanation:
        'Projections compound monthly from the current tracked fleet. ' +
        'Conservative +15%/mo, Base +25%/mo, Aggressive +40%/mo — early-stage rollout rates grounded in recent TxDMV growth, dampened from peak short-window CAGs.',
    },
  };
}

async function fetchText(url, { timeoutMs = 20000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        Accept: 'application/rss+xml, application/xml, text/xml, text/plain, */*',
        'User-Agent': 'SilentWanderersBot/1.0 (+https://silentwanderers.com; daily robotaxi cash sync; attribution to robotaxitracker.com)',
      },
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Try app JSON endpoints. Expected to fail from hosting networks; safe no-op.
 */
async function tryApiEnrichment() {
  const urls = [
    `${SOURCE_HOME}/v1/api/texas-dmv`,
    `${SOURCE_HOME}/v1/api/compat/vehicles?limit=5000&view=list`,
  ];
  for (const url of urls) {
    try {
      const { ok, status, text } = await fetchText(url, { timeoutMs: 12000 });
      if (!ok) continue;
      const data = JSON.parse(text);
      const enriched = normalizeApiPayload(data);
      if (enriched) return { ...enriched, apiUrl: url, apiStatus: status };
    } catch (_) {
      /* try next */
    }
  }
  return null;
}

function normalizeApiPayload(data) {
  if (!data || typeof data !== 'object') return null;
  // Best-effort shapes — keep flexible as the app evolves.
  if (Array.isArray(data.vehicles)) {
    const tesla = data.vehicles.filter(
      (v) => v && String(v.provider || v.operator || '').toLowerCase() === 'tesla'
    );
    if (!tesla.length) return null;
    const byCity = new Map();
    for (const v of tesla) {
      const city = v.city || v.serviceArea || v.market || 'Unknown';
      byCity.set(city, (byCity.get(city) || 0) + 1);
    }
    const markets = Array.from(byCity.entries()).map(([name, tracked]) => ({
      name,
      slug: String(name).toLowerCase().replace(/\s+/g, '-'),
      tracked,
    }));
    return { trackedFleet: tesla.length, markets };
  }
  if (typeof data.tesla === 'number') {
    return { trackedFleet: data.tesla, markets: null };
  }
  if (data.providers && typeof data.providers.tesla === 'number') {
    return { trackedFleet: data.providers.tesla, markets: null };
  }
  return null;
}

/**
 * Fetch live Robotaxi Tracker public data and build a snapshot.
 */
async function fetchLiveSnapshot() {
  const updates = await fetchText(UPDATES_RSS);
  if (!updates.ok) {
    const err = new Error(`Updates RSS fetch failed (${updates.status})`);
    err.code = 'RSS_FETCH';
    err.status = updates.status;
    throw err;
  }
  const dmvHistory = parseTexasDmvHistory(updates.text);
  if (!dmvHistory.length) {
    const err = new Error('No Tesla TxDMV history found in updates RSS');
    err.code = 'RSS_PARSE';
    throw err;
  }

  let expansions = [];
  try {
    const news = await fetchText(NEWS_RSS);
    if (news.ok) expansions = parseMarketExpansions(news.text);
    // Also pick expansions from updates feed
    expansions = expansions.concat(parseMarketExpansions(updates.text));
  } catch (_) {
    expansions = parseMarketExpansions(updates.text);
  }

  let apiEnrichment = null;
  try {
    apiEnrichment = await tryApiEnrichment();
  } catch (_) {
    apiEnrichment = null;
  }

  const snapshot = buildSnapshotFromLive({
    dmvHistory,
    expansions,
    apiEnrichment,
  });
  snapshot.fetch = {
    updatesRssStatus: updates.status,
    apiEnrichment: Boolean(apiEnrichment),
    historyPoints: dmvHistory.length,
  };
  return snapshot;
}

module.exports = {
  SOURCE_HOME,
  UPDATES_RSS,
  NEWS_RSS,
  USD_PER_MILE,
  DEFAULT_MILES_PER_DAY,
  KEY_SNAPSHOT,
  SCHEMA_VERSION,
  BASELINE_TEXAS_DMV,
  BASELINE_TRACKED,
  GROWTH_SCENARIOS,
  SEED_MARKETS,
  SEED_MILES,
  jsonResponse,
  getSnapshot,
  setSnapshot,
  isCurrentSchema,
  loadStaticFallback,
  parseRssItems,
  parseTexasDmvHistory,
  parseMarketExpansions,
  computeCashMetrics,
  projectGrowth,
  buildScenarioProjections,
  estimateMonthlyGrowthFromHistory,
  trackedFleetFromTexasDmv,
  allocateMarkets,
  buildSnapshotFromLive,
  fetchLiveSnapshot,
  stripHtml,
};
