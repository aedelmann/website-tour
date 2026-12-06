/**
 * Shared Tesla Fleet API helpers for Silent Wanderers.
 * Official Fleet API only (EU). Never log tokens.
 */

const { connectLambda, getStore } = require('@netlify/blobs');

const DEFAULT_FLEET_BASE = 'https://fleet-api.prd.eu.vn.cloud.tesla.com';
/** Token exchange must use fleet-auth (server-side rate limits). */
const AUTH_TOKEN_URL = 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token';
/**
 * User authorize host per Tesla third-party token docs.
 * @see https://developer.tesla.com/docs/fleet-api/authentication/third-party-tokens
 */
const AUTH_AUTHORIZE_HOST = 'https://auth.tesla.com';
const AUTH_AUTHORIZE_URL = `${AUTH_AUTHORIZE_HOST}/oauth2/v3/authorize`;
const REDIRECT_URI = 'https://silentwanderers.com/.netlify/functions/tesla-oauth-callback';
const DOMAIN = 'silentwanderers.com';
const SCOPES = 'openid offline_access vehicle_device_data vehicle_charging_cmds energy_device_data';

const BLOB_STORE = 'tesla';
const KEY_REFRESH = 'refresh_token';
const KEY_SNAPSHOT = 'charging-stats';
/** Wall Connector charge history month buckets (Alex is in Spain). */
const HOME_TIME_ZONE = 'Europe/Madrid';
/** How far back to request Wall Connector telemetry_history. */
const HOME_HISTORY_MONTHS = 14;
/** Estimated Spanish household rate for home Wall Connector spend (€/kWh). Not a Tesla invoice. */
const HOME_EUR_PER_KWH = 0.25;

function fleetBase() {
  return (process.env.TESLA_FLEET_BASE || DEFAULT_FLEET_BASE).replace(/\/$/, '');
}

function requiredEnv(name) {
  const v = process.env[name];
  if (!v) {
    const err = new Error(`Missing env ${name}`);
    err.code = 'MISSING_ENV';
    throw err;
  }
  return v;
}

/**
 * Functions v1 / Lambda compatibility does not auto-inject NETLIFY_BLOBS_CONTEXT.
 * Call connectLambda(event) immediately before getStore (inside the request handler).
 * Use default (eventual) consistency — strong needs uncachedEdgeURL, which connectLambda
 * does not inject on Functions v1. Fine for OAuth tokens and a ~6h Charge Stats snapshot.
 */
function teslaStore(event) {
  connectLambda(event);
  return getStore({ name: BLOB_STORE });
}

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

function htmlResponse(status, html) {
  return {
    statusCode: status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    body: html,
  };
}

function setupSecretOk(event) {
  const expected = process.env.TESLA_SETUP_SECRET;
  if (!expected) return false;
  const q = event.queryStringParameters || {};
  const header =
    (event.headers && (event.headers['x-tesla-setup-secret'] || event.headers['X-Tesla-Setup-Secret'])) ||
    '';
  return q.secret === expected || header === expected;
}

async function formTokenRequest(params) {
  const body = new URLSearchParams(params);
  const res = await fetch(AUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: 'invalid_json', raw: text.slice(0, 200) };
  }
  if (!res.ok) {
    const err = new Error(data.error_description || data.error || `Token exchange failed (${res.status})`);
    err.status = res.status;
    err.code = 'TOKEN_ERROR';
    // Safe Tesla OAuth error fields only — never attach tokens or secrets.
    err.teslaError = typeof data.error === 'string' ? data.error : null;
    err.teslaErrorDescription =
      typeof data.error_description === 'string' ? data.error_description : null;
    throw err;
  }
  return data;
}

async function exchangeAuthorizationCode(code) {
  return formTokenRequest({
    grant_type: 'authorization_code',
    client_id: requiredEnv('TESLA_CLIENT_ID'),
    client_secret: requiredEnv('TESLA_CLIENT_SECRET'),
    code,
    redirect_uri: REDIRECT_URI,
    audience: fleetBase(),
  });
}

async function refreshAccessToken(refreshToken) {
  return formTokenRequest({
    grant_type: 'refresh_token',
    client_id: requiredEnv('TESLA_CLIENT_ID'),
    client_secret: requiredEnv('TESLA_CLIENT_SECRET'),
    refresh_token: refreshToken,
  });
}

async function partnerAccessToken() {
  return formTokenRequest({
    grant_type: 'client_credentials',
    client_id: requiredEnv('TESLA_CLIENT_ID'),
    client_secret: requiredEnv('TESLA_CLIENT_SECRET'),
    audience: fleetBase(),
    scope: SCOPES,
  });
}

async function getRefreshToken(event) {
  const store = teslaStore(event);
  return store.get(KEY_REFRESH);
}

async function setRefreshToken(event, token) {
  if (!token) return;
  const store = teslaStore(event);
  await store.set(KEY_REFRESH, token);
}

