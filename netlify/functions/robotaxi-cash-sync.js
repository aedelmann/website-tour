/**
 * Scheduled daily sync: pull Robotaxi Tracker public feeds, build cash snapshot,
 * write to Netlify Blobs. Schedule configured in netlify.toml (cron once a day).
 *
 * Source: https://robotaxitracker.com (attribution required).
 */
const {
  fetchLiveSnapshot,
  getSnapshot,
  jsonResponse,
  loadStaticFallback,
  setSnapshot,
} = require('./_lib/robotaxi');

function logSyncResult(body) {
  const safe = { ok: body.ok };
  if (body.skipped !== undefined) safe.skipped = body.skipped;
  if (body.reason !== undefined) safe.reason = body.reason;
  if (body.error !== undefined) safe.error = body.error;
  if (body.message !== undefined) safe.message = body.message;
  if (body.updatedAt !== undefined) safe.updatedAt = body.updatedAt;
  if (body.fleet) {
    safe.fleet = {
      tracked: body.fleet.tracked,
      texasDmv: body.fleet.texasDmv,
      activeMarkets: body.fleet.activeMarkets,
    };
  }
  if (body.fetch) safe.fetch = body.fetch;
  console.log(JSON.stringify(safe));
}

function respond(status, body) {
  logSyncResult(body);
  return jsonResponse(status, body);
}

exports.handler = async (event) => {
  try {
    const snapshot = await fetchLiveSnapshot(event);
    await setSnapshot(event, snapshot);
    return respond(200, {
      ok: true,
      updatedAt: snapshot.updatedAt,
      fleet: snapshot.fleet,
      fetch: snapshot.fetch,
    });
  } catch (err) {
    // Never wipe the last good snapshot on unexpected errors.
    let hasSnapshot = false;
    try {
      const existing = await getSnapshot(event);
      hasSnapshot = Boolean(existing);
    } catch (_) {
      hasSnapshot = Boolean(loadStaticFallback());
    }
    return respond(err.code === 'RSS_FETCH' || err.code === 'RSS_PARSE' ? 200 : 500, {
      ok: false,
      skipped: true,
      reason: 'Sync failed; kept last snapshot',
      hasSnapshot,
      error: err.code || 'SYNC_ERROR',
      message: err.message || 'Sync failed',
    });
  }
};
