#!/usr/bin/env node
/**
 * Unit tests for Nominatim Supercharger hit scoring.
 * Run: node scripts/test-nominatim-score.js
 *
 * Fixtures mirror live Nominatim responses (as of 2026-12-06) that previously
 * left Vestec and Jamné without map pins.
 */

const {
  parseTeslaSiteName,
  scoreNominatimHit,
  pickBestNominatimHit,
  countriesMatch,
  foldGeoText,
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
  const ok = Object.is(actual, expected);
  assert(ok, `${msg} (got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)})`);
}

function assertGt(actual, threshold, msg) {
  assert(actual > threshold, `${msg} (got ${actual}, expected > ${threshold})`);
}

// --- Fixtures (Nominatim-shaped) ---

/** Vestec Supercharger — English country is "Czechia", Tesla says "Czech Republic". */
const VESTEC_HIT = {
  lat: '49.9898675',
  lon: '14.4904512',
  class: 'amenity',
  type: 'charging_station',
  name: 'Tesla Supercharger',
  display_name:
    'Tesla Supercharger, 1555, Vídeňská, Vestec, okres Praha-západ, Středočeský kraj, 252 42, Czechia',
  address: {
    amenity: 'Tesla Supercharger',
    house_number: '1555',
    road: 'Vídeňská',
    village: 'Vestec',
    county: 'okres Praha-západ',
    state: 'Středočeský kraj',
    postcode: '252 42',
    country: 'Czechia',
    country_code: 'cz',
  },
};

/** Jamné Supercharger — city only in display_name / address, not in POI name. */
const JAMNE_HIT = {
  lat: '49.4281838',
  lon: '15.7014127',
  class: 'amenity',
  type: 'charging_station',
  name: 'Tesla Supercharger',
  display_name:
    'Tesla Supercharger, Jamné, okres Jihlava, Kraj Vysočina, Jihovýchod, 588 24, Czechia',
  address: {
    amenity: 'Tesla Supercharger',
    village: 'Jamné',
    county: 'okres Jihlava',
    state: 'Kraj Vysočina',
    postcode: '588 24',
    country: 'Czechia',
    country_code: 'cz',
  },
};

/** Known-good Spain hit (city in name + matching country). */
const SALAMANCA_HIT = {
  lat: '40.9688',
  lon: '-5.6631',
  class: 'amenity',
  type: 'charging_station',
  name: 'Tesla Supercharger Salamanca',
  display_name: 'Tesla Supercharger Salamanca, Salamanca, Castile and León, Spain',
  address: {
    amenity: 'Tesla Supercharger Salamanca',
    city: 'Salamanca',
    state: 'Castile and León',
    country: 'Spain',
    country_code: 'es',
  },
};

/** Wrong-country distractor: same city name pattern, different country. */
const VESTEC_US_DISTRACTOR = {
  lat: '41.9',
  lon: '-88.0',
  class: 'amenity',
  type: 'charging_station',
  name: 'Tesla Supercharger',
  display_name: 'Tesla Supercharger, Vestec Road, Illinois, United States',
  address: {
    amenity: 'Tesla Supercharger',
    road: 'Vestec Road',
    state: 'Illinois',
    country: 'United States',
    country_code: 'us',
  },
};

console.log('countriesMatch');
assert(
  countriesMatch('Czech Republic', 'Czechia', 'cz', foldGeoText('… Czechia')),
  'Czech Republic ↔ Czechia / cz'
);
assert(
  countriesMatch('Turkey', 'Türkiye', 'tr', foldGeoText('… Türkiye')),
  'Turkey ↔ Türkiye / tr'
);
assert(
  countriesMatch('Netherlands', 'The Netherlands', 'nl', ''),
  'Netherlands ↔ The Netherlands'
);
assert(
  countriesMatch('UK', 'United Kingdom', 'gb', ''),
  'UK ↔ United Kingdom / gb'
);
assert(
  !countriesMatch('Czech Republic', 'United States', 'us', foldGeoText('… United States')),
  'Czech Republic does not match United States'
);

console.log('\nparseTeslaSiteName');
{
  const p = parseTeslaSiteName('Vestec, Czech Republic');
  assertEq(p.city, 'Vestec', 'Vestec city');
  assertEq(p.country, 'Czech Republic', 'Vestec country');
}
{
  const p = parseTeslaSiteName('Jamné, Czech Republic');
  assertEq(p.city, 'Jamné', 'Jamné city (diacritic preserved in parse)');
  assertEq(foldGeoText(p.city), 'jamne', 'Jamné folds diacritics');
}

console.log('\nscoreNominatimHit — Vestec (country alias)');
{
  const parsed = parseTeslaSiteName('Vestec, Czech Republic');
  const score = scoreNominatimHit(VESTEC_HIT, parsed);
  assertGt(score, 0, 'Vestec Czechia hit accepted');
  const coords = pickBestNominatimHit([VESTEC_HIT, VESTEC_US_DISTRACTOR], parsed);
  assert(coords != null, 'pickBest returns Vestec coords');
  assertEq(coords && coords.lat, 49.9898675, 'Vestec lat');
  assertEq(coords && coords.lng, 14.4904512, 'Vestec lng');
}

console.log('\nscoreNominatimHit — Jamné (city in address/display only)');
{
  const parsed = parseTeslaSiteName('Jamné, Czech Republic');
  const score = scoreNominatimHit(JAMNE_HIT, parsed);
  assertGt(score, 0, 'Jamné hit accepted via address/display city');
  const coords = pickBestNominatimHit([JAMNE_HIT], parsed);
  assert(coords != null, 'pickBest returns Jamné coords');
  assertEq(coords && coords.lat, 49.4281838, 'Jamné lat');
  assertEq(coords && coords.lng, 15.7014127, 'Jamné lng');
}

console.log('\nscoreNominatimHit — Salamanca (existing passing case)');
{
  const parsed = parseTeslaSiteName('Salamanca, Spain');
  const score = scoreNominatimHit(SALAMANCA_HIT, parsed);
  assertGt(score, 0, 'Salamanca still scores positively');
  const coords = pickBestNominatimHit([SALAMANCA_HIT], parsed);
  assert(coords != null, 'Salamanca coords returned');
  assertEq(coords && coords.lat, 40.9688, 'Salamanca lat');
}

console.log('\nscoreNominatimHit — reject wrong country (no false positive)');
{
  const parsed = parseTeslaSiteName('Vestec, Czech Republic');
  assertEq(scoreNominatimHit(VESTEC_US_DISTRACTOR, parsed), -1, 'US distractor rejected for Czech Vestec');
}
{
  const parsed = parseTeslaSiteName('Salamanca, Spain');
  const czechHitMislabelled = {
    ...JAMNE_HIT,
    // Pretend a Spanish query somehow got a Czech POI without Spain in address
  };
  assertEq(
    scoreNominatimHit(czechHitMislabelled, parsed),
    -1,
    'Czech hit rejected for Salamanca, Spain'
  );
}
{
  // Non-charger with city only weakly in display must still fail strongCity gate
  const weak = {
    lat: '40.0',
    lon: '-5.0',
    class: 'place',
    type: 'province',
    name: 'Province of Salamanca',
    display_name: 'Province of Salamanca, Castile and León, Spain',
    address: { state: 'Castile and León', country: 'Spain', country_code: 'es' },
  };
  assertEq(
    scoreNominatimHit(weak, parseTeslaSiteName('Salamanca, Spain')),
    -1,
    'province-only hit still rejected (no false strong city)'
  );
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
