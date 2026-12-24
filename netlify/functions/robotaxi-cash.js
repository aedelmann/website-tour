/**
 * Public GET + token-protected POST for the Tesla robotaxi cash snapshot.
 *
 * GET  — Prefer Netlify Blobs; fall back to static JSON; if both missing/stale,
 *        attempt a live on-demand fetch so the page works before the first cron.
 * POST — Authorization: Bearer <ROBOTAXI_SYNC_TOKEN>. Push a browser-verified
 *        fleetTracked (and optional Tesla miles) into Blobs without a rebuild/PR.
 *        Stores a fleet baseline override so daily cron never reverts the push.
 *
 * Source attribution: https://robotaxitracker.com
 */
const {
  applyFleetPush,
  authorizeSyncToken,
  fetchLiveSnapshot,
  getSnapshot,
  isCurrentSchema,
  jsonResponse,
  loadStaticFallback,
  parseFleetPushPayload,
  setSnapshot,
} = require('./_lib/robotaxi');

const CORS = {
  'Access-Control-Allow-Origin': 'https://silentwanderers.com',
};

const STALE_MS = 36 * 60 * 60 * 1000; // refresh if older than 36h

function isStale(snapshot) {
  if (!snapshot || !snapshot.updatedAt) return true;
  if (!isCurrentSchema(snapshot)) return true;
  const t = Date.parse(snapshot.updatedAt);
  if (Number.isNaN(t)) return true;
  return Date.now() - t > STALE_MS;
}

function okSnapshot(snapshot, cacheControl) {
  return jsonResponse(200, snapshot, {
    ...CORS,
    'Cache-Control': cacheControl,
  });
}

async function handleGet(event) {
  let live = null;
  try {
    live = await getSnapshot(event);
  } catch (_) {
    live = null;
  }

  if (live && !isStale(live)) {
    return okSnapshot(live, 'public, max-age=300');
  }

  // Stale or missing Blobs — try a live fetch so first deploy still works.
  // fetchLiveSnapshot also reads any Blobs fleet baseline override.
  try {
    const fresh = await fetchLiveSnapshot(event);
    try {
      await setSnapshot(event, fresh);
    } catch (_) {
      /* Blobs write may fail in some contexts; still serve fresh */
    }
    return okSnapshot(fresh, 'public, max-age=60');
  } catch (_) {
    /* fall through */
  }

  if (live) {
    return okSnapshot(live, 'public, max-age=60');
  }

  const fallback = loadStaticFallback();
  if (fallback) {
    return okSnapshot(fallback, 'public, max-age=60');
  }

  return jsonResponse(503, { error: 'No robotaxi cash snapshot available' }, CORS);
}

async function handlePost(event) {
  const auth = authorizeSyncToken(event);
  if (!auth.ok) {
    return jsonResponse(auth.status, { ok: false, error: auth.error }, CORS);
  }

  const parsed = parseFleetPushPayload(event.body);
  if (!parsed.ok) {
    return jsonResponse(400, { ok: false, error: parsed.error }, CORS);
  }

  try {
    const snapshot = await applyFleetPush(event, parsed);
    return jsonResponse(
      200,
      {
        ok: true,
        updatedAt: snapshot.updatedAt,
        fleet: snapshot.fleet,
        rates: snapshot.rates,
        cash: snapshot.cash,
        teslaOfficial: snapshot.teslaOfficial,
        projections: snapshot.projections,
        schemaVersion: snapshot.schemaVersion,
        fetch: snapshot.fetch,
      },
      CORS
    );
  } catch (err) {
    return jsonResponse(
      500,
      {
        ok: false,
        error: err.code || 'FLEET_PUSH_ERROR',
        message: err.message || 'Fleet push failed',
      },
      CORS
    );
  }
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: {
        ...CORS,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Cache-Control': 'no-store',
      },
      body: '',
    };
  }

  if (event.httpMethod === 'GET') {
    return handleGet(event);
  }

  if (event.httpMethod === 'POST') {
    return handlePost(event);
  }

  return jsonResponse(405, { error: 'Method not allowed' }, CORS);
};
