/**
 * Unit tests: Robotaxi Tracker RSS parser, Tesla miles cross-check, $2/mile cash,
 * token-protected fleet push + Blobs baseline override.
 * Run: npm run test:robotaxi
 */
const assert = require('assert');
const {
  USD_PER_MILE,
  DEFAULT_MILES_PER_DAY,
  BASELINE_TEXAS_DMV,
  BASELINE_TRACKED,
  SCHEMA_VERSION,
  KEY_SNAPSHOT,
  KEY_FLEET_BASELINE_OVERRIDE,
  TESLA_OFFICIAL_SEED,
  TESLA_ROBOTAXI_URL,
  parseTexasDmvHistory,
  parseMarketExpansions,
  computeCashMetrics,
  projectGrowth,
  buildScenarioProjections,
  buildTaperedSeries,
  taperedWeeklyRate,
  growthFloor,
  estimateWeeklyGrowthFromHistory,
  estimateMonthlyGrowthFromHistory,
  monthsToWeeks,
  weeklyToMonthlyEquivalent,
  weeklyToAnnualized,
  PROJECTION_MONTHS,
  GROWTH_SCENARIOS,
  TAPER_HALF_LIFE_WEEKS,
  TAPER_GROWTH_FLOOR,
  trackedFleetFromTexasDmv,
  allocateMarkets,
  extrapolateTeslaCounter,
  parseTeslaCounterApiPayload,
  parseTeslaRobotaxiMilesHtml,
  computeTeslaMilesPace,
  buildSnapshotFromLive,
  authorizeSyncToken,
  parseFleetPushPayload,
  applyFleetPush,
  getFleetBaselineOverride,
  getSnapshot,
  getTeslaMilesHistory,
  setTestStore,
  createMemoryStore,
  SEED_MARKETS,
} = require('../netlify/functions/_lib/robotaxi');
const robotaxiCash = require('../netlify/functions/robotaxi-cash');

let passed = 0;
/** Run serially so Blobs test-store stubs do not race across cases. */
let chain = Promise.resolve();

function test(name, fn) {
  chain = chain.then(async () => {
    try {
      await fn();
      passed += 1;
      console.log('ok -', name);
    } catch (err) {
      console.error('FAIL -', name);
      console.error(err && err.stack ? err.stack : err);
      process.exitCode = 1;
    }
  });
}

const SAMPLE_RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>Updates</title>
<item>
  <title>TxDMV: +416 Teslas added</title>
  <description><![CDATA[Registered Texas fleet moved from 2,446 to 2,862 vehicles.]]></description>
  <link>https://robotaxitracker.com/updates</link>
  <pubDate>Wed, 23 Dec 2026 12:00:00 GMT</pubDate>
</item>
<item>
  <title>TxDMV: +99 Teslas added</title>
  <description>Registered Texas fleet moved from 2,347 to 2,446 vehicles.</description>
  <link>https://robotaxitracker.com/updates</link>
  <pubDate>Fri, 18 Dec 2026 12:00:00 GMT</pubDate>
</item>
<item>
  <title>Waymo expands Miami</title>
  <description>Not Tesla.</description>
  <pubDate>Mon, 08 Dec 2026 12:00:00 GMT</pubDate>
</item>
<item>
  <title>Tesla expands Miami Robotaxi area by 110% to 125 square miles</title>
  <description>Tesla enlarged its Miami Robotaxi service area.</description>
  <link>https://robotaxitracker.com/news/tesla-miami</link>
  <pubDate>Mon, 07 Dec 2026 12:00:00 GMT</pubDate>