async function getSnapshot(event) {
  const store = teslaStore(event);
  const raw = await store.get(KEY_SNAPSHOT, { type: 'text' });
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function setSnapshot(event, snapshot) {
  const store = teslaStore(event);
  await store.set(KEY_SNAPSHOT, JSON.stringify(snapshot));
}

/**
 * Persist a new refresh token whenever Tesla returns one (each refresh invalidates the prior).
 */
async function persistTokensFromResponse(event, tokenResponse) {
  if (tokenResponse && tokenResponse.refresh_token) {
    await setRefreshToken(event, tokenResponse.refresh_token);
  }
}

function buildAuthorizeUrl(state) {
  const params = new URLSearchParams({
    client_id: requiredEnv('TESLA_CLIENT_ID'),
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: SCOPES,
    state: state || 'sw',
  });
  return `${AUTH_AUTHORIZE_URL}?${params.toString()}`;
}

function pickSessions(payload) {
  if (!payload) return { sessions: [], next: null };
  const r = payload.response ?? payload.data ?? payload;
  let sessions = [];
  if (Array.isArray(payload)) sessions = payload;
  else if (Array.isArray(r)) sessions = r;
  else if (Array.isArray(r?.data)) sessions = r.data;
  else if (Array.isArray(r?.results)) sessions = r.results;
  else if (Array.isArray(r?.charging_history)) sessions = r.charging_history;
  else if (Array.isArray(r?.records)) sessions = r.records;
  else if (Array.isArray(payload.data)) sessions = payload.data;

  const pagination = r?.pagination || payload?.pagination || r?.links || payload?.links || {};
  const next =
    pagination.next ||
    pagination.nextPage ||
    r?.next ||
    payload?.next ||
    (typeof pagination.pageNo === 'number' &&
    typeof pagination.totalPages === 'number' &&
    pagination.pageNo < pagination.totalPages
      ? { pageNo: pagination.pageNo + 1 }
      : null);

  return { sessions, next, pageHint: pagination };
}

function sessionEnergyKwh(session) {
  if (typeof session.energyUsed === 'number' && !Number.isNaN(session.energyUsed)) {
    return session.energyUsed;
  }
  if (Array.isArray(session.fees)) {
    let kwh = 0;
    for (const fee of session.fees) {
      if (fee && (fee.feeType === 'CHARGING' || fee.uom === 'kWh')) {
        const parts = [fee.usageBase, fee.usageTier1, fee.usageTier2, fee.usageTier3, fee.usageTier4];
        for (const p of parts) {
          if (typeof p === 'number' && !Number.isNaN(p)) kwh += p;
        }
      }
    }
    if (kwh > 0) return kwh;
  }
  return 0;
}

function sessionCost(session) {
  if (typeof session.chargeCost === 'number' && !Number.isNaN(session.chargeCost)) {
    return session.chargeCost;
  }
  if (Array.isArray(session.fees)) {
    let total = 0;
    let found = false;
    for (const fee of session.fees) {
      if (!fee) continue;
      const due =
        typeof fee.totalDue === 'number'
          ? fee.totalDue
          : typeof fee.netDue === 'number'
            ? fee.netDue
            : typeof fee.totalBase === 'number'
              ? fee.totalBase
              : null;
      if (due != null) {
        total += due;
        found = true;
      }
    }
    if (found) return total;
  }
  return 0;
}

function sessionCurrency(session) {
  if (typeof session.currencyCode === 'string' && session.currencyCode) return session.currencyCode;
  if (typeof session.currency === 'string' && session.currency) return session.currency;
  if (Array.isArray(session.fees)) {
    for (const fee of session.fees) {
      if (fee && typeof fee.currencyCode === 'string' && fee.currencyCode) return fee.currencyCode;
    }
  }
  return null;
}

/**
 * Coerce a Tesla lat/lng value. Accepts finite numbers only (string numerics ok).
 * Never invents coordinates.
 */
function asCoord(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * Read lat/lng from a nested Tesla location object ({latitude,longitude} or {lat,lng,lon}).
 */
function latLngFromObject(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const lat = asCoord(obj.latitude ?? obj.lat);
  const lng = asCoord(obj.longitude ?? obj.lng ?? obj.lon);
  if (lat != null && lng != null) return { lat, lng };
  return null;
}

/**
 * Session coordinates from known Fleet charging_history shapes.
 * Prefer siteEntryLocation; also try siteLocation, location, gps, coordinates,
 * and top-level latitude/longitude. No fabricated GPS.
 */
function sessionLatLng(session) {
  if (!session || typeof session !== 'object') return { lat: null, lng: null };
  for (const key of ['siteEntryLocation', 'siteLocation', 'location', 'gps', 'coordinates', 'siteGps']) {
    const found = latLngFromObject(session[key]);
    if (found) return found;
  }
  const lat = asCoord(session.latitude ?? session.lat);
  const lng = asCoord(session.longitude ?? session.lng ?? session.lon);
  if (lat != null && lng != null) return { lat, lng };
  return { lat: null, lng: null };
}

/**
 * City/country from siteAddress (and a few alternate address keys). No street.
 */
function sessionCityCountry(session) {
  if (!session || typeof session !== 'object') return { city: null, country: null };
  const addr =
    session.siteAddress || session.address || session.siteLocationAddress || session.site_address || {};
  const city =
    (typeof addr.city === 'string' && addr.city) ||
    (typeof session.city === 'string' && session.city) ||
    null;
  const country =
    (typeof addr.country === 'string' && addr.country) ||
    (typeof addr.countryCode === 'string' && addr.countryCode) ||
    (typeof session.country === 'string' && session.country) ||
    null;
  return { city, country };
}

function siteKey(session) {
  const { lat, lng } = sessionLatLng(session);
  const name = session?.siteLocationName || '';
  if (lat != null && lng != null) {
    return `${name}|${lat.toFixed(4)},${lng.toFixed(4)}`;
  }
  return name || session?.sessionId || 'unknown';
}

/**
 * Load the committed static snapshot (last-known good pins). Used as a seed when
 * Blobs was overwritten with null lat/lng. Never invents coordinates.
 */
function loadStaticChargingStats() {
  try {
    return require('../../../static/data/charging-stats.json');
  } catch (_) {
    /* continue */
  }
  const fs = require('fs');
  const path = require('path');
  const candidates = [
    path.join(__dirname, '../../../static/data/charging-stats.json'),
    path.join(process.cwd(), 'static/data/charging-stats.json'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (_) {
      /* try next */
    }
  }
  return null;
}

/**
 * Index prior site locations by exact name (and name|city when city present).
 * Only stores real numeric lat/lng and non-empty city/country from seeds.
 */
function buildLocationIndex(seeds) {
  const byName = new Map();
  const byNameCity = new Map();

  function remember(name, city, country, lat, lng) {
    if (!name) return;
    const entry = byName.get(name) || { lat: null, lng: null, city: null, country: null };
    if (entry.lat == null && typeof lat === 'number' && typeof lng === 'number') {
      entry.lat = lat;
      entry.lng = lng;
    }
    if (!entry.city && city) entry.city = city;
    if (!entry.country && country) entry.country = country;
    byName.set(name, entry);
    if (city) {
      const key = `${name}|${city}`;
      const cur = byNameCity.get(key) || { lat: null, lng: null, city: null, country: null };
      if (cur.lat == null && typeof lat === 'number' && typeof lng === 'number') {
        cur.lat = lat;
        cur.lng = lng;
      }
      if (!cur.city && city) cur.city = city;
      if (!cur.country && country) cur.country = country;
      byNameCity.set(key, cur);
    }
  }

  for (const seed of seeds || []) {
    if (!seed) continue;
    for (const site of seed.sites || []) {
      if (!site || !site.name) continue;
      remember(site.name, site.city || null, site.country || null, site.lat, site.lng);
    }
    const ls = seed.lastStop;
    if (ls && ls.name) {
      remember(ls.name, ls.city || null, ls.country || null, ls.lat, ls.lng);
    }
  }

  return { byName, byNameCity };
}

function lookupPriorLocation(index, name, city) {
  if (!name || !index) return null;
  if (city) {
    const hit = index.byNameCity.get(`${name}|${city}`);
    if (hit) return hit;
  }
  return index.byName.get(name) || null;
}

/**
 * Copy lat/lng/city/country from prior snapshot(s) onto sites (and lastStop)
 * that are missing them. Match by site name; if needed, name+city.
 * Does not invent coordinates — only copies values already present in seeds.
 */
function preserveLocationsFromPrior(snapshot, seeds) {
  if (!snapshot || !Array.isArray(snapshot.sites)) return snapshot;
  const index = buildLocationIndex(seeds);
  for (const site of snapshot.sites) {
    if (!site || !site.name) continue;
    const prior = lookupPriorLocation(index, site.name, site.city);
    if (!prior) continue;
    if (site.lat == null && typeof prior.lat === 'number' && typeof prior.lng === 'number') {
      site.lat = prior.lat;
      site.lng = prior.lng;
    }
    if (!site.city && prior.city) site.city = prior.city;
    if (!site.country && prior.country) site.country = prior.country;
  }
  if (snapshot.lastStop && snapshot.lastStop.name) {
    const ls = snapshot.lastStop;
    const prior = lookupPriorLocation(index, ls.name, ls.city);
    if (prior) {
      if (ls.lat == null && typeof prior.lat === 'number' && typeof prior.lng === 'number') {
        ls.lat = prior.lat;
        ls.lng = prior.lng;
      }
      if (!ls.city && prior.city) ls.city = prior.city;
      if (!ls.country && prior.country) ls.country = prior.country;
    }
  }
  return snapshot;
}

/** Nominatim / OSM — free, no API key. Identify the app; keep ≤1 request/sec. */
const NOMINATIM_SEARCH_URL = 'https://nominatim.openstreetmap.org/search';
const NOMINATIM_USER_AGENT =
  'SilentWanderers/1.0 (https://silentwanderers.com; Charge Stats Supercharger pins)';
const NOMINATIM_MIN_INTERVAL_MS = 1100;
/** Cap per sync so a flood of new sites cannot blow the function timeout. */
const GEOCODE_MAX_SITES_PER_SYNC = 8;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Fold accents/case for loose city matching (Merida ≈ Mérida). */
function foldGeoText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim();
}

/**
 * Equivalent country names / ISO codes (folded). Tesla and Nominatim often
 * disagree on official English names (Czech Republic vs Czechia, etc.).
 * Each group shares one canonical key (usually the ISO 3166-1 alpha-2 code).
 */
const COUNTRY_ALIAS_GROUPS = [
  ['cz', 'czech republic', 'czechia', 'ceska republika', 'cesko'],
  ['tr', 'turkey', 'turkiye', 'turkiye republic', 'republic of turkiye'],
  ['nl', 'netherlands', 'the netherlands', 'holland', 'nederland'],
  ['gb', 'uk', 'united kingdom', 'great britain', 'britain', 'england', 'scotland', 'wales'],
  ['us', 'usa', 'united states', 'united states of america', 'america'],
  ['ae', 'uae', 'united arab emirates'],
  ['kr', 'south korea', 'korea', 'republic of korea'],
  ['ru', 'russia', 'russian federation'],
  ['vn', 'vietnam', 'viet nam'],
  ['mk', 'north macedonia', 'macedonia'],
  ['ci', "cote d'ivoire", 'ivory coast'],
  ['cd', 'congo', 'democratic republic of the congo', 'drc'],
  ['tw', 'taiwan', 'republic of china'],
];

const COUNTRY_ALIAS_TO_CANON = (() => {
  const map = Object.create(null);
  for (const group of COUNTRY_ALIAS_GROUPS) {
    const canon = group[0];
    for (const alias of group) {
      map[foldGeoText(alias)] = canon;
    }
  }
  return map;
})();

function countryCanonical(value) {
  const folded = foldGeoText(value);
  if (!folded) return null;
  return COUNTRY_ALIAS_TO_CANON[folded] || null;
}

/** True when Tesla country and Nominatim country/code name the same place. */
function countriesMatch(teslaCountry, addrCountry, addrCountryCode, displayFolded) {
  const want = foldGeoText(teslaCountry);
  if (!want) return true;

  const wantCanon = countryCanonical(want);
  const addrFold = foldGeoText(addrCountry);
  const codeFold = foldGeoText(addrCountryCode);

  if (addrFold && (addrFold === want || (wantCanon && countryCanonical(addrFold) === wantCanon))) {
    return true;
  }
  if (codeFold && (codeFold === want || (wantCanon && countryCanonical(codeFold) === wantCanon))) {
    return true;
  }

  const display = displayFolded || '';
  if (display.includes(want)) return true;
  if (wantCanon) {
    for (const [alias, canon] of Object.entries(COUNTRY_ALIAS_TO_CANON)) {
      if (canon === wantCanon && alias.length > 2 && display.includes(alias)) return true;
    }
  }
  return false;
}

const ADDRESS_LOCALITY_KEYS = [
  'village',
  'town',
  'city',
  'municipality',
  'hamlet',
  'suburb',
  'city_district',
];

function isChargingStationHit(hit) {
  if (!hit || typeof hit !== 'object') return false;
  if (hit.class === 'amenity' && hit.type === 'charging_station') return true;
  const name = String(hit.name || '');
  return /supercharger/i.test(name) || /\btesla\b/i.test(name);
}

function addressHasCity(addr, cityFold) {
  if (!addr || !cityFold) return false;
  for (const key of ADDRESS_LOCALITY_KEYS) {
    const val = foldGeoText(addr[key]);
    if (val && (val === cityFold || val.startsWith(`${cityFold} `) || val.includes(` ${cityFold}`))) {
      return true;
    }
  }
  return false;
}

/**
 * Parse Tesla siteLocationName: "City, Country" or "City, Country - Suffix".
 */
function parseTeslaSiteName(name) {
  if (!name || typeof name !== 'string') {
    return { city: null, country: null, suffix: null };
  }
  const m = name.trim().match(/^([^,]+),\s*([^-]+?)(?:\s*-\s*(.+))?$/);
  if (!m) return { city: name.trim(), country: null, suffix: null };
  return {
    city: m[1].trim() || null,
    country: m[2].trim() || null,
    suffix: m[3] ? m[3].trim() : null,
  };
}

/**
 * Score a Nominatim hit for a Tesla Supercharger site name.
 * Prefer charging_station + city/country match; reject wrong-country hits.
 * Returns -1 when the hit is not acceptable.
 */
function scoreNominatimHit(hit, parsed) {
  if (!hit || typeof hit !== 'object') return -1;
  const lat = asCoord(hit.lat);
  const lng = asCoord(hit.lon);
  if (lat == null || lng == null) return -1;

  const display = foldGeoText(hit.display_name);
  const hitName = foldGeoText(hit.name);
  const addr = hit.address && typeof hit.address === 'object' ? hit.address : {};
  const countryFold = foldGeoText(parsed.country);
  const cityFold = foldGeoText(parsed.city);
  const suffixFold = foldGeoText(parsed.suffix);

  if (countryFold) {
    const countryOk = countriesMatch(parsed.country, addr.country, addr.country_code, display);
    if (!countryOk) return -1;
  }

  let score = 0;
  const isCharger = isChargingStationHit(hit);
  if (isCharger) score += 50;

  let strongCity = false;
  if (cityFold) {
    if (
      hitName.startsWith(cityFold) ||
      hitName.includes(`${cityFold} supercharger`) ||
      hitName.includes(`supercharger ${cityFold}`)
    ) {
      score += 40;
      strongCity = true;
    } else if (display.startsWith(`${cityFold},`) || display.startsWith(`${cityFold} `)) {
      score += 25;
      strongCity = true;
    } else if (isCharger && (addressHasCity(addr, cityFold) || display.includes(cityFold))) {
      // OSM often names the POI "Tesla Supercharger" and puts the locality only
      // in address / display_name (e.g. Jamné). Treat that as a strong match for
      // charging-station hits — still country-gated above.
      score += 35;
      strongCity = true;
    } else if (display.includes(cityFold)) {
      // Weak: province/region often repeats the city name (e.g. Béjar in Salamanca province).
      score += 5;
    } else if (isCharger) {
      score -= 25;
    }
  }

  let suffixHit = false;
  if (suffixFold && (hitName.includes(suffixFold) || display.includes(suffixFold))) {
    score += 30;
    suffixHit = true;
  }

  // Require a plausible match — do not accept random far-away or province-only hits.
  if (score < 20) return -1;
  if (cityFold && !strongCity && !suffixHit) return -1;
  return score;
}

function pickBestNominatimHit(results, parsed) {
  let best = null;
  let bestScore = -1;
  for (const hit of results || []) {
    const score = scoreNominatimHit(hit, parsed);
    if (score > bestScore) {
      bestScore = score;
      best = hit;
    }
  }
  if (!best || bestScore < 0) return null;
  const lat = asCoord(best.lat);
  const lng = asCoord(best.lon);
  if (lat == null || lng == null) return null;
  return { lat, lng };
}

let nominatimNextAllowedAt = 0;

async function nominatimSearch(query) {
  const wait = nominatimNextAllowedAt - Date.now();
  if (wait > 0) await sleep(wait);
  nominatimNextAllowedAt = Date.now() + NOMINATIM_MIN_INTERVAL_MS;

  const url = new URL(NOMINATIM_SEARCH_URL);
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('limit', '5');
  url.searchParams.set('addressdetails', '1');

  const res = await fetch(url.toString(), {
    headers: {
      'User-Agent': NOMINATIM_USER_AGENT,
      Accept: 'application/json',
      'Accept-Language': 'en',
    },
  });
  if (!res.ok) return [];
  const body = await res.json();
  return Array.isArray(body) ? body : [];
}

/**
 * Geocode a Tesla site name via Nominatim. Biases toward Supercharger POIs;
 * falls back to the bare site name. Returns null when nothing looks sane —
 * never invents city-center coordinates by hand.
 */
async function geocodeTeslaSiteName(siteName) {
  if (!siteName || typeof siteName !== 'string') return null;
  const parsed = parseTeslaSiteName(siteName);
  const queries = [];
  if (parsed.city && parsed.country) {
    queries.push(`Tesla Supercharger ${parsed.city} ${parsed.country}`);
    queries.push(`Supercharger ${parsed.city} ${parsed.country}`);
  }
  queries.push(siteName);

  const seen = new Set();
  for (const q of queries) {
    const key = foldGeoText(q);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    let results;
    try {
      results = await nominatimSearch(q);
    } catch (_) {
      continue;
    }
    const hit = pickBestNominatimHit(results, parsed);
    if (hit) return hit;
  }
  return null;
}

function applyLocationToSite(site, lat, lng, parsed) {
  if (!site || typeof lat !== 'number' || typeof lng !== 'number') return;
  if (site.lat == null) site.lat = lat;
  if (site.lng == null) site.lng = lng;
  if (!site.city && parsed.city) site.city = parsed.city;
  if (!site.country && parsed.country) site.country = parsed.country;
}

/**
 * After Tesla coords + preserveLocationsFromPrior, geocode any sites (and
 * lastStop) still missing lat/lng. Results are written onto the snapshot so
 * the next sync reuses them via preserveLocationsFromPrior — no repeat calls.
 * Never overwrites a finite Tesla/prior coordinate.
 */
async function geocodeMissingSiteLocations(snapshot) {
  if (!snapshot || !Array.isArray(snapshot.sites)) return snapshot;

  const missing = snapshot.sites.filter(
    (s) => s && s.name && (s.lat == null || s.lng == null)
  );
  let budget = GEOCODE_MAX_SITES_PER_SYNC;

  for (const site of missing) {
    if (budget <= 0) break;
    // Another site with the same name may already have been filled this pass.
    if (site.lat != null && site.lng != null) continue;
    const sibling = snapshot.sites.find(
      (s) =>
        s &&
        s !== site &&
        s.name === site.name &&
        typeof s.lat === 'number' &&
        typeof s.lng === 'number'
    );
    if (sibling) {
      applyLocationToSite(site, sibling.lat, sibling.lng, parseTeslaSiteName(site.name));
      continue;
    }

    budget -= 1;
    const coords = await geocodeTeslaSiteName(site.name);
    if (!coords) continue;
    const parsed = parseTeslaSiteName(site.name);
    applyLocationToSite(site, coords.lat, coords.lng, parsed);
  }

  if (snapshot.lastStop && snapshot.lastStop.name) {
    const ls = snapshot.lastStop;
    if (ls.lat == null || ls.lng == null) {
      const match = snapshot.sites.find(
        (s) =>
          s &&
          s.name === ls.name &&
          typeof s.lat === 'number' &&
          typeof s.lng === 'number'
      );
      if (match) {
        applyLocationToSite(ls, match.lat, match.lng, parseTeslaSiteName(ls.name));
      } else if (budget > 0) {
        const coords = await geocodeTeslaSiteName(ls.name);
        if (coords) {
          applyLocationToSite(ls, coords.lat, coords.lng, parseTeslaSiteName(ls.name));
        }
      }
    }
  }

  return snapshot;
}

function monthKeyFromIso(iso) {
  if (!iso || typeof iso !== 'string') return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function monthLabel(key) {
  const [y, m] = key.split('-').map(Number);
  const names = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return names[m - 1] || key;
}

function formatPeriodLabel(startIso, endIso) {
  const opts = { day: 'numeric', month: 'short', year: 'numeric' };
  const start = startIso ? new Date(startIso) : null;
  const end = endIso ? new Date(endIso) : new Date();
  const startStr =
    start && !Number.isNaN(start.getTime())
      ? start.toLocaleDateString('en-GB', opts)
      : 'start';
  const endStr =
    end && !Number.isNaN(end.getTime()) ? end.toLocaleDateString('en-GB', opts) : 'today';
  const today = new Date();
  const endIsToday =
    end &&
    end.getUTCFullYear() === today.getUTCFullYear() &&
    end.getUTCMonth() === today.getUTCMonth() &&
    end.getUTCDate() === today.getUTCDate();
  return `Europe, plugged in — ${startStr} to ${endIsToday ? 'today' : endStr}`;
}

function majorityCurrency(codes, fallback) {
  const counts = new Map();
  for (const c of codes || []) {
    if (!c) continue;
    const key = String(c).toUpperCase();
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  let best = null;
  let n = 0;
  for (const [c, v] of counts) {
    if (v > n) {
      best = c;
      n = v;
    }
  }
  return best || fallback || null;
}

/**
 * Fallback units-of-currency per 1 EUR when Frankfurter/ECB is unreachable.
 * Approximate late-2025 ECB levels — used only as last resort.
 */
const STATIC_EUR_RATES = {
  AUD: 1.65,
  BRL: 6.1,
  CAD: 1.55,
  CHF: 0.92,
  CNY: 7.2,
  CZK: 24.4,
  DKK: 7.46,
  GBP: 0.84,
  HKD: 8.5,
  HUF: 390,
  IDR: 20000,
  ILS: 3.55,
  INR: 100,
  ISK: 140,
  JPY: 165,
  KRW: 1450,
  MXN: 21.5,
  MYR: 4.6,
  NOK: 11.5,
  NZD: 1.85,
  PHP: 62,
  PLN: 4.3,
  RON: 5.0,
  SEK: 11.3,
  SGD: 1.45,
  THB: 37,
  TRY: 38,
  USD: 1.08,
  ZAR: 19.5,
};

const FRANKFURTER_BASE = 'https://api.frankfurter.app';

function roundMoney(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/** YYYY-MM-DD from a Tesla session timestamp (uses the date prefix as billed). */
function sessionDateKey(session) {
  const iso = session?.chargeStartDateTime || session?.chargeStopDateTime || session?.at;
  if (!iso) return null;
  const m = String(iso).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function sessionFxKey(at, spent, currency) {
  return `${at || ''}|${roundMoney(spent)}|${String(currency || '').toUpperCase()}`;
}

/** Index prior snapshot sessions that already have costEur so we can reuse on API failure. */
function indexPriorSessionFx(prior) {
  const map = new Map();
  if (!prior || !Array.isArray(prior.sites)) return map;
  for (const site of prior.sites) {
    for (const sess of site.sessions || []) {
      if (!sess || typeof sess.costEur !== 'number' || !Number.isFinite(sess.costEur)) continue;
      const key = sessionFxKey(sess.at, sess.spent, sess.currency);
      map.set(key, {
        costEur: sess.costEur,
        fxRate: typeof sess.fxRate === 'number' ? sess.fxRate : null,
        fxSource: sess.fxSource || 'prior',
      });
    }
  }
  return map;
}

/**
 * Units of `currency` per 1 EUR on or before dateKey from a Frankfurter rates map.
 * Weekend/holiday dates fall back to the previous published ECB day.
 */
function eurBaseRateOnOrBefore(ratesByDate, dateKey, currency) {
  if (!ratesByDate || !dateKey || !currency) return null;
  const cur = String(currency).toUpperCase();
  if (cur === 'EUR') return 1;
  const dates = Object.keys(ratesByDate).sort();
  let chosen = null;
  for (const d of dates) {
    if (d <= dateKey) chosen = d;
    else break;
  }
  if (!chosen) return null;
  const rate = ratesByDate[chosen]?.[cur];
  return typeof rate === 'number' && rate > 0 ? rate : null;
}

/**
 * Convert amount in `currency` to EUR.
 * fxRate is always "EUR per 1 unit of currency" so costEur ≈ amount * fxRate.
 */
function convertAmountToEur(amount, currency, dateKey, ratesByDate, priorHit) {
  const amt = Number(amount) || 0;
  const cur = String(currency || 'EUR').toUpperCase() || 'EUR';

  if (cur === 'EUR') {
    return { costEur: roundMoney(amt), fxRate: 1, fxSource: 'identity' };
  }

  const ecbPerEur = eurBaseRateOnOrBefore(ratesByDate, dateKey, cur);
  if (ecbPerEur) {
    const fxRate = 1 / ecbPerEur;
    return { costEur: roundMoney(amt * fxRate), fxRate, fxSource: 'ecb' };
  }

  if (priorHit && typeof priorHit.costEur === 'number') {
    const fxRate =
      typeof priorHit.fxRate === 'number' && priorHit.fxRate > 0
        ? priorHit.fxRate
        : amt !== 0
          ? priorHit.costEur / amt
          : null;
    return {
      costEur: roundMoney(priorHit.costEur),
      fxRate,
      fxSource: 'prior',
    };
  }

  const staticPerEur = STATIC_EUR_RATES[cur];
  if (typeof staticPerEur === 'number' && staticPerEur > 0) {
    const fxRate = 1 / staticPerEur;
    return { costEur: roundMoney(amt * fxRate), fxRate, fxSource: 'static' };
  }

  // Unknown currency — leave as-is rather than invent a wild rate.
  return { costEur: roundMoney(amt), fxRate: 1, fxSource: 'unknown' };
}

/**
 * Fetch ECB reference rates (via frankfurter.app) for the session date span.
 * One range request; returns { 'YYYY-MM-DD': { CZK: n, CHF: n, ... } } or {}.
 */
async function fetchFrankfurterRatesForSessions(sessions) {
  let min = null;
  let max = null;
  for (const session of sessions || []) {
    if (!session) continue;
    const cur = sessionCurrency(session);
    if (!cur || String(cur).toUpperCase() === 'EUR') continue;
    const d = sessionDateKey(session);
    if (!d) continue;
    if (!min || d < min) min = d;
    if (!max || d > max) max = d;
  }
  if (!min || !max) return {};

  try {
    const url = `${FRANKFURTER_BASE}/${min}..${max}`;
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) return {};
    const body = await res.json();
    return body && typeof body.rates === 'object' && body.rates ? body.rates : {};
  } catch (_) {
    return {};
  }
}

/**
 * Sanitize Tesla charging_history sessions into a public snapshot.
 * Omits VIN, street address, cabinet IDs. City + site name + Supercharger lat/lng OK.
 * All totals/months/site.spent are EUR (converted). Per-session keeps original spent + costEur.
 *
 * @param {object[]} sessions
 * @param {object} [meta]
 * @param {{ prior?: object, ratesByDate?: object }} [options]
 *   ratesByDate — inject Frankfurter-shaped rates in tests (skips network).
 */
async function aggregateSnapshot(sessions, meta, options = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const priorFx = indexPriorSessionFx(options.prior);
  const ratesByDate =
    options.ratesByDate && typeof options.ratesByDate === 'object'
      ? options.ratesByDate
      : await fetchFrankfurterRatesForSessions(list);

  const sitesMap = new Map();
  const monthsMap = new Map();
  let totalKwh = 0;
  let totalSpentEur = 0;
  let earliest = null;
  let latest = null;
  let lastStop = null;
  let lastStopTs = null;

  for (const session of list) {
    if (!session) continue;
    const kwh = sessionEnergyKwh(session);
    const cost = sessionCost(session);
    const cur = sessionCurrency(session);
    const dateKey = sessionDateKey(session);
    const start = session.chargeStartDateTime || session.chargeStopDateTime;
    const stop = session.chargeStopDateTime || session.chargeStartDateTime;
    const at = stop || start || null;
    const priorHit = priorFx.get(sessionFxKey(at, cost, cur));
    const { costEur, fxRate, fxSource } = convertAmountToEur(
      cost,
      cur,
      dateKey,
      ratesByDate,
      priorHit
    );

    totalKwh += kwh;
    totalSpentEur += costEur;

    if (start) {
      const t = new Date(start).getTime();
      if (!Number.isNaN(t) && (earliest == null || t < earliest)) earliest = t;
    }
    if (stop) {
      const t = new Date(stop).getTime();
      if (!Number.isNaN(t) && (latest == null || t > latest)) latest = t;
    }

    const mk = monthKeyFromIso(start || stop);
    if (mk) {
      const prev = monthsMap.get(mk) || {
        key: mk,
        label: monthLabel(mk),
        energyKwh: 0,
        sessionCount: 0,
        spent: 0,
      };
      prev.energyKwh += kwh;
      prev.sessionCount += 1;
      prev.spent += costEur;
      monthsMap.set(mk, prev);
    }

    const key = siteKey(session);
    const { lat, lng } = sessionLatLng(session);
    const { city, country } = sessionCityCountry(session);
    const name = session?.siteLocationName || city || 'Supercharger';
    const prev = sitesMap.get(key) || {
      name,
      city,
      country,
      lat: lat != null ? lat : null,
      lng: lng != null ? lng : null,
      energyKwh: 0,
      sessionCount: 0,
      spent: 0,
      currencies: [],
      sessions: [],
    };
    prev.energyKwh += kwh;
    prev.sessionCount += 1;
    prev.spent += costEur;
    if (cur) prev.currencies.push(cur);
    const sessOut = {
      at,
      energyKwh: Math.round(kwh * 10) / 10,
      spent: roundMoney(cost),
      currency: cur,
      costEur,
      fxRate: fxRate != null ? Math.round(fxRate * 1e8) / 1e8 : null,
      fxSource,
    };
    prev.sessions.push(sessOut);
    if (prev.lat == null && lat != null) prev.lat = lat;
    if (prev.lng == null && lng != null) prev.lng = lng;
    if (!prev.city && city) prev.city = city;
    if (!prev.country && country) prev.country = country;
    sitesMap.set(key, prev);

    if (stop) {
      const t = new Date(stop).getTime();
      if (!Number.isNaN(t) && (lastStopTs == null || t > lastStopTs)) {
        lastStopTs = t;
        lastStop = {
          name,
          city,
          country,
          at: stop,
          lat: lat != null ? lat : null,
          lng: lng != null ? lng : null,
        };
      }
    }
  }

  const months = Array.from(monthsMap.values()).sort((a, b) => a.key.localeCompare(b.key));
  // Prefer last 3 calendar months when there are many; otherwise all in range.
  const monthsOut = months.length > 3 ? months.slice(-3) : months;

  const sites = Array.from(sitesMap.values())
    .map((s) => ({
      name: s.name,
      city: s.city,
      country: s.country,
      lat: s.lat,
      lng: s.lng,
      energyKwh: Math.round(s.energyKwh * 10) / 10,
      sessionCount: s.sessionCount,
      spent: roundMoney(s.spent),
      // Site/month/totals spend is always EUR after conversion.
      currency: 'EUR',
      // Keep majority original code for UI that wants native currency context.
      nativeCurrency: majorityCurrency(s.currencies, 'EUR'),
      sessions: (s.sessions || [])
        .slice()
        .sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))),
    }))
    .sort((a, b) => b.energyKwh - a.energyKwh);

  const startIso = earliest != null ? new Date(earliest).toISOString() : null;
  const endIso = latest != null ? new Date(latest).toISOString() : new Date().toISOString();

  return {
    updatedAt: new Date().toISOString(),
    source: 'tesla_fleet_charging_history',
    note: 'Tesla-billed public/Supercharger sessions only (not home charging). Spend totals in EUR (FX via ECB/Frankfurter).',
    vehicle: 'Tesla Model Y',
    period: {
      start: startIso,
      end: endIso,
      label: formatPeriodLabel(startIso, endIso),
    },
    totals: {
      energyKwh: Math.round(totalKwh * 10) / 10,
      sessionCount: list.length,
      uniqueSites: sites.length,
      spent: roundMoney(totalSpentEur),
      currency: 'EUR',
    },
    months: monthsOut.map((m) => ({
      key: m.key,
      label: m.label,
      energyKwh: Math.round(m.energyKwh * 10) / 10,
      sessionCount: m.sessionCount,
      spent: roundMoney(m.spent || 0),
      currency: 'EUR',
    })),
    sites,
    lastStop: lastStop || undefined,
    meta: meta || undefined,
  };
}

async function fetchAllChargingHistory(accessToken, vin) {
  const all = [];
  let pageNo = 1;
  const pageSize = 50;
  const maxPages = 40;
  // Drop sort params after a first-page 400 — Tesla may reject sortBy values.
  let useSort = true;

  while (pageNo <= maxPages) {
    const url = new URL(`${fleetBase()}/api/1/dx/charging/history`);
    if (vin) url.searchParams.set('vin', vin);
    url.searchParams.set('pageNo', String(pageNo));
    url.searchParams.set('pageSize', String(pageSize));
    if (useSort) {
      url.searchParams.set('sortBy', 'chargeStartDateTime');
      url.searchParams.set('sortOrder', 'DESC');
    }

    const res = await fetch(url.toString(), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
    });

    if (res.status === 401 || res.status === 403) {
      const err = new Error(`Tesla charging_history unauthorized (${res.status})`);
      err.status = res.status;
      err.code = 'TESLA_AUTH';
      throw err;
    }
    // First page 400 with sort: retry once without sortBy/sortOrder.
    if (res.status === 400 && pageNo === 1 && useSort) {
      useSort = false;
      continue;
    }
    if (!res.ok) {
      const text = await res.text();
      const err = new Error(`Tesla charging_history failed (${res.status})`);
      err.status = res.status;
      err.code = 'TESLA_API';
      err.detail = text.slice(0, 300);
      throw err;
    }

    const payload = await res.json();
    const { sessions, pageHint } = pickSessions(payload);
    if (!sessions.length) break;
    all.push(...sessions);

    const totalPages =
      pageHint && typeof pageHint.totalPages === 'number' ? pageHint.totalPages : null;
    if (totalPages != null && pageNo >= totalPages) break;
    if (sessions.length < pageSize) break;
    pageNo += 1;
  }

  return all;
}

/**
 * GET /api/1/products — vehicles + energy sites. Never wakes the car.
 */
async function fetchProducts(accessToken) {
  const url = `${fleetBase()}/api/1/products`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
  });
  if (res.status === 401 || res.status === 403) {
    const err = new Error(`Tesla products unauthorized (${res.status})`);
    err.status = res.status;
    err.code = 'TESLA_AUTH';
    throw err;
  }
  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`Tesla products failed (${res.status})`);
    err.status = res.status;
    err.code = 'TESLA_API';
    err.detail = text.slice(0, 300);
    throw err;
  }
  return res.json();
}

