/**
 * Tesla Robotaxi cash helpers.
 * Sources:
 *   - Robotaxi Tracker (https://robotaxitracker.com) — fleet / TxDMV (attribution required)
 *   - Tesla official (https://www.tesla.com/robotaxi) — cumulative autonomous miles
 *
 * Live sync prefers documented public feeds that work from hosting networks
 * (updates RSS for Texas DMV Tesla registrations). App-only /v1/api JSON is
 * attempted when available but often blocked from datacenter IPs. Tesla's
 * official miles counter API is preferred when reachable; HTML parse + static
 * seed cover Akamai blocks from serverless IPs.
 */

const { connectLambda, getStore } = require('@netlify/blobs');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const SOURCE_HOME = 'https://robotaxitracker.com';
const UPDATES_RSS = `${SOURCE_HOME}/updates/rss.xml`;
const NEWS_RSS = `${SOURCE_HOME}/news/rss.xml`;
const LLMS_TXT = `${SOURCE_HOME}/llms.txt`;

const TESLA_ROBOTAXI_URL = 'https://www.tesla.com/robotaxi';
const TESLA_COUNTER_API = 'https://www.tesla.com/cuaverse/api/fsd/robotaxi-counter-params';

/** Headline revenue rate the page is built around. */
const USD_PER_MILE = 2;

/**
 * Fallback utilization when Tesla official miles are unavailable.
 * Prefer the cross-checked implied miles/robotaxi/day once Tesla data is present.
 */
const DEFAULT_MILES_PER_DAY = 100;

const BLOB_STORE = 'tesla';
/** Bumped key so production immediately serves Tesla-cross-checked numbers. */
const KEY_SNAPSHOT = 'robotaxi-cash-v3';
/** Rolling official miles readings (timestamp, cumulativeMiles). */
const KEY_TESLA_MILES_HISTORY = 'robotaxi-tesla-miles-history-v3';
/**
 * Browser-verified national fleet baseline override.
 * When present, daily sync advances from this baseline instead of the hardcoded
 * BASELINE_TRACKED / BASELINE_TEXAS_DMV pair (so cron never reverts a live push).
 */
const KEY_FLEET_BASELINE_OVERRIDE = 'robotaxi-fleet-baseline-override-v3';
/** Snapshots below this version are treated as missing (forces rebuild). */
const SCHEMA_VERSION = 5;

/**
 * National tracked-fleet baseline calibrated to Robotaxi Tracker's U.S. count
 * when Texas DMV Tesla registrations were 2,862. Live JSON APIs are behind
 * Cloudflare from hosting IPs, so daily sync advances this baseline with the
 * public TxDMV RSS feed instead of re-deriving from the old city seed.
 */
const BASELINE_TEXAS_DMV = 2862;
const BASELINE_TRACKED = 3451;

/**
 * Seeded Tesla.com official cumulative autonomous miles (Dec 24, 2026).
 * Used when live fetch is blocked and as the Day-1 history anchor.
 */
const TESLA_OFFICIAL_SEED = {
  cumulativeMiles: 18022972,
  at: '2026-12-24T00:00:00.000Z',
  source: 'seed',
  sourceUrl: TESLA_ROBOTAXI_URL,
};

/** Historical milestones for Day-1 pace until consecutive Tesla snapshots exist. */
const TESLA_MILES_MILESTONES = [
  {
    at: '2026-11-17T00:00:00.000Z',
    cumulativeMiles: 7000000,
    label: 'Robotaxi Tracker estimate (~7M by Nov 17, 2026)',
  },
  {
    at: '2026-10-18T00:00:00.000Z',
    cumulativeMiles: 3112541,
    label: 'Tesla Robotaxi Safety Report (via Robotaxi Tracker, through Oct 18, 2026)',
  },
];

/**
 * Scenario weekly growth rates for 6 / 12 / 18 / 24 month projections.
 * Chosen as weekly compounds roughly equivalent to the prior +15% / +25% / +40% per month:
 *   (1 + weekly)^(52/12) ≈ (1 + monthly).
 */
const GROWTH_SCENARIOS = {
  conservative: { id: 'conservative', label: 'Conservative', weeklyRate: 0.032 },
  base: { id: 'base', label: 'Base', weeklyRate: 0.052 },
  aggressive: { id: 'aggressive', label: 'Aggressive', weeklyRate: 0.079 },
};

/** Projection horizons: months → compounding weeks. */
const PROJECTION_MONTHS = [6, 12, 18, 24];
const PROJECTION_WEEKS_BY_MONTH = { 6: 26, 12: 52, 18: 78, 24: 104 };

/**
 * Tapered WoW model: excess growth above a mature floor halves every 6 months.
 * g(w) = gFloor + (g0 - gFloor) * 0.5^(w / H), then fleet(w) = fleet(w-1) * (1 + g(w)).
 */
const TAPER_HALF_LIFE_WEEKS = 26;
/** Mature floor: 1.5%/wk. Never raised above g0 (if g0 is already below 1.5%, floor = g0). */
const TAPER_GROWTH_FLOOR = 0.015;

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

/** In-memory Blobs stand-in for unit tests (see setTestStore). */
let testStore = null;

function setTestStore(store) {
  testStore = store || null;
}

function createMemoryStore(initial = {}) {
  const data = new Map(
    Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])
  );
  return {
    async get(key, _opts) {
      return data.has(key) ? data.get(key) : null;
    },
    async set(key, value) {
      data.set(key, String(value));
    },
    async delete(key) {
      data.delete(key);
    },
    _data: data,
  };
}

