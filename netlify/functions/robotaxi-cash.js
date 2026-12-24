/**
 * Public read of the Tesla robotaxi cash snapshot.
 * Prefer Netlify Blobs; fall back to static JSON; if both missing/stale,
 * attempt a live on-demand fetch so the page works before the first cron.
 *
 * Source attribution: https://robotaxitracker.com
 */
const {
  fetchLiveSnapshot,
  getSnapshot,
  isCurrentSchema,
  jsonResponse,
  loadStaticFallback,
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

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: {
        ...CORS,
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Cache-Control': 'no-store',
      },
      body: '',
    };
  }

  if (event.httpMethod !== 'GET') {
    return jsonResponse(405, { error: 'Method not allowed' }, CORS);
  }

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
};
