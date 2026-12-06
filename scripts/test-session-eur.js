#!/usr/bin/env node
/**
 * Unit tests for Supercharger session → EUR conversion.
 * Run: node scripts/test-session-eur.js
 */

const {
  convertAmountToEur,
  eurBaseRateOnOrBefore,
  aggregateSnapshot,
  indexPriorSessionFx,
  STATIC_EUR_RATES,
} = require('../netlify/functions/_lib/tesla.js');

let passed = 0;
let failed = 0;

function assert(cond, msg) {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${msg}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${msg}`);
  }
}

function assertEq(actual, expected, msg) {
  assert(
    Object.is(actual, expected),
    `${msg} (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`
  );
}

function assertClose(actual, expected, tol, msg) {
  assert(
    Math.abs(actual - expected) <= tol,
    `${msg} (got ${actual}, expected ~${expected} ±${tol})`
  );
}

/** Frankfurter-shaped fixture around the Czech Dec 2026 sessions. */
const RATES = {
  '2026-12-03': { CZK: 24.331, CHF: 0.9187, GBP: 0.834, USD: 1.0827 },
  '2026-12-04': { CZK: 24.398, CHF: 0.9223, GBP: 0.83413, USD: 1.0801 },
};

console.log('eurBaseRateOnOrBefore');
assertEq(eurBaseRateOnOrBefore(RATES, '2026-12-03', 'CZK'), 24.331, 'exact business day');
assertEq(
  eurBaseRateOnOrBefore(RATES, '2026-12-06', 'CZK'),
  24.398,
  'weekend falls back to prior ECB day'
);
assertEq(eurBaseRateOnOrBefore(RATES, '2026-11-01', 'CZK'), null, 'before series → null');

console.log('\nconvertAmountToEur');
{
  const r = convertAmountToEur(100, 'EUR', '2026-12-03', RATES, null);
  assertEq(r.costEur, 100, 'EUR identity amount');
  assertEq(r.fxRate, 1, 'EUR identity rate');
  assertEq(r.fxSource, 'identity', 'EUR identity source');
}
{
  // Vestec 316.70 CZK on 5 Dec → rate from 4 Dec (24.398)
  const r = convertAmountToEur(316.7, 'CZK', '2026-12-05', RATES, null);
  assertEq(r.fxSource, 'ecb', 'Vestec uses ECB');
  assertClose(r.costEur, 316.7 / 24.398, 0.02, 'Vestec ≈ €12.98');
  assertClose(r.fxRate, 1 / 24.398, 1e-6, 'Vestec fxRate');
}
{
  // Jamné 483.99 CZK on 3 Dec
  const r = convertAmountToEur(483.99, 'CZK', '2026-12-03', RATES, null);
  assertEq(r.fxSource, 'ecb', 'Jamné uses ECB');
  assertClose(r.costEur, 483.99 / 24.331, 0.02, 'Jamné ≈ €19.89');
}
{
  const r = convertAmountToEur(50, 'CHF', '2026-12-03', RATES, null);
  assertEq(r.fxSource, 'ecb', 'CHF uses ECB');
  assertClose(r.costEur, 50 / 0.9187, 0.02, 'CHF → EUR');
}
{
  const r = convertAmountToEur(40, 'GBP', '2026-12-04', RATES, null);
  assertEq(r.fxSource, 'ecb', 'GBP uses ECB');
  assertClose(r.costEur, 40 / 0.83413, 0.02, 'GBP → EUR');
}
{
  // No rates → static fallback
  const r = convertAmountToEur(244, 'CZK', '2026-12-03', {}, null);
  assertEq(r.fxSource, 'static', 'static fallback when no ECB');
  assertClose(r.costEur, 244 / STATIC_EUR_RATES.CZK, 0.02, 'static CZK');
}
{
  const prior = { costEur: 12.5, fxRate: 0.04, fxSource: 'ecb' };
  const r = convertAmountToEur(312.5, 'CZK', '2026-12-03', {}, prior);
  assertEq(r.fxSource, 'prior', 'reuses prior when API empty');
  assertEq(r.costEur, 12.5, 'prior costEur');
}

console.log('\naggregateSnapshot — mixed currencies (no false EUR sum)');
(async () => {
  const sessions = [
    {
      siteLocationName: 'Vestec, Czech Republic',
      chargeStartDateTime: '2026-12-05T10:00:00+01:00',
      chargeStopDateTime: '2026-12-05T10:30:00+01:00',
      energyUsed: 40,
      chargeCost: 316.7,
      currencyCode: 'CZK',
      siteEntryLocation: { latitude: 49.9898675, longitude: 14.4904512 },
    },
    {
      siteLocationName: 'Jamné, Czech Republic',
      chargeStartDateTime: '2026-12-03T12:00:00+01:00',
      chargeStopDateTime: '2026-12-03T12:40:00+01:00',
      energyUsed: 55,
      chargeCost: 483.99,
      currencyCode: 'CZK',
      siteEntryLocation: { latitude: 49.4281838, longitude: 15.7014127 },
    },
    {
      siteLocationName: 'Basel, Switzerland',
      chargeStartDateTime: '2026-12-04T09:00:00+01:00',
      chargeStopDateTime: '2026-12-04T09:25:00+01:00',
      energyUsed: 30,
      chargeCost: 25,
      currencyCode: 'CHF',
      siteEntryLocation: { latitude: 47.56, longitude: 7.59 },
    },
    {
      siteLocationName: 'Madrid, Spain',
      chargeStartDateTime: '2026-12-04T18:00:00+01:00',
      chargeStopDateTime: '2026-12-04T18:20:00+01:00',
      energyUsed: 20,
      chargeCost: 12.5,
      currencyCode: 'EUR',
      siteEntryLocation: { latitude: 40.4, longitude: -3.7 },
    },
  ];

  const snap = await aggregateSnapshot(sessions, { test: true }, { ratesByDate: RATES });

  assertEq(snap.totals.currency, 'EUR', 'totals currency EUR');
  const naiveSum = 316.7 + 483.99 + 25 + 12.5; // 838.19 — the bug
  assert(snap.totals.spent < 100, `converted total far below naive ${naiveSum}`);
  assert(snap.totals.spent > 50, 'converted total in a sane EUR range');

  const expected =
    Math.round((316.7 / 24.398) * 100) / 100 +
    Math.round((483.99 / 24.331) * 100) / 100 +
    Math.round((25 / 0.9223) * 100) / 100 +
    12.5;
  assertClose(snap.totals.spent, expected, 0.05, 'totals.spent matches converted sum');

  const dec = snap.months.find((m) => m.key === '2026-12');
  assert(dec, 'December month bucket exists');
  assertEq(dec.currency, 'EUR', 'month currency EUR');
  assertClose(dec.spent, expected, 0.05, 'December spent is EUR sum not CZK');

  const vestec = snap.sites.find((s) => /Vestec/i.test(s.name));
  assert(vestec, 'Vestec site present');
  assertEq(vestec.currency, 'EUR', 'site spent currency EUR');
  assertEq(vestec.sessions[0].currency, 'CZK', 'session keeps CZK');
  assertEq(vestec.sessions[0].spent, 316.7, 'session keeps original spent');
  assert(typeof vestec.sessions[0].costEur === 'number', 'session has costEur');
  assert(typeof vestec.sessions[0].fxRate === 'number', 'session has fxRate');
  assertEq(vestec.sessions[0].fxSource, 'ecb', 'session fxSource ecb');

  // Prior reuse path
  const priorIndexed = indexPriorSessionFx(snap);
  assert(priorIndexed.size >= 4, 'prior index has sessions');
  const priorSnap = await aggregateSnapshot(sessions, {}, { ratesByDate: {}, prior: snap });
  const v2 = priorSnap.sites.find((s) => /Vestec/i.test(s.name));
  assertEq(v2.sessions[0].fxSource, 'prior', 'second pass reuses prior without ECB');
  assertEq(v2.sessions[0].costEur, vestec.sessions[0].costEur, 'prior costEur matches');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