/**
 * Prefer resource_type wall_connector / charger; else any product with energy_site_id and no VIN.
 */
function findWallConnectorEnergySiteId(productsPayload) {
  const raw = productsPayload?.response ?? productsPayload?.data ?? productsPayload;
  const items = Array.isArray(raw) ? raw : [];
  let fallback = null;
  for (const p of items) {
    if (!p || typeof p !== 'object') continue;
    const id = p.energy_site_id ?? p.energySiteId;
    if (id == null || id === '') continue;
    const type = String(p.resource_type || p.resourceType || '').toLowerCase();
    if (
      type === 'wall_connector' ||
      type === 'charger' ||
      type.includes('wall_connector') ||
      type.includes('wall connector')
    ) {
      return id;
    }
    if (fallback == null && !p.vin && !p.vehicle_id && !p.vehicleId) {
      fallback = id;
    }
  }
  return fallback;
}

/**
 * Parse charge_start_time from Energy charge_history (protobuf-ish {seconds} or ISO).
 */
function homeSessionStartDate(session) {
  if (!session || typeof session !== 'object') return null;
  const t = session.charge_start_time ?? session.chargeStartTime ?? session.chargeStartDateTime;
  if (typeof t === 'string' && t) {
    const d = new Date(t);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (t && typeof t === 'object') {
    if (typeof t.seconds === 'number' && Number.isFinite(t.seconds)) {
      return new Date(t.seconds * 1000);
    }
    if (typeof t.seconds === 'string' && t.seconds.trim() !== '') {
      const n = Number(t.seconds);
      if (Number.isFinite(n)) return new Date(n * 1000);
    }
  }
  if (typeof session.start_date === 'string') {
    const d = new Date(session.start_date);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/** Energy is watt-hours on telemetry_history?kind=charge. */
function homeSessionEnergyKwh(session) {
  if (!session || typeof session !== 'object') return 0;
  const wh =
    typeof session.energy_added_wh === 'number'
      ? session.energy_added_wh
      : typeof session.energyAddedWh === 'number'
        ? session.energyAddedWh
        : typeof session.energy_wh === 'number'
          ? session.energy_wh
          : null;
  if (wh == null || Number.isNaN(wh)) return 0;
  return wh / 1000;
}

function monthKeyInTimeZone(date, timeZone) {
  if (!date || Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timeZone || HOME_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  let y = null;
  let m = null;
  for (const p of parts) {
    if (p.type === 'year') y = p.value;
    if (p.type === 'month') m = p.value;
  }
  if (!y || !m) return null;
  return `${y}-${m}`;
}

function pickHomeChargeSessions(payload) {
  if (!payload) return [];
  const r = payload.response ?? payload.data ?? payload;
  if (Array.isArray(r?.charge_history)) return r.charge_history;
  if (Array.isArray(payload.charge_history)) return payload.charge_history;
  if (Array.isArray(r?.charges)) return r.charges;
  if (Array.isArray(r?.data)) return r.data;
  if (Array.isArray(r)) return r;
  return [];
}

/**
 * Sanitize Wall Connector charge_history into a public `home` block.
 * Wh → kWh. Month buckets in Europe/Madrid. Spend = kWh × HOME_EUR_PER_KWH (estimate). No GPS.
 */
function aggregateHomeSnapshot(sessions, meta) {
  const list = Array.isArray(sessions) ? sessions.filter(Boolean) : [];
  const monthsMap = new Map();
  let totalKwh = 0;
  let totalSpent = 0;
  const outSessions = [];

  for (const session of list) {
    const kwh = homeSessionEnergyKwh(session);
    const spent = kwh * HOME_EUR_PER_KWH;
    const start = homeSessionStartDate(session);
    totalKwh += kwh;
    totalSpent += spent;
    const at = start ? start.toISOString() : null;
    outSessions.push({
      at,
      energyKwh: Math.round(kwh * 1000) / 1000,
      spent: Math.round(spent * 100) / 100,
    });

    const mk = start ? monthKeyInTimeZone(start, HOME_TIME_ZONE) : null;
    if (mk) {
      const prev = monthsMap.get(mk) || {
        key: mk,
        label: monthLabel(mk),
        energyKwh: 0,
        sessionCount: 0,
        spent: 0,
      };
      prev.energyKwh += kwh;
      prev.sessionCount += 1;
      prev.spent += spent;
      monthsMap.set(mk, prev);
    }
  }

  const months = Array.from(monthsMap.values()).sort((a, b) => a.key.localeCompare(b.key));
  const monthsOut = months.length > 6 ? months.slice(-6) : months;

  outSessions.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));

  return {
    updatedAt: new Date().toISOString(),
    source: 'tesla_energy_charge_history',
    note: `Wall Connector (home) charge sessions. Spend estimated at €${HOME_EUR_PER_KWH}/kWh (not a Tesla invoice).`,
    energySiteId: meta && meta.energySiteId != null ? meta.energySiteId : undefined,
    totals: {
      energyKwh: Math.round(totalKwh * 1000) / 1000,
      sessionCount: list.length,
      spent: Math.round(totalSpent * 100) / 100,
      currency: 'EUR',
    },
    months: monthsOut.map((m) => ({
      key: m.key,
      label: m.label,
      energyKwh: Math.round(m.energyKwh * 1000) / 1000,
      sessionCount: m.sessionCount,
      spent: Math.round((m.spent || 0) * 100) / 100,
    })),
    sessions: outSessions,
  };
}

/**
 * Fetch Wall Connector telemetry_history?kind=charge for one energy site.
 * Dates are RFC3339; time_zone Europe/Madrid.
 */
async function fetchWallConnectorChargeHistory(accessToken, energySiteId, startDate, endDate) {
  const url = new URL(`${fleetBase()}/api/1/energy_sites/${energySiteId}/telemetry_history`);
  url.searchParams.set('kind', 'charge');
  url.searchParams.set('start_date', startDate);
  url.searchParams.set('end_date', endDate);
  url.searchParams.set('time_zone', HOME_TIME_ZONE);

  const res = await fetch(url.toString(), {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
  });

  if (res.status === 401 || res.status === 403) {
    const err = new Error(`Tesla energy charge history unauthorized (${res.status})`);
    err.status = res.status;
    err.code = 'TESLA_AUTH';
    throw err;
  }
  if (!res.ok) {
    const text = await res.text();
    const err = new Error(`Tesla energy charge history failed (${res.status})`);
    err.status = res.status;
    err.code = 'TESLA_API';
    err.detail = text.slice(0, 300);
    throw err;
  }

  const payload = await res.json();
  return pickHomeChargeSessions(payload);
}

/**
 * Discover Wall Connector via products, then fetch + aggregate home charge history.
 * Returns null when there is no site or no sessions (caller should keep prior home).
 * Throws on API/auth failures (caller should keep prior home).
 */
async function fetchHomeChargingBlock(accessToken) {
  const products = await fetchProducts(accessToken);
  const energySiteId = findWallConnectorEnergySiteId(products);
  if (energySiteId == null) {
    return null;
  }

  const end = new Date();
  const start = new Date(end.getTime());
  start.setUTCMonth(start.getUTCMonth() - HOME_HISTORY_MONTHS);

  const sessions = await fetchWallConnectorChargeHistory(
    accessToken,
    energySiteId,
    start.toISOString(),
    end.toISOString()
  );
  if (!sessions.length) {
    return null;
  }

  return aggregateHomeSnapshot(sessions, { energySiteId });
}

module.exports = {
  AUTH_AUTHORIZE_HOST,
  AUTH_AUTHORIZE_URL,
  AUTH_TOKEN_URL,
  DOMAIN,
  HOME_EUR_PER_KWH,
  HOME_TIME_ZONE,
  KEY_REFRESH,
  KEY_SNAPSHOT,
  REDIRECT_URI,
  SCOPES,
  aggregateHomeSnapshot,
  aggregateSnapshot,
  convertAmountToEur,
  eurBaseRateOnOrBefore,
  fetchFrankfurterRatesForSessions,
  indexPriorSessionFx,
  STATIC_EUR_RATES,
  buildAuthorizeUrl,
  exchangeAuthorizationCode,
  fetchAllChargingHistory,
  fetchHomeChargingBlock,
  fetchProducts,
  fetchWallConnectorChargeHistory,
  findWallConnectorEnergySiteId,
  fleetBase,
  getRefreshToken,
  getSnapshot,
  htmlResponse,
  jsonResponse,
  loadStaticChargingStats,
  partnerAccessToken,
  persistTokensFromResponse,
  preserveLocationsFromPrior,
  geocodeMissingSiteLocations,
  geocodeTeslaSiteName,
  parseTeslaSiteName,
  scoreNominatimHit,
  pickBestNominatimHit,
  countriesMatch,
  foldGeoText,
  refreshAccessToken,
  requiredEnv,
  sessionCityCountry,
  sessionLatLng,
  setRefreshToken,
  setSnapshot,
  setupSecretOk,
  teslaStore,
};
