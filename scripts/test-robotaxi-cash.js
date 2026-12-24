/**
 * Unit tests: Robotaxi Tracker RSS parser, Tesla miles cross-check, $2/mile cash.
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
  TESLA_OFFICIAL_SEED,
  TESLA_ROBOTAXI_URL,
  parseTexasDmvHistory,
  parseMarketExpansions,
  computeCashMetrics,
  projectGrowth,
  buildScenarioProjections,
  estimateMonthlyGrowthFromHistory,
  trackedFleetFromTexasDmv,
  allocateMarkets,
  extrapolateTeslaCounter,
  parseTeslaCounterApiPayload,
  parseTeslaRobotaxiMilesHtml,
  computeTeslaMilesPace,
  buildSnapshotFromLive,
  SEED_MARKETS,
} = require('../netlify/functions/_lib/robotaxi');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('ok -', name);
  } catch (err) {
    console.error('FAIL -', name);
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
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

test('blob key / schema v3 invalidates prior caches', () => {
  assert.strictEqual(KEY_SNAPSHOT, 'robotaxi-cash-v3');
  assert.ok(SCHEMA_VERSION >= 3);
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

test('projectGrowth 6/12/18 months', () => {
  const milestones = projectGrowth({
    fleet: 1000,
    monthlyRate: 0.25,
    milesPerDay: 100,
    usdPerMile: 2,
  });
  assert.strictEqual(milestones.length, 3);
  assert.strictEqual(milestones[0].fleet, Math.round(1000 * Math.pow(1.25, 6)));
  assert.strictEqual(milestones[0].annualCash, milestones[0].fleet * 100 * 2 * 365);
});

test('buildScenarioProjections exposes conservative/base/aggressive', () => {
  const sc = buildScenarioProjections(3451, 86.3);
  assert.ok(sc.conservative);
  assert.ok(sc.base);
  assert.ok(sc.aggressive);
  assert.ok(sc.aggressive.milestones[2].fleet > sc.base.milestones[2].fleet);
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
  assert.strictEqual(snap.projections.scenarios.base.milestones[0].months, 6);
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
  assert.ok(Number(seeded.schemaVersion) >= 3);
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
});

if (!process.exitCode) {
  console.log(`\n${passed} tests passed`);
}
