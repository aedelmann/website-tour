/**
 * Unit tests: Robotaxi Tracker RSS parser, $2/mile cash math, 6/12/18 projections.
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
  parseTexasDmvHistory,
  parseMarketExpansions,
  computeCashMetrics,
  projectGrowth,
  buildScenarioProjections,
  estimateMonthlyGrowthFromHistory,
  trackedFleetFromTexasDmv,
  allocateMarkets,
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
  assert.strictEqual(trackedFleetFromTexasDmv(2500), 3451 + (2500 - 2862));
  // Never collapses back to the old 2,117 scaled-seed figure at the baseline DMV.
  assert.notStrictEqual(trackedFleetFromTexasDmv(2862), 2117);
});

test('blob key / schema invalidate the old 2,117 cache', () => {
  assert.strictEqual(KEY_SNAPSHOT, 'robotaxi-cash-v2');
  assert.ok(SCHEMA_VERSION >= 2);
});

test('parseTexasDmvHistory extracts Tesla TxDMV points ascending', () => {
  const hist = parseTexasDmvHistory(SAMPLE_RSS);
  assert.strictEqual(hist.length, 2);
  assert.strictEqual(hist[0].to, 2446);
  assert.strictEqual(hist[1].to, 2862);
  assert.strictEqual(hist[1].from, 2446);
  assert.strictEqual(hist[1].delta, 416);
  assert.ok(hist[0].at);
  assert.ok(hist[1].at);
});

test('parseTexasDmvHistory ignores non-Tesla items', () => {
  const hist = parseTexasDmvHistory(SAMPLE_RSS);
  assert.ok(hist.every((p) => /Tesla/i.test(p.title)));
});

test('parseMarketExpansions finds Tesla expansions', () => {
  const exp = parseMarketExpansions(SAMPLE_RSS);
  assert.ok(exp.length >= 1);
  const miami = exp.find((e) => /Miami/i.test(e.title));
  assert.ok(miami, 'expected Miami expansion');
  assert.strictEqual(miami.squareMiles, 125);
});

test('computeCashMetrics at $2/mile', () => {
  const cash = computeCashMetrics({
    fleet: 100,
    milesPerDay: 100,
    usdPerMile: 2,
    cumulativeMiles: 1000,
  });
  assert.strictEqual(cash.usdPerMile, 2);
  assert.strictEqual(cash.dailyMiles, 10000);
  assert.strictEqual(cash.dailyCash, 20000);
  assert.strictEqual(cash.monthlyCash, 600000);
  assert.strictEqual(cash.annualCash, 7300000);
  assert.strictEqual(cash.cumulativeCash, 2000);
});

test('computeCashMetrics for 3,451 fleet at $2/mile × 100 mi/day', () => {
  const cash = computeCashMetrics({
    fleet: 3451,
    milesPerDay: 100,
    usdPerMile: 2,
  });
  assert.strictEqual(cash.dailyMiles, 345100);
  assert.strictEqual(cash.dailyCash, 690200);
  assert.strictEqual(cash.annualCash, 251923000);
});

test('computeCashMetrics default miles/day', () => {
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
  assert.deepStrictEqual(
    milestones.map((m) => m.months),
    [6, 12, 18]
  );
  assert.strictEqual(milestones[0].fleet, Math.round(1000 * Math.pow(1.25, 6)));
  assert.strictEqual(milestones[1].fleet, Math.round(1000 * Math.pow(1.25, 12)));
  assert.strictEqual(milestones[2].fleet, Math.round(1000 * Math.pow(1.25, 18)));
  // Cash: rounded fleet * 100 mi * $2 * 365
  assert.strictEqual(milestones[0].annualCash, milestones[0].fleet * 100 * 2 * 365);
  assert.strictEqual(milestones[1].annualCash, milestones[1].fleet * 100 * 2 * 365);
  assert.strictEqual(milestones[2].annualCash, milestones[2].fleet * 100 * 2 * 365);
});

test('buildScenarioProjections exposes conservative/base/aggressive', () => {
  const sc = buildScenarioProjections(3451, 100);
  assert.ok(sc.conservative);
  assert.ok(sc.base);
  assert.ok(sc.aggressive);
  assert.strictEqual(sc.conservative.monthlyRate, 0.15);
  assert.strictEqual(sc.base.monthlyRate, 0.25);
  assert.strictEqual(sc.aggressive.monthlyRate, 0.4);
  assert.strictEqual(sc.base.milestones.length, 3);
  assert.ok(sc.aggressive.milestones[2].fleet > sc.base.milestones[2].fleet);
  assert.ok(sc.base.milestones[2].fleet > sc.conservative.milestones[2].fleet);
});

test('estimateMonthlyGrowthFromHistory', () => {
  const rate = estimateMonthlyGrowthFromHistory([
    { at: '2026-11-25T00:00:00.000Z', from: 1500, to: 1500 },
    { at: '2026-12-25T00:00:00.000Z', from: 1500, to: 3000 },
  ]);
  assert.ok(rate != null);
  // Doubled in ~30 days → monthly ~100%, capped at 0.5
  assert.strictEqual(rate, 0.5);
});

test('allocateMarkets sums to tracked fleet with Other U.S. residual', () => {
  const markets = allocateMarkets(3451, 2862);
  const sum = markets.reduce((s, m) => s + m.tracked, 0);
  assert.strictEqual(sum, 3451);
  const other = markets.find((m) => m.slug === 'other-us');
  assert.ok(other, 'expected Other U.S. markets row');
  assert.strictEqual(other.tracked, 3451 - 2862);
  assert.ok(markets.length > SEED_MARKETS.length);
});

test('buildSnapshotFromLive wires cash at $2 and projections', () => {
  const hist = parseTexasDmvHistory(SAMPLE_RSS);
  const snap = buildSnapshotFromLive({
    dmvHistory: hist,
    expansions: parseMarketExpansions(SAMPLE_RSS),
    fetchedAt: '2026-12-24T00:00:00.000Z',
  });
  assert.strictEqual(snap.ok, true);
  assert.strictEqual(snap.schemaVersion, SCHEMA_VERSION);
  assert.strictEqual(snap.source.url, 'https://robotaxitracker.com');
  assert.strictEqual(snap.fleet.texasDmv, 2862);
  assert.strictEqual(snap.fleet.tracked, 3451);
  assert.strictEqual(snap.fleet.trackedSource, 'baseline_txdmv');
  assert.strictEqual(snap.fleet.activeMarkets, SEED_MARKETS.length + 1);
  assert.strictEqual(
    snap.fleet.markets.reduce((s, m) => s + m.tracked, 0),
    3451
  );
  assert.strictEqual(snap.cash.usdPerMile, 2);
  assert.strictEqual(snap.cash.dailyCash, 690200);
  assert.strictEqual(snap.cash.annualCash, 251923000);
  assert.strictEqual(snap.cash.dailyCash, snap.fleet.tracked * 100 * 2);
  assert.ok(/3,451/.test(snap.source.notes) || /3451/.test(snap.source.notes));
  assert.ok(/Cloudflare/i.test(snap.source.notes));
  assert.strictEqual(snap.projections.defaultScenario, 'base');
  assert.strictEqual(snap.projections.scenarios.base.milestones[0].months, 6);
  assert.strictEqual(snap.projections.scenarios.base.milestones[1].months, 12);
  assert.strictEqual(snap.projections.scenarios.base.milestones[2].months, 18);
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
    fetchedAt: '2026-12-30T12:00:00.000Z',
  });
  assert.strictEqual(snap.fleet.texasDmv, 3000);
  assert.strictEqual(snap.fleet.tracked, 3589);
  assert.strictEqual(
    snap.fleet.markets.reduce((s, m) => s + m.tracked, 0),
    3589
  );
});

test('live seed snapshot file matches $2/mile invariant at 3,451', () => {
  const seeded = require('../static/data/robotaxi-cash.json');
  assert.ok(Number(seeded.schemaVersion) >= 2);
  assert.strictEqual(seeded.fleet.tracked, 3451);
  assert.strictEqual(seeded.fleet.texasDmv, 2862);
  assert.strictEqual(seeded.cash.usdPerMile, 2);
  assert.strictEqual(seeded.cash.dailyCash, 690200);
  assert.strictEqual(seeded.cash.annualCash, 251923000);
  assert.strictEqual(
    seeded.cash.dailyCash,
    seeded.fleet.tracked * seeded.cash.milesPerDay * 2
  );
  assert.strictEqual(
    seeded.fleet.markets.reduce((s, m) => s + m.tracked, 0),
    3451
  );
  assert.ok(seeded.fleet.texasDmv >= 1500);
  assert.ok(Array.isArray(seeded.history.texasDmv));
  assert.ok(seeded.history.texasDmv.length >= 2);
});

if (!process.exitCode) {
  console.log(`\n${passed} tests passed`);
}
