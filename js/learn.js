/* Learning glyphs from examples.
 *
 *  sampleFromTrace()  – turn a raw trace (pixel strokes) into a normalised database sample
 *  descriptor()       – coarse ink-distribution signature used to tell layouts apart
 *  groupSamples()     – split a character's samples into layout groups (⿰ vs ⿱ vs …):
 *                       variation is learned INSIDE a group only, never across groups
 *  matchStrokes()     – stroke correspondence between two samples of one group
 *  blend()            – interpolate two corresponding samples (learned control-point variation)
 *
 * A sample: { ch, src, ref, w, s:[stroke strings], g? }
 *   w – stroke width in box units (box = 0..100 tall); s – strokes in the engine DSL,
 *   with an optional per-stroke width factor suffix "w0.8".
 */
(function (global) {
  'use strict';
  const REF_ASPECT = 1.38; // height / width of the normalised box

  const r1 = (v) => (Math.round(v * 10) / 10).toString();

  function strokeString(pts, closed, wf) {
    return (pts.length > 2 ? '~' : '') + pts.map(p => r1(p[0]) + ' ' + r1(p[1])).join(' ') +
      (closed ? ' z' : '') + (wf && Math.abs(wf - 1) >= 0.12 ? ' w' + (Math.round(wf * 20) / 20) : '');
  }

  /**
   * trace: result of ZhuanSkeleton.traceBitmap (pixels)
   * refH:  typical centre-line height of a full-size glyph in the same source (pixels) – small
   *        glyphs such as 一 二 are then not blown up to full height.
   */
  function sampleFromTrace(trace, opt) {
    opt = opt || {};
    const all = trace.strokes.flatMap(s => s.pts);
    if (!all.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of all) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    let h = y1 - y0, wd = x1 - x0;
    const refH = opt.refH || h;
    let scale = 100 / Math.max(h, refH * 0.62);
    // keep the natural proportion: a glyph as wide as h/REF_ASPECT spans the full 0..100 width
    if (wd * scale * REF_ASPECT > 100) scale = 100 / (wd * REF_ASPECT);
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const map = ([x, y]) => [50 + (x - cx) * scale * REF_ASPECT, 50 + (y - cy) * scale];
    const gw = trace.width;
    const s = trace.strokes.map(st => strokeString(st.pts.map(map), st.closed, st.sw ? st.sw / gw : 1));
    return {
      ch: opt.ch, src: opt.src || '', ref: opt.ref || '',
      w: +(gw * scale).toFixed(2), s
    };
  }

  /* ---------- descriptors & layout groups ---------- */
  function parsePts(str) {
    let t = str.trim(); if (t[0] === '~') t = t.slice(1);
    const toks = t.split(/[\s,]+/).filter(x => x && !/^[zw]/i.test(x)).map(Number);
    const p = []; for (let i = 0; i + 1 < toks.length; i += 2) p.push([toks[i], toks[i + 1]]);
    return p;
  }

  const GW = 12, GH = 16;
  function descriptor(sample) {
    const g = new Float32Array(GW * GH);
    for (const st of sample.s) {
      const p = parsePts(st);
      for (let i = 1; i < p.length; i++) {
        const L = Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
        const n = Math.max(1, Math.ceil(L / 2));
        for (let k = 0; k < n; k++) {
          const t = (k + 0.5) / n;
          const x = p[i - 1][0] + (p[i][0] - p[i - 1][0]) * t, y = p[i - 1][1] + (p[i][1] - p[i - 1][1]) * t;
          // splat with a small kernel so near-misses still match
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const gx = Math.floor(x / 100 * GW) + dx, gy = Math.floor(y / 100 * GH) + dy;
            if (gx < 0 || gy < 0 || gx >= GW || gy >= GH) continue;
            g[gy * GW + gx] += (dx || dy) ? 0.35 : 1;
          }
        }
      }
    }
    let n = 0; for (const v of g) n += v * v; n = Math.sqrt(n) || 1;
    for (let i = 0; i < g.length; i++) g[i] /= n;
    return g;
  }
  const similarity = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

  /** Agglomerative grouping: samples whose ink layouts are alike share a group. */
  function groupSamples(samples, thr) {
    thr = thr || 0.72;
    const D = samples.map(descriptor);
    const groups = samples.map((_, i) => [i]);
    const link = (A, B) => { let m = 0; for (const i of A) for (const j of B) m += similarity(D[i], D[j]); return m / (A.length * B.length); };
    while (groups.length > 1) {
      let bi = -1, bj = -1, bs = -1;
      for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) {
        const s = link(groups[i], groups[j]); if (s > bs) { bs = s; bi = i; bj = j; }
      }
      if (bs < thr) break;
      groups[bi] = groups[bi].concat(groups[bj]); groups.splice(bj, 1);
    }
    return groups;
  }

  /* ---------- stroke correspondence & blending ---------- */
  function resampleN(p, n, closed) {
    const q = closed ? p.concat([p[0]]) : p;
    const cum = [0]; for (let i = 1; i < q.length; i++) cum.push(cum[i - 1] + Math.hypot(q[i][0] - q[i - 1][0], q[i][1] - q[i - 1][1]));
    const L = cum[cum.length - 1] || 1, out = [];
    let j = 1;
    for (let k = 0; k < n; k++) {
      const d = L * k / (n - 1 + (closed ? 1 : 0));
      while (j < q.length - 1 && cum[j] < d) j++;
      const t = (d - cum[j - 1]) / ((cum[j] - cum[j - 1]) || 1);
      out.push([q[j - 1][0] + (q[j][0] - q[j - 1][0]) * t, q[j - 1][1] + (q[j][1] - q[j - 1][1]) * t]);
    }
    return out;
  }
  function strokeCost(a, b) {
    const n = 12;
    if (a.closed && b.closed) { // start point is arbitrary: compare centroid and extent
      const st = (p) => { let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const [x, y] of p) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); } return [(x0 + x1) / 2, (y0 + y1) / 2, x1 - x0, y1 - y0]; };
      const A = st(a.pts), B = st(b.pts);
      return { c: Math.hypot(A[0] - B[0], A[1] - B[1]) + 0.5 * (Math.abs(A[2] - B[2]) + Math.abs(A[3] - B[3])), rev: false };
    }
    const A = resampleN(a.pts, n, a.closed), B = resampleN(b.pts, n, b.closed);
    let f = 0, r = 0;
    for (let i = 0; i < n; i++) {
      f += Math.hypot(A[i][0] - B[i][0], A[i][1] - B[i][1]);
      r += Math.hypot(A[i][0] - B[n - 1 - i][0], A[i][1] - B[n - 1 - i][1]);
    }
    return f <= r ? { c: f / n, rev: false } : { c: r / n, rev: true };
  }
  /** strokes: [{pts, closed}] ; returns [[i, j, rev]] or null when the two don't correspond */
  function matchStrokes(SA, SB, maxCost) {
    maxCost = maxCost || 9;
    if (SA.length !== SB.length) return null;
    const pairs = [];
    for (let i = 0; i < SA.length; i++) for (let j = 0; j < SB.length; j++) {
      if (SA[i].closed !== SB[j].closed) continue;
      const k = strokeCost(SA[i], SB[j]); pairs.push({ i, j, c: k.c, rev: k.rev });
    }
    pairs.sort((p, q) => p.c - q.c);
    const ui = new Set(), uj = new Set(), out = [];
    for (const p of pairs) {
      if (ui.has(p.i) || uj.has(p.j)) continue;
      if (p.c > maxCost) return null;
      ui.add(p.i); uj.add(p.j); out.push([p.i, p.j, p.rev]);
    }
    return out.length === SA.length ? out : null;
  }
  function blendStrokes(SA, SB, match, t) {
    return match.map(([i, j, rev]) => {
      const a = SA[i], b = SB[j];
      const n = Math.max(a.pts.length, b.pts.length, 4);
      const A = resampleN(a.pts, n, a.closed);
      let B = resampleN(rev ? b.pts.slice().reverse() : b.pts, n, b.closed);
      if (a.closed) { // closed loops may start anywhere: align by best cyclic shift / direction
        let best = Infinity, bestB = B;
        for (const cand of [B, B.slice().reverse()]) for (let s = 0; s < n; s++) {
          let c = 0; for (let k = 0; k < n; k++) { const q = cand[(k + s) % n]; c += Math.hypot(A[k][0] - q[0], A[k][1] - q[1]); }
          if (c < best) { best = c; bestB = cand.slice(s).concat(cand.slice(0, s)); }
        }
        B = bestB;
      }
      return {
        pts: A.map((p, k) => [p[0] + (B[k][0] - p[0]) * t, p[1] + (B[k][1] - p[1]) * t]),
        smooth: a.smooth || b.smooth, closed: a.closed, wf: (a.wf || 1) + ((b.wf || 1) - (a.wf || 1)) * t
      };
    });
  }

  global.ZhuanLearn = { sampleFromTrace, strokeString, descriptor, similarity, groupSamples, matchStrokes, blendStrokes, parsePts, REF_ASPECT };
})(typeof window !== 'undefined' ? window : globalThis);
