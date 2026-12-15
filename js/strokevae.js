/* Stroke VAE (trained by tools/train_strokes.py, weights in data/stroke-vae.js): how a seal-script stroke
 * is written, learned from ~33,000 clean strokes of 說文, pictures learned in the app and 李陽冰's 謙卦碑.
 *
 * restyleGlyph(strokes, opt) rewrites every open stroke of a glyph:
 *   1. the stroke is put in its own frame (start (0,0), chord along +x, unit arc length), 32 points;
 *   2. it is encoded; a latent is drawn near it (opt.variation = temperature);
 *   3. the change = decode(latent, 李陽冰 style) − decode(its own latent, its own style) is added to the
 *      stroke — so only the learned difference is applied, never the model's reconstruction error;
 *   4. the result is fitted back onto the stroke's own endpoints, and any stroke that ended on it
 *      (a T-junction) is dragged along, so joints hold.
 * Output: control points (centre-lines), as everywhere else in the app.
 */
(function (global) {
  'use strict';
  let net = null;
  const memo = new Map();   // stroke → {encoding, rebuilds}

  function f32(b64) {
    const bin = atob(b64), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return new Float32Array(u.buffer);
  }
  function load() {
    if (net) return net;
    const M = global.ZHUAN_STROKE_VAE; if (!M) return null;
    const L = {};
    for (const k in M.layers) { const l = M.layers[k]; L[k] = { n: l.in, m: l.out, W: f32(l.W), b: f32(l.b) }; }
    net = { N: M.N, Z: M.zDim, A: M.refAspect || 1.38, L, meta: M };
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
  const cat = (a, b) => { const y = new Float32Array(a.length + b.length); y.set(a); y.set(b, a.length); return y; };
  function encode(x, c) { const L = net.L; const h = lin(L.e3, lin(L.e2, lin(L.e1, cat(x, c), 1), 1), 0); return { mu: h.slice(0, net.Z), lv: h.slice(net.Z).map(v => Math.max(-8, Math.min(4, v))) }; }
  function decode(z, c) { const L = net.L; return lin(L.d3, lin(L.d2, lin(L.d1, cat(z, c), 1), 1), 0); }

  function resample(p, n) {
    const cum = [0]; for (let i = 1; i < p.length; i++) cum.push(cum[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
    const L = cum[cum.length - 1], out = []; let j = 1;
    for (let k = 0; k < n; k++) {
      const d = L * k / (n - 1);
      while (j < p.length - 1 && cum[j] < d) j++;
      const t = (d - cum[j - 1]) / ((cum[j] - cum[j - 1]) || 1);
      out.push([p[j - 1][0] + (p[j][0] - p[j - 1][0]) * t, p[j - 1][1] + (p[j][1] - p[j - 1][1]) * t]);
    }
    return { q: out, L };
  }
  function canonicalRev(p) {
    const a = p[0], b = p[p.length - 1], dx = b[0] - a[0], dy = b[1] - a[1];
    return Math.abs(dy) > Math.abs(dx) * 0.6 ? dy < 0 : dx < 0;
  }
  function gauss(rng) { let u = 0; while (!u) u = rng(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng()); }

  /** closest point of polyline q to p: {d, u} with u a fractional index */
  function nearest(q, p) {
    let best = { d: Infinity, u: 0 };
    for (let i = 1; i < q.length; i++) {
      const ax = q[i - 1][0], ay = q[i - 1][1], bx = q[i][0] - ax, by = q[i][1] - ay, l2 = bx * bx + by * by || 1e-12;
      const t = Math.max(0, Math.min(1, ((p[0] - ax) * bx + (p[1] - ay) * by) / l2));
      const d = Math.hypot(ax + bx * t - p[0], ay + by * t - p[1]);
      if (d < best.d) best = { d, u: i - 1 + t };
    }
    return best;
  }
  const at = (q, u) => { const i = Math.min(q.length - 2, Math.floor(u)), t = u - i; return [q[i][0] + (q[i + 1][0] - q[i][0]) * t, q[i][1] + (q[i + 1][1] - q[i][1]) * t]; };

  /**
   * strokes: [{pts (unit coords), closed, style?}]  (style 1 = already 李陽冰)
   * opt: {amount 0..1 (style), variation (latent temperature), clean 0..1 (toward the model's own rebuilt
   *       stroke), aspect (cell h / w), pen (unit), rng}
   * returns the number of strokes rewritten
   */
  function restyleGlyph(strokes, opt) {
    if (!load()) return 0;
    const N = net.N, amt = opt.amount || 0, T = opt.variation || 0, rng = opt.rng || Math.random, CL = opt.clean || 0;
    if (!(amt > 0) && !(T > 0) && !(CL > 0)) return 0;
    const asp = opt.aspect || 1.38;
    // real geometry, glyph height = 100
    const toR = ([x, y]) => [x * 100 / asp, y * 100], toU = ([x, y]) => [x * asp / 100, y / 100];
    const penR = (opt.pen || 0.046) * 100 / asp, tol = penR * 0.9;   // pen width in the same units
    const R = strokes.map(s => s.pts.map(toR));
    const dense = R.map(p => p.length >= 2 ? resample(p, 64).q : p);
    // junctions: an endpoint of one stroke lying on the interior of another
    const joins = [];
    strokes.forEach((s, j) => {
      if (s.closed || R[j].length < 2) return;
      [0, 1].forEach(end => {
        const E = end ? R[j][R[j].length - 1] : R[j][0];
        let best = null;
        strokes.forEach((o, i) => {
          if (i === j || R[i].length < 2) return;
          const r = nearest(dense[i], E);
          if (r.d < tol && r.u > 1 && r.u < dense[i].length - 2 && (!best || r.d < best.d)) best = { i, u: r.u / (dense[i].length - 1), d: r.d, off: null };
        });
        if (best) { const P0 = at(dense[best.i], best.u * (dense[best.i].length - 1)); best.off = [E[0] - P0[0], E[1] - P0[1]]; joins.push({ j, end, ...best }); }
      });
    });
    let n = 0;
    const out = R.map((p, k) => {
      const s = strokes[k];
      if (s.closed || p.length < 2) return null;
      const rev = canonicalRev(p), pp = rev ? p.slice().reverse() : p;
      const { q, L } = resample(pp, N);
      const a = q[0], b = q[N - 1], c = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (L < 9 || c < 0.15 * L) return null;                  // dots, loops and curls stay as they are
      const ux = (b[0] - a[0]) / c, uy = (b[1] - a[1]) / c;
      const x = new Float32Array(2 * N);
      q.forEach(([px, py], i) => { const rx = px - a[0], ry = py - a[1]; x[2 * i] = (rx * ux + ry * uy) / L; x[2 * i + 1] = (-rx * uy + ry * ux) / L; });
      const own = s.style ? 1 : 0, cOwn = new Float32Array([own, Math.log(L / 40)]), cLyb = new Float32Array([1, Math.log(L / 40)]);
      // the encoding, the stroke's own rebuild and its 李陽冰 rebuild depend only on the stroke: kept, so a
      // redraw (another slider, another seed) only pays for the one random decode, or none at all
      const key = own + '|' + Array.prototype.map.call(x, v => Math.round(v * 2000)).join(',') + '|' + Math.round(L * 10);
      let m = memo.get(key);
      if (!m) {
        const e = encode(x, cOwn);
        m = { e, base: decode(e.mu, cOwn), lyb: null };
        if (memo.size > 20000) memo.clear();
        memo.set(key, m);
      }
      const e = m.e, base = m.base;
      let tgt;
      if (T > 0) tgt = decode(e.mu.map((mu, i) => mu + T * Math.exp(0.5 * e.lv[i]) * gauss(rng)), amt > 0 ? cLyb : cOwn);
      else if (amt > 0) tgt = m.lyb || (m.lyb = decode(e.mu, cLyb));
      else tgt = base;
      const w = amt > 0 ? amt : T > 0 ? 1 : 0;                   // variation alone: full latent step, own style
      // clean: move toward the model's own rebuilt stroke (decode of the stroke's latent). The model only
      // knows clean strokes, so tracing jogs, wiggles and overshoots do not come back. Capped at about one
      // pen or 6% of the length, so a deep shape the model rebuilds poorly is not pulled away.
      let gc = 0;
      if (CL > 0) {
        let mc = 0;
        for (let i = 0; i < N; i++) mc = Math.max(mc, Math.hypot(base[2 * i] - x[2 * i], base[2 * i + 1] - x[2 * i + 1]) * L);
        const capC = Math.min(0.06 * L, 1.0 * penR);
        gc = mc * CL > capC ? capC / mc : CL;
      }
      // the change is capped: no point moves more than ~0.7 pen or 5% of the stroke's length. Deep
      // shapes the 李陽冰 set rarely shows (a 口 bowl, a long wrapping frame) otherwise drift far, and
      // strokes in seal script sit only 2–3 pens apart.
      let mx = 0;
      for (let i = 0; i < N; i++) mx = Math.max(mx, Math.hypot(tgt[2 * i] - base[2 * i], tgt[2 * i + 1] - base[2 * i + 1]) * w * L);
      const cap = Math.min(0.05 * L, 0.7 * penR), g = mx > cap ? w * cap / mx : w;
      const y = new Float32Array(2 * N);
      for (let i = 0; i < 2 * N; i++) y[i] = x[i] + gc * (base[i] - x[i]) + g * (tgt[i] - base[i]);
      // fit back onto the stroke's own endpoints (similarity from the new chord to the old one)
      const sx = y[0], sy = y[1], ex = y[2 * N - 2], ey = y[2 * N - 1];
      const cx = ex - sx, cy = ey - sy, cl2 = cx * cx + cy * cy || 1e-9;
      const tx = (b[0] - a[0]) / L, ty = (b[1] - a[1]) / L;     // old chord, in real units / L, global orientation
      // complex ratio  (tx + i·ty) / (cx + i·cy)  maps frame chord → global chord
      const kr = (tx * cx + ty * cy) / cl2, ki = (ty * cx - tx * cy) / cl2;
      const res = [];
      for (let i = 0; i < N; i++) {
        const fx = y[2 * i] - sx, fy = y[2 * i + 1] - sy;
        res.push([a[0] + L * (kr * fx - ki * fy), a[1] + L * (ki * fx + kr * fy)]);
      }
      res[0] = a.slice(); res[N - 1] = b.slice();
      n++;
      return rev ? res.reverse() : res;
    });
    // apply, then drag the strokes that ended on a rewritten stroke so the junction holds
    out.forEach((p, k) => { if (p) R[k] = p; });
    for (const jn of joins) {
      if (!out[jn.i]) continue;
      const Q = R[jn.i], P0 = at(Q, jn.u * (Q.length - 1));
      const S = R[jn.j], E = jn.end ? S[S.length - 1] : S[0];
      const dx = P0[0] + jn.off[0] - E[0], dy = P0[1] + jn.off[1] - E[1];
      if (Math.hypot(dx, dy) < 1e-6) continue;
      const m = S.length - 1;
      R[jn.j] = S.map(([px, py], i) => { const wgt = jn.end ? i / m : 1 - i / m; return [px + dx * wgt, py + dy * wgt]; });
    }
    strokes.forEach((s, k) => { if (out[k] || joins.some(jn => jn.j === k && out[jn.i])) s.pts = R[k].map(toU); });
    return n;
  }

  global.ZhuanStrokeVAE = { restyleGlyph, available: () => !!load(), info: () => load() && net.meta };
})(typeof window !== 'undefined' ? window : globalThis);
