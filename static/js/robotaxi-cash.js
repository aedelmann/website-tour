/**
 * Tesla robotaxi cash — focused 24-month view.
 * Observed WoW fleet growth tapers toward a 1.5%/wk floor (excess halves every 6 months).
 * Revenue = fleet × Tesla-cross-checked mi/day × $2/mile.
 */
(function () {
  'use strict';

  var USD_PER_MILE = 2;
  var MILESTONE_MONTHS = [6, 12, 18, 24];
  var WEEKS_BY_MONTH = { 6: 26, 12: 52, 18: 78, 24: 104 };
  var TAPER_HALF_LIFE_WEEKS = 26;
  var TAPER_GROWTH_FLOOR = 0.015;
  var FALLBACK_MPD = 86.3;
  var FALLBACK_FLEET = 3451;

  var state = {
    data: null,
    milesPerDay: FALLBACK_MPD,
    weeklyGrowthPct: null,
    chartPoints: [],
    hoverIndex: -1,
  };

  function formatInt(n) {
    return Math.round(Number(n) || 0).toLocaleString('en-US');
  }

  function formatMpd(n) {
    var v = Number(n);
    if (!Number.isFinite(v)) return '—';
    var rounded = Math.round(v * 10) / 10;
    return rounded.toLocaleString('en-US', {
      minimumFractionDigits: Number.isInteger(rounded) ? 0 : 1,
      maximumFractionDigits: 1,
    });
  }

  function formatPct(n, digits) {
    var v = Number(n);
    if (!Number.isFinite(v)) return '—';
    var d = digits == null ? 1 : digits;
    return v.toLocaleString('en-US', {
      minimumFractionDigits: d,
      maximumFractionDigits: d,
    });
  }

  /** Compact money for large run-rates; full locale below $1M. */
  function formatMoneyCompact(n) {
    var v = Number(n);
    if (!Number.isFinite(v)) return '—';
    var abs = Math.abs(v);
    var sign = v < 0 ? '-' : '';
    if (abs >= 1e12) return sign + '$' + trimDec(abs / 1e12) + 'T';
    if (abs >= 1e9) return sign + '$' + trimDec(abs / 1e9) + 'B';
    if (abs >= 1e6) return sign + '$' + trimDec(abs / 1e6) + 'M';
    return sign + '$' + Math.round(abs).toLocaleString('en-US');
  }

  function formatFleetCompact(n) {
    var v = Number(n);
    if (!Number.isFinite(v)) return '—';
    var abs = Math.abs(v);
    if (abs >= 1e9) return trimDec(abs / 1e9) + 'B';
    if (abs >= 1e6) return trimDec(abs / 1e6) + 'M';
    if (abs >= 1e5) return trimDec(abs / 1e3) + 'k';
    return Math.round(abs).toLocaleString('en-US');
  }

  function trimDec(n) {
    var s = n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2);
    return s.replace(/\.0+$/, '').replace(/(\.\d)0$/, '$1');
  }

  function setText(sel, text) {
    document.querySelectorAll(sel).forEach(function (el) {
      el.textContent = text;
    });
  }

  function cashFromFleet(fleet, milesPerDay) {
    var dailyMiles = fleet * milesPerDay;
    var dailyCash = dailyMiles * USD_PER_MILE;
    return {
      dailyMiles: dailyMiles,
      dailyCash: dailyCash,
      annualCash: dailyCash * 365,
    };
  }

  function monthsToWeeks(months) {
    if (WEEKS_BY_MONTH[months] != null) return WEEKS_BY_MONTH[months];
    return Math.round(months * (52 / 12));
  }

  function weeklyPctToDecimal(pct) {
    return Number(pct) / 100;
  }

  function growthFloor(g0) {
    var g = Number(g0);
    if (!Number.isFinite(g) || g < 0) return 0;
    return Math.min(TAPER_GROWTH_FLOOR, g);
  }

  /** g(w) = gFloor + (g0 - gFloor) * 0.5^(w / 26); w=0 → g0 */
  function taperedWeeklyRate(g0, week) {
    var g = Number(g0);
    var w = Number(week);
    if (!Number.isFinite(g) || w === 0) return g;
    var floor = growthFloor(g);
    return floor + (g - floor) * Math.pow(0.5, w / TAPER_HALF_LIFE_WEEKS);
  }

  /**
   * Week-by-week tapered projection. Matches netlify/functions/_lib/robotaxi.js.
   */
  function projectTapered(fleet0, g0Decimal, weeks, milesPerDay) {
    var floor = growthFloor(g0Decimal);
    var f = fleet0;
    var rate = g0Decimal;
    for (var w = 1; w <= weeks; w++) {
      rate = floor + (g0Decimal - floor) * Math.pow(0.5, w / TAPER_HALF_LIFE_WEEKS);
      f *= 1 + rate;
    }
    var fleetRounded = Math.round(f);
    var c = cashFromFleet(fleetRounded, milesPerDay);
    return {
      fleet: fleetRounded,
      weeks: weeks,
      weeklyRate: rate,
      weeklyPct: rate * 100,
      annualCash: c.annualCash,
      dailyCash: c.dailyCash,
    };
  }

  function project(fleet, months, weeklyPct, milesPerDay) {
    var weeks = monthsToWeeks(months);
    return projectTapered(fleet, weeklyPctToDecimal(weeklyPct), weeks, milesPerDay);
  }

  function crossCheckedRate(data) {
    if (data && data.rates && data.rates.crossCheckedMilesPerDay != null) {
      return Number(data.rates.crossCheckedMilesPerDay);
    }
    if (
      data &&
      data.teslaOfficial &&
      data.teslaOfficial.pace &&
      data.teslaOfficial.pace.impliedMilesPerRobotaxiDay != null
    ) {
      return Number(data.teslaOfficial.pace.impliedMilesPerRobotaxiDay);
    }
    if (data && data.rates && data.rates.defaultMilesPerDay != null) {
      return Number(data.rates.defaultMilesPerDay);
    }
    return FALLBACK_MPD;
  }

  /**
   * Actual observed WoW % from the snapshot (preferred), else compute from
   * weekly-bucketed TxDMV history so the page never falls back to a preset.
   */
  function observedWeeklyPct(data) {
    if (data && data.projections && data.projections.observedWeeklyGrowth != null) {
      return Number(data.projections.observedWeeklyGrowth) * 100;
    }
    if (data && data.history && data.history.observedWeeklyGrowth != null) {
      return Number(data.history.observedWeeklyGrowth) * 100;
    }
    return computeWowFromSeries((data && data.history && data.history.texasDmv) || []);
  }

  function isoWeekKey(iso) {
    var d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    var day = d.getUTCDay() || 7;
    var thursday = new Date(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + (4 - day))
    );
    var yearStart = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 1));
    var week = Math.ceil((((thursday - yearStart) / 86400000) + 1) / 7);
    return thursday.getUTCFullYear() + '-W' + String(week).padStart(2, '0');
  }

  function computeWowFromSeries(series) {
    if (!Array.isArray(series) || series.length < 2) return null;
    var byWeek = {};
    var keys = [];
    series.forEach(function (p) {
      if (!p || !p.at || !(p.texasDmv > 0)) return;
      var key = isoWeekKey(p.at);
      if (!key) return;
      if (!byWeek[key]) keys.push(key);
      byWeek[key] = Number(p.texasDmv);
    });
    keys.sort();
    if (keys.length >= 3) {
      var logSum = 0;
      var n = 0;
      for (var i = 1; i < keys.length; i++) {
        var prev = byWeek[keys[i - 1]];
        var next = byWeek[keys[i]];
        if (prev > 0 && next > 0) {
          logSum += Math.log(next / prev);
          n += 1;
        }
      }
      if (n > 0) return (Math.exp(logSum / n) - 1) * 100;
    }
    if (keys.length >= 2) {
      var first = byWeek[keys[0]];
      var last = byWeek[keys[keys.length - 1]];
      var t0 = Date.parse(series.find(function (p) { return isoWeekKey(p.at) === keys[0]; }).at);
      var t1 = Date.parse(
        series
          .slice()
          .reverse()
          .find(function (p) {
            return isoWeekKey(p.at) === keys[keys.length - 1];
          }).at
      );
      if (!(t1 > t0) || !(first > 0) || !(last > 0)) return null;
      var days = (t1 - t0) / 86400000;
      if (days < 1) return null;
      return (Math.pow(last / first, 7 / days) - 1) * 100;
    }
    return null;
  }

  function milestoneFromApi(data, months) {
    var obs = data && data.projections && data.projections.observed;
    if (!obs || !Array.isArray(obs.milestones)) return null;
    for (var i = 0; i < obs.milestones.length; i++) {
      if (obs.milestones[i] && obs.milestones[i].months === months) return obs.milestones[i];
    }
    return null;
  }

  function renderAll() {
    var data = state.data;
    if (!data || !data.fleet) return;
    var fleet = data.fleet.tracked || data.fleet.texasDmv || 0;
    var wow = state.weeklyGrowthPct;
    var c = cashFromFleet(fleet, state.milesPerDay);
    var floorPct = wow == null ? null : growthFloor(weeklyPctToDecimal(wow)) * 100;

    setText('[data-rtx="tracked"]', formatInt(fleet));
    setText(
      '[data-rtx="observed-weekly"]',
      wow == null ? '—' : formatPct(wow, 1) + '%/wk'
    );
    setText(
      '[data-rtx="observed-weekly-inline"]',
      wow == null ? '—' : formatPct(wow, 1) + '%/wk'
    );
    setText(
      '[data-rtx="taper-floor"]',
      floorPct == null ? '1.5' : formatPct(floorPct, 1)
    );
    setText('[data-rtx="mpd-label"]', formatMpd(state.milesPerDay));
    setText('[data-rtx="annual-cash"]', formatInt(c.annualCash));
    setText('[data-rtx="daily-cash-fmt"]', formatMoneyCompact(c.dailyCash));

    MILESTONE_MONTHS.forEach(function (m) {
      if (wow == null) {
        setText('[data-rtx="m' + m + '-fleet"]', '—');
        setText('[data-rtx="m' + m + '-annual"]', '—');
        setText('[data-rtx="m' + m + '-daily"]', '—');
        setText('[data-rtx="m' + m + '-wow"]', '—');
        return;
      }
      var api = milestoneFromApi(data, m);
      var p =
        api && api.fleet != null
          ? {
              fleet: api.fleet,
              annualCash: api.annualCash,
              dailyCash: api.dailyCash,
              weeklyPct: Number(api.weeklyRate) * 100,
            }
          : project(fleet, m, wow, state.milesPerDay);
      setText('[data-rtx="m' + m + '-fleet"]', formatFleetCompact(p.fleet));
      setText('[data-rtx="m' + m + '-annual"]', formatMoneyCompact(p.annualCash).replace(/^\$/, ''));
      setText('[data-rtx="m' + m + '-daily"]', formatMoneyCompact(p.dailyCash));
      setText(
        '[data-rtx="m' + m + '-wow"]',
        formatPct(p.weeklyPct != null ? p.weeklyPct : p.weeklyRate * 100, 1) + '%/wk'
      );
    });

    drawChart();
  }

  function buildChartPoints(fleet0, g0Decimal, milesPerDay) {
    var now = Date.now();
    var points = [];
    var floor = growthFloor(g0Decimal);
    var f = fleet0;
    for (var w = 0; w <= 104; w++) {
      var rate = g0Decimal;
      if (w > 0) {
        rate = floor + (g0Decimal - floor) * Math.pow(0.5, w / TAPER_HALF_LIFE_WEEKS);
        f *= 1 + rate;
      }
      var fleetRounded = Math.round(f);
      var cash = cashFromFleet(fleetRounded, milesPerDay);
      points.push({
        week: w,
        t: now + w * 7 * 86400000,
        fleet: fleetRounded,
        fleetExact: f,
        weeklyRate: rate,
        weeklyPct: rate * 100,
        annualCash: cash.annualCash,
        dailyCash: cash.dailyCash,
        months: w / (52 / 12),
        milestone: w === 26 || w === 52 || w === 78 || w === 104 ? w / (52 / 12) : null,
      });
    }
    return points;
  }

  function drawChart() {
    var canvas = document.getElementById('rtxGrowthChart');
    var data = state.data;
    if (!canvas || !data || state.weeklyGrowthPct == null) return;
    var ctx = canvas.getContext('2d');
    var dpr = window.devicePixelRatio || 1;
    var cssW = canvas.clientWidth || 900;
    var cssH = canvas.clientHeight || 420;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    var fleet0 = data.fleet.tracked || data.fleet.texasDmv || 0;
    var g0 = weeklyPctToDecimal(state.weeklyGrowthPct);
    var points = buildChartPoints(fleet0, g0, state.milesPerDay);
    state.chartPoints = points;

    var fleetMax = points[points.length - 1].fleet * 1.08;
    var revMax = points[points.length - 1].annualCash * 1.08;
    if (fleetMax <= 0) fleetMax = 1;
    if (revMax <= 0) revMax = 1;

    var pad = { l: 58, r: 64, t: 28, b: 40 };
    var wPlot = cssW - pad.l - pad.r;
    var h = cssH - pad.t - pad.b;

    function x(week) {
      return pad.l + (week / 104) * wPlot;
    }
    function yFleet(v) {
      return pad.t + h - (v / fleetMax) * h;
    }
    function yRev(v) {
      return pad.t + h - (v / revMax) * h;
    }

    // Grid + left axis (fleet)
    ctx.strokeStyle = 'rgba(120, 113, 108, 0.16)';
    ctx.lineWidth = 1;
    ctx.font = '11px "Plus Jakarta Sans", system-ui, sans-serif';
    for (var g = 0; g <= 4; g++) {
      var gy = pad.t + (h * g) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.l, gy);
      ctx.lineTo(pad.l + wPlot, gy);
      ctx.stroke();
      ctx.fillStyle = '#78716c';
      ctx.textAlign = 'right';
      ctx.fillText(formatFleetCompact((fleetMax * (4 - g)) / 4), pad.l - 8, gy + 4);
      ctx.textAlign = 'left';
      ctx.fillText(formatMoneyCompact((revMax * (4 - g)) / 4), pad.l + wPlot + 8, gy + 4);
    }

    // Axis labels
    ctx.fillStyle = '#57534e';
    ctx.font = '600 10px "Plus Jakarta Sans", system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.save();
    ctx.translate(16, pad.t + h / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText('Fleet', 0, 0);
    ctx.restore();
    ctx.save();
    ctx.translate(cssW - 14, pad.t + h / 2);
    ctx.rotate(Math.PI / 2);
    ctx.fillText('Annual run rate', 0, 0);
    ctx.restore();

    // Revenue area (behind)
    ctx.beginPath();
    points.forEach(function (p, idx) {
      var px = x(p.week);
      var py = yRev(p.annualCash);
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.lineTo(x(104), pad.t + h);
    ctx.lineTo(x(0), pad.t + h);
    ctx.closePath();
    ctx.fillStyle = 'rgba(13, 148, 136, 0.08)';
    ctx.fill();

    // Revenue line
    ctx.beginPath();
    points.forEach(function (p, idx) {
      if (idx === 0) ctx.moveTo(x(p.week), yRev(p.annualCash));
      else ctx.lineTo(x(p.week), yRev(p.annualCash));
    });
    ctx.strokeStyle = '#0d9488';
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 4]);
    ctx.stroke();
    ctx.setLineDash([]);

    // Fleet line
    ctx.beginPath();
    points.forEach(function (p, idx) {
      if (idx === 0) ctx.moveTo(x(p.week), yFleet(p.fleet));
      else ctx.lineTo(x(p.week), yFleet(p.fleet));
    });
    ctx.strokeStyle = '#b45309';
    ctx.lineWidth = 2.5;
    ctx.stroke();

    // Milestone markers
    var colors = { 6: '#4d7c5a', 12: '#0d9488', 18: '#b45309', 24: '#334155' };
    MILESTONE_MONTHS.forEach(function (m) {
      var weeks = monthsToWeeks(m);
      var p = points[weeks];
      if (!p) return;
      var px = x(p.week);
      var py = yFleet(p.fleet);
      ctx.beginPath();
      ctx.arc(px, py, 6, 0, Math.PI * 2);
      ctx.fillStyle = colors[m] || '#0d9488';
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#1a1a1a';
      ctx.font = '600 11px "Plus Jakarta Sans", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('+' + m + 'm', px, py - 12);
    });

    // Time labels
    ctx.fillStyle = '#78716c';
    ctx.font = '11px "Plus Jakarta Sans", system-ui, sans-serif';
    ctx.textAlign = 'center';
    [0, 26, 52, 78, 104].forEach(function (w) {
      var label = w === 0 ? 'Now' : '+' + w / (52 / 12) + ' mo';
      ctx.fillText(label, x(w), cssH - 12);
    });

    // Hover crosshair
    if (state.hoverIndex >= 0 && state.hoverIndex < points.length) {
      var hp = points[state.hoverIndex];
      var hx = x(hp.week);
      ctx.strokeStyle = 'rgba(28, 25, 23, 0.25)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, pad.t);
      ctx.lineTo(hx, pad.t + h);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(hx, yFleet(hp.fleet), 5, 0, Math.PI * 2);
      ctx.fillStyle = '#b45309';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(hx, yRev(hp.annualCash), 5, 0, Math.PI * 2);
      ctx.fillStyle = '#0d9488';
      ctx.fill();
    }
  }

  function updateTooltip(clientX, clientY) {
    var tip = document.getElementById('rtxChartTooltip');
    var canvas = document.getElementById('rtxGrowthChart');
    if (!tip || !canvas || !state.chartPoints.length) return;
    var rect = canvas.getBoundingClientRect();
    var padL = 58;
    var padR = 64;
    var wPlot = rect.width - padL - padR;
    var relX = clientX - rect.left - padL;
    var week = Math.round((relX / (wPlot || 1)) * 104);
    week = Math.max(0, Math.min(104, week));
    if (week !== state.hoverIndex) {
      state.hoverIndex = week;
      drawChart();
    }
    var p = state.chartPoints[week];
    if (!p) {
      tip.hidden = true;
      return;
    }
    var horizon =
      week === 0
        ? 'Now'
        : week % 26 === 0
          ? '+' + week / (52 / 12) + ' months'
          : 'Week ' + week;
    tip.hidden = false;
    tip.innerHTML =
      '<strong>' +
      horizon +
      '</strong><br>Fleet: ' +
      formatFleetCompact(p.fleet) +
      '<br>Annual: ' +
      formatMoneyCompact(p.annualCash) +
      '<br>Daily: ' +
      formatMoneyCompact(p.dailyCash) +
      '<br>WoW: ' +
      formatPct(p.weeklyPct, 1) +
      '%/wk';
    var left = clientX - rect.left + 14;
    var top = clientY - rect.top - 12;
    if (left + 160 > rect.width) left = clientX - rect.left - 170;
    tip.style.left = left + 'px';
    tip.style.top = Math.max(8, top) + 'px';
  }

  function hydrate(data) {
    if (!data || !data.fleet) return false;
    state.data = data;
    state.milesPerDay = crossCheckedRate(data);
    state.weeklyGrowthPct = observedWeeklyPct(data);

    if (data.updatedAt) {
      var d = new Date(data.updatedAt);
      setText(
        '[data-rtx="updated"]',
        Number.isNaN(d.getTime())
          ? data.updatedAt
          : d.toLocaleString('en-GB', {
              day: 'numeric',
              month: 'short',
              year: 'numeric',
              hour: '2-digit',
              minute: '2-digit',
              timeZoneName: 'short',
            })
      );
    }

    renderAll();
    return true;
  }

  function initRevealAndCounts() {
    var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    document.querySelectorAll('.rtx-reveal').forEach(function (el) {
      if (reduce) {
        el.classList.add('is-visible');
        return;
      }
      var io = new IntersectionObserver(
        function (entries) {
          entries.forEach(function (e) {
            if (e.isIntersecting) {
              e.target.classList.add('is-visible');
              io.unobserve(e.target);
            }
          });
        },
        { threshold: 0.05, rootMargin: '0px 0px -40px 0px' }
      );
      io.observe(el);
    });
    // Short pages: reveal anything already near the viewport after paint.
    requestAnimationFrame(function () {
      document.querySelectorAll('.rtx-reveal:not(.is-visible)').forEach(function (el) {
        var r = el.getBoundingClientRect();
        if (r.top < window.innerHeight * 0.98) el.classList.add('is-visible');
      });
    });

    document.querySelectorAll('.rtx-count').forEach(function (el) {
      if (el.getAttribute('data-counted')) return;
      var target = Number(el.getAttribute('data-count') || el.textContent.replace(/,/g, ''));
      if (!Number.isFinite(target)) return;
      el.setAttribute('data-counted', '1');
      if (reduce) {
        el.textContent = formatInt(target);
        return;
      }
      var start = performance.now();
      var dur = 900;
      function tick(now) {
        var t = Math.min(1, (now - start) / dur);
        var eased = 1 - Math.pow(1 - t, 3);
        el.textContent = formatInt(target * eased);
        if (t < 1) requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    var canvas = document.getElementById('rtxGrowthChart');
    var tip = document.getElementById('rtxChartTooltip');
    if (canvas) {
      canvas.addEventListener('mousemove', function (e) {
        updateTooltip(e.clientX, e.clientY);
      });
      canvas.addEventListener('mouseleave', function () {
        state.hoverIndex = -1;
        if (tip) tip.hidden = true;
        drawChart();
      });
    }

    window.addEventListener('resize', function () {
      drawChart();
    });

    fetch('/api/robotaxi-cash', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (res) {
        if (!res.ok) throw new Error('no snapshot');
        return res.json();
      })
      .then(function (data) {
        hydrate(data);
        document.querySelectorAll('.rtx-count[data-rtx="tracked"]').forEach(function (el) {
          el.setAttribute('data-count', String(data.fleet.tracked || 0));
          el.removeAttribute('data-counted');
        });
        document.querySelectorAll('.rtx-count[data-rtx="annual-cash"]').forEach(function (el) {
          el.setAttribute(
            'data-count',
            String(Math.round((data.cash && data.cash.annualCash) || 0))
          );
          el.removeAttribute('data-counted');
        });
        initRevealAndCounts();
      })
      .catch(function () {
        state.data = {
          fleet: { tracked: FALLBACK_FLEET, texasDmv: 2862 },
          rates: {
            defaultMilesPerDay: FALLBACK_MPD,
            crossCheckedMilesPerDay: FALLBACK_MPD,
            usdPerMile: 2,
          },
          cash: { annualCash: 217409549, dailyCash: 595642.6 },
          history: {
            texasDmv: [],
            observedWeeklyGrowth: null,
          },
          projections: {
            defaultScenario: 'observed',
            compounding: 'weekly_tapered',
            observedWeeklyGrowth: null,
          },
        };
        // Fallback: try static seed for history so WoW still computes offline.
        fetch('/data/robotaxi-cash.json', { cache: 'no-store' })
          .then(function (r) {
            return r.ok ? r.json() : null;
          })
          .then(function (seed) {
            if (seed && seed.fleet) hydrate(seed);
            else {
              state.milesPerDay = FALLBACK_MPD;
              state.weeklyGrowthPct = null;
              renderAll();
            }
            initRevealAndCounts();
          })
          .catch(function () {
            renderAll();
            initRevealAndCounts();
          });
      });
  });
})();
