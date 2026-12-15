/* Seal-script stroke types (篆書基本筆畫) and learned stroke archetypes.
 *
 * Small-seal strokes are few and highly regular. The commonly taught basic set (about sixteen)
 * is modelled here as 17 geometric classes:
 *
 *   點 dot/short bar      橫 horizontal          豎 vertical
 *   左斜 / 右斜 diagonals  上弧橫 / 下弧橫 arched horizontals (⌒ / ⌣)
 *   左弧豎 / 右弧豎 bowed verticals ( ( / ) )
 *   橫折 / 豎折 rounded right-angle turns (┐ / └)
 *   上圓轉 / 下圓轉 half-circle turns (∩ / U)
 *   波曲 S-curve       垂腳 long hanging leg that curls outward      圈 closed loop     回旋 spiral
 *
 * classify()  – label any centre-line stroke
 * learn(db)   – average every class's shape over the learned database (in a chord-aligned frame)
 * humanize()  – pull an idealised (hand-built / composed) stroke toward the learned archetype of its
 *               class, keeping its endpoints and its size: only *how* it bends changes, so joints hold.
 */
(function (global) {
  'use strict';
  const N = 24;
  const TYPES = {
    dot: '點', h: '橫', v: '豎', dl: '左斜', dr: '右斜', archUp: '上弧橫', archDown: '下弧橫',
    bowL: '左弧豎', bowR: '右弧豎', turnHV: '橫折', turnVH: '豎折', capN: '上圓轉', cupU: '下圓轉',
    s: '波曲', leg: '垂腳', loop: '圈', spiral: '回旋'
  };

  const len = (p) => { let L = 0; for (let i = 1; i < p.length; i++) L += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]); return L; };
  function resample(p, n) {
    const cum = [0]; for (let i = 1; i < p.length; i++) cum.push(cum[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
    const L = cum[cum.length - 1] || 1, out = []; let j = 1;
    for (let k = 0; k < n; k++) {
      const d = L * k / (n - 1);
      while (j < p.length - 1 && cum[j] < d) j++;
      const t = (d - cum[j - 1]) / ((cum[j] - cum[j - 1]) || 1);
      out.push([p[j - 1][0] + (p[j][0] - p[j - 1][0]) * t, p[j - 1][1] + (p[j][1] - p[j - 1][1]) * t]);
    }
    return out;
  }
  // canonical writing direction: top→bottom for steep strokes, left→right otherwise
  function canonical(p) {
    const a = p[0], b = p[p.length - 1];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const rev = Math.abs(dy) > Math.abs(dx) * 0.6 ? dy < 0 : dx < 0;
    return rev ? p.slice().reverse() : p;
  }
  // to chord frame: start (0,0), end (1,0); y > 0 = to the right of the chord when walking along it
  function toChord(p) {
    const a = p[0], b = p[p.length - 1];
    const dx = b[0] - a[0], dy = b[1] - a[1], c = Math.hypot(dx, dy) || 1e-6;
    const ux = dx / c, uy = dy / c;
    return { q: p.map(([x, y]) => [((x - a[0]) * ux + (y - a[1]) * uy) / c, (-(x - a[0]) * uy + (y - a[1]) * ux) / c]), a, ux, uy, c };
  }
  function fromChord(q, f) { return q.map(([s, t]) => [f.a[0] + (s * f.ux - t * f.uy) * f.c, f.a[1] + (s * f.uy + t * f.ux) * f.c]); }

  function turning(p) {
    const th = [];
    for (let i = 1; i < p.length - 1; i++) {
      const a1 = Math.atan2(p[i][1] - p[i - 1][1], p[i][0] - p[i - 1][0]), a2 = Math.atan2(p[i + 1][1] - p[i][1], p[i + 1][0] - p[i][0]);
      let d = a2 - a1; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
      th.push(d);
    }
    return th;
  }

  /** classify(pts, closed) → type key (see TYPES) */
  function classify(pts, closed) {
    if (closed) return 'loop';
    const L = len(pts);
    if (L < 9) return 'dot';
    const p = resample(canonical(pts), N);
    const a = p[0], b = p[N - 1], dx = b[0] - a[0], dy = b[1] - a[1];
    const C = Math.hypot(dx, dy);
    const th = turning(p);
    const tot = th.reduce((s, v) => s + v, 0), abs = th.reduce((s, v) => s + Math.abs(v), 0);
    const deg = (r) => r * 180 / Math.PI;
    if (abs > 5.4 && Math.abs(tot) > 5.0) return 'spiral';
    if (C < 0.25 * L && Math.abs(tot) > 4.4) return 'loop';
    // inflection: substantial turning of both signs in separate halves
    const pos = th.filter(v => v > 0).reduce((s, v) => s + v, 0), neg = -th.filter(v => v < 0).reduce((s, v) => s + v, 0);
    const { q } = toChord(p);
    const maxDev = Math.max(...q.map(v => v[1])), minDev = Math.min(...q.map(v => v[1]));
    const steep = Math.abs(dy) > Math.abs(dx) * 0.6;
    // hanging leg: long downward run whose last third curls away
    const tail = th.slice(Math.floor(th.length * 0.66)).reduce((s, v) => s + v, 0);
    const head = th.slice(0, Math.floor(th.length * 0.6)).reduce((s, v) => s + Math.abs(v), 0);
    if (steep && Math.abs(deg(tail)) > 40 && deg(head) < 25 && C > 0.7 * L) return 'leg';
    if (Math.min(pos, neg) > 0.6 && maxDev > 0.07 && minDev < -0.07) return 's';
    if (C / L > 0.94) {
      if (Math.abs(dy) < Math.abs(dx) * 0.36) return 'h';
      if (Math.abs(dx) < Math.abs(dy) * 0.36) return 'v';
      return dx < 0 ? 'dl' : 'dr';
    }
    // concentrated turn (a corner) vs evenly spread (an arc)
    let peak = 0; for (let i = 0; i + 4 <= th.length; i++) { let s = 0; for (let k = 0; k < 4; k++) s += th[i + k]; peak = Math.max(peak, Math.abs(s)); }
    const T = Math.abs(deg(tot));
    const side = (maxDev > -minDev) ? 1 : -1; // +1: bulges right of the walking direction
    if (T > 140) {
      if (!steep) return side > 0 ? 'cupU' : 'capN';       // walking left→right, bulge right = below = U
      return side > 0 ? 'bowL' : 'bowR';                      // vertical half-circles count as deep bows
    }
    if (T > 60 && peak > 0.55 * Math.abs(tot)) {
      // right-angle turn: which leg comes first?
      const first = Math.atan2(p[4][1] - p[0][1], p[4][0] - p[0][0]);
      return Math.abs(Math.sin(first)) < 0.6 ? 'turnHV' : 'turnVH';
    }
    if (!steep) return side > 0 ? 'archDown' : 'archUp';
    if (Math.abs(dx) > Math.abs(dy) * 0.8) return dx < 0 ? 'dl' : 'dr';
    return side > 0 ? 'bowL' : 'bowR';
  }

  // idealised default archetypes in the chord frame (used until enough examples are learned)
  function defaults() {
    const D = {};
    const mk = (f) => { const q = []; for (let k = 0; k < N; k++) { const s = k / (N - 1); q.push(f(s)); } return q; };
    D.h = D.v = D.dl = D.dr = D.dot = mk(s => [s, 0]);
    D.archUp = mk(s => [s, -0.14 * Math.sin(Math.PI * s)]);
    D.archDown = mk(s => [s, 0.14 * Math.sin(Math.PI * s)]);
    D.bowL = mk(s => [s, 0.16 * Math.sin(Math.PI * s)]);
    D.bowR = mk(s => [s, -0.16 * Math.sin(Math.PI * s)]);
    D.cupU = mk(s => [0.5 - 0.5 * Math.cos(Math.PI * s), 0.5 * Math.sin(Math.PI * s)]);
    D.capN = mk(s => [0.5 - 0.5 * Math.cos(Math.PI * s), -0.5 * Math.sin(Math.PI * s)]);
    D.s = mk(s => [s, 0.12 * Math.sin(2 * Math.PI * s)]);
    // rounded corners: two legs joined by a quarter-circle of ~22% leg length
    // rounded right angle: in the chord frame an L with equal legs is (0,0)→(.5,±.5)→(1,0);
    // the corner is rounded with a radius of ~30% of a leg
    const corner = (sign) => {
      const raw = [];
      for (let k = 0; k <= 200; k++) { const s = k / 200; raw.push(s < 0.5 ? [s, sign * s] : [s, sign * (1 - s)]); }
      // parabolic fillet: C1-continuous with both legs at |x-.5| = r
      const r = 0.15, out = raw.map(([x, y]) => {
        const d = Math.abs(x - 0.5); if (d > r) return [x, y];
        return [x, sign * (0.5 - r / 2 - d * d / (2 * r))];
      });
      return resample(out, N);
    };
    // ┐ walks top-left → bottom-right with the corner on its left (negative side); └ the opposite
    D.turnHV = corner(-1); D.turnVH = corner(1);
    D.leg = mk(s => [s, s > 0.65 ? 0.25 * ((s - 0.65) / 0.35) ** 2 : 0]);
    return D;
  }

  // classes whose bend can fall on either side of the chord keep one archetype per side
  const SIDED = new Set(['turnHV', 'turnVH', 's', 'leg', 'dl', 'dr', 'h', 'v']);
  const keyOf = (t, q) => SIDED.has(t) ? t + (q.reduce((a, v) => a + v[1], 0) >= 0 ? '+' : '-') : t;
  function sidedDefaults(D) {
    for (const t of SIDED) if (D[t]) { D[t + '+'] = D[t]; D[t + '-'] = D[t].map(([x, y]) => [x, -y]); }
    // corners: the + archetype must bend to the + side
    for (const t of ['turnHV', 'turnVH', 'leg', 's']) {
      const pos = D[t].reduce((a, v) => a + v[1], 0) >= 0 ? D[t] : D[t].map(([x, y]) => [x, -y]);
      D[t + '+'] = pos; D[t + '-'] = pos.map(([x, y]) => [x, -y]);
    }
    return D;
  }

  class StrokeModel {
    constructor() { this.proto = sidedDefaults(defaults()); this.count = {}; this.examples = {}; }
    learn(db) {
      const acc = {}, cnt = {}, ex = {}, kc = {};
      for (const ch of db.chars()) for (const sm of db.samples(ch)) for (const st of db.parsed(sm)) {
        if (st.closed || st.pts.length < 2) continue;
        const t = classify(st.pts, false);
        cnt[t] = (cnt[t] || 0) + 1;
        if (t === 'dot' || t === 'spiral' || t === 'loop') continue;
        const { q } = toChord(resample(canonical(st.pts), N));
        const k = keyOf(t, q);
        if (!acc[k]) acc[k] = q.map(() => [0, 0]);
        q.forEach((v, i) => { acc[k][i][0] += v[0]; acc[k][i][1] += v[1]; });
        kc[k] = (kc[k] || 0) + 1;
        (ex[t] = ex[t] || []).length < 12 && ex[t].push({ ch, pts: st.pts });
      }
      this.count = cnt; this.examples = ex; this.keyCount = kc;
      for (const k in acc) if (kc[k] >= 6) this.proto[k] = acc[k].map(([x, y]) => [x / kc[k], y / kc[k]]);
      // the gallery shows the more common side
      for (const t of SIDED) { const a = kc[t + '+'] || 0, b = kc[t + '-'] || 0; this.proto[t] = this.proto[a >= b ? t + '+' : t + '-']; }
      return this;
    }
    /** keep endpoints and bend amplitude, adopt the archetype's bend profile */
    humanize(pts, amount, rng) {
      if (pts.length < 2) return pts;
      const t = classify(pts, false);
      if (t === 'dot' || t === 'spiral' || t === 'loop') return pts;
      const f0 = toChord(resample(canonical(pts), N));
      const P = this.proto[keyOf(t, f0.q)] || this.proto[t]; if (!P) return pts;
      const can = canonical(pts), flipped = can !== pts;
      const f = toChord(resample(can, N));
      const amp = Math.max(...f.q.map(v => Math.abs(v[1])));
      const pa = Math.max(...P.map(v => Math.abs(v[1]))) || 1;
      const k = (amp > 0.02 ? amp / pa : 0); // straight strokes stay straight
      // only reshape strokes that already resemble the archetype (same kind of bend, similar proportions):
      // a deep bowl (心) or an unusual flourish keeps its own geometry
      if (amp > 0.02 && (amp / pa > 2.2 || amp / pa < 0.3)) return pts;
      let res = 0; for (let i = 0; i < N; i++) res += Math.hypot(f.q[i][0] - P[i][0], f.q[i][1] - P[i][1] * k);
      if (res / N > 0.12) return pts;
      const a = Math.max(0, Math.min(1, amount * (0.85 + 0.3 * (rng ? rng() : 0.5))));
      const q = f.q.map((v, i) => [v[0] + (P[i][0] - v[0]) * a, v[1] + (P[i][1] * k - v[1]) * a]);
      const out = fromChord(q, f);
      return flipped ? out.reverse() : out;
    }
  }

  global.ZhuanStrokes = { TYPES, classify, StrokeModel, resample, canonical, toChord };
})(typeof window !== 'undefined' ? window : globalThis);
