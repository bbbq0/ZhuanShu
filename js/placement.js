/* Component-placement model (trained by tools/train_placement.py, weights in data/placement-model.js): how two
 * parts are put together side by side (⿰) or one over the other (⿱), learned from the authentic glyphs that
 * split cleanly into their two parts (說文, pictures learned in the app, 李陽冰).
 *
 * Each part is described by its stand-alone form (its own character, or a component sample from another
 * glyph): its proportions, how much ink it has, and how that ink is spread along and across the split.
 * The model predicts, as a Gaussian (mean and spread), the placement of the two parts in the glyph:
 *   cut            where the split falls along the axis (0..1 of the glyph)
 *   a1, b0         where the first part ends and the second begins (they may overlap: kerning)
 *   aC aE, bC bE   each part's centre and extent across the axis (a small 口 left of a tall part sits high)
 * Output is boxes for the parts — the strokes stay control points.
 */
(function (global) {
  'use strict';
  const NB = 8;              // histogram bins along / across
  const OUT = ['cut', 'a1', 'b0', 'aC', 'aE', 'bC', 'bE'];
  let net = null;

  function f32(b64) {
    const bin = atob(b64), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return new Float32Array(u.buffer);
  }
  function load() {
    if (net) return net;
    const M = global.ZHUAN_PLACEMENT; if (!M) return null;
    const L = {};
    for (const k in M.layers) { const l = M.layers[k]; L[k] = { n: l.in, m: l.out, W: f32(l.W), b: f32(l.b) }; }
    net = { L, meta: M, xm: M.xMean, xs: M.xStd };
    return net;
  }
  const silu = (v) => v / (1 + Math.exp(-v));
  function lin(l, x, act) {
    const y = new Float32Array(l.m);
    for (let o = 0; o < l.m; o++) {
      let s = l.b[o]; const r = o * l.n;
      for (let i = 0; i < l.n; i++) s += l.W[r + i] * x[i];
      y[o] = act ? silu(s) : s;
    }
    return y;
  }

  /* shape features of a part, axis-normalised: along = the split axis (x for ⿰, y for ⿱).
   * strokes in any coordinates; aspect = width / height of the part as written. */
  function features(strokes, aspect, along) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of strokes) for (const [x, y] of s.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const w = Math.max(1e-6, x1 - x0), h = Math.max(1e-6, y1 - y0);
    const ha = new Float64Array(NB), hc = new Float64Array(NB);
    let ink = 0;
    for (const s of strokes) {
      const p = s.closed ? s.pts.concat([s.pts[0]]) : s.pts;
      for (let i = 1; i < p.length; i++) {
        const ax = (p[i - 1][0] - x0) / w, ay = (p[i - 1][1] - y0) / h, bx = (p[i][0] - x0) / w, by = (p[i][1] - y0) / h;
        const d = Math.hypot(bx - ax, by - ay); ink += d;
        const n = Math.max(1, Math.ceil(d / 0.03));
        for (let k = 0; k < n; k++) {
          const t = (k + 0.5) / n, u = ax + (bx - ax) * t, v = ay + (by - ay) * t;
          const A = along ? v : u, C = along ? u : v;
          ha[Math.min(NB - 1, Math.max(0, Math.floor(A * NB)))] += d / n;
          hc[Math.min(NB - 1, Math.max(0, Math.floor(C * NB)))] += d / n;
        }
      }
    }
    const tot = Math.max(1e-9, ink);
    const asp = Math.max(0.05, aspect || w / h);
    return [...Array.from(ha, v => v / tot), ...Array.from(hc, v => v / tot),
      along ? -Math.log(asp) : Math.log(asp), Math.log(Math.max(0.2, ink) / 4), Math.log(Math.max(1, strokes.length))];
  }

  /* the stand-alone form of a component: its own character's first clean sample, else the most typical
   * component sample cut from another glyph (never from `exclude`, the glyph being learned), else a
   * hand-built form. Returns {strokes, aspect} or null. */
  function refForm(lib, name, exclude) {
    const db = lib.db;
    if (db && lib.useLearned !== false && db.has(name)) {
      const st = db.parsed(db.samples(name)[0]);
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const s of st) for (const [x, y] of s.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      return { strokes: st, aspect: (x1 - x0 + 1) / (y1 - y0 + 1) };
    }
    if (db && lib.useLearned !== false) {
      const cs = db.compSamples(name, lib.ids).filter(c => c.src !== exclude && !/^O/.test(c.pos || ''));
      if (cs.length) {
        const c = cs.reduce((a, b) => ((b.score || 0) > (a.score || 0) ? b : a));
        return { strokes: c.strokes, aspect: c.aspect || 1 };
      }
    }
    if (exclude == null && lib.components && lib.components[name] && lib.comp) {
      const c = lib.comp(name); if (c && c.variants && c.variants[0] && c.variants[0].length) return { strokes: c.variants[0], aspect: null };
    }
    return null;
  }

  const cache = new Map();
  function partFeatures(lib, name, along) {
    const key = name + '|' + along + '|' + (lib.useLearned !== false);
    if (cache.has(key)) return cache.get(key);
    const r = refForm(lib, name);
    const f = r ? features(r.strokes, r.aspect, along) : null;
    cache.set(key, f);
    return f;
  }

  /* predicted placement for op (⿰ or ⿱) with stand-alone parts refA, refB; style 0..1 = how much like
   * 李陽冰's layout. Returns {mu:{cut,a1,…}, sd:{…}} or null when a part has no known form. */
  function predict(lib, op, refA, refB, style) {
    if (!load()) return null;
    const along = op === '⿱' ? 1 : 0;
    const fa = partFeatures(lib, refA, along), fb = partFeatures(lib, refB, along);
    if (!fa || !fb) return null;
    return run(fa, fb, along, style || 0);
  }
  function run(fa, fb, along, style) {
    const x = Float32Array.from([...fa, ...fb, along, style]);
    for (let i = 0; i < x.length; i++) x[i] = (x[i] - net.xm[i]) / net.xs[i];
    const L = net.L, y = lin(L.l3, lin(L.l2, lin(L.l1, x, 1), 1), 0);
    const mu = {}, sd = {};
    OUT.forEach((k, i) => { mu[k] = y[i]; sd[k] = Math.exp(0.5 * Math.max(-12, Math.min(2, y[OUT.length + i]))); });
    return { mu, sd };
  }

  /* training rows for tools/train_placement.py: every clean two-part split of an authentic glyph, with the
   * glyph's and parts' boxes and the parts' stand-alone features. Saves data/placement-train.json through
   * tools/serve.py. Run in the app's console:  ZhuanPlacement.exportRows(__zhuan.lib) */
  async function exportRows(lib) {
    const rows = [];
    for (const r of lib.db.placements(lib.ids)) {
      if ((r.op !== '⿰' && r.op !== '⿱') || r.kids.some(k => Array.from(k).length !== 1)) continue;
      const along = r.op === '⿱' ? 1 : 0;
      const fa = refForm(lib, r.kids[0], r.ch), fb = refForm(lib, r.kids[1], r.ch);
      if (!fa || !fb) continue;
      rows.push({ op: r.op, ch: r.ch, kids: r.kids.join(''), part: r.part, G: r.G, A: r.A, B: r.B, cut: r.cut,
        fa: features(fa.strokes, fa.aspect, along).map(v => +v.toFixed(5)), fb: features(fb.strokes, fb.aspect, along).map(v => +v.toFixed(5)) });
    }
    const res = await fetch('/api/save?file=data/placement-train.json', { method: 'POST', body: JSON.stringify(rows) });
    return { rows: rows.length, saved: res.ok };
  }

  global.ZhuanPlacement = { features, refForm, predict, exportRows, available: () => !!load(), info: () => load() && net.meta, clear: () => cache.clear(), OUT };
})(typeof window !== 'undefined' ? window : globalThis);
