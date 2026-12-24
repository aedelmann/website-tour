/**
 * Hydrate Tesla robotaxi cash page from /api/robotaxi-cash.
 * Falls back to Hugo markup numbers if the snapshot is missing.
 * Source attribution: https://robotaxitracker.com
 */
(function () {
  'use strict';

  var USD_PER_MILE = 2;
  var state = {
    data: null,
    scenario: 'base',
    milesPerDay: 100,
  };

  function formatInt(n) {
    return Math.round(Number(n) || 0).toLocaleString('en-US');
  }

  function formatMoney(n) {
    var v = Math.round(Number(n) || 0);
    return '$' + v.toLocaleString('en-US');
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
      monthlyCash: dailyCash * 30,
      annualCash: dailyCash * 365,
    };
  }

  function project(fleet, months, monthlyRate, milesPerDay) {
    var f = fleet * Math.pow(1 + monthlyRate, months);
    var c = cashFromFleet(f, milesPerDay);
    return {
      fleet: Math.round(f),
      annualCash: c.annualCash,
      dailyCash: c.dailyCash,
    };
  }

  function scenarioRate(data, id) {
    var sc = data && data.projections && data.projections.scenarios && data.projections.scenarios[id];
    return sc ? sc.monthlyRate : id === 'aggressive' ? 0.4 : id === 'conservative' ? 0.15 : 0.25;
  }

  function renderCash() {
    var data = state.data;
    if (!data || !data.fleet) return;
    var fleet = data.fleet.tracked || data.fleet.texasDmv || 0;
    var c = cashFromFleet(fleet, state.milesPerDay);
    var cumMiles =
      data.miles && typeof data.miles.estimatedCumulative === 'number'
        ? data.miles.estimatedCumulative
        : data.cash && data.cash.cumulativeMiles;
    var cumCash = cumMiles != null ? cumMiles * USD_PER_MILE : null;

    setText('[data-rtx="mpd-label"]', formatInt(state.milesPerDay));
    setText('[data-rtx="daily-miles"]', formatInt(c.dailyMiles));
    setText('[data-rtx="daily-cash-fmt"]', formatMoney(c.dailyCash));
    setText('[data-rtx="monthly-cash-fmt"]', formatMoney(c.monthlyCash));
    setText('[data-rtx="annual-cash-fmt"]', formatMoney(c.annualCash));
    if (cumCash != null) setText('[data-rtx="cumulative-cash-fmt"]', formatMoney(cumCash));

    setText('[data-rtx="daily-cash"]', formatInt(c.dailyCash));
    setText('[data-rtx="annual-cash"]', formatInt(c.annualCash));

    var rate = scenarioRate(data, state.scenario);
    [6, 12, 18].forEach(function (m) {
      var p = project(fleet, m, rate, state.milesPerDay);
      setText('[data-rtx="m' + m + '-fleet"]', formatInt(p.fleet));
      setText('[data-rtx="m' + m + '-annual"]', formatInt(p.annualCash));
    });

    drawChart();
  }

  function renderMarkets(markets) {
    var root = document.querySelector('[data-rtx="markets-bars"]');
    if (!root || !Array.isArray(markets) || !markets.length) return;
    var max = 0;
    markets.forEach(function (m) {
      if (m.tracked > max) max = m.tracked;
    });
    if (max <= 0) max = 1;
    var html = '';
    markets
      .slice()
      .sort(function (a, b) {
        return (b.tracked || 0) - (a.tracked || 0);
      })
      .forEach(function (m, i) {
        var pct = Math.max(4, Math.round((m.tracked / max) * 100));
        html +=
          '<div class="rtx-market-row" style="--delay:' +
          (0.05 + i * 0.04).toFixed(2) +
          's">' +
          '<div class="rtx-market-name">' +
          escapeHtml(m.name) +
          '</div>' +
          '<div class="rtx-market-track"><div class="rtx-market-bar" style="--w:' +
          pct +
          '%"></div></div>' +
          '<div class="rtx-market-n">' +
          formatInt(m.tracked) +
          '</div></div>';
      });
    root.innerHTML = html;
    requestAnimationFrame(function () {
      root.querySelectorAll('.rtx-market-bar').forEach(function (el) {
        el.classList.add('is-grown');
      });
    });
  }

  function drawChart() {
    var canvas = document.getElementById('rtxGrowthChart');
    var data = state.data;
    if (!canvas || !data) return;
    var ctx = canvas.getContext('2d');
    var dpr = window.devicePixelRatio || 1;
    var cssW = canvas.clientWidth || 800;
    var cssH = canvas.clientHeight || 360;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    var hist = (data.history && data.history.texasDmv) || [];
    var fleet0 = data.fleet.tracked || data.fleet.texasDmv || 0;
    var rate = scenarioRate(data, state.scenario);
    var now = Date.now();
    var points = hist
      .filter(function (p) {
        return p.at && p.texasDmv;
      })
      .map(function (p) {
        return { t: Date.parse(p.at), y: p.texasDmv, kind: 'hist' };
      });

    // Anchor projection from "now" using tracked fleet
    var milestones = [6, 12, 18].map(function (m) {
      var f = Math.round(fleet0 * Math.pow(1 + rate, m));
      return {
        t: now + m * 30.44 * 86400000,
        y: f,
        kind: 'proj',
        label: '+' + m + 'm',
      };
    });

    // Smooth monthly projection curve (18 months)
    var curve = [{ t: now, y: fleet0, kind: 'proj' }];
    for (var i = 1; i <= 18; i++) {
      curve.push({
        t: now + i * 30.44 * 86400000,
        y: fleet0 * Math.pow(1 + rate, i),
        kind: 'proj',
      });
    }

    var all = points.concat(curve);
    if (!all.length) return;
    var tMin = all[0].t;
    var tMax = all[all.length - 1].t;
    var yMax = 0;
    all.forEach(function (p) {
      if (p.y > yMax) yMax = p.y;
    });
    yMax *= 1.12;
    if (yMax <= 0) yMax = 1;

    var pad = { l: 54, r: 18, t: 24, b: 36 };
    var w = cssW - pad.l - pad.r;
    var h = cssH - pad.t - pad.b;
    function x(t) {
      return pad.l + ((t - tMin) / (tMax - tMin || 1)) * w;
    }
    function y(v) {
      return pad.t + h - (v / yMax) * h;
    }

    // grid
    ctx.strokeStyle = 'rgba(120, 113, 108, 0.18)';
    ctx.lineWidth = 1;
    for (var g = 0; g <= 4; g++) {
      var gy = pad.t + (h * g) / 4;
      ctx.beginPath();
      ctx.moveTo(pad.l, gy);
      ctx.lineTo(pad.l + w, gy);
      ctx.stroke();
      var val = yMax * (1 - g / 4);
      ctx.fillStyle = '#78716c';
      ctx.font = '11px "Plus Jakarta Sans", system-ui, sans-serif';
      ctx.textAlign = 'right';
      ctx.fillText(formatInt(val), pad.l - 8, gy + 4);
    }

    // historical area + line
    if (points.length) {
      var grad = ctx.createLinearGradient(0, pad.t, 0, pad.t + h);
      grad.addColorStop(0, 'rgba(180, 83, 9, 0.28)');
      grad.addColorStop(1, 'rgba(180, 83, 9, 0.02)');
      ctx.beginPath();
      points.forEach(function (p, idx) {
        var px = x(p.t);
        var py = y(p.y);
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.lineTo(x(points[points.length - 1].t), y(0));
      ctx.lineTo(x(points[0].t), y(0));
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.beginPath();
      points.forEach(function (p, idx) {
        var px = x(p.t);
        var py = y(p.y);
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.strokeStyle = '#b45309';
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }

    // projection curve
    ctx.beginPath();
    curve.forEach(function (p, idx) {
      var px = x(p.t);
      var py = y(p.y);
      if (idx === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.setLineDash([7, 6]);
    ctx.strokeStyle = '#0d9488';
    ctx.lineWidth = 2.25;
    ctx.stroke();
    ctx.setLineDash([]);

    // milestone dots
    var colors = { '+6m': '#4d7c5a', '+12m': '#0d9488', '+18m': '#b45309' };
    milestones.forEach(function (m) {
      var px = x(m.t);
      var py = y(m.y);
      ctx.beginPath();
      ctx.arc(px, py, 6, 0, Math.PI * 2);
      ctx.fillStyle = colors[m.label] || '#0d9488';
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.fillStyle = '#1a1a1a';
      ctx.font = '600 11px "Plus Jakarta Sans", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(m.label, px, py - 12);
    });

    // x labels
    ctx.fillStyle = '#78716c';
    ctx.font = '11px "Plus Jakarta Sans", system-ui, sans-serif';
    ctx.textAlign = 'center';
    var labelTs = [tMin, now, tMax];
    labelTs.forEach(function (t) {
      var d = new Date(t);
      var label = d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
      ctx.fillText(label, x(t), cssH - 10);
    });
  }

  function hydrate(data) {
    if (!data || !data.fleet) return false;
    state.data = data;
    state.milesPerDay =
      (data.rates && data.rates.defaultMilesPerDay) ||
      (data.cash && data.cash.milesPerDay) ||
      100;
    state.scenario =
      (data.projections && data.projections.defaultScenario) || 'base';

    setText('[data-rtx="tracked"]', formatInt(data.fleet.tracked));
    setText('[data-rtx="tracked-pill"]', formatInt(data.fleet.tracked));
    setText('[data-rtx="markets"]', formatInt(data.fleet.activeMarkets || (data.fleet.markets || []).length));
    setText('[data-rtx="markets-pill"]', formatInt(data.fleet.activeMarkets || (data.fleet.markets || []).length));
    setText('[data-rtx="texas-dmv"]', formatInt(data.fleet.texasDmv));
    if (data.miles && data.miles.estimatedCumulative) {
      setText('[data-rtx="cum-miles"]', formatInt(data.miles.estimatedCumulative));
    }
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

    var slider = document.getElementById('rtxMilesPerDay');
    if (slider) slider.value = String(state.milesPerDay);

    document.querySelectorAll('.rtx-scenario').forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-scenario') === state.scenario);
    });

    renderMarkets(data.fleet.markets || []);
    renderCash();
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
        { threshold: 0.15 }
      );
      io.observe(el);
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

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  document.addEventListener('DOMContentLoaded', function () {
    var slider = document.getElementById('rtxMilesPerDay');
    if (slider) {
      slider.addEventListener('input', function () {
        state.milesPerDay = Number(slider.value) || 100;
        renderCash();
      });
    }

    document.querySelectorAll('.rtx-scenario').forEach(function (btn) {
      btn.addEventListener('click', function () {
        state.scenario = btn.getAttribute('data-scenario') || 'base';
        document.querySelectorAll('.rtx-scenario').forEach(function (b) {
          b.classList.toggle('is-active', b === btn);
        });
        renderCash();
      });
    });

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
        // Refresh count targets from live data
        document.querySelectorAll('.rtx-count[data-rtx="tracked"]').forEach(function (el) {
          el.setAttribute('data-count', String(data.fleet.tracked || 0));
          el.removeAttribute('data-counted');
        });
        document.querySelectorAll('.rtx-count[data-rtx="daily-cash"]').forEach(function (el) {
          el.setAttribute('data-count', String(Math.round((data.cash && data.cash.dailyCash) || 0)));
          el.removeAttribute('data-counted');
        });
        document.querySelectorAll('.rtx-count[data-rtx="annual-cash"]').forEach(function (el) {
          el.setAttribute('data-count', String(Math.round((data.cash && data.cash.annualCash) || 0)));
          el.removeAttribute('data-counted');
        });
        document.querySelectorAll('.rtx-count[data-rtx="markets"]').forEach(function (el) {
          el.setAttribute('data-count', String(data.fleet.activeMarkets || 0));
          el.removeAttribute('data-counted');
        });
        initRevealAndCounts();
      })
      .catch(function () {
        // Keep Hugo-seeded markup; still wire interactions with fallback math
        state.data = {
          fleet: { tracked: 2117, texasDmv: 2862, activeMarkets: 8, markets: [] },
          rates: { defaultMilesPerDay: 100, usdPerMile: 2 },
          miles: { estimatedCumulative: 7000000 },
          history: { texasDmv: [] },
          projections: {
            defaultScenario: 'base',
            scenarios: {
              conservative: { monthlyRate: 0.15 },
              base: { monthlyRate: 0.25 },
              aggressive: { monthlyRate: 0.4 },
            },
          },
        };
        initRevealAndCounts();
        drawChart();
      });
  });
})();
