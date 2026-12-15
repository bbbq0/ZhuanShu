/* GlyphDB – the app's own, growing database of learned seal glyphs.
 *
 * Parts are loaded from data/db-*.js (each pushes {name, samples}) plus the user's
 * locally-learned samples (localStorage, and data/db-learned.js when saved through
 * tools/serve.py). Every sample is one authentic example of one character.
 *
 * Derived knowledge, recomputed whenever samples change:
 *   groups(ch)       layout groups of a character (⿰ vs ⿱ arrangements are never mixed)
 *   compSamples(c)   positional component samples harvested from decomposed characters:
 *                    e.g. every learned ⿰水X character contributes a "水 on the left" sample
 *   ratio(op, a, i)  learned split ratios for an operator/part, used when composing
 */
(function (global) {
  'use strict';
  const L = () => global.ZhuanLearn;
  const OPS2 = { '⿰': 'x', '⿱': 'y' }, OPS3 = { '⿲': 'x', '⿳': 'y' };

  function parseSample(sm) {
    if (sm._parsed) return sm._parsed;
    sm._parsed = sm.s.map(str => {
      let t = str.trim(), smooth = false, closed = false, wf = 1;
      if (t[0] === '~') { smooth = true; t = t.slice(1); }
      const m = /\sw([\d.]+)\s*$/.exec(t); if (m) { wf = +m[1]; t = t.slice(0, m.index); }
      if (/\sz\s*$/i.test(' ' + t)) { closed = true; t = t.replace(/z\s*$/i, ''); }
      const n = t.trim().split(/[\s,]+/).filter(Boolean).map(Number);
      const pts = []; for (let i = 0; i + 1 < n.length; i += 2) pts.push([n[i], n[i + 1]]);
      return { pts, smooth, closed, wf };
    }).filter(s => s.pts.length);
    return sm._parsed;
  }

  function bbox(strokes) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of strokes) for (const [x, y] of s.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    return [x0, y0, x1, y1];
  }
  const slen = (p) => { let a = 0; for (let i = 1; i < p.length; i++) a += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]); return a; };

  // fit strokes into a 0..100 box (both axes), keeping a small floor so thin parts (一) stay thin
  function fitBox(strokes) {
    const [x0, y0, x1, y1] = bbox(strokes);
    const w = Math.max(x1 - x0, 8), h = Math.max(y1 - y0, 8);
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    return strokes.map(s => ({ ...s, pts: s.pts.map(([x, y]) => [50 + (x - cx) / w * 100, 50 + (y - cy) / h * 100]) }));
  }

  /* split a whole-character sample along an axis into k parts at the cuts crossing least ink */
  function splitSample(strokes, axis, k, expected) {
    const a = axis === 'x' ? 0 : 1;
    const [x0, y0, x1, y1] = bbox(strokes);
    const lo = a ? y0 : x0, hi = a ? y1 : x1, span = hi - lo;
    if (span < 20) return null;
    // ink profile along the axis
    const N = 100, prof = new Float32Array(N + 1);
    for (const s of strokes) {
      const p = s.pts;
      for (let i = 1; i < p.length; i++) {
        const v0 = p[i - 1][a], v1 = p[i][a];
        const seg = Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
        const b0 = Math.round((Math.min(v0, v1) - lo) / span * N), b1 = Math.round((Math.max(v0, v1) - lo) / span * N);
        // a stroke running across the axis marks every bin it crosses; one running along it loads its bin
        for (let b = Math.max(0, b0); b <= Math.min(N, b1); b++) prof[b] += (b1 > b0 ? 1 : seg);
      }
    }
    const cuts = [];
    for (let c = 1; c < k; c++) {
      const exp = expected[c - 1];
      let best = -1, bc = Infinity;
      for (let b = 15; b <= 85; b++) {
        if (cuts.length && b < cuts[cuts.length - 1] + 12) continue;
        const cost = prof[b] + 0.5 * (prof[b - 1] + prof[b + 1]) + 40 * Math.abs(b / N - exp);
        if (cost < bc) { bc = cost; best = b; }
      }
      if (best < 0) return null;
      cuts.push(best);
    }
    const cutVals = cuts.map(b => lo + span * b / N);
    const parts = Array.from({ length: k }, () => []);
    for (const s of strokes) {
      // assign each stroke to the part holding most of its length
      const acc = new Float32Array(k);
      for (let i = 1; i < s.pts.length; i++) {
        const m = (s.pts[i][a] + s.pts[i - 1][a]) / 2;
        let j = 0; while (j < cutVals.length && m > cutVals[j]) j++;
        acc[j] += Math.hypot(s.pts[i][0] - s.pts[i - 1][0], s.pts[i][1] - s.pts[i - 1][1]) || 0.01;
      }
      let bj = 0; for (let j = 1; j < k; j++) if (acc[j] > acc[bj]) bj = j;
      parts[bj].push(s);
    }
    if (parts.some(p => !p.length)) return null;
    // a stroke with a big share of its length on both sides of a cut means the parts interlock here:
    // not a clean split, don't learn components from it
    for (const s of strokes) {
      const acc = new Float32Array(k); let tot = 0;
      for (let i = 1; i < s.pts.length; i++) {
        const m = (s.pts[i][a] + s.pts[i - 1][a]) / 2; let j = 0; while (j < cutVals.length && m > cutVals[j]) j++;
        const L = Math.hypot(s.pts[i][0] - s.pts[i - 1][0], s.pts[i][1] - s.pts[i - 1][1]); acc[j] += L; tot += L;
      }
      const sorted = Array.from(acc).sort((p, q) => q - p);
      if (tot > 15 && sorted[1] > 0.3 * tot) return null;
    }
    // how much of the glyph each part spans across the split axis (⿰ parts are usually nearly full height,
    // but a small 口 on the left sits high and short); callers decide what is acceptable.
    const o = 1 - a, full = (o ? y1 - y0 : x1 - x0);
    const spans = parts.map(p => { const b = bbox(p); return (o ? b[3] - b[1] : b[2] - b[0]) / Math.max(1e-6, full); });
    // frame: the part's box inside its slot (slot = its band along the axis × the glyph's full extent across), 0..1
    const edges = [lo, ...cutVals, hi];
    const frames = parts.map((p, i) => {
      const b = bbox(p), s0 = edges[i], s1 = edges[i + 1], c0 = o ? y0 : x0;
      const al = [(b[a] - s0) / (s1 - s0), (b[a + 2] - s0) / (s1 - s0)], ac = [(b[o] - c0) / full, (b[o + 2] - c0) / full];
      const f = a === 0 ? [al[0], ac[0], al[1], ac[1]] : [ac[0], al[0], ac[1], al[1]];
      return f.map(v => Math.max(-0.2, Math.min(1.2, v)));
    });
    return { parts, spans, frames, ratios: cuts.map(b => b / N) };
  }

  /* Split an enclosure character (⿺辵X, ⿸广X, ⿵門X, ⿴囗X …) into outer and inner strokes. The inner part
   * lies in a rectangle touching the sides the enclosure leaves open; the other sides are searched for the
   * rectangle that cuts through the least ink. Returns the best few candidates (validated by the caller). */
  function splitSurround(strokes, frame) {
    const [X0, Y0, X1, Y1] = bbox(strokes), W = X1 - X0, H = Y1 - Y0;
    if (W < 15 || H < 15) return [];
    const free = [frame[0] > 0, frame[1] > 0, frame[2] < 100, frame[3] < 100];   // l t r b searchable
    const nFree = free.filter(Boolean).length;
    const steps = nFree <= 2 ? [0.15, 0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7] : [0.15, 0.22, 0.3, 0.38, 0.46, 0.54];
    const segs = strokes.map(s => { const p = s.closed ? s.pts.concat([s.pts[0]]) : s.pts; const out = []; for (let i = 1; i < p.length; i++) out.push([(p[i][0] + p[i - 1][0]) / 2, (p[i][1] + p[i - 1][1]) / 2, Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1])]); return out; });
    const total = segs.reduce((a, s) => a + s.reduce((b, q) => b + q[2], 0), 0);
    const vals = (i) => free[i] ? steps.map(f => i < 2 ? f : 1 - f) : [i < 2 ? -0.05 : 1.05];
    const cands = [];
    for (const l of vals(0)) for (const t of vals(1)) for (const r of vals(2)) for (const b of vals(3)) {
      if (r - l < 0.25 || b - t < 0.25) continue;
      const R = [X0 + W * l, Y0 + H * t, X0 + W * r, Y0 + H * b];
      let cut = 0, inInk = 0; const side = [];
      segs.forEach(sg => {
        let a = 0, L = 0;
        for (const [x, y, d] of sg) { L += d; if (x >= R[0] && x <= R[2] && y >= R[1] && y <= R[3]) a += d; }
        cut += Math.min(a, L - a); inInk += a; side.push(a > L / 2);
      });
      if (inInk < 0.1 * total || inInk > 0.75 * total) continue;
      cands.push({ cost: cut / total, R, side });
    }
    cands.sort((p, q) => p.cost - q.cost);
    const seen = new Set(), out = [];
    for (const c of cands) {
      const key = c.side.join('');
      if (seen.has(key) || c.cost > 0.06) continue;
      seen.add(key);
      const inner = strokes.filter((_, i) => c.side[i]), outer = strokes.filter((_, i) => !c.side[i]);
      if (inner.length && outer.length) out.push({ inner, outer, cost: c.cost, rect: c.R, glyph: [X0, Y0, X1, Y1] });
      if (out.length >= 6) break;
    }
    return out;
  }
  // strokes expressed in 0..100 of a given box (not their own box): keeps an outer part's place in the glyph
  function inBox(strokes, b) {
    const w = Math.max(b[2] - b[0], 1), h = Math.max(b[3] - b[1], 1);
    return strokes.map(s => ({ ...s, pts: s.pts.map(([x, y]) => [(x - b[0]) / w * 100, (y - b[1]) / h * 100]) }));
  }

  /* sample quality, measured at harvest time (tools/harvest.html): f = trace fidelity (F1 of ink overlap
   * with the source), b = share of source ink in merged blobs. Samples without the fields (learned from
   * pictures, hand-checked) count as good. */
  const QUALITY = { fMin: 0.84, bMax: 0.05 };   // 說文: 16 of 3,690 fall below fMin (䙲 0.79, 驔 0.79, 芝 0.77 …)
  function isRough(s) { return (s.f != null && s.f < QUALITY.fMin) || (s.b != null && s.b > QUALITY.bMax) ||
    // h = enclosed spaces in the trace minus in the source: a lost one (open 口) is a broken trace; one
    // extra is usually a hairline gap closed by the pen and is left to the per-component checks
    (s.h != null && (s.h < 0 || s.h >= 2)) ||
    // c = consistency: best similarity to another sample of the same character (photographed rubbings,
    // where a lost or damaged part goes unnoticed by f); x = rejected on review
    (s.c != null && s.c < 0.8) || !!s.x ||
    // fl = short strokes floating free of the rest, beyond what the cleanest 說文 sample of the character
    // has: worn-stone traces (嶧山碑) where joins were lost and the strokes fell apart
    (s.fl != null && s.fl >= 2); }

  /* number of enclosed spaces of a stroke set drawn with a pen (the inside of 口 counts one): a 言 with an
   * open 口, or with a curl closed into a loop, differs from the other 言 samples */
  let holeCanvas = null;
  function holeCount(strokes) {
    if (typeof document === 'undefined' || !global.ZhuanSkeleton) return null;
    const W = 48, H = 64;
    if (!holeCanvas) { holeCanvas = document.createElement('canvas'); holeCanvas.width = W; holeCanvas.height = H; }
    const g = holeCanvas.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#fff'; g.fillRect(0, 0, W, H); g.strokeStyle = '#000'; g.lineWidth = 3; g.lineCap = g.lineJoin = 'round';
    const [x0, y0, x1, y1] = bbox(strokes), sx = (W - 8) / Math.max(1, x1 - x0), sy = (H - 8) / Math.max(1, y1 - y0);
    for (const s of strokes) { g.beginPath(); s.pts.forEach(([x, y], i) => { const X = 4 + (x - x0) * sx, Y = 4 + (y - y0) * sy; i ? g.lineTo(X, Y) : g.moveTo(X, Y); }); if (s.closed) g.closePath(); g.stroke(); }
    const d = g.getImageData(0, 0, W, H).data, img = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) img[i] = d[i * 4] < 128 ? 1 : 0;
    return global.ZhuanSkeleton.components(img, W, H, 0, 4).filter(c => !c.border && c.px.length >= 6).length;
  }

  function topIDS(ids) {
    // returns {op, kids:[string]} for a top-level split operator, kids being IDS sub-expressions
    const OPS = global.Zhuan.OPS;
    const ch = Array.from(ids);
    if (!OPS[ch[0]]) return null;
    let i = 1;
    const sub = () => {
      const st = i;
      let need = 1;
      while (need && i < ch.length) { const c = ch[i++]; need--; if (OPS[c]) need += OPS[c]; }
      return ch.slice(st, i).join('');
    };
    const kids = []; for (let k = 0; k < OPS[ch[0]]; k++) kids.push(sub());
    return { op: ch[0], kids };
  }

  class GlyphDB {
    constructor() { this.parts = []; this.byChar = {}; this._groups = {}; this._comp = null; this._match = {}; this.medianW = 5; this.disabled = new Set(); }

    load(parts) {
      for (const p of parts || []) this.parts.push(p);
      this.reindex();
    }
    reindex() {
      this.byChar = {}; this.rough = {}; this._groups = {}; this._comp = null; this._match = {};
      // preferred sources (a clean seal font): drawn first where they have the character, and their parts
      // are preferred when composing
      this.preferredParts = new Set(this.parts.filter(p => p.preferred && !this.disabled.has(p.name)).map(p => p.name));
      this.styleOnly = new Set(this.parts.filter(p => p.optIn).map(p => p.name));
      const ws = [];
      this.parts.forEach(p => (p.samples || []).forEach((s, k) => {
        if (!s || !s.ch || !s.s || !s.s.length) return;
        s.part = p.name; s.id = s.id || (p.name + ':' + s.ch + ':' + k);
        if (this.disabled.has(p.name)) return; // source switched off by the user
        // rough samples (trace far from its source, or a source printed with merged ink blobs) are kept
        // apart: never learned from, and drawn only when a character has nothing better (see Library)
        if (isRough(s)) { (this.rough[s.ch] = this.rough[s.ch] || []).push(s); return; }
        (this.byChar[s.ch] = this.byChar[s.ch] || []).push(s);
        if (s.w) ws.push(s.w);
      }));
      ws.sort((a, b) => a - b);
      this.medianW = ws.length ? ws[ws.length >> 1] : 5;
    }
    has(ch) { return !!this.byChar[ch]; }
    hasRough(ch) { return !!this.rough[ch]; }
    samples(ch) { return this.byChar[ch] || []; }
    roughCount() { return Object.values(this.rough).reduce((a, v) => a + v.length, 0); }
    chars() { return Object.keys(this.byChar); }
    count() { return this.parts.reduce((a, p) => a + (p.samples || []).length, 0); }
    part(name) { let p = this.parts.find(x => x.name === name); if (!p) { p = { name, samples: [] }; this.parts.push(p); } return p; }

    /** layout groups of a character: [[sample…], …] (variation is only learned inside a group) */
    groups(ch, rough) {
      const key = rough ? '~' + ch : ch;
      if (this._groups[key]) return this._groups[key];
      const all = rough ? (this.rough[ch] || []) : this.samples(ch);
      // a chosen style (styleFirst: 方篆 under the 繆篆 preset) is drawn first instead of the preferred font
      const first = this.styleFirst && !this.disabled.has(this.styleFirst) ? this.styleFirst : null;
      const isPref = first ? (s) => s.part === first : (s) => this.preferredParts && this.preferredParts.has(s.part);
      // a font switched on from off-by-default is a style of its own (squared seal-carving): its samples
      // are never blended with other sources', so they get groups of their own, after the others
      const apart = new Set(this.parts.filter(p => p.optIn && /^font-/.test(p.name) && p.name !== first).map(p => p.name));
      const isApart = (s) => apart.has(s.part);
      const out = [];
      // preferred-source samples are grouped on their own and come first (marked .pref)
      const buckets = [[all.filter(isPref), true], [all.filter(s => !isPref(s) && !isApart(s)), false]];
      for (const name of apart) buckets.push([all.filter(s => s.part === name && !isPref(s)), false]);
      for (const [ss, pref] of buckets) {
        if (!ss.length) continue;
        const g = ss.length > 1 ? L().groupSamples(ss).map(ix => ix.map(i => ss[i])) : [ss];
        // a sample can force its own group label (set when the user says "this is a different layout")
        const forced = {};
        const part = [];
        for (const grp of g) {
          const free = [];
          for (const s of grp) { if (s.g) (forced[s.g] = forced[s.g] || []).push(s); else free.push(s); }
          if (free.length) part.push(free);
        }
        for (const k in forced) part.push(forced[k]);
        part.forEach(p => { if (pref) p.pref = true; out.push(p); });
      }
      return (this._groups[key] = out);
    }
    parsed(s) { return parseSample(s); }

    /** strokes for one candidate group; blends two corresponding samples for learned variation */
    groupStrokes(group, rng, amount) {
      const a = group[Math.floor(rng() * group.length)];
      const A = parseSample(a);
      if (group.length < 2 || !(amount > 0)) return { strokes: A, sample: a };
      const b = group[Math.floor(rng() * group.length)];
      if (b === a) return { strokes: A, sample: a };
      const key = a.id + '|' + b.id;
      if (!(key in this._match)) this._match[key] = L().matchStrokes(A, parseSample(b));
      const m = this._match[key];
      if (!m) return { strokes: A, sample: a };
      const t = Math.min(0.5, rng() * amount);
      return { strokes: L().blendStrokes(A, parseSample(b), m, t), sample: a, blend: b };
    }

    /* ---------- component knowledge harvested from decomposed characters ---------- */
    buildComponents(ids) {
      const comp = {}, ratios = {}, spacing = {}, placements = [];
      let curPref = false;     // the sample being split comes from a preferred source
      const add = (name, pos, strokes, src, aspect, frame) => {
        if (!name || Array.from(name).length !== 1) return;
        (comp[name] = comp[name] || []).push({ pos, strokes: fitBox(strokes), src, aspect, frame, raw: strokes.reduce((s, x) => s + slen(x.pts), 0), pref: curPref });
      };
      const D = (strokes) => L().descriptor({ s: strokes.map(x => L().strokeString(x.pts, x.closed)) });
      const ink = (strokes) => strokes.reduce((s, x) => s + slen(x.pts), 0);
      const refs = {};   // name → [{d, ink}] of its whole-character samples (fitted), cached
      const refOf = (name) => refs[name] || (refs[name] = this.byChar[name].slice(0, 4).map(s => { const f = fitBox(parseSample(s)); return { d: D(f), ink: ink(f) }; }));
      for (const ch in this.byChar) {
        const e = ids && ids[ch]; if (!e) continue;
        const alts = Array.isArray(e) ? e : [e];
        for (const s of this.byChar[ch]) {
          if (this.styleOnly.has(s.part)) continue;     // a style of its own (方篆) supplies whole characters only
          curPref = this._curPref = !!(this.preferredParts && this.preferredParts.has(s.part));
          const P = parseSample(s);
          for (const expr of alts) {
            const t = topIDS(expr); if (!t) continue;
            const DI = global.Zhuan.DEFAULT_INNER;
            if (DI && DI[t.op] && t.op !== '⿻' && t.kids.length === 2) {
              if (this._surround(P, t, DI[t.op], ch, comp, D, ink, refOf)) break;
              continue;
            }
            const ax = OPS2[t.op] || OPS3[t.op]; if (!ax) continue;
            const k = t.kids.length;
            const exp = k === 2 ? [0.5] : [1 / 3, 2 / 3];
            const sp = splitSample(P, ax, k, exp);
            if (!sp) continue;
            // A part that is also known as a whole character must resemble one of its samples; then it may be
            // small across the axis (口 on the left sits high and short). A part with nothing to check against
            // must span most of the glyph, else the cut probably fell in the wrong place.
            const ok = sp.parts.every((strokes, i) => {
              const name = t.kids[i];
              if (Array.from(name).length !== 1 || !this.byChar[name]) return sp.spans[i] >= 0.5;
              if (sp.spans[i] < 0.22) return false;
              const fitted = fitBox(strokes), dA = D(fitted), inkA = ink(fitted);
              return refOf(name).some(r => inkA > r.ink * 0.55 && inkA < r.ink * 1.8 && L().similarity(dA, r.d) > 0.55);
            });
            if (!ok) continue;
            sp.parts.forEach((strokes, i) => {
              const bb = bbox(strokes);
              const pos = ax === 'x' ? (k === 2 ? 'LR'[i] : 'LMR'[i]) : (k === 2 ? 'TB'[i] : 'TMB'[i]);
              if (Array.from(t.kids[i]).length === 1) add(t.kids[i], pos, strokes, ch, (bb[2] - bb[0] + 1) / (bb[3] - bb[1] + 1), sp.frames[i]);
            });
            // spacing between the two parts relative to the strokes' own spacing (see Zhuan.pairSpacing)
            if (k === 2 && global.Zhuan.pairSpacing) {
              const st = global.Zhuan.pairSpacing(sp.parts[0], sp.parts[1], ax);
              if (st && st.S > 0) {
                const rec = { rM: st.med / st.S, rm: st.min / st.S, ch };
                for (const key of [t.op, t.op + 'A:' + t.kids[0], t.op + 'B:' + t.kids[1]]) (spacing[key] = spacing[key] || []).push(rec);
              }
            }
            // placement record for the learned placement model (tools/train_placement.py): where each part sits
            if (k === 2) placements.push({ op: t.op, kids: t.kids, ch, part: s.part, G: bbox(P), A: bbox(sp.parts[0]), B: bbox(sp.parts[1]), cut: sp.ratios[0] });
            const rk = t.op + t.kids.join('|');
            (ratios[rk] = ratios[rk] || []).push(sp.ratios);
            (ratios[t.op + t.kids[0] + '@0'] = ratios[t.op + t.kids[0] + '@0'] || []).push(sp.ratios);
            break;
          }
        }
      }
      // consensus: in a pool of ≥5 samples of one component at one position, drop the ones unlike the rest
      // (a stray stroke of the neighbour that came along with the cut)
      for (const name in comp) {
        const byPos = {};
        comp[name].forEach(c => (byPos[c.pos] = byPos[c.pos] || []).push(c));
        const keep = [];
        for (const pos in byPos) {
          let pool = byPos[pos];
          // structure first: keep the samples with the most common number of enclosed spaces
          if (pool.length >= 3) {
            const hs = pool.map(c => holeCount(c.strokes));
            if (hs.every(h => h != null)) {
              const freq = {}; hs.forEach(h => freq[h] = (freq[h] || 0) + 1);
              const mode = +Object.keys(freq).sort((p, q) => freq[q] - freq[p])[0];
              if (freq[mode] >= pool.length * 0.4) pool = pool.filter((_, i) => hs[i] === mode);
            }
          }
          if (pool.length < 2) { keep.push(...pool); continue; }
          if (pool.length < 5) {
            // too few to vote out outliers, but still rank them by typicality
            const ds = pool.map(c => D(c.strokes));
            pool.forEach((c, i) => { const v = ds.filter((_, j) => j !== i).map(e => L().similarity(ds[i], e)).sort((p, q) => p - q); c.score = v[v.length >> 1]; keep.push(c); });
            continue;
          }
          const mid = (v) => v.slice().sort((p, q) => p - q)[v.length >> 1];
          const ds = pool.map(c => D(c.strokes)), ik = pool.map(c => c.raw), ns = pool.map(c => c.strokes.length);
          const ikMed = mid(ik), nMed = mid(ns);
          // typicality = median similarity to the others; a big pool (水: 700 cuts) is compared with an even
          // spread of 48 of them, not all (all-pairs cost millions of comparisons and most of the build time)
          const step = Math.max(1, Math.floor(ds.length / 48)), refIx = [];
          for (let j = 0; j < ds.length; j += step) refIx.push(j);
          const score = ds.map((d, i) => mid(refIx.filter(j => j !== i).map(j => L().similarity(d, ds[j]))));
          const med = mid(score);
          // raw ink (in the source glyph's scale) and stroke count catch an extra stroke that stretching hides
          pool.forEach((c, i) => { c.score = score[i]; if (score[i] >= Math.min(0.6, med - 0.12) && ik[i] < ikMed * 1.45 && ns[i] <= nMed + Math.max(1, Math.round(nMed * 0.5))) keep.push(c); });
        }
        comp[name] = keep;
      }
      this._comp = comp; this._ratios = ratios; this._spacing = spacing; this._placements = placements;
    }
    placements(ids) { if (!this._comp) this.buildComponents(ids); return this._placements || []; }

    /* The component index takes ~15 s to build from ~38,000 samples, and only changes when the data, the
     * switched-on sources or the building code change. Its fingerprint covers all three, so a copy kept in
     * the browser (IndexedDB) is reused until any of them changes. */
    cacheKey(ids, extra) {
      let h = 2166136261;
      const mix = (str) => { str = String(str); for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } };
      mix('v1'); mix(extra || '');
      for (const f of [parseSample, fitBox, bbox, splitSample, holeCount, topIDS, isRough, this.buildComponents, this._surround]) mix(f.toString());
      if (global.Zhuan && global.Zhuan.pairSpacing) mix(global.Zhuan.pairSpacing.toString());
      for (const p of this.parts) {
        if (this.disabled.has(p.name) || p.optIn) continue;     // off-by-default styles never feed the parts index
        mix(p.name + (p.preferred ? '*' : '') + (p.optIn ? 'o' : ''));
        for (const s of p.samples || []) { if (!s || !s.s) continue; mix(s.ch); mix(s.s.length); mix(s.s[0]); mix((s.x || 0) + '|' + s.f + '|' + s.b + '|' + s.h + '|' + s.c + '|' + s.fl + '|' + (s.g || '')); }
      }
      mix(ids ? Object.keys(ids).length : 0);
      return (h >>> 0).toString(36);
    }
    componentState() { return { comp: this._comp, ratios: this._ratios, spacing: this._spacing, placements: this._placements }; }
    adoptComponents(st) { this._comp = st.comp; this._ratios = st.ratios; this._spacing = st.spacing; this._placements = st.placements; }
    /* learn an enclosure: the outer part keeps its deformed authentic shape (辵 bent low and long so the
     * inner part fits top-right) and remembers the box its inner part occupied. Both parts are checked
     * against stand-alone samples where those exist; at least one must be checkable. */
    _surround(P, t, frame, ch, comp, D, ink, refOf) {
      const [on, iname] = t.kids;
      const single = (n) => Array.from(n).length === 1;
      const best = { score: -1 };
      for (const c of splitSurround(P, frame)) {
        let score = 0, checked = 0, ok = true;
        for (const [name, part, th] of [[on, c.outer, 0.45], [iname, c.inner, 0.55]]) {
          if (!single(name) || !this.byChar[name]) continue;
          const f = fitBox(part), dA = D(f), iA = ink(f);
          const s = Math.max(...refOf(name).map(r => (iA > r.ink * 0.5 && iA < r.ink * 2) ? L().similarity(dA, r.d) : 0));
          checked++; score += s; if (s < th) ok = false;
        }
        if (!ok || !checked || (checked === 1 && c.cost > 0.03)) continue;
        score -= c.cost * 2;
        if (score > best.score) Object.assign(best, { score, c });
      }
      if (!best.c) return false;
      const { c } = best, g = c.glyph, gw = g[2] - g[0], gh = g[3] - g[1];
      const rect = [(c.rect[0] - g[0]) / gw, (c.rect[1] - g[1]) / gh, (c.rect[2] - g[0]) / gw, (c.rect[3] - g[1]) / gh].map(v => Math.max(0, Math.min(1, v)));
      if (single(on)) (comp[on] = comp[on] || []).push({ pos: 'O' + t.op, strokes: inBox(c.outer, g), src: ch, inner: rect, raw: ink(c.outer), aspect: gw / gh, pref: !!this._curPref });
      if (single(iname)) {
        const b = bbox(c.inner), R = c.rect;
        const fr = [(b[0] - R[0]) / (R[2] - R[0]), (b[1] - R[1]) / (R[3] - R[1]), (b[2] - R[0]) / (R[2] - R[0]), (b[3] - R[1]) / (R[3] - R[1])];
        (comp[iname] = comp[iname] || []).push({ pos: 'I', strokes: fitBox(c.inner), src: ch, aspect: (b[2] - b[0] + 1) / (b[3] - b[1] + 1), frame: fr, raw: ink(c.inner), pref: !!this._curPref });
      }
      return true;
    }
    /** learned spacing for a two-part split: {rM, rm, n, from} as medians; the specific component
     *  statistics (e.g. 言 on the left) are used when there are enough of them, else the global one */
    spacing(op, kids, ids) {
      if (!this._comp) this.buildComponents(ids);
      const S = this._spacing || {};
      const med = (v) => v.slice().sort((p, q) => p - q)[v.length >> 1];
      const stat = (key) => { const r = S[key]; return r && r.length ? { rM: med(r.map(x => x.rM)), rm: med(r.map(x => x.rm)), n: r.length } : null; };
      const g = stat(op); if (!g) return null;
      const parts = [stat(op + 'A:' + (kids[0] || '')), stat(op + 'B:' + (kids[1] || ''))].filter(s => s && s.n >= 5);
      if (!parts.length) return Object.assign(g, { from: 'all' });
      // shrink the specific estimates toward the global one by their sample count
      const w = (s) => s.n / (s.n + 8);
      const mix = (k) => parts.reduce((acc, s) => acc + (g[k] + (s[k] - g[k]) * w(s)), 0) / parts.length;
      return { rM: mix('rM'), rm: mix('rm'), n: g.n, from: parts.length === 2 ? 'both parts' : 'one part' };
    }
    compSamples(name, ids) { if (!this._comp) this.buildComponents(ids); return this._comp[name] || []; }
    ratio(op, kids, ids, exact) {
      if (!this._comp) this.buildComponents(ids);
      const r = this._ratios[op + kids.join('|')] || (exact ? null : this._ratios[op + kids[0] + '@0']);
      if (!r || !r.length) return null;
      const n = r[0].length, out = [];
      for (let j = 0; j < n; j++) { const v = r.map(x => x[j]).sort((a, b) => a - b); out.push(v[v.length >> 1]); }
      return out;
    }
    componentStats() { if (!this._comp) return {}; const o = {}; for (const k in this._comp) o[k] = this._comp[k].length; return o; }
  }

  /* tiny IndexedDB key/value store for derived data (one entry kept; older ones are cleared) */
  const idb = {
    open() { return new Promise((ok, bad) => { if (!global.indexedDB) return bad(new Error('no IndexedDB')); const r = indexedDB.open('zhuan-cache', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); }); },
    async get(key) { const d = await idb.open(); return new Promise((ok, bad) => { const r = d.transaction('kv').objectStore('kv').get(key); r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error); }); },
    async put(key, val) { const d = await idb.open(); return new Promise((ok, bad) => { const t = d.transaction('kv', 'readwrite'), s = t.objectStore('kv'); s.clear(); s.put(val, key); t.oncomplete = () => ok(); t.onerror = () => bad(t.error); }); }
  };

  global.ZhuanDB = { GlyphDB, parseSample, fitBox, bbox, splitSample, topIDS, slen, idb };
})(typeof window !== 'undefined' ? window : globalThis);