</item>
</channel></rss>`;

test('USD_PER_MILE is $2', () => {
  assert.strictEqual(USD_PER_MILE, 2);
});

test('baseline anchors national fleet at 3,451 for TxDMV 2,862', () => {
  assert.strictEqual(BASELINE_TEXAS_DMV, 2862);
  assert.strictEqual(BASELINE_TRACKED, 3451);
  assert.strictEqual(trackedFleetFromTexasDmv(2862), 3451);
});

test('tracked fleet advances additively with future TxDMV updates', () => {
  assert.strictEqual(trackedFleetFromTexasDmv(3000), 3451 + (3000 - 2862));
  assert.notStrictEqual(trackedFleetFromTexasDmv(2862), 2117);
});

test('blob key / schema v5 invalidates prior caches', () => {
  assert.strictEqual(KEY_SNAPSHOT, 'robotaxi-cash-v3');
  assert.ok(SCHEMA_VERSION >= 5);
});

test('parseTexasDmvHistory extracts Tesla TxDMV points ascending', () => {
  const hist = parseTexasDmvHistory(SAMPLE_RSS);
  assert.strictEqual(hist.length, 2);
  assert.strictEqual(hist[0].to, 2446);
  assert.strictEqual(hist[1].to, 2862);
  assert.strictEqual(hist[1].delta, 416);
});

test('parseMarketExpansions finds Tesla expansions', () => {
  const exp = parseMarketExpansions(SAMPLE_RSS);
  const miami = exp.find((e) => /Miami/i.test(e.title));
  assert.ok(miami);
  assert.strictEqual(miami.squareMiles, 125);
});

test('extrapolateTeslaCounter matches live display formula', () => {
  const at = new Date('2026-12-24T18:00:00.000Z');
  const data = {
    totalMiles: 17991019.05,
    milesPerMs: 0.004499031425264551,
    lastMileageHourUtc: '2026-12-24T17:00:00Z',
  };
  const live = extrapolateTeslaCounter(data, at);
  const expected = Math.round(17991019.05 + 0.004499031425264551 * 3600000);
  assert.strictEqual(live, expected);
});

test('parseTeslaCounterApiPayload reads cuaverse counter JSON', () => {
  const payload = {
    code: 200,
    success: true,
    data: {
      lastMileageHourUtc: '2026-12-24T17:00:00Z',
      milesPerMs: 0.004,
      totalMiles: 18000000,
    },
  };
  const at = new Date('2026-12-24T17:00:00.000Z');
  const parsed = parseTeslaCounterApiPayload(payload, at);
  assert.ok(parsed);
  assert.strictEqual(parsed.cumulativeMiles, 18000000);
  assert.strictEqual(parsed.source, 'api');
});

test('parseTeslaRobotaxiMilesHtml extracts Miles Driven Autonomously', () => {
  const html = `
    <section><h1>Autonomy for All</h1>
    <div class="counter">18,022,972</div>
    <p>Miles Driven Autonomously</p></section>`;
  assert.strictEqual(parseTeslaRobotaxiMilesHtml(html), 18022972);
});

test('computeTeslaMilesPace Day-1 uses newest milestone (7M Nov 17)', () => {
  const pace = computeTeslaMilesPace({
    history: [],
    current: { cumulativeMiles: 18022972, at: '2026-12-24T00:00:00.000Z' },
    fleet: 3451,
  });
  assert.ok(pace);
  assert.strictEqual(pace.method, 'milestone_delta');
  assert.strictEqual(pace.fromMiles, 7000000);
  assert.strictEqual(pace.spanDays, 37);
  assert.strictEqual(pace.deltaMiles, 11022972);
  assert.strictEqual(pace.actualDailyMiles, Math.round((11022972 / 37) * 100) / 100);
  assert.strictEqual(pace.impliedMilesPerRobotaxiDay, 86.3);
});

test('computeTeslaMilesPace prefers consecutive Tesla readings', () => {
  const pace = computeTeslaMilesPace({
    history: [
      { at: '2026-12-23T00:00:00.000Z', cumulativeMiles: 17700000 },
      { at: '2026-12-24T00:00:00.000Z', cumulativeMiles: 18022972 },
    ],
    current: { cumulativeMiles: 18022972, at: '2026-12-24T00:00:00.000Z' },
    fleet: 3451,
  });
  assert.strictEqual(pace.method, 'tesla_daily_delta');
  assert.strictEqual(pace.fromMiles, 17700000);
  assert.strictEqual(pace.spanDays, 1);
  assert.strictEqual(pace.actualDailyMiles, 322972);
  assert.strictEqual(
    pace.impliedMilesPerRobotaxiDay,
    Math.round((322972 / 3451) * 10) / 10
  );
});

test('computeCashMetrics for cross-checked 86.3 mi/day on 3,451 fleet', () => {
  const cash = computeCashMetrics({
    fleet: 3451,
    milesPerDay: 86.3,
    usdPerMile: 2,
    cumulativeMiles: 18022972,
  });
  assert.strictEqual(cash.dailyMiles, Math.round(3451 * 86.3 * 100) / 100);
  assert.strictEqual(cash.dailyCash, Math.round(3451 * 86.3 * 2 * 100) / 100);
  assert.strictEqual(cash.cumulativeCash, 36045944);
});

test('computeCashMetrics default miles/day fallback', () => {
  const cash = computeCashMetrics({ fleet: 10 });
  assert.strictEqual(cash.milesPerDay, DEFAULT_MILES_PER_DAY);
  assert.strictEqual(cash.dailyCash, 10 * DEFAULT_MILES_PER_DAY * 2);
});

test('monthsToWeeks maps 6/12/18/24 → 26/52/78/104', () => {
  assert.strictEqual(monthsToWeeks(6), 26);
  assert.strictEqual(monthsToWeeks(12), 52);
  assert.strictEqual(monthsToWeeks(18), 78);
  assert.strictEqual(monthsToWeeks(24), 104);
  assert.deepStrictEqual(PROJECTION_MONTHS, [6, 12, 18, 24]);
});

test('growthFloor never inflates below-1.5% g0 and caps at 1.5%/wk', () => {
  assert.strictEqual(TAPER_HALF_LIFE_WEEKS, 26);
  assert.strictEqual(TAPER_GROWTH_FLOOR, 0.015);
  assert.strictEqual(growthFloor(0.116616), 0.015);
  assert.strictEqual(growthFloor(0.005), 0.005);
  assert.strictEqual(growthFloor(0), 0);
});

test('taperedWeeklyRate decays excess growth with 26-week half-life', () => {
  const g0 = 0.116616;
  assert.strictEqual(taperedWeeklyRate(g0, 0), 0.116616);
  // At w=26, excess halves: 0.015 + (0.116616-0.015)/2
  const at26 = taperedWeeklyRate(g0, 26);
  assert.ok(Math.abs(at26 - (0.015 + (g0 - 0.015) * 0.5)) < 1e-6);
  // At w=104 (4 half-lives), nearly at floor but above 1.5%
  const at104 = taperedWeeklyRate(g0, 104);
  assert.ok(at104 > 0.015 && at104 < 0.025);
  assert.ok(at104 < at26);
  assert.ok(at26 < g0);
});

test('projectGrowth tapers WoW week-by-week across 6/12/18/24 months', () => {
  const weeklyRate = 0.052;
  const milestones = projectGrowth({
    fleet: 1000,
    weeklyRate,
    milesPerDay: 100,
    usdPerMile: 2,
  });
  assert.strictEqual(milestones.length, 4);
  assert.strictEqual(milestones[0].months, 6);
  assert.strictEqual(milestones[0].weeks, 26);
  assert.strictEqual(milestones[1].weeks, 52);
  assert.strictEqual(milestones[2].weeks, 78);
  assert.strictEqual(milestones[3].weeks, 104);

  // Manual week-by-week reference (same formula as buildTaperedSeries).
  const series = buildTaperedSeries({
    fleet: 1000,
    g0: weeklyRate,
    weeks: 104,
    milesPerDay: 100,
    usdPerMile: 2,
  });
  assert.strictEqual(milestones[0].fleet, series[26].fleet);
  assert.strictEqual(milestones[3].fleet, series[104].fleet);
  // Tapered fleet must be well below constant-compound explosion.
  const constant104 = Math.round(1000 * Math.pow(1 + weeklyRate, 104));
  assert.ok(milestones[3].fleet < constant104);
  assert.strictEqual(milestones[0].annualCash, milestones[0].fleet * 100 * 2 * 365);
  // Milestone weeklyRate is the tapered rate at that week, not constant g0.
  assert.strictEqual(milestones[0].weeklyRate, series[26].weeklyRate);
  assert.ok(milestones[0].weeklyRate < weeklyRate);
  assert.ok(milestones[3].weeklyRate < milestones[0].weeklyRate);
  assert.ok(milestones[0].g0 === weeklyRate || Math.abs(milestones[0].g0 - weeklyRate) < 1e-9);
  assert.strictEqual(milestones[0].gFloor, 0.015);
  assert.ok(milestones[0].monthlyRateEquivalent > 0);
});

test('projectGrowth still accepts legacy monthlyRate (converted to weekly)', () => {
  const milestones = projectGrowth({
    fleet: 1000,
    monthlyRate: 0.25,
    milesPerDay: 100,
  });
  const expectedWeekly = Math.pow(1.25, 12 / 52) - 1;
  const series = buildTaperedSeries({
    fleet: 1000,
    g0: expectedWeekly,
    weeks: 26,
    milesPerDay: 100,
  });
  assert.strictEqual(milestones[0].fleet, series[26].fleet);
});

test('weekly ↔ monthly/annualized equivalents are consistent', () => {
  const weekly = 0.052;
  const monthly = weeklyToMonthlyEquivalent(weekly);
  const annual = weeklyToAnnualized(weekly);
  assert.ok(Math.abs(monthly - (Math.pow(1.052, 52 / 12) - 1)) < 1e-6);
  assert.ok(Math.abs(annual - (Math.pow(1.052, 52) - 1)) < 1e-6);
});

test('buildScenarioProjections exposes weekly rates + 24-month milestones', () => {
  const sc = buildScenarioProjections(3451, 86.3);
  assert.ok(sc.conservative);
  assert.ok(sc.base);
  assert.ok(sc.aggressive);
  assert.strictEqual(sc.base.weeklyRate, GROWTH_SCENARIOS.base.weeklyRate);
  assert.strictEqual(sc.base.milestones.length, 4);
  assert.strictEqual(sc.base.milestones[3].months, 24);
  assert.ok(sc.aggressive.milestones[3].fleet > sc.base.milestones[3].fleet);
  assert.ok(sc.base.monthlyRateEquivalent > 0);
});

test('estimateWeeklyGrowthFromHistory uses geometric mean of weekly samples', () => {
  // Two weeks only → falls back to first→last CAGR (14 days, 2× → 2^(0.5)-1 ≈ 0.414)
  const twoWeek = estimateWeeklyGrowthFromHistory([
    { at: '2026-11-26T00:00:00.000Z', from: 1500, to: 1500 },
    { at: '2026-12-10T00:00:00.000Z', from: 1500, to: 3000 },
  ]);
  assert.ok(twoWeek > 0.4 && twoWeek < 0.42);

  // Four ISO weeks with +10% each → geo mean ≈ 0.10
  const steady = estimateWeeklyGrowthFromHistory([
    { at: '2026-11-05T12:00:00.000Z', texasDmv: 1000 },
    { at: '2026-11-12T12:00:00.000Z', texasDmv: 1100 },
    { at: '2026-11-19T12:00:00.000Z', texasDmv: 1210 },
    { at: '2026-11-26T12:00:00.000Z', texasDmv: 1331 },
  ]);
  assert.ok(Math.abs(steady - 0.1) < 0.0001);

  // Same-day RSS spam collapses to one week sample and does not invent growth.
  const spam = estimateWeeklyGrowthFromHistory([
    { at: '2026-12-12T00:01:00.000Z', texasDmv: 2000 },
    { at: '2026-12-12T00:02:00.000Z', texasDmv: 2050 },
    { at: '2026-12-12T00:03:00.000Z', texasDmv: 2100 },
    { at: '2026-12-19T12:00:00.000Z', texasDmv: 2310 },
  ]);
  // 2 weekly samples → CAGR over ~7 days: 2310/2100 ≈ +10%/wk
  assert.ok(Math.abs(spam - 0.1) < 0.01);
});

test('estimateMonthlyGrowthFromHistory', () => {
  const rate = estimateMonthlyGrowthFromHistory([
    { at: '2026-11-25T00:00:00.000Z', from: 1500, to: 1500 },
    { at: '2026-12-25T00:00:00.000Z', from: 1500, to: 3000 },
  ]);
  assert.strictEqual(rate, 0.5);
});

test('allocateMarkets sums to tracked fleet with Other U.S. residual', () => {
  const markets = allocateMarkets(3451, 2862);
  assert.strictEqual(
    markets.reduce((s, m) => s + m.tracked, 0),
    3451
  );
  const other = markets.find((m) => m.slug === 'other-us');
  assert.strictEqual(other.tracked, 589);
});

test('buildSnapshotFromLive wires Tesla cross-check into cash defaults', () => {
  const hist = parseTexasDmvHistory(SAMPLE_RSS);
  const snap = buildSnapshotFromLive({
    dmvHistory: hist,
    expansions: parseMarketExpansions(SAMPLE_RSS),
    fetchedAt: '2026-12-24T00:00:00.000Z',
    teslaOfficial: TESLA_OFFICIAL_SEED,
    teslaMilesHistory: [],
  });
  assert.strictEqual(snap.ok, true);
  assert.strictEqual(snap.schemaVersion, SCHEMA_VERSION);
  assert.strictEqual(snap.fleet.tracked, 3451);
  assert.strictEqual(snap.teslaOfficial.cumulativeMiles, 18022972);
  assert.strictEqual(snap.teslaOfficial.cumulativeCash, 36045944);
  assert.strictEqual(snap.teslaOfficial.pace.impliedMilesPerRobotaxiDay, 86.3);
  assert.strictEqual(snap.rates.defaultMilesPerDay, 86.3);
  assert.strictEqual(snap.rates.crossCheckedMilesPerDay, 86.3);
  assert.strictEqual(snap.cash.milesPerDay, 86.3);
  assert.strictEqual(snap.cash.usdPerMile, 2);
  assert.ok(/tesla\.com\/robotaxi/i.test(snap.source.notes));
  assert.ok(snap.source.feeds.includes(TESLA_ROBOTAXI_URL));
  assert.strictEqual(snap.projections.compounding, 'weekly_tapered');
  assert.strictEqual(snap.projections.defaultScenario, 'observed');
  assert.strictEqual(snap.projections.taper.halfLifeWeeks, 26);
  assert.strictEqual(snap.projections.taper.growthFloor, 0.015);
  assert.strictEqual(snap.projections.scenarios.base.milestones[0].months, 6);
  assert.strictEqual(snap.projections.scenarios.base.milestones[0].weeks, 26);
  assert.strictEqual(snap.projections.scenarios.base.milestones.length, 4);
  assert.strictEqual(snap.projections.scenarios.base.milestones[3].months, 24);
  assert.ok(snap.projections.scenarios.base.weeklyRate > 0);
  assert.ok(
    snap.history.observedWeeklyGrowth == null ||
      Number.isFinite(snap.history.observedWeeklyGrowth)
  );
  assert.ok(snap.projections.observedWeeklyGrowth > 0);
  assert.ok(snap.projections.observed);
  assert.strictEqual(snap.projections.observed.id, 'observed');
  assert.strictEqual(snap.projections.observed.weeklyRate, snap.projections.observedWeeklyGrowth);
  assert.strictEqual(snap.projections.observed.milestones.length, 4);
  assert.strictEqual(snap.projections.observed.milestones[3].months, 24);
  // Observed g0 drives a tapered series (not constant compound).
  const m24 = snap.projections.observed.milestones[3];
  const series = buildTaperedSeries({
    fleet: snap.fleet.tracked,
    g0: snap.projections.observedWeeklyGrowth,
    weeks: 104,
    milesPerDay: snap.rates.defaultMilesPerDay,
  });
  assert.strictEqual(m24.fleet, series[104].fleet);
  assert.strictEqual(m24.weeklyRate, series[104].weeklyRate);
  const constant104 = Math.round(
    snap.fleet.tracked * Math.pow(1 + snap.projections.observedWeeklyGrowth, 104)
  );
  assert.ok(m24.fleet < constant104);
});

test('buildSnapshotFromLive grows tracked with a newer TxDMV point', () => {
  const hist = parseTexasDmvHistory(SAMPLE_RSS).concat([
    {
      at: '2026-12-30T12:00:00.000Z',
      from: 2862,
      to: 3000,
      delta: 138,
      title: 'TxDMV: +138 Teslas added',
      link: 'https://robotaxitracker.com/updates',
    },
  ]);
  const snap = buildSnapshotFromLive({
    dmvHistory: hist,
    teslaOfficial: TESLA_OFFICIAL_SEED,
  });
  assert.strictEqual(snap.fleet.texasDmv, 3000);
  assert.strictEqual(snap.fleet.tracked, 3589);
});

test('live seed snapshot file matches Tesla cross-check invariants', () => {
  const seeded = require('../static/data/robotaxi-cash.json');
  assert.ok(Number(seeded.schemaVersion) >= 5);
  assert.strictEqual(seeded.fleet.tracked, 3451);
  assert.strictEqual(seeded.fleet.texasDmv, 2862);
  assert.strictEqual(seeded.teslaOfficial.cumulativeMiles, 18022972);
  assert.strictEqual(seeded.teslaOfficial.cumulativeCash, 36045944);
  assert.strictEqual(seeded.rates.crossCheckedMilesPerDay, 86.3);
  assert.strictEqual(seeded.cash.usdPerMile, 2);
  assert.strictEqual(seeded.cash.milesPerDay, 86.3);
  assert.strictEqual(
    seeded.cash.dailyCash,
    Math.round(seeded.fleet.tracked * seeded.cash.milesPerDay * 2 * 100) / 100
  );
  assert.strictEqual(
    seeded.fleet.markets.reduce((s, m) => s + m.tracked, 0),
    3451
  );
  // Observed WoW from TxDMV history drives the tapered 24-month projection.
  assert.strictEqual(seeded.projections.defaultScenario, 'observed');
  assert.strictEqual(seeded.projections.compounding, 'weekly_tapered');
  assert.ok(seeded.projections.observedWeeklyGrowth > 0);
  assert.ok(seeded.projections.observed);
  assert.strictEqual(
    seeded.projections.observed.weeklyRate,
    seeded.projections.observedWeeklyGrowth
  );
  assert.strictEqual(seeded.projections.observed.milestones.length, 4);
  const series = buildTaperedSeries({
    fleet: seeded.fleet.tracked,
    g0: seeded.projections.observedWeeklyGrowth,
    weeks: 104,
    milesPerDay: seeded.cash.milesPerDay,
  });
  for (const m of seeded.projections.observed.milestones) {
    assert.strictEqual(m.fleet, series[m.weeks].fleet);
    assert.strictEqual(m.weeklyRate, series[m.weeks].weeklyRate);
    assert.strictEqual(m.annualCash, series[m.weeks].annualCash);
  }
  const m24 = seeded.projections.observed.milestones[3];
  assert.strictEqual(m24.months, 24);
  assert.ok(
    m24.fleet <
      Math.round(
        seeded.fleet.tracked * Math.pow(1 + seeded.projections.observedWeeklyGrowth, 104)
      )
  );
});

test('authorizeSyncToken returns 503 when ROBOTAXI_SYNC_TOKEN unset', () => {
  const prev = process.env.ROBOTAXI_SYNC_TOKEN;
  delete process.env.ROBOTAXI_SYNC_TOKEN;
  try {
    const res = authorizeSyncToken({
      headers: { authorization: 'Bearer anything' },
    });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.status, 503);
  } finally {
    if (prev !== undefined) process.env.ROBOTAXI_SYNC_TOKEN = prev;
    else delete process.env.ROBOTAXI_SYNC_TOKEN;
  }
});

test('authorizeSyncToken returns 401 for missing or invalid bearer', () => {
  const prev = process.env.ROBOTAXI_SYNC_TOKEN;
  process.env.ROBOTAXI_SYNC_TOKEN = 'secret-token-value';
  try {
    assert.strictEqual(authorizeSyncToken({ headers: {} }).status, 401);
    assert.strictEqual(
      authorizeSyncToken({ headers: { authorization: 'Bearer wrong' } }).status,
      401
    );
    assert.strictEqual(
      authorizeSyncToken({ headers: { authorization: 'Basic secret-token-value' } }).status,
      401
    );
    const ok = authorizeSyncToken({
      headers: { authorization: 'Bearer secret-token-value' },
    });
    assert.strictEqual(ok.ok, true);
  } finally {
    if (prev !== undefined) process.env.ROBOTAXI_SYNC_TOKEN = prev;
    else delete process.env.ROBOTAXI_SYNC_TOKEN;
  }
});

test('parseFleetPushPayload rejects invalid bodies', () => {
  assert.strictEqual(parseFleetPushPayload('').ok, false);
  assert.strictEqual(parseFleetPushPayload('not-json').ok, false);
  assert.strictEqual(parseFleetPushPayload('{}').ok, false);
  assert.strictEqual(parseFleetPushPayload(JSON.stringify({ fleetTracked: 0 })).ok, false);
  assert.strictEqual(parseFleetPushPayload(JSON.stringify({ fleetTracked: -1 })).ok, false);
  assert.strictEqual(parseFleetPushPayload(JSON.stringify({ fleetTracked: 3.5 })).ok, false);
  assert.strictEqual(
    parseFleetPushPayload(JSON.stringify({ fleetTracked: 3510, texasDmv: -5 })).ok,
    false
  );
  assert.strictEqual(
    parseFleetPushPayload(
      JSON.stringify({ fleetTracked: 3510, observedAt: 'not-a-date' })
    ).ok,
    false
  );
});

test('parseFleetPushPayload accepts fleetTracked + optional fields', () => {
  const parsed = parseFleetPushPayload(
    JSON.stringify({
      fleetTracked: 3510,
      texasDmv: 2862,
      teslaOfficialCumulative: 18100000,
      observedAt: '2026-12-24T18:00:00.000Z',
    })
  );
  assert.strictEqual(parsed.ok, true);
  assert.strictEqual(parsed.fleetTracked, 3510);
  assert.strictEqual(parsed.texasDmv, 2862);
  assert.strictEqual(parsed.teslaOfficialCumulative, 18100000);
  assert.strictEqual(parsed.observedAt, '2026-12-24T18:00:00.000Z');
});

test('trackedFleetFromTexasDmv uses Blobs override baseline when provided', () => {
  const override = { baselineTracked: 3510, baselineTexasDmv: 2862 };
  assert.strictEqual(trackedFleetFromTexasDmv(2862, override), 3510);
  assert.strictEqual(trackedFleetFromTexasDmv(3000, override), 3510 + (3000 - 2862));
  // Without override, hardcoded baseline still applies.
  assert.strictEqual(trackedFleetFromTexasDmv(2862), 3451);
});

test('buildSnapshotFromLive honors fleetBaselineOverride (cron must not revert)', () => {
  const hist = parseTexasDmvHistory(SAMPLE_RSS);
  const snap = buildSnapshotFromLive({
    dmvHistory: hist,
    fetchedAt: '2026-12-24T18:00:00.000Z',
    teslaOfficial: TESLA_OFFICIAL_SEED,
    fleetBaselineOverride: {
      baselineTracked: 3510,
      baselineTexasDmv: 2862,
      observedAt: '2026-12-24T17:00:00.000Z',
    },
  });
  assert.strictEqual(snap.fleet.tracked, 3510);
  assert.strictEqual(snap.fleet.baselineOverride, true);
  assert.strictEqual(snap.fleet.baselineTracked, 3510);
  assert.strictEqual(snap.fleet.trackedSource, 'baseline_override');
  assert.strictEqual(
    snap.fleet.markets.reduce((s, m) => s + m.tracked, 0),
    3510
  );
  // Cross-checked mi/robotaxi/day uses the new fleet denominator.
  const expectedMpd = Math.round((11022972 / 37 / 3510) * 10) / 10;
  assert.strictEqual(snap.rates.crossCheckedMilesPerDay, expectedMpd);
  assert.strictEqual(snap.cash.milesPerDay, expectedMpd);
  assert.strictEqual(
    snap.cash.dailyCash,
    Math.round(3510 * expectedMpd * 2 * 100) / 100
  );
});

test('POST handler returns 503 / 401 / 400 for auth and payload failures', async () => {
  const prev = process.env.ROBOTAXI_SYNC_TOKEN;
  delete process.env.ROBOTAXI_SYNC_TOKEN;
  try {
    const unconfigured = await robotaxiCash.handler({
      httpMethod: 'POST',
      headers: { authorization: 'Bearer x' },
      body: JSON.stringify({ fleetTracked: 3510 }),
    });
    assert.strictEqual(unconfigured.statusCode, 503);
  } finally {
    process.env.ROBOTAXI_SYNC_TOKEN = 'test-sync-token';
  }

  try {
    const missing = await robotaxiCash.handler({
      httpMethod: 'POST',
      headers: {},
      body: JSON.stringify({ fleetTracked: 3510 }),
    });
    assert.strictEqual(missing.statusCode, 401);

    const invalid = await robotaxiCash.handler({
      httpMethod: 'POST',
      headers: { authorization: 'Bearer wrong-token' },
      body: JSON.stringify({ fleetTracked: 3510 }),
    });
    assert.strictEqual(invalid.statusCode, 401);

    const badPayload = await robotaxiCash.handler({
      httpMethod: 'POST',
      headers: { authorization: 'Bearer test-sync-token' },
      body: JSON.stringify({ fleetTracked: 'nope' }),
    });
    assert.strictEqual(badPayload.statusCode, 400);
  } finally {
    if (prev !== undefined) process.env.ROBOTAXI_SYNC_TOKEN = prev;
    else delete process.env.ROBOTAXI_SYNC_TOKEN;
  }
});

test('applyFleetPush stores override, updates fleet + cash, and survives rebuild', async () => {
  const seed = require('../static/data/robotaxi-cash.json');
  const store = createMemoryStore({
    [KEY_SNAPSHOT]: JSON.stringify(seed),
  });
  setTestStore(store);
  try {
    const pushed = await applyFleetPush(
      { /* fake event */ },
      {
        fleetTracked: 3510,
        teslaOfficialCumulative: 18100000,
        observedAt: '2026-12-24T18:00:00.000Z',
      }
    );

    assert.strictEqual(pushed.ok, true);
    assert.strictEqual(pushed.fleet.tracked, 3510);
    assert.strictEqual(pushed.fleet.texasDmv, 2862); // kept from current snapshot
    assert.strictEqual(pushed.fleet.baselineOverride, true);
    assert.strictEqual(pushed.fleet.baselineTracked, 3510);
    assert.strictEqual(
      pushed.fleet.markets.reduce((s, m) => s + m.tracked, 0),
      3510
    );
    assert.strictEqual(pushed.teslaOfficial.cumulativeMiles, 18100000);
    assert.strictEqual(pushed.teslaOfficial.source, 'push');
    assert.ok(pushed.rates.crossCheckedMilesPerDay != null);
    assert.strictEqual(pushed.cash.usdPerMile, 2);
    assert.strictEqual(
      pushed.cash.dailyCash,
      Math.round(3510 * pushed.cash.milesPerDay * 2 * 100) / 100
    );

    const override = await getFleetBaselineOverride({});
    assert.deepStrictEqual(override, {
      baselineTracked: 3510,
      baselineTexasDmv: 2862,
      observedAt: '2026-12-24T18:00:00.000Z',
    });
    assert.ok(store._data.has(KEY_FLEET_BASELINE_OVERRIDE));

    const stored = await getSnapshot({});
    assert.strictEqual(stored.fleet.tracked, 3510);

    const milesHist = await getTeslaMilesHistory({});
    assert.ok(milesHist.some((r) => r.cumulativeMiles === 18100000));

    // Simulate a later scheduled sync rebuild that advances TxDMV — must keep override.
    const advancedHist = parseTexasDmvHistory(SAMPLE_RSS).concat([
      {
        at: '2026-12-30T12:00:00.000Z',
        from: 2862,
        to: 3000,
        delta: 138,
      },
    ]);
    const afterCron = buildSnapshotFromLive({
      dmvHistory: advancedHist,
      teslaOfficial: {
        cumulativeMiles: 18100000,
        at: '2026-12-24T18:00:00.000Z',
        source: 'push',
      },
      teslaMilesHistory: milesHist,
      fleetBaselineOverride: override,
    });
    assert.strictEqual(afterCron.fleet.tracked, 3510 + (3000 - 2862));
    assert.strictEqual(afterCron.fleet.baselineTracked, 3510);
    assert.strictEqual(afterCron.fleet.baselineOverride, true);
    assert.notStrictEqual(afterCron.fleet.tracked, BASELINE_TRACKED);
    assert.notStrictEqual(afterCron.fleet.tracked, 3451 + (3000 - 2862));
  } finally {
    setTestStore(null);
  }
});

test('POST /api/robotaxi-cash happy path returns 200 snapshot summary', async () => {
  const prev = process.env.ROBOTAXI_SYNC_TOKEN;
  process.env.ROBOTAXI_SYNC_TOKEN = 'test-sync-token';
  const seed = require('../static/data/robotaxi-cash.json');
  setTestStore(
    createMemoryStore({
      [KEY_SNAPSHOT]: JSON.stringify(seed),
    })
  );
  try {
    const res = await robotaxiCash.handler({
      httpMethod: 'POST',
      headers: { authorization: 'Bearer test-sync-token' },
      body: JSON.stringify({
        fleetTracked: 3510,
        texasDmv: 2862,
        observedAt: '2026-12-24T19:00:00.000Z',
      }),
    });
    assert.strictEqual(res.statusCode, 200);
    const body = JSON.parse(res.body);
    assert.strictEqual(body.ok, true);
    assert.strictEqual(body.fleet.tracked, 3510);
    assert.ok(body.rates);
    assert.ok(body.cash);
    assert.strictEqual(body.updatedAt, '2026-12-24T19:00:00.000Z');
  } finally {
    setTestStore(null);
    if (prev !== undefined) process.env.ROBOTAXI_SYNC_TOKEN = prev;
    else delete process.env.ROBOTAXI_SYNC_TOKEN;
  }
});

chain.then(() => {
  if (!process.exitCode) {
    console.log(`\n${passed} tests passed`);
  }
});
