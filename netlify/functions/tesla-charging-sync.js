/**
 * Scheduled sync (~every 6 hours): refresh token, paginate charging_history,
 * fetch Wall Connector (home) charge history, write sanitized public snapshot
 * to Blobs. Never wakes the vehicle (no wake_up / vehicle_data).
 * Schedule configured in netlify.toml (cron every 6 hours).
 */
const {
  aggregateSnapshot,
  fetchAllChargingHistory,
  fetchHomeChargingBlock,
  getRefreshToken,
  getSnapshot,
  jsonResponse,
  geocodeMissingSiteLocations,
  loadStaticChargingStats,
  persistTokensFromResponse,
  preserveLocationsFromPrior,
  refreshAccessToken,
  requiredEnv,
  setSnapshot,
} = require('./_lib/tesla');

/**
 * One safe JSON log line per return. Never log tokens, VIN, secrets, or raw sessions.
 */
function logSyncResult(body) {
  const safe = { ok: body.ok };
  if (body.skipped !== undefined) safe.skipped = body.skipped;
  if (body.reason !== undefined) safe.reason = body.reason;
  if (body.hasSnapshot !== undefined) safe.hasSnapshot = body.hasSnapshot;
  if (body.error !== undefined) safe.error = body.error;
  if (body.message !== undefined) safe.message = body.message;
  // TESLA_API: status + Tesla body snippet (err.detail). Never tokens/VIN.
  if (body.status !== undefined) safe.status = body.status;
  if (body.detail !== undefined) safe.detail = body.detail;
  if (body.updatedAt !== undefined) safe.updatedAt = body.updatedAt;
  if (body.totals && body.totals.sessionCount !== undefined) {
    safe.totals = { sessionCount: body.totals.sessionCount };
  }
  if (body.home && body.home.sessionCount !== undefined) {
    safe.home = { sessionCount: body.home.sessionCount };
  }
  if (body.homeKept !== undefined) safe.homeKept = body.homeKept;
  console.log(JSON.stringify(safe));
}

function respond(status, body) {
  logSyncResult(body);
  return jsonResponse(status, body);
}

exports.handler = async (event) => {
  try {
    const refreshToken = await getRefreshToken(event);
    if (!refreshToken) {
      return respond(200, {
        ok: false,
        skipped: true,
        reason: 'No refresh token. Run tesla-oauth bootstrap first.',
      });
    }

    let tokenResponse;
    try {
      tokenResponse = await refreshAccessToken(refreshToken);
      await persistTokensFromResponse(event, tokenResponse);
    } catch (err) {
      // Leave last good snapshot on auth failure.
      const existing = await getSnapshot(event);
      return respond(200, {
        ok: false,
        skipped: true,
        reason: 'Token refresh failed; kept last snapshot',
        hasSnapshot: Boolean(existing),
      });
    }

    const accessToken = tokenResponse.access_token;
    if (!accessToken) {
      return respond(200, {
        ok: false,
        skipped: true,
        reason: 'No access token in refresh response; kept last snapshot',
      });
    }

    const vin = requiredEnv('TESLA_VIN').trim();
    let sessions;
    try {
      sessions = await fetchAllChargingHistory(accessToken, vin);
    } catch (err) {
      if (err.code === 'TESLA_AUTH') {
        const existing = await getSnapshot(event);
        return respond(200, {
          ok: false,
          skipped: true,
          reason: 'Tesla 401/403 on charging_history; kept last snapshot',
          hasSnapshot: Boolean(existing),
        });
      }
      throw err;
    }

    // Load prior snapshot first: location preserve + reuse costEur when FX API fails.
    let previous = null;
    try {
      previous = await getSnapshot(event);
    } catch (_) {
      /* Blobs may be empty/misconfigured; static seed still applies */
    }

    // Convert every session to EUR (Frankfurter/ECB historical rate by session date;
    // static fallback; prior costEur reuse). Totals/months/site.spent are EUR.
    const snapshot = await aggregateSnapshot(
      sessions,
      { sessionCountFetched: sessions.length },
      { prior: previous }
    );
    // Tesla may omit siteEntryLocation after unsorted retry; never wipe last-known pins.
    // 1) Prefer Tesla coords already on the snapshot (sessionLatLng).
    // 2) Copy from Blobs prior, then static/data/charging-stats.json — never invent GPS.
    // 3) Geocode remaining missing names (Nominatim); results persist in Blobs for step 2 next sync.
    const staticSeed = loadStaticChargingStats();
    preserveLocationsFromPrior(snapshot, [previous, staticSeed]);
    try {
      await geocodeMissingSiteLocations(snapshot);
    } catch (_) {
      /* Geocoder flaky — leave null pins; seeded/prior coords already applied */
    }

    // Wall Connector (home): separate block. On fail/empty, keep prior home — never mix into Supercharger.
    let homeKept = false;
    try {
      const home = await fetchHomeChargingBlock(accessToken);
      if (home && home.totals && home.totals.sessionCount > 0) {
        snapshot.home = home;
      } else if (previous && previous.home) {
        snapshot.home = previous.home;
        homeKept = true;
      }
    } catch (_) {
      if (previous && previous.home) {
        snapshot.home = previous.home;
        homeKept = true;
      }
    }

    await setSnapshot(event, snapshot);

    const body = {
      ok: true,
      updatedAt: snapshot.updatedAt,
      totals: snapshot.totals,
    };
    if (snapshot.home && snapshot.home.totals) {
      body.home = { sessionCount: snapshot.home.totals.sessionCount };
    }
    if (homeKept) body.homeKept = true;
    return respond(200, body);
  } catch (err) {
    // Never wipe the last good snapshot on unexpected errors.
    const body = {
      ok: false,
      error: err.code || 'SYNC_ERROR',
      message: err.message || 'Sync failed',
    };
    if (err.status != null) body.status = err.status;
    // Safe Tesla error body snippet only (already sliced; never tokens/VIN).
    if (err.detail != null) body.detail = err.detail;
    return respond(500, body);
  }
};