function robotaxiStore(event) {
  if (testStore) return testStore;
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

async function getTeslaMilesHistory(event) {
  try {
    const store = robotaxiStore(event);
    const raw = await store.get(KEY_TESLA_MILES_HISTORY, { type: 'text' });
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : Array.isArray(parsed.readings) ? parsed.readings : [];
  } catch (_) {
    return [];
  }
}

async function setTeslaMilesHistory(event, readings) {
  const store = robotaxiStore(event);
  const cleaned = normalizeTeslaMilesHistory(readings);
  await store.set(
    KEY_TESLA_MILES_HISTORY,
    JSON.stringify({ schemaVersion: SCHEMA_VERSION, readings: cleaned })
  );
  return cleaned;
}

function normalizeFleetBaselineOverride(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const baselineTracked = Number(raw.baselineTracked);
  const baselineTexasDmv = Number(raw.baselineTexasDmv);
  if (
    !Number.isFinite(baselineTracked) ||
    baselineTracked <= 0 ||
    Math.round(baselineTracked) !== baselineTracked
  ) {
    return null;
  }
  if (
    !Number.isFinite(baselineTexasDmv) ||
    baselineTexasDmv <= 0 ||
    Math.round(baselineTexasDmv) !== baselineTexasDmv
  ) {
    return null;
  }
  const observedAt = raw.observedAt ? new Date(raw.observedAt) : null;
  return {
    baselineTracked: Math.round(baselineTracked),
    baselineTexasDmv: Math.round(baselineTexasDmv),
    observedAt:
      observedAt && !Number.isNaN(observedAt.getTime())
        ? observedAt.toISOString()
        : new Date().toISOString(),
  };
}

async function getFleetBaselineOverride(event) {
  try {
    const store = robotaxiStore(event);
    const raw = await store.get(KEY_FLEET_BASELINE_OVERRIDE, { type: 'text' });
    if (!raw) return null;
    return normalizeFleetBaselineOverride(JSON.parse(raw));
  } catch (_) {
    return null;
  }
}

async function setFleetBaselineOverride(event, override) {
  const cleaned = normalizeFleetBaselineOverride(override);
  if (!cleaned) {
    throw new Error('Invalid fleet baseline override');
  }
  const store = robotaxiStore(event);
  await store.set(KEY_FLEET_BASELINE_OVERRIDE, JSON.stringify(cleaned));
  return cleaned;
}

/**
 * Compare strings with crypto.timingSafeEqual (length-mismatch safe).
 */
function timingSafeEqualString(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length) {
    // Still touch timingSafeEqual so length misses aren't trivially faster.
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Authorize POST pushes via Authorization: Bearer <ROBOTAXI_SYNC_TOKEN>.
 * Returns { ok: true } or { ok: false, status, error }.
 */
function authorizeSyncToken(event) {
  const expected = process.env.ROBOTAXI_SYNC_TOKEN;
  if (!expected) {
    return { ok: false, status: 503, error: 'ROBOTAXI_SYNC_TOKEN is not configured' };
  }
  const headers = (event && event.headers) || {};
  const header =
    headers.authorization ||
    headers.Authorization ||
    headers['Authorization'] ||
    '';
  const match = String(header).match(/^Bearer\s+(\S+)\s*$/i);
  if (!match) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  if (!timingSafeEqualString(match[1], expected)) {
    return { ok: false, status: 401, error: 'Unauthorized' };
  }
  return { ok: true };
}

function isPositiveInteger(n) {
  return Number.isFinite(n) && n > 0 && Math.round(n) === n;
}

/**
 * Validate JSON body for POST /api/robotaxi-cash fleet pushes.
 * Returns { ok: true, ...fields } or { ok: false, error }.
 */
function parseFleetPushPayload(rawBody) {
  let data;
  try {
    if (rawBody == null || rawBody === '') {
      return { ok: false, error: 'Request body is required' };
    }
    data = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
  } catch (_) {
    return { ok: false, error: 'Invalid JSON body' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'Payload must be a JSON object' };
  }

  const fleetTracked = Number(data.fleetTracked);
  if (!isPositiveInteger(fleetTracked)) {
    return { ok: false, error: 'fleetTracked must be a positive integer' };
  }

  let texasDmv;
  if (data.texasDmv !== undefined && data.texasDmv !== null && data.texasDmv !== '') {
    texasDmv = Number(data.texasDmv);
    if (!isPositiveInteger(texasDmv)) {
      return { ok: false, error: 'texasDmv must be a positive integer' };
    }
  }

  let teslaOfficialCumulative;
  if (
    data.teslaOfficialCumulative !== undefined &&
    data.teslaOfficialCumulative !== null &&
    data.teslaOfficialCumulative !== ''
  ) {
    teslaOfficialCumulative = Number(data.teslaOfficialCumulative);
    if (!isPositiveInteger(teslaOfficialCumulative)) {
      return {
        ok: false,
        error: 'teslaOfficialCumulative must be a positive integer',
      };
    }
  }

  let observedAt;
  if (data.observedAt !== undefined && data.observedAt !== null && data.observedAt !== '') {
    const t = Date.parse(data.observedAt);
    if (Number.isNaN(t)) {
      return { ok: false, error: 'observedAt must be an ISO timestamp' };
    }
    observedAt = new Date(t).toISOString();
  }

  return {
    ok: true,
    fleetTracked: Math.round(fleetTracked),
    texasDmv: texasDmv !== undefined ? Math.round(texasDmv) : undefined,
    teslaOfficialCumulative:
      teslaOfficialCumulative !== undefined
        ? Math.round(teslaOfficialCumulative)
        : undefined,
    observedAt,
  };
}

function normalizeTeslaMilesHistory(readings) {
  if (!Array.isArray(readings)) return [];
  const byDay = new Map();
  for (const r of readings) {
    const miles = Number(r && r.cumulativeMiles);
    const at = r && r.at ? new Date(r.at) : null;
    if (!Number.isFinite(miles) || miles <= 0 || !at || Number.isNaN(at.getTime())) continue;
    const day = at.toISOString().slice(0, 10);
    const prev = byDay.get(day);
    if (!prev || Date.parse(r.at) >= Date.parse(prev.at)) {
      byDay.set(day, {
        at: at.toISOString(),
        cumulativeMiles: Math.round(miles),
        source: r.source || null,
      });
    }
  }
  return Array.from(byDay.values())
    .sort((a, b) => String(a.at).localeCompare(String(b.at)))
    .slice(-400);
}

function mergeTeslaMilesReading(history, reading) {
  return normalizeTeslaMilesHistory([...(Array.isArray(history) ? history : []), reading]);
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

function monthsToWeeks(months) {
  const m = Number(months);
  if (PROJECTION_WEEKS_BY_MONTH[m] != null) return PROJECTION_WEEKS_BY_MONTH[m];
  if (!Number.isFinite(m) || m < 0) return 0;
  return Math.round(m * (52 / 12));
}

function roundRate(n, digits = 6) {
  const f = Math.pow(10, digits);
  return Math.round(Number(n) * f) / f;
}

/** Convert weekly compound rate → equivalent monthly compound rate. */
function weeklyToMonthlyEquivalent(weeklyRate) {
  const r = Number(weeklyRate);
  if (!Number.isFinite(r) || r <= -1) return null;
  return roundRate(Math.pow(1 + r, 52 / 12) - 1);
}

/** Convert weekly compound rate → annualized compound rate. */
function weeklyToAnnualized(weeklyRate) {
  const r = Number(weeklyRate);
  if (!Number.isFinite(r) || r <= -1) return null;
  return roundRate(Math.pow(1 + r, 52) - 1);
}

/**
 * Mature growth floor for the tapered model: min(1.5%/wk, g0).
 * Never inflates growth when observed g0 is already below 1.5%/wk.
 */
function growthFloor(g0) {
  const g = Number(g0);
  if (!Number.isFinite(g) || g < 0) return 0;
  return Math.min(TAPER_GROWTH_FLOOR, g);
}

/**
 * Week-w tapered WoW rate.
 * g(w) = gFloor + (g0 - gFloor) * 0.5^(w / 26)
 * For w = 0 (now), returns g0 (no step applied yet).
 */
function taperedWeeklyRate(g0, week, { halfLife = TAPER_HALF_LIFE_WEEKS } = {}) {
  const g = Number(g0);
  if (!Number.isFinite(g) || g <= -1) {
    throw new Error('g0 must be > -1');
  }
  const w = Number(week);
  if (!Number.isFinite(w) || w < 0) {
    throw new Error('week must be a non-negative number');
  }
  if (w === 0) return roundRate(g);
  const floor = growthFloor(g);
  const H = Number(halfLife) > 0 ? Number(halfLife) : TAPER_HALF_LIFE_WEEKS;
  return roundRate(floor + (g - floor) * Math.pow(0.5, w / H));
}

/**
 * Build week-by-week tapered fleet + cash series for weeks 0..weeksInclusive.
 * Compounds with the tapered rate at each step w = 1..N:
 *   fleet(w) = fleet(w-1) * (1 + g(w))
 */
function buildTaperedSeries({
  fleet,
  g0,
  weeks = 104,
  milesPerDay = DEFAULT_MILES_PER_DAY,
  usdPerMile = USD_PER_MILE,
  halfLife = TAPER_HALF_LIFE_WEEKS,
} = {}) {
  const f0 = Math.max(0, Number(fleet) || 0);
  const gStart = Number(g0);
  if (!Number.isFinite(gStart) || gStart <= -1) {
    throw new Error('g0 must be > -1');
  }
  const n = Math.max(0, Math.round(Number(weeks) || 0));
  const floor = growthFloor(gStart);
  const H = Number(halfLife) > 0 ? Number(halfLife) : TAPER_HALF_LIFE_WEEKS;
  const out = [];
  let f = f0;
  for (let w = 0; w <= n; w += 1) {
    if (w > 0) {
      const g = floor + (gStart - floor) * Math.pow(0.5, w / H);
      f *= 1 + g;
    }
    const fleetRounded = Math.round(f);
    const cash = computeCashMetrics({
      fleet: fleetRounded,
      milesPerDay,
      usdPerMile,
    });
    const rateAtWeek = w === 0 ? gStart : floor + (gStart - floor) * Math.pow(0.5, w / H);
    out.push({
      week: w,
      fleet: fleetRounded,
      fleetExact: f,
      weeklyRate: roundRate(rateAtWeek),
      dailyCash: cash.dailyCash,
      monthlyCash: cash.monthlyCash,
      annualCash: cash.annualCash,
    });
  }
  return out;
}

/**
 * Project fleet + cash for +6 / +12 / +18 / +24 months with tapered WoW growth.
 * g0 is the observed (or scenario) starting weekly rate; it decays toward gFloor
 * with a 26-week (6-month) half-life on the excess above the floor.
 *
 * Accepts `weeklyRate` / `g0` (preferred) or legacy `monthlyRate` (converted).
 */
function projectGrowth({
  fleet,
  months = PROJECTION_MONTHS,
  weeklyRate,
  g0,
  monthlyRate,
  milesPerDay = DEFAULT_MILES_PER_DAY,
  usdPerMile = USD_PER_MILE,
  halfLife = TAPER_HALF_LIFE_WEEKS,
}) {
  let r = Number(g0 != null ? g0 : weeklyRate);
  if (!Number.isFinite(r) && Number.isFinite(Number(monthlyRate))) {
    // Legacy: convert monthly compound → equivalent weekly compound.
    r = Math.pow(1 + Number(monthlyRate), 12 / 52) - 1;
  }
  if (!Number.isFinite(r) || r <= -1) {
    throw new Error('weeklyRate must be > -1');
  }
  const floor = growthFloor(r);
  const maxWeeks = Math.max(...months.map((m) => monthsToWeeks(m)), 0);
  const series = buildTaperedSeries({
    fleet,
    g0: r,
    weeks: maxWeeks,
    milesPerDay,
    usdPerMile,
    halfLife,
  });
  return months.map((m) => {
    const weeks = monthsToWeeks(m);
    const point = series[weeks] || series[series.length - 1];
    const rateAtMilestone = point.weeklyRate;
    return {
      months: m,
      weeks,
      fleet: point.fleet,
      // Tapered WoW % at this milestone (not the constant starting g0).
      weeklyRate: rateAtMilestone,
      g0: roundRate(r),
      gFloor: roundRate(floor),
      halfLifeWeeks: halfLife,
      monthlyRateEquivalent: weeklyToMonthlyEquivalent(rateAtMilestone),
      annualizedRate: weeklyToAnnualized(rateAtMilestone),
      // Keep monthlyRate alias for older UI/clients (equivalent of the tapered rate).
      monthlyRate: weeklyToMonthlyEquivalent(rateAtMilestone),
      dailyCash: point.dailyCash,
      monthlyCash: point.monthlyCash,
      annualCash: point.annualCash,
    };
  });
}

function buildScenarioProjections(fleet, milesPerDay = DEFAULT_MILES_PER_DAY) {
  const scenarios = {};
  for (const [key, sc] of Object.entries(GROWTH_SCENARIOS)) {
    const weeklyRate = sc.weeklyRate;
    scenarios[key] = {
      ...sc,
      weeklyRate,
      g0: weeklyRate,
      gFloor: growthFloor(weeklyRate),
      halfLifeWeeks: TAPER_HALF_LIFE_WEEKS,
      monthlyRateEquivalent: weeklyToMonthlyEquivalent(weeklyRate),
      annualizedRate: weeklyToAnnualized(weeklyRate),
      // Alias so older clients reading monthlyRate still get a sensible equivalent.
      monthlyRate: weeklyToMonthlyEquivalent(weeklyRate),
      milestones: projectGrowth({
        fleet,
        weeklyRate,
        milesPerDay,
      }),
    };
  }
  return scenarios;
}

function buildObservedProjection(fleet, observedWeekly, milesPerDay = DEFAULT_MILES_PER_DAY) {
  if (observedWeekly == null || !Number.isFinite(Number(observedWeekly))) return null;
  const g0 = Number(observedWeekly);
  return {
    id: 'observed',
    label: 'Actual WoW (tapered)',
    weeklyRate: g0,
    g0: roundRate(g0),
    gFloor: roundRate(growthFloor(g0)),
    halfLifeWeeks: TAPER_HALF_LIFE_WEEKS,
    monthlyRateEquivalent: weeklyToMonthlyEquivalent(g0),
    annualizedRate: weeklyToAnnualized(g0),
    monthlyRate: weeklyToMonthlyEquivalent(g0),
    milestones: projectGrowth({
      fleet,
      g0,
      milesPerDay,
    }),
  };
}

/** ISO week key (YYYY-Www) from an ISO timestamp — groups same-calendar-week readings. */
function isoWeekKey(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  // ISO week date: Thursday of the week determines the year/week number.
  const day = d.getUTCDay() || 7;
  const thursday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + (4 - day)));
  const yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((thursday - yearStart) / 86400000) + 1) / 7);
  return `${thursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/**
 * Normalize TxDMV history rows into `{ at, value }` points.
 * Accepts raw RSS parse rows (`from`/`to`) or chart series (`texasDmv`).
 */
function historyValuePoints(history) {
  if (!Array.isArray(history)) return [];
  const points = [];
  for (const p of history) {
    if (!p || !p.at) continue;
    const value =
      p.to != null
        ? Number(p.to)
        : p.texasDmv != null
          ? Number(p.texasDmv)
          : p.value != null
            ? Number(p.value)
            : NaN;
    if (!Number.isFinite(value) || value <= 0) continue;
    points.push({ at: p.at, value });
  }
  return points.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());
}

/**
 * Collapse history to one reading per ISO week (last observation wins).
 * Filters out same-day RSS batch spam so WoW reflects real week changes.
 */
function weeklyFleetSamples(history) {
  const points = historyValuePoints(history);
  const byWeek = new Map();
  for (const p of points) {
    const key = isoWeekKey(p.at);
    if (!key) continue;
    byWeek.set(key, p);
  }
  return [...byWeek.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, p]) => p);
}

/**
 * Estimate observed week-over-week growth from actual TxDMV / fleet history.
 *
 * Prefer the geometric mean of consecutive ISO-week samples (true WoW from
 * source numbers). Fall back to first→last weekly CAGR when fewer than 3
 * weekly samples exist. Soft-caps only pathological outliers (data errors).
 */
function estimateWeeklyGrowthFromHistory(history, { cap = 0.5 } = {}) {
  const weeks = weeklyFleetSamples(history);
  if (weeks.length >= 3) {
    let logSum = 0;
    let n = 0;
    for (let i = 1; i < weeks.length; i += 1) {
      const prev = weeks[i - 1].value;
      const next = weeks[i].value;
      if (!(prev > 0) || !(next > 0)) continue;
      logSum += Math.log(next / prev);
      n += 1;
    }
    if (n > 0) {
      const weekly = Math.exp(logSum / n) - 1;
      if (!Number.isFinite(weekly)) return null;
      return Math.min(cap, Math.max(0, roundRate(weekly)));
    }
  }

  if (weeks.length >= 2) {
    const first = weeks[0];
    const last = weeks[weeks.length - 1];
    const t0 = new Date(first.at).getTime();
    const t1 = new Date(last.at).getTime();
    if (!(t1 > t0) || first.value <= 0 || last.value <= 0) return null;
    const days = (t1 - t0) / 86400000;
    if (days < 1) return null;
    const weekly = Math.pow(last.value / first.value, 7 / days) - 1;
    if (!Number.isFinite(weekly)) return null;
    return Math.min(cap, Math.max(0, roundRate(weekly)));
  }

  // Legacy raw from/to rows (no texasDmv / fewer weekly buckets).
  if (!Array.isArray(history) || history.length < 2) return null;
  const first = history[0];
  const last = history[history.length - 1];
  if (!first || !last || !first.at || !last.at) return null;
  const from = Number(first.from != null ? first.from : first.texasDmv);
  const to = Number(last.to != null ? last.to : last.texasDmv);
  const t0 = new Date(first.at).getTime();
  const t1 = new Date(last.at).getTime();
  if (!(t1 > t0) || !(from > 0) || !(to > 0)) return null;
  const days = (t1 - t0) / 86400000;
  if (days < 1) return null;
  const weekly = Math.pow(to / from, 7 / days) - 1;
  if (!Number.isFinite(weekly)) return null;
  return Math.min(cap, Math.max(0, roundRate(weekly)));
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
 * Additive keeps CA/AZ/etc. headroom stable: tracked - texasDmv = 589 at hardcoded baseline.
 * Pass `baseline` (from Blobs override) to advance from a browser-verified push instead.
 */
function trackedFleetFromTexasDmv(texasDmv, baseline = null) {
  const baseTracked =
    baseline && isPositiveInteger(Number(baseline.baselineTracked))
      ? Math.round(Number(baseline.baselineTracked))
      : BASELINE_TRACKED;
  const baseDmv =
    baseline && isPositiveInteger(Number(baseline.baselineTexasDmv))
      ? Math.round(Number(baseline.baselineTexasDmv))
      : BASELINE_TEXAS_DMV;
  const dmv = Number(texasDmv);
  if (!Number.isFinite(dmv) || dmv < 0) return baseTracked;
  return Math.max(0, Math.round(baseTracked + (dmv - baseDmv)));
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
 * Extrapolate Tesla's live counter from counter-params JSON.
 * Displayed miles ≈ totalMiles + milesPerMs * (now - lastMileageHourUtc).
 */
function extrapolateTeslaCounter(data, at = new Date()) {
  const total = Number(data && data.totalMiles);
  if (!Number.isFinite(total) || total <= 0) return null;
  const rate = Number(data.milesPerMs);
  const last = data.lastMileageHourUtc ? Date.parse(data.lastMileageHourUtc) : NaN;
  if (!Number.isFinite(rate) || !Number.isFinite(last)) return Math.round(total);
  const ms = Math.max(0, at.getTime() - last);
  return Math.round(total + rate * ms);
}

function parseTeslaCounterApiPayload(payload, at = new Date()) {
  let data = payload;
  if (typeof payload === 'string') {
    try {
      data = JSON.parse(payload);
    } catch (_) {
      return null;
    }
  }
  if (!data || typeof data !== 'object') return null;
  const body = data.data && typeof data.data === 'object' ? data.data : data;
  const cumulativeMiles = extrapolateTeslaCounter(body, at);
  if (cumulativeMiles == null) return null;
  return {
    cumulativeMiles,
    at: at.toISOString(),
    totalMiles: Number(body.totalMiles),
    milesPerMs: Number(body.milesPerMs),
    lastMileageHourUtc: body.lastMileageHourUtc || null,
    source: 'api',
    sourceUrl: TESLA_COUNTER_API,
  };
}

/**
 * Parse "Miles Driven Autonomously" from tesla.com/robotaxi HTML.
 */
function parseTeslaRobotaxiMilesHtml(html) {
  if (!html) return null;
  const text = stripHtml(html);
  const m =
    text.match(/([\d,]{7,})\s*Miles Driven Autonomously/i) ||
    html.match(/([\d,]{7,})(?:\s*<[^>]+>\s*)*Miles Driven Autonomously/i);
  if (!m) return null;
  const n = Number(String(m[1]).replace(/,/g, ''));
  return Number.isFinite(n) && n > 1000000 ? Math.round(n) : null;
}

/**
 * Derive actual daily autonomous miles + implied miles/robotaxi/day.
 * Prefers consecutive Tesla history readings; falls back to the newest
 * historical milestone older than the current reading (Day-1 path).
 */
function computeTeslaMilesPace({
  history = [],
  current,
  fleet,
  milestones = TESLA_MILES_MILESTONES,
  minSpanDays = 0.5,
} = {}) {
  if (!current || !Number.isFinite(Number(current.cumulativeMiles))) return null;
  const currentMiles = Math.round(Number(current.cumulativeMiles));
  const currentAt = current.at ? new Date(current.at) : new Date();
  if (Number.isNaN(currentAt.getTime())) return null;

  const readings = normalizeTeslaMilesHistory([
    ...(Array.isArray(history) ? history : []),
    { at: currentAt.toISOString(), cumulativeMiles: currentMiles, source: current.source },
  ]);

  let prior = null;
  let method = null;
  let label = null;

  // Prefer previous live Tesla reading at least minSpanDays earlier.
  for (let i = readings.length - 2; i >= 0; i -= 1) {
    const cand = readings[i];
    const t0 = Date.parse(cand.at);
    const days = (currentAt.getTime() - t0) / 86400000;
    if (days >= minSpanDays && cand.cumulativeMiles < currentMiles) {
      prior = cand;
      method = 'tesla_daily_delta';
      label = 'Consecutive Tesla.com official miles readings';
      break;
    }
  }

  // Day-1: most recent milestone older than current.
  if (!prior) {
    const sorted = [...milestones].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    for (const m of sorted) {
      const t0 = Date.parse(m.at);
      if (!(t0 < currentAt.getTime())) continue;
      if (!(Number(m.cumulativeMiles) < currentMiles)) continue;
      prior = {
        at: new Date(t0).toISOString(),
        cumulativeMiles: Math.round(Number(m.cumulativeMiles)),
      };
      method = 'milestone_delta';
      label = m.label || 'Historical miles milestone';
      break;
    }
  }

  if (!prior) return null;

  const days = (currentAt.getTime() - Date.parse(prior.at)) / 86400000;
  if (!(days > 0)) return null;
  const deltaMiles = currentMiles - prior.cumulativeMiles;
  if (!(deltaMiles > 0)) return null;

  const actualDailyMiles = deltaMiles / days;
  const fleetN = Math.max(0, Number(fleet) || 0);
  const impliedMilesPerRobotaxiDay =
    fleetN > 0 ? actualDailyMiles / fleetN : null;

  return {
    method,
    label,
    fromAt: prior.at,
    fromMiles: prior.cumulativeMiles,
    toAt: currentAt.toISOString(),
    toMiles: currentMiles,
    deltaMiles: Math.round(deltaMiles),
    spanDays: Math.round(days * 1000) / 1000,
    actualDailyMiles: roundMoney(actualDailyMiles),
    impliedMilesPerRobotaxiDay:
      impliedMilesPerRobotaxiDay == null
        ? null
        : Math.round(impliedMilesPerRobotaxiDay * 10) / 10,
  };
}

/**
 * Build a full public snapshot from live RSS (+ optional API enrichment + Tesla miles).
 * `fleetBaselineOverride` (from Blobs) replaces the hardcoded 3,451 / 2,862 anchors.
 */
function buildSnapshotFromLive({
  dmvHistory,
  expansions = [],
  fetchedAt = new Date().toISOString(),
  apiEnrichment = null,
  teslaOfficial = null,
  teslaMilesHistory = [],
  fleetBaselineOverride = null,
}) {
  const history = Array.isArray(dmvHistory) ? dmvHistory : [];
  const override = normalizeFleetBaselineOverride(fleetBaselineOverride);
  const baseTracked = override ? override.baselineTracked : BASELINE_TRACKED;
  const baseDmv = override ? override.baselineTexasDmv : BASELINE_TEXAS_DMV;
  const latestDmv = history.length ? history[history.length - 1].to : baseDmv;

  // National tracked fleet: calibrated baseline (hardcoded or Blobs override),
  // advanced daily with RSS — not re-derived from the Dec 8 city seed.
  let trackedFleet = trackedFleetFromTexasDmv(latestDmv, override);
  let markets = allocateMarkets(trackedFleet, latestDmv);
  let trackedSource = override ? 'baseline_override' : 'baseline_txdmv';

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

  const official =
    teslaOfficial && Number.isFinite(Number(teslaOfficial.cumulativeMiles))
      ? {
          cumulativeMiles: Math.round(Number(teslaOfficial.cumulativeMiles)),
          at: teslaOfficial.at || fetchedAt,
          source: teslaOfficial.source || 'live',
          sourceUrl: teslaOfficial.sourceUrl || TESLA_ROBOTAXI_URL,
          totalMiles: teslaOfficial.totalMiles,
          milesPerMs: teslaOfficial.milesPerMs,
          lastMileageHourUtc: teslaOfficial.lastMileageHourUtc,
        }
      : { ...TESLA_OFFICIAL_SEED };

  const milesHistory = mergeTeslaMilesReading(teslaMilesHistory, {
    at: official.at,
    cumulativeMiles: official.cumulativeMiles,
    source: official.source,
  });

  const pace = computeTeslaMilesPace({
    history: milesHistory,
    current: official,
    fleet: fleetForCash,
  });

  const milesPerDay =
    pace && pace.impliedMilesPerRobotaxiDay != null && pace.impliedMilesPerRobotaxiDay > 0
      ? pace.impliedMilesPerRobotaxiDay
      : DEFAULT_MILES_PER_DAY;

  const cumulativeForCash = official.cumulativeMiles;
  const cash = computeCashMetrics({
    fleet: fleetForCash,
    milesPerDay,
    usdPerMile: USD_PER_MILE,
    cumulativeMiles: cumulativeForCash,
  });

  const observedWeekly = estimateWeeklyGrowthFromHistory(history);
  const observedMonthly =
    observedWeekly != null
      ? weeklyToMonthlyEquivalent(observedWeekly)
      : estimateMonthlyGrowthFromHistory(history);
  const projections = buildScenarioProjections(fleetForCash, milesPerDay);
  const observedProjection = buildObservedProjection(
    fleetForCash,
    observedWeekly,
    milesPerDay
  );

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
      name: 'Robotaxi Tracker + Tesla',
      url: SOURCE_HOME,
      attribution:
        'Fleet figures from Robotaxi Tracker (https://robotaxitracker.com). ' +
        'Official autonomous miles from Tesla (https://www.tesla.com/robotaxi).',
      feeds: [UPDATES_RSS, NEWS_RSS, LLMS_TXT, TESLA_ROBOTAXI_URL, TESLA_COUNTER_API],
      notes:
        'National tracked fleet baseline (3,451) is calibrated to Robotaxi Tracker’s U.S. fleet count ' +
        'at Texas DMV 2,862 and advances daily with Robotaxi Tracker’s Texas DMV RSS feed because the ' +
        'JSON API (/v1/api/*, /data/*.json, /vehicles) is behind Cloudflare from hosting IPs. ' +
        'Known city counts scale to the Texas DMV total; the remainder is listed as Other U.S. markets (CA/AZ/etc.). ' +
        'Default miles/robotaxi/day is cross-checked from Tesla’s official “Miles Driven Autonomously” counter ' +
        `(${TESLA_ROBOTAXI_URL}); Day-1 pace uses the latest historical milestone until consecutive daily ` +
        'Tesla snapshots accumulate. Cash uses $2 USD per mile.',
    },
    rates: {
      usdPerMile: USD_PER_MILE,
      defaultMilesPerDay: milesPerDay,
      crossCheckedMilesPerDay: pace ? pace.impliedMilesPerRobotaxiDay : null,
      fallbackMilesPerDay: DEFAULT_MILES_PER_DAY,
    },
    fleet: {
      tracked: trackedFleet,
      trackedSource,
      texasDmv: latestDmv,
      baselineTracked: baseTracked,
      baselineTexasDmv: baseDmv,
      baselineOverride: Boolean(override),
      baselineObservedAt: override ? override.observedAt : null,
      activeMarkets: markets.length,
      markets,
    },
    miles: {
      ...SEED_MILES,
      teslaOfficialCumulative: official.cumulativeMiles,
      teslaOfficialAt: official.at,
      note:
        'Cumulative autonomous miles prefer Tesla’s live official counter on tesla.com/robotaxi. ' +
        'Safety-report / Robotaxi Tracker milestones (3.1M through Oct 18; ~7M by Nov 17) are retained for Day-1 pace.',
    },
    teslaOfficial: {
      cumulativeMiles: official.cumulativeMiles,
      at: official.at,
      source: official.source,
      sourceUrl: official.sourceUrl || TESLA_ROBOTAXI_URL,
      pageUrl: TESLA_ROBOTAXI_URL,
      cumulativeCash: roundMoney(official.cumulativeMiles * USD_PER_MILE),
      pace,
      history: milesHistory,
    },
    cash,
    history: {
      texasDmv: series,
      expansions,
      observedWeeklyGrowth: observedWeekly,
      observedMonthlyGrowth: observedMonthly,
      teslaOfficialMiles: milesHistory,
    },
    projections: {
      defaultScenario: 'observed',
      compounding: 'weekly_tapered',
      milestonesMonths: PROJECTION_MONTHS.slice(),
      weeksPerMilestone: { ...PROJECTION_WEEKS_BY_MONTH },
      observedWeeklyGrowth: observedWeekly,
      taper: {
        halfLifeWeeks: TAPER_HALF_LIFE_WEEKS,
        growthFloor: TAPER_GROWTH_FLOOR,
        g0: observedWeekly,
        gFloor: observedWeekly != null ? growthFloor(observedWeekly) : null,
        formula: `g(w) = gFloor + (g0 - gFloor) * 0.5^(w / ${TAPER_HALF_LIFE_WEEKS}); fleet(w) = fleet(w-1) * (1 + g(w))`,
      },
      observed: observedProjection,
      scenarios: projections,
      explanation:
        '24-month projections start from the actual observed week-over-week fleet growth rate ' +
        '(geometric mean of consecutive ISO-week TxDMV samples) and taper toward a 1.5%/wk mature floor: ' +
        'excess growth above the floor halves every 26 weeks (6 months). ' +
        'fleet(w) = fleet(w-1) × (1 + g(w)) for w = 1..104; milestones at 26 / 52 / 78 / 104 weeks. ' +
        'Revenue run rate = fleet × Tesla-cross-checked mi/robotaxi/day × $2/mile × 365.',
    },
  };
}

async function fetchText(url, { timeoutMs = 20000, accept, referer } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        Accept:
          accept ||
          'application/rss+xml, application/xml, text/xml, text/plain, application/json, text/html, */*',
        'User-Agent':
          'Mozilla/5.0 (compatible; SilentWanderersBot/1.0; +https://silentwanderers.com; robotaxi cash sync)',
        ...(referer ? { Referer: referer } : {}),
      },
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(t);
  }
}

/**
 * Fetch Tesla's official cumulative autonomous miles.
 * Prefer counter-params API (extrapolated live display), then HTML parse,
 * then seeded Dec 24, 2026 reading when Akamai blocks serverless IPs.
 */
async function fetchTeslaOfficialMiles({ at = new Date() } = {}) {
  // 1) Official counter API
  try {
    const api = await fetchText(TESLA_COUNTER_API, {
      timeoutMs: 12000,
      accept: 'application/json',
      referer: TESLA_ROBOTAXI_URL,
    });
    if (api.ok) {
      const parsed = parseTeslaCounterApiPayload(api.text, at);
      if (parsed) return { ...parsed, fetchStatus: api.status, fetchVia: 'api' };
    }
  } catch (_) {
    /* try HTML */
  }

  // 2) HTML page parse
  try {
    const page = await fetchText(TESLA_ROBOTAXI_URL, {
      timeoutMs: 15000,
      accept: 'text/html,application/xhtml+xml',
      referer: TESLA_ROBOTAXI_URL,
    });
    if (page.ok) {
      const miles = parseTeslaRobotaxiMilesHtml(page.text);
      if (miles) {
        return {
          cumulativeMiles: miles,
          at: at.toISOString(),
          source: 'html',
          sourceUrl: TESLA_ROBOTAXI_URL,
          fetchStatus: page.status,
          fetchVia: 'html',
        };
      }
    }
  } catch (_) {
    /* fall through to seed */
  }

  // 3) Static seed so the page/API still works when Tesla rate-limits
  return {
    ...TESLA_OFFICIAL_SEED,
    at: at.toISOString(),
    fetchVia: 'seed',
    fetchStatus: null,
  };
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
 * Rebuild TxDMV history rows (from/to/delta) from a stored snapshot series,
 * ensuring the latest `to` matches `texasDmv`.
 */
function dmvHistoryFromSnapshot(snapshot, texasDmv, observedAt) {
  const target = Math.round(Number(texasDmv));
  const series =
    snapshot && snapshot.history && Array.isArray(snapshot.history.texasDmv)
      ? snapshot.history.texasDmv
      : [];
  const hist = [];
  for (let i = 0; i < series.length; i += 1) {
    const p = series[i];
    const to = Number(p && p.texasDmv);
    if (!Number.isFinite(to)) continue;
    const prevTo = i > 0 ? Number(series[i - 1].texasDmv) : to;
    hist.push({
      at: p.at || null,
      from: Number.isFinite(prevTo) ? prevTo : to,
      to,
      delta: Number.isFinite(Number(p.delta)) ? Number(p.delta) : to - (Number.isFinite(prevTo) ? prevTo : to),
      title: p.title || null,
      link: p.link || null,
    });
  }
  if (!hist.length) {
    return [
      {
        at: observedAt || new Date().toISOString(),
        from: target,
        to: target,
        delta: 0,
      },
    ];
  }
  const last = hist[hist.length - 1];
  if (last.to !== target) {
    hist.push({
      at: observedAt || new Date().toISOString(),
      from: last.to,
      to: target,
      delta: target - last.to,
    });
  }
  return hist;
}

/**
 * Apply a browser-verified fleet push: persist Blobs baseline override,
 * optionally append Tesla miles, rebuild + store the v3 snapshot immediately.
 * Pure rebuild uses the existing snapshot's TxDMV history (no RSS round-trip).
 */
async function applyFleetPush(event, payload) {
  const existing = (await getSnapshot(event)) || loadStaticFallback();
  const observedAt = payload.observedAt || new Date().toISOString();
  const texasDmv =
    payload.texasDmv != null
      ? payload.texasDmv
      : existing && existing.fleet && Number.isFinite(Number(existing.fleet.texasDmv))
        ? Math.round(Number(existing.fleet.texasDmv))
        : BASELINE_TEXAS_DMV;

  const override = await setFleetBaselineOverride(event, {
    baselineTracked: payload.fleetTracked,
    baselineTexasDmv: texasDmv,
    observedAt,
  });

  let priorTeslaHistory = [];
  try {
    priorTeslaHistory = await getTeslaMilesHistory(event);
  } catch (_) {
    priorTeslaHistory =
      existing && existing.teslaOfficial && Array.isArray(existing.teslaOfficial.history)
        ? existing.teslaOfficial.history
        : [];
  }

  let teslaOfficial = null;
  if (payload.teslaOfficialCumulative != null) {
    teslaOfficial = {
      cumulativeMiles: payload.teslaOfficialCumulative,
      at: observedAt,
      source: 'push',
      sourceUrl: TESLA_ROBOTAXI_URL,
    };
  } else if (existing && existing.teslaOfficial && existing.teslaOfficial.cumulativeMiles) {
    teslaOfficial = {
      cumulativeMiles: existing.teslaOfficial.cumulativeMiles,
      at: existing.teslaOfficial.at || observedAt,
      source: existing.teslaOfficial.source || 'snapshot',
      sourceUrl: existing.teslaOfficial.sourceUrl || TESLA_ROBOTAXI_URL,
      totalMiles: existing.teslaOfficial.totalMiles,
      milesPerMs: existing.teslaOfficial.milesPerMs,
      lastMileageHourUtc: existing.teslaOfficial.lastMileageHourUtc,
    };
  } else {
    teslaOfficial = { ...TESLA_OFFICIAL_SEED, at: observedAt };
  }

  const dmvHistory = dmvHistoryFromSnapshot(existing, texasDmv, observedAt);
  const expansions =
    existing && existing.history && Array.isArray(existing.history.expansions)
      ? existing.history.expansions
      : [];

  const snapshot = buildSnapshotFromLive({
    dmvHistory,
    expansions,
    fetchedAt: observedAt,
    teslaOfficial,
    teslaMilesHistory: priorTeslaHistory,
    fleetBaselineOverride: override,
  });

  // Absolute push wins over additive formula when texasDmv matches the override anchor.
  if (snapshot.fleet.tracked !== payload.fleetTracked) {
    snapshot.fleet.tracked = payload.fleetTracked;
    snapshot.fleet.markets = allocateMarkets(payload.fleetTracked, texasDmv);
    snapshot.fleet.activeMarkets = snapshot.fleet.markets.length;
    snapshot.fleet.trackedSource = 'baseline_override';
    const pace = computeTeslaMilesPace({
      history: snapshot.teslaOfficial.history,
      current: {
        cumulativeMiles: snapshot.teslaOfficial.cumulativeMiles,
        at: snapshot.teslaOfficial.at,
        source: snapshot.teslaOfficial.source,
      },
      fleet: payload.fleetTracked,
    });
    const milesPerDay =
      pace && pace.impliedMilesPerRobotaxiDay != null && pace.impliedMilesPerRobotaxiDay > 0
        ? pace.impliedMilesPerRobotaxiDay
        : DEFAULT_MILES_PER_DAY;
    snapshot.teslaOfficial.pace = pace;
    snapshot.rates.defaultMilesPerDay = milesPerDay;
    snapshot.rates.crossCheckedMilesPerDay = pace ? pace.impliedMilesPerRobotaxiDay : null;
    snapshot.cash = computeCashMetrics({
      fleet: payload.fleetTracked,
      milesPerDay,
      usdPerMile: USD_PER_MILE,
      cumulativeMiles: snapshot.teslaOfficial.cumulativeMiles,
    });
    snapshot.projections.scenarios = buildScenarioProjections(payload.fleetTracked, milesPerDay);
    const obsRate = snapshot.projections.observedWeeklyGrowth;
    snapshot.projections.observed = buildObservedProjection(
      payload.fleetTracked,
      obsRate,
      milesPerDay
    );
    snapshot.projections.compounding = 'weekly_tapered';
    snapshot.projections.taper = {
      halfLifeWeeks: TAPER_HALF_LIFE_WEEKS,
      growthFloor: TAPER_GROWTH_FLOOR,
      g0: obsRate != null && Number.isFinite(Number(obsRate)) ? Number(obsRate) : null,
      gFloor:
        obsRate != null && Number.isFinite(Number(obsRate))
          ? growthFloor(Number(obsRate))
          : null,
      formula: `g(w) = gFloor + (g0 - gFloor) * 0.5^(w / ${TAPER_HALF_LIFE_WEEKS}); fleet(w) = fleet(w-1) * (1 + g(w))`,
    };
    if (snapshot.projections.observed) {
      snapshot.projections.defaultScenario = 'observed';
    }
  }

  if (snapshot.teslaOfficial && snapshot.teslaOfficial.history) {
    try {
      await setTeslaMilesHistory(event, snapshot.teslaOfficial.history);
    } catch (_) {
      /* history persistence is best-effort */
    }
  }

  snapshot.fetch = {
    ...(snapshot.fetch || {}),
    via: 'fleet_push',
    baselineOverride: true,
  };

  await setSnapshot(event, snapshot);
  return snapshot;
}

/**
 * Fetch live Robotaxi Tracker + Tesla official miles and build a snapshot.
 * Pass `event` so Tesla miles history + fleet baseline override can be read
 * from Netlify Blobs (override prevents cron from reverting a live POST push).
 */
async function fetchLiveSnapshot(event = null) {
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

  let priorTeslaHistory = [];
  let fleetBaselineOverride = null;
  if (event) {
    try {
      priorTeslaHistory = await getTeslaMilesHistory(event);
    } catch (_) {
      priorTeslaHistory = [];
    }
    try {
      fleetBaselineOverride = await getFleetBaselineOverride(event);
    } catch (_) {
      fleetBaselineOverride = null;
    }
  }

  const teslaOfficial = await fetchTeslaOfficialMiles();
  const snapshot = buildSnapshotFromLive({
    dmvHistory,
    expansions,
    apiEnrichment,
    teslaOfficial,
    teslaMilesHistory: priorTeslaHistory,
    fleetBaselineOverride,
  });

  if (event && snapshot.teslaOfficial && snapshot.teslaOfficial.history) {
    try {
      await setTeslaMilesHistory(event, snapshot.teslaOfficial.history);
    } catch (_) {
      /* history persistence is best-effort */
    }
  }

  snapshot.fetch = {
    updatesRssStatus: updates.status,
    apiEnrichment: Boolean(apiEnrichment),
    historyPoints: dmvHistory.length,
    teslaMilesVia: teslaOfficial.fetchVia || teslaOfficial.source || null,
    teslaMilesStatus: teslaOfficial.fetchStatus,
    baselineOverride: Boolean(fleetBaselineOverride),
  };
  return snapshot;
}

module.exports = {
  SOURCE_HOME,
  UPDATES_RSS,
  NEWS_RSS,
  TESLA_ROBOTAXI_URL,
  TESLA_COUNTER_API,
  TESLA_OFFICIAL_SEED,
  TESLA_MILES_MILESTONES,
  USD_PER_MILE,
  DEFAULT_MILES_PER_DAY,
  KEY_SNAPSHOT,
  KEY_TESLA_MILES_HISTORY,
  KEY_FLEET_BASELINE_OVERRIDE,
  SCHEMA_VERSION,
  BASELINE_TEXAS_DMV,
  BASELINE_TRACKED,
  GROWTH_SCENARIOS,
  PROJECTION_MONTHS,
  PROJECTION_WEEKS_BY_MONTH,
  TAPER_HALF_LIFE_WEEKS,
  TAPER_GROWTH_FLOOR,
  SEED_MARKETS,
  SEED_MILES,
  jsonResponse,
  getSnapshot,
  setSnapshot,
  getTeslaMilesHistory,
  setTeslaMilesHistory,
  getFleetBaselineOverride,
  setFleetBaselineOverride,
  normalizeFleetBaselineOverride,
  timingSafeEqualString,
  authorizeSyncToken,
  parseFleetPushPayload,
  setTestStore,
  createMemoryStore,
  isCurrentSchema,
  loadStaticFallback,
  parseRssItems,
  parseTexasDmvHistory,
  parseMarketExpansions,
  computeCashMetrics,
  monthsToWeeks,
  weeklyToMonthlyEquivalent,
  weeklyToAnnualized,
  growthFloor,
  taperedWeeklyRate,
  buildTaperedSeries,
  projectGrowth,
  buildScenarioProjections,
  buildObservedProjection,
  estimateWeeklyGrowthFromHistory,
  estimateMonthlyGrowthFromHistory,
  weeklyFleetSamples,
  historyValuePoints,
  isoWeekKey,
  trackedFleetFromTexasDmv,
  allocateMarkets,
  extrapolateTeslaCounter,
  parseTeslaCounterApiPayload,
  parseTeslaRobotaxiMilesHtml,
  computeTeslaMilesPace,
  mergeTeslaMilesReading,
  normalizeTeslaMilesHistory,
  dmvHistoryFromSnapshot,
  buildSnapshotFromLive,
  applyFleetPush,
  fetchTeslaOfficialMiles,
  fetchLiveSnapshot,
  stripHtml,
};
