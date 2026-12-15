/* Zhuan Shu (篆书) glyph engine
 * ------------------------------------------------------------
 * Every glyph is a set of CENTERLINE strokes, rendered with one uniform pen
 * width (the defining trait of small-seal script). Strokes are written in a
 * 0..100 component box:
 *    "x y x y ..."      polyline; its corners are filleted (roundness param)
 *    "~x y x y ..."     smooth Catmull-Rom spline through the points
 *    trailing " z"      closed stroke
 * Characters are composed from components with IDS operators
 * (⿰ ⿱ ⿲ ⿳ ⿴ ⿵ ⿶ ⿷ ⿸ ⿹ ⿺ ⿻), optional ratios right after the operator,
 * e.g. "⿰.36水工". "[name]" references a multi-letter component and
 * "[!name]" a horizontally mirrored one.
 */
(function (global) {
  'use strict';

  const OPS = { '⿰': 2, '⿱': 2, '⿲': 3, '⿳': 3, '⿴': 2, '⿵': 2, '⿶': 2, '⿷': 2, '⿸': 2, '⿹': 2, '⿺': 2, '⿻': 2 };
  const DEFAULT_INNER = {
    '⿴': [20, 20, 80, 80], '⿵': [22, 25, 78, 100], '⿶': [22, 0, 78, 75], '⿷': [25, 22, 100, 78],
    '⿸': [28, 28, 100, 100], '⿹': [0, 28, 72, 100], '⿺': [28, 0, 100, 72], '⿻': [0, 0, 100, 100]
  };

  /* ---------- random ---------- */
  function gauss(rng) { let u = 0; while (!u) u = rng(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng()); }
  function mulberry32(a) {
    return function () {
      a |= 0; a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function hash() {
    let h = 2166136261 >>> 0;
    for (const x of arguments) {
      const s = String(x);
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
      h ^= 0x9e; h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  /* ---------- parsing ---------- */
  // stroke DSL: "[~]x y x y … [z] [w0.8]"   (~ spline, z closed, wN per-stroke width factor)
  function parseStroke(s) {
    s = s.trim();
    let smooth = false, closed = false, wf = 1;
    if (s[0] === '~') { smooth = true; s = s.slice(1); }
    const m = /\sw([\d.]+)\s*$/i.exec(' ' + s); if (m) { wf = +m[1] || 1; s = (' ' + s).slice(0, m.index).trim(); }
    if (/z\s*$/i.test(s)) { closed = true; s = s.replace(/z\s*$/i, ''); }
    const n = s.trim().split(/[\s,]+/).filter(Boolean).map(Number);
    const pts = [];
    for (let i = 0; i + 1 < n.length; i += 2) pts.push([n[i], n[i + 1]]);
    return { pts, smooth, closed, wf };
  }
  function strokeToString(st, dp) {
    const f = (v) => dp ? (Math.round(v * 10) / 10).toString() : Math.round(v).toString();
    return (st.smooth ? '~' : '') + st.pts.map(p => f(p[0]) + ' ' + f(p[1])).join(' ') + (st.closed ? ' z' : '') +
      (st.wf && Math.abs(st.wf - 1) > 0.01 ? ' w' + (+st.wf.toFixed(2)) : '');
  }

  // Normalise a raw component definition into {variants:[[stroke]], inner}
  function compileComponent(def) {
    if (!def) return null;
    let s = def, inner = null;
    if (!Array.isArray(def)) { s = def.s; inner = def.inner || null; }
    const variants = (Array.isArray(s[0]) ? s : [s]).map(v => v.map(parseStroke));
    return { variants, inner };
  }

  function parseExpr(str) {
    const chars = Array.from(str);
    let i = 0;
    function node() {
      const c = chars[i];
      if (c === undefined) throw new Error('Unexpected end of "' + str + '"');
      if (OPS[c]) {
        i++;
        let num = '';
        while (i < chars.length && /[0-9.,]/.test(chars[i])) num += chars[i++];
        const ratios = num ? num.split(',').filter(Boolean).map(Number) : [];
        const kids = [];
        for (let k = 0; k < OPS[c]; k++) kids.push(node());
        return { op: c, ratios, kids };
      }
      if (c === '[') {
        let j = i + 1, name = '';
        while (j < chars.length && chars[j] !== ']') name += chars[j++];
        i = j + 1;
        let mirror = false;
        if (name[0] === '!') { mirror = true; name = name.slice(1); }
        return { ref: name, mirror };
      }
      i++;
      return { ref: c, mirror: false };
    }
    const n = node();
    return n;
  }

  /* ---------- library ---------- */
  class Library {
    constructor() {
      this.components = {}; this.chars = {}; this.aliases = {}; this._cc = {}; this.traced = {};
      this.override = new Set(); this.preferTraced = false;
      this.db = null;          // ZhuanDB.GlyphDB of learned samples
      this.ids = null;         // IDS decompositions for composing unseen characters
      this.useLearned = true;  // learned forms first
      this.showConstructed = false; // also offer hand-built / IDS-composed forms when learned ones exist
      this._res = {};
    }
    // can this reference be drawn from some source? (memoised; IDS recursion bounded)
    resolvable(ref, depth) {
      depth = depth || 0;
      if (ref in this._res) return this._res[ref];
      if (depth > 8) return false;
      let ok = !!(this.components[ref] || this.chars[ref] || this.traced[ref] ||
        (this.useLearned && this.db && (this.db.has(ref) || this.db.compSamples(ref, this.ids).length)));
      if (!ok && this.ids && this.ids[ref]) {
        this._res[ref] = false; // cycle guard
        ok = [].concat(this.ids[ref]).some(e => this.exprResolvable(e, depth + 1));
      }
      return (this._res[ref] = ok);
    }
    exprResolvable(expr, depth) {
      try { return leafRefs(parseExpr(expr)).every(r => this.resolvable(r, depth)); } catch (e) { return false; }
    }
    // fraction of an expression's leaves that come from learned data
    learnedShare(expr) {
      try {
        const refs = leafRefs(parseExpr(expr));
        return refs.filter(r => this.db && (this.db.has(r) || this.db.compSamples(r, this.ids).length)).length / refs.length;
      } catch (e) { return 0; }
    }
    addComponents(obj) { for (const k in obj) { this.components[k] = obj[k]; delete this._cc[k]; } }
    addChars(obj) { for (const k in obj) this.chars[k] = Array.isArray(obj[k]) ? obj[k] : [obj[k]]; }
    addAliases(obj) { for (const k in obj) this.aliases[k] = Array.isArray(obj[k]) ? obj[k] : [obj[k]]; }
    /* simplified -> traditional table (data/s2t.js): those aliases come before the simplified form itself */
    addSimplified(obj) { this.aliasFirst = this.aliasFirst || new Set(); for (const k in obj) { if (!this.aliases[k]) this.aliases[k] = [obj[k]]; this.aliasFirst.add(k); } }
    comp(name) {
      if (this._cc[name] === undefined) this._cc[name] = compileComponent(this.components[name] || this.traced[name]);
      return this._cc[name];
    }
    tracedComp(name) {
      const t = this.traced[name];
      if (!t) return null;
      if (!t._c) t._c = compileComponent(t);
      return t._c;
    }
    hasDirect(ch) { return !!(this.chars[ch] || this.components[ch] || this.traced[ch] || (this.db && this.db.has(ch))); }
    invalidate() { this._res = {}; this._cc = {}; }
    /* all candidate forms of a typed character, best first:
     *   learned layout groups (authentic samples) → user overrides → IDS compositions built from learned
     *   components → hand-built forms → traced font glyphs */
    candidates(ch) {
      const list = [];
      const seen = new Set();
      const add = (c) => {
        if (seen.has(c)) return; seen.add(c);
        const start = list.length;
        const traced = () => { if (this.traced[c]) list.push({ ch: c, expr: null, variant: 0, traced: true, kind: 'font' }); };
        const comps = () => {
          if (!this.components[c]) return;
          const cc = this.comp(c);
          cc.variants.forEach((_, vi) => list.push({ ch: c, expr: null, variant: vi, kind: 'hand' }));
        };
        if (this.preferTraced) traced();
        if (this.override.has(c)) comps();
        let learned = false;
        if (this.useLearned && this.db && !this.override.has(c)) {
          this.db.groups(c).forEach((g, gi) => list.push({ ch: c, learned: true, group: gi, n: g.length, kind: 'learned', pref: !!g.pref }));
          learned = list.length > start;
        }
        if (!learned || this.showConstructed) {
          const auto = [];
          if (this.useLearned && this.db && this.ids && this.ids[c] && !this.override.has(c)) {
            for (const e of [].concat(this.ids[c])) {
              const share = this.learnedShare(e);
              if (share > 0 && this.exprResolvable(e)) auto.push({ ch: c, expr: e, auto: true, share, kind: 'composed' });
            }
            auto.sort((a, b) => b.share - a.share);
          }
          const strong = auto.filter(a => a.share >= 0.5);
          strong.forEach(a => list.push(a));
          if (this.chars[c]) this.chars[c].forEach(e => list.push({ ch: c, expr: e, kind: 'hand' }));
          else if (!this.override.has(c)) comps();
          auto.filter(a => a.share < 0.5).forEach(a => list.push(a));
          if (list.length === start && this.ids && this.ids[c]) // last resort: any resolvable IDS
            [].concat(this.ids[c]).forEach(e => { if (this.exprResolvable(e)) list.push({ ch: c, expr: e, auto: true, kind: 'composed' }); });
        }
        if (!this.preferTraced && list.length === start) traced();
        // rough samples (poor trace or blotted source) only when nothing else can draw the character
        if (list.length === start && this.useLearned && this.db && this.db.hasRough && this.db.hasRough(c))
          this.db.groups(c, true).forEach((g, gi) => list.push({ ch: c, learned: true, rough: true, group: gi, n: g.length, kind: 'learned' }));
      };
      // a purely simplified character (词) is drawn as its traditional seal form first (詞)
      if (this.aliasFirst && this.aliasFirst.has(ch)) { (this.aliases[ch] || []).forEach(add); add(ch); }
      else { add(ch); (this.aliases[ch] || []).forEach(add); }
      return list;
    }
    allChars() {
      const s = new Set([...Object.keys(this.chars), ...Object.keys(this.components).filter(k => Array.from(k).length === 1),
        ...(this.db ? this.db.chars() : [])]);
      return [...s].sort((a, b) => a.codePointAt(0) - b.codePointAt(0));
    }
  }

  /* the more typical half of a component pool (score = median similarity to the other samples of the
   * same component at the same position): odd cuts, cramped or idiosyncratic forms are left out */
  /* parts cut from a preferred source (a clean seal font), when there are any */
  function preferPool(pool) { return pool.some(c => c.pref) ? pool.filter(c => c.pref) : pool; }
  function typical(pool) {
    if (pool.length < 4 || pool.some(c => c.score == null)) return pool;
    const m = pool.map(c => c.score).sort((a, b) => a - b)[pool.length >> 1];
    return pool.filter(c => c.score >= m);
  }

  function leafRefs(n, out) {
    out = out || [];
    if (n.ref !== undefined) out.push(n.ref); else n.kids.forEach(k => leafRefs(k, out));
    return out;
  }

  /* ---------- layout (unit space 0..1) ----------
   * Leaves carry strokes ({pts 0..100, smooth, closed, wf}) and the box they are fitted into.
   * Resolution order for a component reference:
   *   user override → learned positional component (e.g. 水 learned on the left) → learned whole
   *   character → hand-built composition / component → IDS decomposition → missing */
  function layoutGlyph(lib, cand, rng, P) {
    const leaves = [];
    leaves.splits = [];
    const jit = (P.randomness || 0);
    const rj = () => (rng() - 0.5) * 2 * 0.045 * jit;
    const gap = P.gap;
    const bal = P.balance == null ? 0.6 : P.balance;
    const db = lib.useLearned ? lib.db : null;

    const handStrokes = (comp, v) => comp.variants[v % comp.variants.length];

    // where a positional sample goes inside its slot box (a small 口 stays small and high)
    function subBox(c, box) {
      if (!c.frame) return null;
      const f = c.frame.map(v => Math.max(0, Math.min(1, v)));
      if (!((f[2] - f[0]) * (f[3] - f[1]) < 0.85 && f[2] - f[0] > 0.1 && f[3] - f[1] > 0.1)) return null;
      const bw = box[2] - box[0], bh = box[3] - box[1];
      return [box[0] + f[0] * bw, box[1] + f[1] * bh, box[0] + f[2] * bw, box[1] + f[3] * bh];
    }
    const slotOf = (c) => { const f = c.frame; return f ? (c.aspect || 1) / Math.max(0.05, (f[2] - f[0]) / Math.max(0.05, f[3] - f[1])) : (c.aspect || 1); };
    const aspectOf = (box) => (box[2] - box[0]) / Math.max(1e-3, (box[3] - box[1]) * (P.aspect || 1.38));
    function posPool(ref, pos) {
      if (!db || lib.override.has(ref)) return [];
      return preferPool(typical(db.compSamples(ref, lib.ids).filter(c => c.pos === pos)));
    }
    /* facing-edge profile of a sample placed in a box: per band across the axis, the farthest (side 'max')
     * or nearest ('min') ink along it. a = 0 for ⿰ (x along, bands in y), 1 for ⿱. */
    function edgeProfile(c, box, a, side, span) {
      const N = 16, out = new Array(N).fill(null), sb = subBox(c, box) || box, o = 1 - a;
      const map = (p) => [sb[0] + p[0] / 100 * (sb[2] - sb[0]), sb[1] + p[1] / 100 * (sb[3] - sb[1])];
      for (const s of c.strokes) {
        const pts = s.pts.map(map);
        for (let i = 0; i < pts.length; i++) {
          const q = pts[i], r = pts[Math.min(pts.length - 1, i + 1)];
          for (let t = 0; t < 1; t += 0.34) {
            const v = [q[0] + (r[0] - q[0]) * t, q[1] + (r[1] - q[1]) * t];
            const b = Math.floor((v[o] - span[0]) / (span[1] - span[0]) * N);
            if (b < 0 || b >= N) continue;
            if (out[b] == null || (side === 'max' ? v[a] > out[b] : v[a] < out[b])) out[b] = v[a];
          }
        }
      }
      return out;
    }
    /* pick a pair of variants for a two-part split whose facing edges complement each other (the gap
     * between them is even along the seam, like a well-kerned letter pair). Returns [a, b] or null. */
    function pickPair(refA, posA, boxA, refB, posB, boxB, horiz) {
      const pa = posPool(refA, posA), pb = posPool(refB, posB);
      if (!pa.length || !pb.length || pa.length * pb.length < 2) return null;
      const a = horiz ? 0 : 1, span = horiz ? [boxA[1], boxA[3]] : [boxA[0], boxA[2]];
      const ext = horiz ? boxB[2] - boxA[0] : boxB[3] - boxA[1];
      const ea = pa.map(c => edgeProfile(c, boxA, a, 'max', span)), eb = pb.map(c => edgeProfile(c, boxB, a, 'min', span));
      const asA = aspectOf(boxA), asB = aspectOf(boxB);
      const cand = [];
      pa.forEach((ca, i) => pb.forEach((cb, j) => {
        const g = []; for (let k = 0; k < 16; k++) if (ea[i][k] != null && eb[j][k] != null) g.push(eb[j][k] - ea[i][k]);
        if (g.length < 3) return;
        const m = g.reduce((s, v) => s + v, 0) / g.length, sd = Math.sqrt(g.reduce((s, v) => s + (v - m) * (v - m), 0) / g.length);
        const fit = sd / ext + 0.04 * (Math.abs(Math.log(slotOf(ca) / asA)) + Math.abs(Math.log(slotOf(cb) / asB)));
        cand.push({ ca, cb, fit });
      }));
      if (!cand.length) return null;
      const best = Math.min(...cand.map(c => c.fit)), tau = 0.004 + 0.02 * (P.randomness || 0);
      const w = cand.map(c => Math.exp(-(c.fit - best) / tau));
      let t = rng() * w.reduce((s, v) => s + v, 0), k = 0;
      while (k < cand.length - 1 && (t -= w[k]) > 0) k++;
      return [cand[k].ca, cand[k].cb];
    }
    const forced = new Map();   // ref@pos → sample chosen by pickPair

    function learnedFor(ref, pos, box) {
      if (!db) return null;
      const fk = ref + '@' + pos;
      if (forced.has(fk)) { const c = forced.get(fk); forced.delete(fk); return { strokes: c.strokes, src: 'component:' + c.src, box: subBox(c, box), framed: !!c.frame }; }
      const cs = db.compSamples(ref, lib.ids);
      const slotAspect = aspectOf(box);
      let pool = pos ? cs.filter(c => c.pos === pos) : [];
      if (!pool.length && db.has(ref)) {
        const groups = db.groups(ref);
        const np = groups.filter(x => x.pref).length;     // preferred-source groups come first
        const g = groups[P.randomVariants ? Math.floor(rng() * (np || groups.length)) : 0];
        const r = db.groupStrokes(g, rng, P.randomness);
        let st = r.strokes;
        // natural shape of the whole character vs the slot: squeezed hard → drop the end hooks first
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const s of st) for (const [x, y] of s.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        const natural = Math.max(1, x1 - x0) / Math.max(1, (y1 - y0) * 1.38);
        const squeeze = slotAspect / natural;
        if (squeeze < 0.7 || squeeze > 1.45) st = trimHooks(st);
        return { strokes: fitStrokes(st), src: 'learned' };
      }
      if (!pool.length) pool = cs;
      if (!pool.length) return null;
      pool = preferPool(typical(pool));
      // prefer samples cut from a slot shaped like this one (a framed sample's slot = its aspect ÷ frame aspect)
      const wts = pool.map(c => Math.exp(-3 * Math.abs(Math.log(slotOf(c) / slotAspect))));
      let t = rng() * wts.reduce((a, b) => a + b, 0), k = 0;
      while (k < pool.length - 1 && (t -= wts[k]) > 0) k++;
      const c = pool[k];
      // keep the part where it sat in its source slot (a small 口 stays small and high), not stretched to fill it
      return { strokes: c.strokes, src: 'component:' + c.src, box: subBox(c, box), framed: !!c.frame };
    }

    // learned placement hints: ref@pos → the part's extent across the split, as 0..1 of its slot
    const hints = new Map();
    function hinted(ref, pos, box) {
      const h = hints.get(ref + '@' + pos); if (!h) return box;
      hints.delete(ref + '@' + pos);
      const b = box.slice(), a = h.a, lo = box[a], ext = box[a + 2] - box[a];
      b[a] = lo + ext * h.lo; b[a + 2] = lo + ext * h.hi;
      return b;
    }
    function placeRef(ref, mirror, box, depth, pos) {
      if (depth > 12) return;
      if (lib.override.has(ref) && lib.components[ref]) {
        const comp = lib.comp(ref);
        leaves.push({ strokes: handStrokes(comp, P.randomVariants ? Math.floor(rng() * comp.variants.length) : 0), box: hinted(ref, pos, box), mirror, src: 'custom' });
        return;
      }
      const L = learnedFor(ref, pos, box);
      // a sample cut from a glyph with its own frame keeps where it sat there; others take the learned placement
      if (L) { leaves.push({ strokes: L.strokes, box: L.box || (L.framed ? box : hinted(ref, pos, box)), mirror, src: L.src, learned: true }); return; }
      box = hinted(ref, pos, box);
      const cc = lib.chars[ref];
      if (cc) { place(parseExpr(cc[P.randomVariants ? Math.floor(rng() * cc.length) : 0]), box, depth + 1, mirror); return; }
      const comp = lib.comp(ref);
      if (comp) { leaves.push({ strokes: handStrokes(comp, P.randomVariants ? Math.floor(rng() * comp.variants.length) : 0), box, mirror, src: 'hand' }); return; }
      if (lib.traced[ref]) { const t = lib.tracedComp(ref); leaves.push({ strokes: t.variants[0], box, mirror, src: 'font' }); return; }
      if (lib.ids && lib.ids[ref]) {
        const alts = [].concat(lib.ids[ref]).filter(e => lib.exprResolvable(e, depth));
        if (alts.length) { place(parseExpr(alts[0]), box, depth + 1, mirror); return; }
      }
      leaves.push({ missing: ref, box });
    }

    // density of a sub-tree: how many vertical (nx) / horizontal (ny) stroke levels it holds
    const memo = {};
    function density(n, depth) {
      depth = depth || 0;
      if (depth > 10) return { nx: 1, ny: 1 };
      if (n.ref !== undefined) {
        const r = n.ref;
        if (memo[r]) return memo[r];
        let st = null;
        if (db && db.has(r)) st = db.parsed(db.samples(r)[0]);
        else if (db && db.compSamples(r, lib.ids).length) st = db.compSamples(r, lib.ids)[0].strokes;
        else if (lib.chars[r]) return (memo[r] = density(parseExpr(lib.chars[r][0]), depth + 1));
        else if (lib.components[r]) st = lib.comp(r).variants[0];
        else if (lib.ids && lib.ids[r]) { const e = [].concat(lib.ids[r])[0]; try { return (memo[r] = density(parseExpr(e), depth + 1)); } catch (x) { /* fall through */ } }
        if (!st) return (memo[r] = { nx: 1, ny: 1 });
        const u = st.map(s => ({ pts: s.pts.map(([x, y]) => [x / 100, y / 100]), closed: s.closed }));
        return (memo[r] = { nx: Math.max(1, collectLevels(u, 'x').length), ny: Math.max(1, collectLevels(u, 'y').length) });
      }
      const ds = n.kids.map(k => density(k, depth + 1));
      if (n.op === '⿰' || n.op === '⿲') return { nx: ds.reduce((a, d) => a + d.nx, 0), ny: Math.max(...ds.map(d => d.ny)) };
      if (n.op === '⿱' || n.op === '⿳') return { nx: Math.max(...ds.map(d => d.nx)), ny: ds.reduce((a, d) => a + d.ny, 0) };
      return { nx: Math.max(...ds.map(d => d.nx)) + 1, ny: Math.max(...ds.map(d => d.ny)) + 1 };
    }
    // split ratios: explicit (hand-tuned) or learned from examples, pulled toward equal stroke spacing
    function ratiosFor(n) {
      const k = n.kids.length;
      const axis = (n.op === '⿰' || n.op === '⿲') ? 'nx' : 'ny';
      const d = n.kids.map(c => density(c)[axis] + 0.6);
      const sum = d.reduce((a, b) => a + b, 0);
      const dens = []; let acc = 0; for (let i = 0; i < k - 1; i++) { acc += d[i] / sum; dens.push(acc); }
      let base = null, pull = 0.7;
      if (n.ratios.length) { base = []; let a = 0; for (let i = 0; i < k - 1; i++) { a += (n.ratios[i] != null ? n.ratios[i] : 1 / k); base.push(a); } pull = 0.3; }
      else if (db) {
        const kidNames = n.kids.map(c => c.ref !== undefined ? c.ref : '');
        const lr = db.ratio(n.op, kidNames, lib.ids);
        if (lr) { base = lr; pull = 0.35; }
      }
      if (!base) { base = []; for (let i = 1; i < k; i++) base.push(i / k); }
      return base.map((b, i) => Math.min(0.8, Math.max(0.2, b + (dens[i] - b) * pull * bal)));
    }

    function place(n, box, depth, mirror, pos) {
      if (n.ref !== undefined) { placeRef(n.ref, mirror !== n.mirror, box, depth, pos); return; }
      const [x0, y0, x1, y1] = box;
      const w = x1 - x0, h = y1 - y0;
      let kids = n.kids;
      switch (n.op) {
        case '⿰': case '⿱': case '⿲': case '⿳': {
          const horiz = n.op === '⿰' || n.op === '⿲';
          const k = kids.length;
          // learned placement (js/placement.js): where the cut falls and how tall / wide each part sits across
          // the split, predicted from the parts' stand-alone forms, drawn from the learned spread. Pairs seen
          // in authentic glyphs keep their measured cut.
          const PL = global.ZhuanPlacement, pw = P.placement == null ? 1 : P.placement;
          let pred = null;
          if (k === 2 && PL && pw > 0 && !n.ratios.length && kids[0].ref !== undefined && kids[1].ref !== undefined) {
            const p = PL.predict(lib, n.op, kids[0].ref, kids[1].ref, P.lyb || 0);
            if (p) {
              const t = Math.min(1, P.randomness || 0) * 0.6, d = (key) => p.mu[key] + (t > 0 ? p.sd[key] * gauss(rng) * t : 0);
              pred = { cut: d('cut'), across: [[d('aC'), d('aE')], [d('bC'), d('bE')]] };
            }
          }
          let cuts = ratiosFor(n);
          if (pred && !(db && db.ratio(n.op, n.kids.map(c => c.ref), lib.ids, true)))
            cuts[0] = Math.min(0.8, Math.max(0.2, cuts[0] + (pred.cut - cuts[0]) * pw));
          else cuts = cuts.map(c => c + rj());
          let posNames = k === 2 ? (horiz ? ['L', 'R'] : ['T', 'B']) : (horiz ? ['L', 'M', 'R'] : ['T', 'M', 'B']);
          // across-the-split box of each part, blended with the full slot by the placement weight
          const across = pred ? pred.across.map(([c, e]) => {
            e = Math.min(1, Math.max(0.3, e)); c = Math.min(1 - e / 2, Math.max(e / 2, c));
            const E = 1 - (1 - e) * pw, C = 0.5 + (c - 0.5) * pw;
            return E > 0.95 ? null : (!horiz && mirror ? [1 - C - E / 2, 1 - C + E / 2] : [C - E / 2, C + E / 2]);
          }) : [null, null, null];
          if (horiz && mirror) { kids = kids.slice().reverse(); cuts = cuts.map(c => 1 - c).reverse(); posNames = posNames.slice().reverse(); across.reverse(); }
          const edges = [0, ...cuts, 1];
          const ranges = [];
          const boxes = kids.map((_, i) => {
            const a = edges[i] + (i ? gap / 2 : 0), b = edges[i + 1] - (i < k - 1 ? gap / 2 : 0);
            return horiz ? [x0 + w * a, y0, x0 + w * b, y1] : [x0, y0 + h * a, x1, y0 + h * b];
          });
          // two learned parts: choose variants whose facing edges fit together
          if (k === 2 && P.integrate !== false && !mirror && kids[0].ref !== undefined && kids[1].ref !== undefined && !kids[0].mirror && !kids[1].mirror) {
            const pr = pickPair(kids[0].ref, posNames[0], boxes[0], kids[1].ref, posNames[1], boxes[1], horiz);
            if (pr) { forced.set(kids[0].ref + '@' + posNames[0], pr[0]); forced.set(kids[1].ref + '@' + posNames[1], pr[1]); }
          }
          for (let i = 0; i < k; i++) {
            const start = leaves.length;
            if (across[i] && kids[i].ref !== undefined) hints.set(kids[i].ref + '@' + posNames[i], { lo: across[i][0], hi: across[i][1], a: horiz ? 1 : 0 });
            place(kids[i], boxes[i], depth, mirror, posNames[i]);
            ranges.push([start, leaves.length]);
          }
          kids.forEach((c, i) => { if (c.ref !== undefined) { forced.delete(c.ref + '@' + posNames[i]); hints.delete(c.ref + '@' + posNames[i]); } });
          // remember every two-part split with the leaves on each side, for the final spacing pass. Leaves
          // are placed depth-first, so inner splits are recorded before the splits that contain them.
          if (k === 2 && ranges[0][1] > ranges[0][0] && ranges[1][1] > ranges[1][0])
            leaves.splits.push({ op: n.op, kids: kids.map(c => c.ref !== undefined ? c.ref : ''), A: ranges[0], B: ranges[1] });
          break;
        }
        case '⿻':
          place(kids[0], box, depth, mirror);
          place(kids[1], box, depth, mirror);
          break;
        default: { // surround family
          const outer = kids[0];
          let inner = DEFAULT_INNER[n.op];
          if (outer.ref !== undefined && !lib.chars[outer.ref]) {
            const c = lib.comp(outer.ref);
            if (c && c.inner) inner = c.inner;
          }
          let [ix0, iy0, ix1, iy1] = inner;
          const om = mirror !== !!outer.mirror;
          if (om) { const t = 100 - ix1; ix1 = 100 - ix0; ix0 = t; }
          const start = leaves.length;
          const g = gap * 0.5;
          // learned enclosure: an authentic outer part cut from a character with the same structure keeps its
          // deformed shape (辵 long and low) and says where its inner part went
          const os = preferPool(typical(db && outer.ref !== undefined && !lib.override.has(outer.ref) ? db.compSamples(outer.ref, lib.ids).filter(c => c.pos === 'O' + n.op) : []));
          if (os.length) {
            const c = os[Math.floor(rng() * os.length)];
            const fl = !!outer.mirror !== !!mirror;
            leaves.push({ strokes: c.strokes, box, mirror: fl, src: 'component:' + c.src, learned: true });
            let [a0, b0, a1, b1] = c.inner; if (fl) { const tt = 1 - a1; a1 = 1 - a0; a0 = tt; }
            const pref = [x0 + w * a0 + (a0 > 0.02 ? g : 0), y0 + h * b0 + (b0 > 0.02 ? g : 0), x0 + w * a1 - (a1 < 0.98 ? g : 0), y0 + h * b1 - (b1 < 0.98 ? g : 0)];
            const fr = freeInner(leaves.slice(start), box, [ix0, iy0, ix1, iy1], pref);
            place(kids[1], fr || pref, depth, mirror, 'I');
            break;
          }
          place(outer, box, depth, mirror, 'O');
          // the inner part goes into the space the outer component's real strokes leave free (a learned
          // 辵 is shaped differently from a fixed default frame), touching the open side(s)
          const free = freeInner(leaves.slice(start), box, [ix0, iy0, ix1, iy1]);
          if (free) { place(kids[1], free, depth, mirror, 'I'); break; }
          place(kids[1], [x0 + w * ix0 / 100 + (ix0 > 0 ? g : 0), y0 + h * iy0 / 100 + (iy0 > 0 ? g : 0),
            x0 + w * ix1 / 100 - (ix1 < 100 ? g : 0), y0 + h * iy1 / 100 - (iy1 < 100 ? g : 0)], depth, mirror, 'I');
        }
      }
    }

    /* largest rectangle of the surround box that no outer stroke comes near (one pen + gap of clearance),
     * touching the sides the default frame leaves open (an edge at 0/100 = open). null when the outer part
     * has no geometry or leaves too little room. */
    function freeInner(outerLeaves, box, frame, prefer) {
      const [x0, y0, x1, y1] = box, w = x1 - x0, h = y1 - y0;
      if (!outerLeaves.length || outerLeaves.some(l => !l.strokes)) return null;
      const N = 28, occ = new Uint8Array(N * N);
      const aspect = P.aspect || 1.38;
      const clear = (P.weight || 5) / 100 * 1.25 + gap * 0.6;          // in unit-x
      const rx = Math.max(1, Math.round(clear / (w / N))), ry = Math.max(1, Math.round(clear / aspect / (h / N)));
      const mark = (x, y) => {
        const gx = Math.floor((x - x0) / w * N), gy = Math.floor((y - y0) / h * N);
        for (let j = gy - ry; j <= gy + ry; j++) for (let i = gx - rx; i <= gx + rx; i++) if (i >= 0 && j >= 0 && i < N && j < N) occ[j * N + i] = 1;
      };
      for (const lf of outerLeaves) {
        const [bx0, by0, bx1, by1] = lf.box;
        const U = ([x, y]) => [bx0 + (lf.mirror ? 100 - x : x) / 100 * (bx1 - bx0), by0 + y / 100 * (by1 - by0)];
        for (const s of lf.strokes) {
          const p = (s.closed ? s.pts.concat([s.pts[0]]) : s.pts).map(U);
          for (let i = 0; i < p.length; i++) {
            if (!i) { mark(p[0][0], p[0][1]); continue; }
            const n = Math.ceil(Math.max(Math.abs(p[i][0] - p[i - 1][0]) / w, Math.abs(p[i][1] - p[i - 1][1]) / h) * N * 2) + 1;
            for (let k = 1; k <= n; k++) mark(p[i - 1][0] + (p[i][0] - p[i - 1][0]) * k / n, p[i - 1][1] + (p[i][1] - p[i - 1][1]) * k / n);
          }
        }
      }
      const sum = new Int32Array((N + 1) * (N + 1));
      for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) sum[(j + 1) * (N + 1) + i + 1] = occ[j * N + i] + sum[j * (N + 1) + i + 1] + sum[(j + 1) * (N + 1) + i] - sum[j * (N + 1) + i];
      const filled = (i0, j0, i1, j1) => sum[j1 * (N + 1) + i1] - sum[j0 * (N + 1) + i1] - sum[j1 * (N + 1) + i0] + sum[j0 * (N + 1) + i0];
      // a preferred (learned) inner box is kept when the outer strokes leave it clear
      if (prefer) {
        const q = (v, o, s) => Math.max(0, Math.min(N, Math.round((v - o) / s * N)));
        const i0 = q(prefer[0], x0, w), j0 = q(prefer[1], y0, h), i1 = q(prefer[2], x0, w), j1 = q(prefer[3], y0, h);
        if (i1 > i0 && j1 > j0 && filled(i0, j0, i1, j1) <= 0.03 * (i1 - i0) * (j1 - j0)) return prefer;
      }
      const openL = frame[0] <= 0, openT = frame[1] <= 0, openR = frame[2] >= 100, openB = frame[3] >= 100;
      let best = null, bs = 0;
      for (let j0 = 0; j0 < N; j0++) for (let j1 = j0 + 3; j1 <= N; j1++) {
        if ((openT && j0 !== 0) || (openB && j1 !== N)) continue;
        for (let i0 = 0; i0 < N; i0++) for (let i1 = i0 + 3; i1 <= N; i1++) {
          if ((openL && i0 !== 0) || (openR && i1 !== N)) continue;
          if (filled(i0, j0, i1, j1)) continue;
          // area, mildly preferring a shape not too far from square (in real proportions)
          const ar = ((i1 - i0) * w) / ((j1 - j0) * h * aspect);
          const sc = (i1 - i0) * (j1 - j0) * Math.exp(-0.25 * Math.abs(Math.log(ar)));
          if (sc > bs) { bs = sc; best = [i0, j0, i1, j1]; }
        }
      }
      if (!best || (best[2] - best[0]) * (best[3] - best[1]) < 0.1 * N * N) return null;
      return [x0 + w * best[0] / N, y0 + h * best[1] / N, x0 + w * best[2] / N, y0 + h * best[3] / N];
    }

    const root = [0, 0, 1, 1];
    if (cand.learned) {
      const gs = db.groups(cand.ch, !!cand.rough), g = gs[cand.group] || gs[0];
      const r = db.groupStrokes(g, rng, P.randomness);
      leaves.push({ strokes: r.strokes, box: root, mirror: false, src: 'learned', learned: true, whole: true, sample: r.sample, blend: r.blend });
    } else if (cand.expr) place(parseExpr(cand.expr), root, 0, false);
    else {
      const comp = cand.traced ? lib.tracedComp(cand.ch) : lib.comp(cand.ch);
      if (comp) leaves.push({ strokes: handStrokes(comp, cand.variant || 0), box: root, mirror: false, src: cand.traced ? 'font' : 'hand' });
    }
    return leaves;
  }

  /* A whole character squeezed hard into a component slot (司 → the narrow right half of 詞): its small
   * end hooks fold into squiggles. A calligrapher writing it narrow drops them, so cut the part of each
   * stroke end (within the first/last quarter of its length) that turns back against the stroke's run. */
  function trimHooks(strokes) {
    const turnBack = (p) => {
      const n = p.length; if (n < 6) return 0;
      const cum = [0]; for (let i = 1; i < n; i++) cum.push(cum[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
      const L = cum[n - 1]; if (L < 12) return 0;
      const at = (t) => { let i = 0; while (i < n - 1 && cum[i] < t * L) i++; return i; };
      const a = at(0.25), b = at(0.45);
      const mx = p[b][0] - p[a][0], my = p[b][1] - p[a][1], mn = Math.hypot(mx, my) || 1;
      let cut = 0;
      for (let i = 0; i < a; i++) {
        const dx = p[i + 1][0] - p[i][0], dy = p[i + 1][1] - p[i][1], dn = Math.hypot(dx, dy) || 1;
        if ((dx * mx + dy * my) / (dn * mn) < -0.17) cut = i + 1;   // turns back by more than ~100°
      }
      return cut;
    };
    return strokes.map(s => {
      if (s.closed || s.pts.length < 6) return s;
      let p = s.pts.slice();
      const c0 = turnBack(p); if (c0) p = p.slice(c0);
      const r = p.slice().reverse(), c1 = turnBack(r); if (c1) p = r.slice(c1).reverse();
      return p.length >= 2 ? { ...s, pts: p } : s;
    });
  }

  // stretch a learned whole-character sample to fill a component slot (seal parts fill their space)
  function fitStrokes(strokes) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of strokes) for (const [x, y] of s.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const w = Math.max(x1 - x0, 8), h = Math.max(y1 - y0, 8), cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    return strokes.map(s => ({ ...s, pts: s.pts.map(([x, y]) => [50 + (x - cx) / w * 100, 50 + (y - cy) / h * 100]) }));
  }

  /* ---------- balancing: let neighbouring components give way to each other ----------
   * Points of different components closer than d0 push each other apart through a smooth
   * (Gaussian RBF) displacement field, so components bend/wrap slightly instead of colliding,
   * and joined strokes inside one component stay joined. */
  function separate(strokes, d0, ay, strength) {
    if (!(strength > 0)) return;
    const sig = d0 * 2.2, s2 = 2 * sig * sig;
    for (let it = 0; it < 3; it++) {
      const pts = [];
      for (const s of strokes) {
        const p = s.pts;
        for (let i = 0; i < p.length; i++) {
          pts.push({ x: p[i][0], y: p[i][1] * ay, c: s.comp });
          if (i < p.length - 1) { // densify long segments so a straight bar still "feels" its neighbours
            const L = Math.hypot(p[i + 1][0] - p[i][0], (p[i + 1][1] - p[i][1]) * ay), n = Math.floor(L / (d0 * 0.7));
            for (let k = 1; k < n; k++) pts.push({ x: p[i][0] + (p[i + 1][0] - p[i][0]) * k / n, y: (p[i][1] + (p[i + 1][1] - p[i][1]) * k / n) * ay, c: s.comp });
          }
        }
      }
      const cell = {}, key = (x, y) => Math.floor(x / d0) + ',' + Math.floor(y / d0);
      pts.forEach((p, i) => { (cell[key(p.x, p.y)] = cell[key(p.x, p.y)] || []).push(i); });
      const centers = [];
      pts.forEach((p) => {
        const gx = Math.floor(p.x / d0), gy = Math.floor(p.y / d0);
        let vx = 0, vy = 0, n = 0;
        for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const j of (cell[(gx + dx) + ',' + (gy + dy)] || [])) {
          const q = pts[j]; if (q.c === p.c) continue;
          const d = Math.hypot(p.x - q.x, p.y - q.y);
          if (d < d0 && d > 1e-6) { vx += (p.x - q.x) / d * (d0 - d) * 0.5; vy += (p.y - q.y) / d * (d0 - d) * 0.5; n++; }
        }
        if (n) centers.push({ x: p.x, y: p.y, c: p.c, vx: vx / n * strength, vy: vy / n * strength });
      });
      if (!centers.length) return;
      for (const s of strokes) {
        s.pts = s.pts.map(([x, yu]) => {
          const y = yu * ay;
          let dx = 0, dy = 0, ws = 0;
          for (const c of centers) {
            if (c.c !== s.comp) continue;
            const e = Math.exp(-((x - c.x) ** 2 + (y - c.y) ** 2) / s2);
            if (e < 1e-3) continue;
            dx += c.vx * e; dy += c.vy * e; ws += e;
          }
          const k = 1 / Math.max(1, ws);
          return [x + dx * k, (y + dy * k) / ay];
        });
      }
    }
  }

  /* ---------- warps ---------- */
  function collectLevels(strokes, axis) {
    const L = [];
    const o = axis === 'y' ? 1 : 0, a = 1 - o;
    // runs of consecutive near-parallel segments (works for sparse hand strokes and dense learned ones)
    for (const s of strokes) {
      const p = s.pts, n = p.length;
      const segs = s.closed ? n : n - 1;
      let run = null;
      const flush = () => { if (run && run.d > 0.07 && run.e < 0.3 * run.d) L.push({ v: run.sv / run.d, w: run.d }); run = null; };
      for (let i = 0; i < segs; i++) {
        const A = p[i], B = p[(i + 1) % n];
        const d = Math.abs(B[a] - A[a]), e = Math.abs(B[o] - A[o]);
        if (d > 1e-9 && e < 0.36 * d) {
          if (!run) run = { d: 0, e: 0, sv: 0 };
          run.d += d; run.e += e; run.sv += d * (A[o] + B[o]) / 2;
        } else flush();
      }
      flush();
    }
    L.sort((p, q) => p.v - q.v);
    const C = [];
    for (const l of L) {
      const last = C[C.length - 1];
      if (last && l.v - last.v < 0.035) { last.v = (last.v * last.w + l.v * l.w) / (last.w + l.w); last.w += l.w; }
      else C.push({ v: l.v, w: l.w });
    }
    return C.map(c => c.v);
  }
  function pwlMap(knots) {
    // knots sorted by x; returns f
    return function (x) {
      if (x <= knots[0][0]) return x + (knots[0][1] - knots[0][0]);
      for (let i = 1; i < knots.length; i++) {
        if (x <= knots[i][0]) {
          const [xa, ya] = knots[i - 1], [xb, yb] = knots[i];
          const t = (x - xa) / ((xb - xa) || 1);
          return ya + (yb - ya) * t;
        }
      }
      const k = knots[knots.length - 1];
      return x + (k[1] - k[0]);
    };
  }
  function evenMap(levels, k) {
    if (levels.length < 3 || k <= 0) return x => x;
    const n = levels.length, a = levels[0], b = levels[n - 1];
    const knots = [[Math.min(0, a - 0.01), Math.min(0, a - 0.01)]];
    levels.forEach((v, i) => { const t = a + (b - a) * i / (n - 1); knots.push([v, v + (t - v) * k]); });
    knots.push([Math.max(1, b + 0.01), Math.max(1, b + 0.01)]);
    return pwlMap(knots);
  }
  function fullMap(f) {
    if (!f) return x => x;
    const p = f > 0 ? 1 - f * 0.75 : 1 - f * 1.2;
    return function (u) { const c = 2 * u - 1; return 0.5 + 0.5 * Math.sign(c) * Math.pow(Math.abs(c), p); };
  }
  /* Tracing jogs: a nearly straight traced stroke often has a small sideways step or wiggle where another
   * stroke met it in the source (非's right leg cut from 緋). A seal stroke is straight or one smooth bow,
   * so for open strokes whose sideways offset from their chord is small, the offset is replaced by the
   * best-fitting single bow. Real S-curves (乃 己 弓) and hooks are far larger and are left alone. Strokes
   * ending on a changed stroke are moved with it, so joints hold. Coordinates: the sample's 0..100 box. */
  const dewobbleCache = new WeakMap();
  function dewobble(strokes) {
    if (dewobbleCache.has(strokes)) return dewobbleCache.get(strokes);
    let out = strokes, changed = false;
    const moves = [];
    // one straight-ish run p[i0..i1] (ends kept): its offset from the chord → the best single bow, or null
    function fixRun(p, i0, i1) {
      const n = i1 - i0 + 1; if (n < 4) return null;
      const A = p[i0], B = p[i1], cx = B[0] - A[0], cy = B[1] - A[1], c = Math.hypot(cx, cy);
      if (c < 15) return null;
      const ux = cx / c, uy = cy / c, t = [], o = [];
      for (let i = i0; i <= i1; i++) { t.push(((p[i][0] - A[0]) * ux + (p[i][1] - A[1]) * uy) / c); o.push((p[i][1] - A[1]) * ux - (p[i][0] - A[0]) * uy); }
      if (t.some((v, i) => i && v < t[i - 1] - 0.02)) return null;       // doubles back: not a simple run
      // least-squares bow o ≈ a · 4t(1−t)
      let num = 0, den = 0; for (let i = 0; i < n; i++) { const b = 4 * t[i] * (1 - t[i]); num += o[i] * b; den += b * b; }
      const a = den > 1e-9 ? num / den : 0;
      let mo = 0, mr = 0; for (let i = 0; i < n; i++) { mo = Math.max(mo, Math.abs(o[i])); mr = Math.max(mr, Math.abs(o[i] - a * 4 * t[i] * (1 - t[i]))); }
      if (mo > 0.15 * c || mr > 0.1 * c || mr < 0.9) return null;
      return t.map((tt, i) => { const b = a * 4 * tt * (1 - tt); return [A[0] + ux * tt * c - uy * b, A[1] + uy * tt * c + ux * b]; });
    }
    const dir = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0]);
    // a tiny curl at a stroke's end (the trace overshot and came back: 司's start in 六書通) is cut off;
    // deliberate hooks are much longer than 7 units
    function trimCurl(p) {
      const cut = (q) => {
        let L = 0, k = 1;
        while (k < q.length - 2 && L + Math.hypot(q[k][0] - q[k - 1][0], q[k][1] - q[k - 1][1]) < 7) { L += Math.hypot(q[k][0] - q[k - 1][0], q[k][1] - q[k - 1][1]); k++; }
        // compare the curl's direction with the stroke's direction just after it
        const j = Math.min(q.length - 1, k + 3);
        let d = Math.abs(dir(q[0], q[k]) - dir(q[k], q[j])); if (d > Math.PI) d = 2 * Math.PI - d;
        return d > 1.4 && Math.hypot(q[j][0] - q[k][0], q[j][1] - q[k][1]) > 6 ? q.slice(k) : q;
      };
      if (p.length < 6) return p;
      let q = cut(p); q = cut(q.slice().reverse()).reverse();
      return q;
    }
    const res = strokes.map((s) => {
      if (s.closed || s.pts.length < 4) return s;
      const tp = trimCurl(s.pts);
      const p = tp, n = p.length;
      if (n < 4) return s;
      // split at corners (direction turns by more than ~45° within a few points), keep the corners fixed
      const brk = [0];
      for (let i = 2; i < n - 2; i++) {
        let d = Math.abs(dir(p[i], p[i + 2]) - dir(p[i - 2], p[i])); if (d > Math.PI) d = 2 * Math.PI - d;
        if (d > 0.8 && i - brk[brk.length - 1] >= 2) brk.push(i);
      }
      brk.push(n - 1);
      let np = null;
      for (let k = 1; k < brk.length; k++) {
        const r = fixRun(np || p, brk[k - 1], brk[k]);
        if (r) { np = np || p.map(q => q.slice()); r.forEach((q, j) => { np[brk[k - 1] + j] = q; }); }
      }
      // corners: the trace often overshoots a turn and curls back (a bump at 司's top-right). Rebuild each
      // corner as one round turn: a quadratic curve from ~6 units before to ~6 after, its control point
      // where the incoming and outgoing directions meet.
      for (let k = 1; k < brk.length - 1; k++) {
        const q = np || p, b = brk[k];
        const walk = (step) => { let i = b, L = 0; while (i + step >= 0 && i + step < n && L < 6) { L += Math.hypot(q[i + step][0] - q[i][0], q[i + step][1] - q[i][1]); i += step; } return i; };
        const i0 = walk(-1), i1 = walk(1);
        if (i0 < 2 || i1 > n - 3 || i1 - i0 < 3) continue;
        const a0 = q[i0], a1 = q[i1], u = [a0[0] - q[i0 - 2][0], a0[1] - q[i0 - 2][1]], w = [q[i1 + 2][0] - a1[0], q[i1 + 2][1] - a1[1]];
        const den = u[0] * w[1] - u[1] * w[0];
        if (Math.abs(den) < 1e-6 * Math.hypot(...u) * Math.hypot(...w)) continue;
        const s1 = ((a1[0] - a0[0]) * w[1] - (a1[1] - a0[1]) * w[0]) / den;   // a0 + s1·u = control point
        const C = [a0[0] + s1 * u[0], a0[1] + s1 * u[1]];
        if (s1 <= 0 || Math.hypot(C[0] - q[b][0], C[1] - q[b][1]) > 12) continue;
        np = np || p.map(x => x.slice());
        for (let i = i0 + 1; i < i1; i++) {
          const t = (i - i0) / (i1 - i0), m = 1 - t;
          np[i] = [m * m * a0[0] + 2 * m * t * C[0] + t * t * a1[0], m * m * a0[1] + 2 * m * t * C[1] + t * t * a1[1]];
        }
      }
      if (!np && tp === s.pts) return s;
      np = np || tp;
      changed = true;
      moves.push({ old: s.pts, np });
      return Object.assign({}, s, { pts: np });
    });
    if (changed) {
      // drag the ends of other strokes that sat on a changed stroke
      const near = (q, pts) => { let best = Infinity, k = -1; for (let i = 0; i < pts.length; i++) { const d = Math.hypot(q[0] - pts[i][0], q[1] - pts[i][1]); if (d < best) { best = d; k = i; } } return [best, k]; };
      out = res.map(s => {
        if (s.closed || moves.some(m => m.np === s.pts)) return s;
        let pts = s.pts;
        for (const end of [0, pts.length - 1]) for (const m of moves) {
          const [d, k] = near(pts[end], m.old);
          if (d < 3) {
            const k2 = near(m.old[k], m.np)[1];              // the same place on the cleaned stroke
            const dx = m.np[k2][0] - m.old[k][0], dy = m.np[k2][1] - m.old[k][1], L = pts.length - 1;
            pts = pts.map((q, i) => { const w = end === 0 ? 1 - i / L : i / L; return [q[0] + dx * w * w, q[1] + dy * w * w]; });
          }
        }
        return pts === s.pts ? s : Object.assign({}, s, { pts });
      });
    }
    dewobbleCache.set(strokes, out);
    return out;
  }

  /* Variation steps (hand noise, the stroke model's variation) may move corners and ends, but a run that
   * was straight stays straight: split each stroke at its corners (as it was before the step), and lay the
   * points of every straight run back on the line between its new ends, with their original (tiny)
   * offsets. Without this, 言's top lines and 司's top bowed into waves. `before` = the strokes' points
   * before the step (same point counts). Unit coordinates. */
  function keepStraight(strokes, before) {
    const dir = (a, b) => Math.atan2(b[1] - a[1], b[0] - a[0]);
    // a step may resample a stroke (the stroke model returns 32 points evenly spaced along it): compare
    // with the old stroke resampled the same way
    const resampleTo = (p, m) => {
      const cum = [0]; for (let i = 1; i < p.length; i++) cum.push(cum[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]));
      const L = cum[cum.length - 1] || 1e-9, out = []; let j = 1;
      for (let k = 0; k < m; k++) { const d = L * k / (m - 1); while (j < p.length - 1 && cum[j] < d) j++; const t = (d - cum[j - 1]) / ((cum[j] - cum[j - 1]) || 1); out.push([p[j - 1][0] + (p[j][0] - p[j - 1][0]) * t, p[j - 1][1] + (p[j][1] - p[j - 1][1]) * t]); }
      return out;
    };
    strokes.forEach((s, si) => {
      const p1 = s.pts;
      let p0 = before[si];
      if (s.closed || p0.length < 2 || p1.length < 3) return;
      if (p0.length !== p1.length) p0 = resampleTo(p0, p1.length);
      const n = p0.length;
      const brk = [0];
      for (let i = 2; i < n - 2; i++) {
        let d = Math.abs(dir(p0[i], p0[i + 2]) - dir(p0[i - 2], p0[i])); if (d > Math.PI) d = 2 * Math.PI - d;
        if (d > 0.8 && i - brk[brk.length - 1] >= 2) brk.push(i);
      }
      brk.push(n - 1);
      let out = null;
      for (let k = 1; k < brk.length; k++) {
        const i0 = brk[k - 1], i1 = brk[k];
        if (i1 - i0 < 2) continue;
        const A = p0[i0], B = p0[i1], cx = B[0] - A[0], cy = B[1] - A[1], c2 = cx * cx + cy * cy;
        if (c2 < 1e-6) continue;
        const c = Math.sqrt(c2);
        let dev = 0; for (let i = i0; i <= i1; i++) dev = Math.max(dev, Math.abs((p0[i][0] - A[0]) * cy - (p0[i][1] - A[1]) * cx) / c);
        if (dev > 0.035 * c) continue;
        out = out || p1.map(q => q.slice());
        const A2 = p1[i0], B2 = p1[i1];
        for (let i = i0 + 1; i < i1; i++) {
          const t = ((p0[i][0] - A[0]) * cx + (p0[i][1] - A[1]) * cy) / c2;
          out[i] = [A2[0] + (B2[0] - A2[0]) * t + (p0[i][0] - A[0] - cx * t), A2[1] + (B2[1] - A2[1]) * t + (p0[i][1] - A[1] - cy * t)];
        }
      }
      if (out) s.pts = out;
    });
  }

  /* Arc-length helpers for reshaping steps that change point counts. */
  function cumLen(p) { const c = [0]; for (let i = 1; i < p.length; i++) c.push(c[i - 1] + Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1])); return c; }
  function atFrac(p, cum, t) {
    const L = cum[cum.length - 1], d = t * L; let j = 1;
    while (j < p.length - 1 && cum[j] < d) j++;
    const u = (d - cum[j - 1]) / ((cum[j] - cum[j - 1]) || 1);
    return [p[j - 1][0] + (p[j][0] - p[j - 1][0]) * u, p[j - 1][1] + (p[j][1] - p[j - 1][1]) * u];
  }
  /* After some strokes were reshaped (`before[i]` → strokes[i].pts, ends kept), strokes that ended on a
   * reshaped stroke are dragged along so joints hold: the end follows the same place (by arc length) on the
   * new stroke, with a falloff along the dragged stroke. `tol` = how close an end must sit to count. */
  function dragJoints(strokes, before, changed, tol) {
    if (!changed.length) return;
    const info = changed.map(i => ({ i, old: before[i], oc: cumLen(before[i]), np: strokes[i].pts, nc: cumLen(strokes[i].pts) }));
    strokes.forEach((s, j) => {
      if (s.closed || s.pts.length < 2) return;
      let pts = s.pts;
      for (const end of [0, pts.length - 1]) {
        const q = pts[end];
        let best = tol, hit = null;
        for (const m of info) {
          if (m.i === j) continue;
          for (let k = 0; k < m.old.length; k++) { const d = Math.hypot(q[0] - m.old[k][0], q[1] - m.old[k][1]); if (d < best) { best = d; hit = [m, k]; } }
        }
        if (!hit) continue;
        const [m, k] = hit, L = m.oc[m.oc.length - 1] || 1;
        const tgt = atFrac(m.np, m.nc, m.oc[k] / L), dx = tgt[0] - m.old[k][0], dy = tgt[1] - m.old[k][1];
        if (Math.abs(dx) + Math.abs(dy) < 1e-6) continue;
        const n = pts.length - 1;
        pts = pts.map((p, i) => { const w = end === 0 ? 1 - i / n : i / n; return [p[0] + dx * w * w, p[1] + dy * w * w]; });
      }
      s.pts = pts;
    });
  }

  /* Roundness of turns for smooth (traced) strokes. The stroke is followed as drawn; every turn region
   * (where it bends tighter than a radius of ~50 units, one way) is rebuilt from its two legs: a turn of up
   * to ~125° as one corner where the legs meet, a U-turn as two corners joined by a straight bottom. Each
   * corner gets a round turn scaled from its own: k = 1 keeps it, k → 0 makes it square, k > 1 rounder
   * (as far as the legs allow). The legs' directions and the stroke's ends stay. Cell coordinates. */
  function roundTurns(pts, closed, k, pen) {
    if (closed || pts.length < 4 || Math.abs(k - 1) < 0.02) return pts;
    const D = flatten(splinePath(pts, false, 1), 8)[0];
    if (!D || D.length < 12) return pts;
    const n = D.length, cum = cumLen(D), Ltot = cum[n - 1];
    if (Ltot < 4 * pen) return pts;
    // tangent angle per point (unwrapped), smoothed over about a pen
    const seg = []; for (let i = 0; i < n - 1; i++) seg.push(Math.atan2(D[i + 1][1] - D[i][1], D[i + 1][0] - D[i][0]));
    for (let i = 1; i < seg.length; i++) { while (seg[i] - seg[i - 1] > Math.PI) seg[i] -= 2 * Math.PI; while (seg[i] - seg[i - 1] < -Math.PI) seg[i] += 2 * Math.PI; }
    const phi = D.map((_, i) => i === 0 ? seg[0] : i === n - 1 ? seg[n - 2] : (seg[i - 1] + seg[i]) / 2);
    const win = Math.max(1.5, pen * 0.6);
    const kap = D.map((_, i) => {
      let a = i, b = i; while (a > 0 && cum[i] - cum[a] < win) a--; while (b < n - 1 && cum[b] - cum[i] < win) b++;
      return b > a ? (phi[b] - phi[a]) / ((cum[b] - cum[a]) || 1) : 0;
    });
    const KMIN = 0.02;
    // turn regions: runs bending one way tighter than radius 1/KMIN
    const regs = [];
    for (let i = 1; i < n - 1; i++) {
      if (Math.abs(kap[i]) < KMIN) continue;
      const sg = Math.sign(kap[i]); let j = i;
      while (j + 1 < n - 1 && Math.abs(kap[j + 1]) >= KMIN && Math.sign(kap[j + 1]) === sg) j++;
      regs.push([i, j]); i = j;
    }
    if (!regs.length) return pts;
    const meet = (P1, d1, P2, d2) => {
      const den = d1[0] * d2[1] - d1[1] * d2[0]; if (Math.abs(den) < 1e-6) return null;
      const s = ((P2[0] - P1[0]) * d2[1] - (P2[1] - P1[1]) * d2[0]) / den;
      return [P1[0] + s * d1[0], P1[1] + s * d1[1], s];
    };
    const unit = (a) => [Math.cos(a), Math.sin(a)];
    const quad = (A, C, B, out) => { for (let t = 1; t <= 10; t++) { const s = t / 10, m = 1 - s; out.push([m * m * A[0] + 2 * m * s * C[0] + s * s * B[0], m * m * A[1] + 2 * m * s * C[1] + s * s * B[1]]); } };
    const pieces = []; let last = 0, changed = false;
    regs.forEach(([r0, r1], ri) => {
      const Th = phi[r1] - phi[r0], aTh = Math.abs(Th);
      if (aTh < 0.6 || aTh > 3.6 || r0 < last) return;
      // room on the legs: a share of the straight run to the neighbouring turn or the stroke's end
      const prevEnd = ri > 0 ? regs[ri - 1][1] : 0, nextStart = ri < regs.length - 1 ? regs[ri + 1][0] : n - 1;
      const room0 = (cum[r0] - cum[Math.max(prevEnd, last)]) * (ri > 0 ? 0.45 : 0.8);
      const room1 = (cum[nextStart] - cum[r1]) * (ri < regs.length - 1 ? 0.45 : 0.8);
      const u = unit(phi[r0]), w = unit(phi[r1]), Pa = D[r0], Pb = D[r1];
      // apexes: one corner, or a U-turn's two corners on a line tangent to its bottom
      let apex;
      if (aTh <= 2.2) {
        const C = meet(Pa, u, Pb, w); if (!C || C[2] <= 0) return;
        apex = [{ C, din: u, dout: w, th: aTh }];
      } else {
        const mA = phi[r0] + Th / 2; let im = r0, best = Infinity;
        for (let i = r0; i <= r1; i++) { const d = Math.abs(phi[i] - mA); if (d < best) { best = d; im = i; } }
        const m = unit(mA), C1 = meet(Pa, u, D[im], m), C2 = meet(D[im], m, Pb, w);
        if (!C1 || !C2 || C1[2] <= 0) return;
        apex = [{ C: C1, din: u, dout: m, th: aTh / 2 }, { C: C2, din: m, dout: w, th: aTh / 2 }];
      }
      // each corner's own size: its closest approach to the curve, read as a quadratic turn of half-length h0
      for (const a of apex) {
        let dmin = Infinity; for (let i = r0; i <= r1; i++) dmin = Math.min(dmin, Math.hypot(D[i][0] - a.C[0], D[i][1] - a.C[1]));
        a.h0 = 2 * dmin / Math.max(0.25, Math.sin(a.th / 2));
        a.h = a.h0 * k;
      }
      // limits: the legs' room, and (U-turn) the straight bottom between the two corners
      const lenA = Math.hypot(apex[0].C[0] - Pa[0], apex[0].C[1] - Pa[1]) + room0;
      const lz = apex[apex.length - 1], lenB = Math.hypot(lz.C[0] - Pb[0], lz.C[1] - Pb[1]) + room1;
      apex[0].h = Math.min(apex[0].h, 0.95 * lenA); lz.h = Math.min(lz.h, 0.95 * lenB);
      if (apex.length === 2) {
        const mid = Math.hypot(apex[1].C[0] - apex[0].C[0], apex[1].C[1] - apex[0].C[1]);
        const s = apex[0].h + apex[1].h; if (s > mid) { apex[0].h *= mid / s; apex[1].h *= mid / s; }
      }
      // the stretch to replace: from where the new turn starts on the incoming leg to where it ends
      const T0 = [apex[0].C[0] - apex[0].din[0] * apex[0].h, apex[0].C[1] - apex[0].din[1] * apex[0].h];
      const Tz = [lz.C[0] + lz.dout[0] * lz.h, lz.C[1] + lz.dout[1] * lz.h];
      const back = Math.max(0, apex[0].h - Math.hypot(apex[0].C[0] - Pa[0], apex[0].C[1] - Pa[1]));
      const fwd = Math.max(0, lz.h - Math.hypot(lz.C[0] - Pb[0], lz.C[1] - Pb[1]));
      let lo = r0, hi = r1;
      while (lo > Math.max(last, 0) && cum[r0] - cum[lo] < back + 1) lo--;
      while (hi < n - 1 && cum[hi] - cum[r1] < fwd + 1) hi++;
      const piece = [D[lo], T0];
      apex.forEach((a, j) => {
        const S = [a.C[0] - a.din[0] * a.h, a.C[1] - a.din[1] * a.h], E = [a.C[0] + a.dout[0] * a.h, a.C[1] + a.dout[1] * a.h];
        if (j) piece.push(S);
        quad(S, a.C, E, piece);
      });
      piece.push(Tz, D[hi]);
      pieces.push([last, lo]); pieces.push(piece); last = hi; changed = true;
    });
    if (!changed) return pts;
    pieces.push([last, n - 1]);
    const out = [];
    for (const pc of pieces) {
      const run = Array.isArray(pc[0]) ? pc : D.slice(pc[0], pc[1] + 1);
      for (const p of run) { const l = out[out.length - 1]; if (!l || Math.hypot(p[0] - l[0], p[1] - l[1]) > 0.05) out.push(p); }
    }
    return out;
  }

  /* Even-pen sources (traced fonts) carry no width variation of their own. A brush still lays the long,
   * load-bearing strokes a little heavier than short ticks and dots, and verticals a touch heavier than
   * horizontals: this is that pattern, as a per-stroke factor (1 = as is). */
  function penPattern(s, medLen) {
    const p = s.pts; if (p.length < 2) return 1;
    let L = 0, dx = 0, dy = 0;
    for (let i = 1; i < p.length; i++) { const ax = p[i][0] - p[i - 1][0], ay = p[i][1] - p[i - 1][1]; L += Math.hypot(ax, ay); dx += Math.abs(ax); dy += Math.abs(ay); }
    const rel = Math.max(-1.5, Math.min(1.5, Math.log((L + 1e-6) / (medLen || 1))));
    const vert = (dy - dx) / ((dx + dy) || 1);                                  // −1 horizontal … +1 vertical
    return Math.exp(0.22 * rel + 0.1 * vert);
  }

  function noiseField(rng, amp) {
    const terms = [];
    // at most about one wave across the glyph: a hand varies proportions and leans, it doesn't make a long
    // stroke snake (2+ waves bent 司's long stroke and 言's top lines into S-curves)
    for (let k = 0; k < 4; k++) terms.push({
      fx: (rng() * 2 - 1) * 0.9, fy: (rng() * 2 - 1) * 0.9,
      ph: rng() * Math.PI * 2, ax: (rng() * 2 - 1) * amp, ay: (rng() * 2 - 1) * amp
    });
    return function (x, y) {
      let dx = 0, dy = 0;
      for (const t of terms) { const s = Math.sin(Math.PI * 2 * (t.fx * x + t.fy * y) + t.ph); dx += t.ax * s; dy += t.ay * Math.cos(Math.PI * 2 * (t.fy * x - t.fx * y) + t.ph); }
      return [dx, dy];
    };
  }

  /* ---------- path geometry ---------- */
  function dedupe(pts, closed) {
    const out = [];
    for (const p of pts) { const l = out[out.length - 1]; if (!l || Math.hypot(p[0] - l[0], p[1] - l[1]) > 1e-6) out.push(p); }
    if (closed && out.length > 2) { const f = out[0], l = out[out.length - 1]; if (Math.hypot(f[0] - l[0], f[1] - l[1]) < 1e-6) out.pop(); }
    return out;
  }
  const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

  function filletPath(ptsIn, closed, R) {
    const P = dedupe(ptsIn, closed), n = P.length;
    if (n === 0) return [];
    if (n === 1) return [['M', P[0][0], P[0][1]], ['L', P[0][0] + 0.01, P[0][1]]];
    if (n === 2) return [['M', ...P[0]], ['L', ...P[1]]];
    const cmds = [];
    const corner = (i) => {
      const A = P[(i - 1 + n) % n], B = P[i], C = P[(i + 1) % n];
      const d1 = dist(A, B), d2 = dist(B, C);
      const l1 = (!closed && i - 1 === 0) ? 0.92 : 0.5, l2 = (!closed && i + 1 === n - 1) ? 0.92 : 0.5;
      // shrink radius for nearly-straight joints (they need none) and limit for acute
      // closed frames (口 日 目 …) keep squarer shoulders than open turns
      const Rc = closed ? R * 0.62 : R;
      const r1 = Math.min(d1 * l1, d2 * l2 * 1.6) * Rc, r2 = Math.min(d2 * l2, d1 * l1 * 1.6) * Rc;
      const S = lerp(B, A, r1 / d1), E = lerp(B, C, r2 / d2);
      const k = 0.5523;
      return [S, lerp(S, B, k), lerp(E, B, k), E];
    };
    if (!closed) {
      cmds.push(['M', ...P[0]]);
      for (let i = 1; i < n - 1; i++) {
        const [S, c1, c2, E] = corner(i);
        cmds.push(['L', ...S], ['C', ...c1, ...c2, ...E]);
      }
      cmds.push(['L', ...P[n - 1]]);
    } else {
      const start = lerp(P[n - 1], P[0], 0.5);
      cmds.push(['M', ...start]);
      for (let i = 0; i < n; i++) {
        const [S, c1, c2, E] = corner(i);
        cmds.push(['L', ...S], ['C', ...c1, ...c2, ...E]);
      }
      cmds.push(['Z']);
    }
    return cmds;
  }

  function splinePath(ptsIn, closed, tension) {
    const P = dedupe(ptsIn, closed), n = P.length;
    if (n < 3) return filletPath(P, closed, 0);
    const t = (tension == null ? 1 : tension) / 3;
    const get = (i) => {
      if (closed) return P[(i + n) % n];
      if (i < 0) return [2 * P[0][0] - P[1][0], 2 * P[0][1] - P[1][1]];
      if (i >= n) return [2 * P[n - 1][0] - P[n - 2][0], 2 * P[n - 1][1] - P[n - 2][1]];
      return P[i];
    };
    const cmds = [['M', ...P[0]]];
    const segs = closed ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      const p0 = get(i - 1), p1 = get(i), p2 = get(i + 1), p3 = get(i + 2);
      // Catmull-Rom tangent directions, handle lengths scaled by this segment's own chord
      // (no overshoot where point spacing is uneven, as in densely sampled learned strokes)
      const d = dist(p1, p2);
      const u1 = [p2[0] - p0[0], p2[1] - p0[1]], l1 = Math.hypot(u1[0], u1[1]) || 1;
      const u2 = [p3[0] - p1[0], p3[1] - p1[1]], l2 = Math.hypot(u2[0], u2[1]) || 1;
      cmds.push(['C', p1[0] + u1[0] / l1 * d * t, p1[1] + u1[1] / l1 * d * t,
        p2[0] - u2[0] / l2 * d * t, p2[1] - u2[1] / l2 * d * t, p2[0], p2[1]]);
    }
    if (closed) cmds.push(['Z']);
    return cmds;
  }

  function cmdsToD(cmds, dp) {
    const f = (v) => +v.toFixed(dp == null ? 2 : dp);
    return cmds.map(c => c[0] + (c.length > 1 ? c.slice(1).map(f).join(' ') : '')).join('');
  }

  // flatten bezier commands into polylines (for DXF / hit testing)
  function flatten(cmds, seg) {
    seg = seg || 10;
    const lines = []; let cur = null, start = null, last = null;
    for (const c of cmds) {
      if (c[0] === 'M') { if (cur && cur.length > 1) lines.push(cur); cur = [[c[1], c[2]]]; start = last = [c[1], c[2]]; }
      else if (c[0] === 'L') { cur.push([c[1], c[2]]); last = [c[1], c[2]]; }
      else if (c[0] === 'C') {
        const p0 = last, p1 = [c[1], c[2]], p2 = [c[3], c[4]], p3 = [c[5], c[6]];
        for (let i = 1; i <= seg; i++) {
          const t = i / seg, u = 1 - t;
          cur.push([u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
            u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1]]);
        }
        last = p3;
      } else if (c[0] === 'Z') { cur.push(start); }
    }
    if (cur && cur.length > 1) lines.push(cur);
    return lines;
  }

  /* ---------- glyph generation ---------- */
  const DEFAULTS = {
    weight: 5, roundness: 0.85, aspect: 1.38, gap: 0.04, margin: 8, fullness: 0, evenness: 0.35,
    randomness: 0.4, randomVariants: true, angular: false, tension: 1, topDensity: 0.15,
    balance: 0.6,        // composed glyphs: equal-spacing split ratios + components giving way to each other
    thinCrowded: 0.7,    // thin all strokes of very dense glyphs (龍, 龘 …) – they still scale with the rest
    widthVar: 0.25,      // how much of the learned per-stroke width variation to keep (0 = even pen)
    archetype: 0.5,      // pull hand-built / composed strokes toward learned stroke archetypes
    lyb: 0,              // stroke VAE: write every stroke the way 李陽冰 does (no longer on the page: the learned difference is ~0.24%)
    strokeVar: 0.4,      // stroke VAE: learned per-stroke variation (latent temperature)
    strokeClean: 0.7,    // stroke VAE: pull each stroke toward the model's clean rebuild (removes tracing faults)
    placement: 1         // placement model: learned cut and part extents for two-part glyphs (0 = rules only)
  };
  let strokeModel = null; // optional ZhuanStrokes model (archetypes); set with setStrokeModel()

  /**
   * Build one glyph instance.
   * @returns {strokes:[{pts, smooth, closed, cmds}], w, h, ch, missing, candIndex, nCand}
   */
  function makeGlyph(lib, ch, params, seed, opt) {
    const P = Object.assign({}, DEFAULTS, params);
    opt = opt || {};
    const W = opt.w || 100, H = opt.h || 100 * P.aspect;
    const rng = mulberry32(seed);
    const cands = lib.candidates(ch);
    const out = { ch, w: W, h: H, strokes: [], missing: false, nCand: cands.length, candIndex: 0 };
    if (!cands.length) { out.missing = true; return out; }
    // a preferred source (a clean seal font) is drawn by default; the other forms stay reachable by variant
    // random variants choose among the preferred forms, else among the traced ones: a composed guess
    // (㜗 = 女 cut from 妗 + 參 cut from 摻) is never picked at random when a traced form exists; it stays
    // reachable by shift-click
    const pool = cands.map((c, i) => i).filter(i => cands[i].pref);
    if (!pool.length) cands.forEach((c, i) => { if (c.learned) pool.push(i); });
    let ci = opt.variant != null ? ((opt.variant % cands.length) + cands.length) % cands.length
      : (P.randomVariants ? (pool.length ? pool[Math.floor(rng() * pool.length)] : Math.floor(rng() * cands.length)) : 0);
    out.candIndex = ci;
    const cand = cands[ci];
    out.form = cand.ch + (cand.expr ? ' = ' + cand.expr : '');

    const leaves = layoutGlyph(lib, cand, rng, P);
    out.kind = cand.kind || (cand.learned ? 'learned' : cand.expr ? 'hand' : 'hand');
    out.sources = [...new Set(leaves.filter(l => l.src).map(l => l.src.split(':')[0]))];
    out.parts = leaves.map(l => l.src || (l.missing ? 'missing:' + l.missing : ''));   // e.g. component:遠 (cut from 遠)
    // a guess built from many fragments of other characters (碗 = 石 + 宀 + 夕 + 㔾) is flagged for the user
    if (!cand.learned && cand.expr) {
      const srcs = new Set(out.parts.filter(p => p.startsWith('component:')).map(p => p.slice(10)));
      out.fragments = srcs.size;
      out.lowConfidence = srcs.size >= 4 || (leaves.splits || []).length >= 3;
    }
    if (!cand.learned && leaves.length > 1 && leaves.some(l => l.learned)) out.kind = 'composed';
    if (cand.learned && leaves[0]) { out.sample = leaves[0].sample && leaves[0].sample.id; out.blend = leaves[0].blend && leaves[0].blend.id; }
    // collect strokes in unit coordinates
    let strokes = [];
    const missing = [];
    leaves.forEach((lf, li) => {
      if (lf.missing) { missing.push(lf.missing); return; }
      const [x0, y0, x1, y1] = lf.box;
      let src = lf.learned ? dewobble(lf.strokes) : lf.strokes;
      // a style of its own (印章方篆): its squared strokes were never in the stroke models' training, so neither
      // the archetype pull nor the stroke model touches them (they bent its straight runs into waves)
      const own = !!(lf.sample && lib.db && lib.db.styleOnly && lib.db.styleOnly.has(lf.sample.part));
      // learned (traced) strokes: pull each toward how its stroke type is usually written, keeping its ends;
      // strokes that end on a reshaped stroke are dragged along so joints hold
      if (lf.learned && !own && strokeModel && P.archetype > 0) {
        src = src.map(st => Object.assign({}, st));
        const before = src.map(st => st.pts), changed = [];
        // A traced stroke keeps its own points (humanize returns 24, which flattened the curls of 兼's 禾
        // heads): the pull is applied as an offset along the stroke, at most about half a pen (an averaged
        // archetype moved one of 兼's turns by two pens, into a crossing).
        const cap = Math.max(1, 0.5 * P.weight);
        src.forEach((st, i) => {
          if (st.closed || st.pts.length < 3) return;
          const np = strokeModel.humanize(st.pts, P.archetype, rng);
          if (np === st.pts || !np.length) return;
          const m = np.length, oc = cumLen(st.pts), L = oc[oc.length - 1] || 1;
          const old = []; for (let k = 0; k < m; k++) old.push(atFrac(st.pts, oc, k / (m - 1)));
          const d = np.map((p, k) => [p[0] - old[k][0], p[1] - old[k][1]]);
          const mx = Math.max(...d.map(v => Math.hypot(v[0], v[1])));
          if (mx < 1e-3) return;
          const sc = mx > cap ? cap / mx : 1;
          st.pts = st.pts.map((p, j) => {
            const f = oc[j] / L * (m - 1), k = Math.min(m - 2, Math.floor(f)), t = f - k;
            return [p[0] + sc * (d[k][0] + (d[k + 1][0] - d[k][0]) * t), p[1] + sc * (d[k][1] + (d[k + 1][1] - d[k][1]) * t)];
          });
          changed.push(i);
        });
        dragJoints(src, before, changed, 3);
      }
      for (const st of src) {
        let pts = st.pts;
        // hand-built strokes are idealised: nudge them toward how the stroke type is really written
        if (!lf.learned && strokeModel && P.archetype > 0 && !st.closed) pts = strokeModel.humanize(pts, P.archetype, rng);
        strokes.push({
          smooth: st.smooth, closed: st.closed, wf: st.wf || 1, comp: li, learned: !!lf.learned, own,
          style: /^liyangbing/.test(lf.src || '') ? 1 : 0,
          pts: pts.map(([x, y]) => [x0 + (lf.mirror ? 100 - x : x) / 100 * (x1 - x0), y0 + y / 100 * (y1 - y0)])
        });
      }
    });
    if (missing.length) out.missingParts = missing;
    const whole = leaves.length === 1 && leaves[0].whole;

    // composed glyphs: components give way to each other (bend a little rather than collide)
    if (leaves.length > 1 && P.balance > 0) separate(strokes, (P.weight / W) * 2.4 + P.gap * 0.5, H / W, P.balance);

    // final spacing of a composed ⿰ / ⿱ glyph: the clearance between the two parts' facing edges, relative to
    // the stroke spacing inside them, is set to what authentic glyphs show (learned per component where
    // there are enough examples). The closest approach never goes under ~1.3 pens, so strokes never cross.
    // Every two-part split is adjusted, innermost first (諸 inside 儲 before 人 | 諸): each moves only its
    // own two parts and rescales them back to the extent they had, so the levels above keep their layout.
    out.spacing = [];
    if (P.balance > 0) for (const sp of leaves.splits || []) {
      if (sp.op !== '⿰' && sp.op !== '⿱') continue;
      const axis = sp.op === '⿰' ? 'x' : 'y', a = axis === 'x' ? 0 : 1;
      const inA = (s) => s.comp >= sp.A[0] && s.comp < sp.A[1], inB = (s) => s.comp >= sp.B[0] && s.comp < sp.B[1];
      const A = strokes.filter(inA), B = strokes.filter(inB);
      const st = A.length && B.length ? pairSpacing(A, B, axis) : null;
      if (!st) continue;
      const tg = lib.db && lib.useLearned ? lib.db.spacing(sp.op, sp.kids, lib.ids) : null;
      const floor = P.weight / (axis === 'x' ? W : H) * 1.3;     // closest approach: about 1.3 pens
      // kerning: bring the parts together until their closest approach is what authentic glyphs show,
      // so a part with a concave side lets its neighbour in; the median gap may not fall below 80% of
      // the authentic one (or the pair would fuse into a blot)
      let d = floor - st.min;
      if (tg && P.integrate !== false) {
        const kern = Math.max(floor, tg.rm * st.S) - st.min, keep = 0.8 * tg.rM * st.S - st.med;
        d = Math.max(d, P.balance * Math.max(kern, keep));
      } else if (tg) d = Math.max(d, P.balance * Math.max(tg.rM * st.S - st.med, tg.rm * st.S - st.min));
      let e0 = Infinity, e1 = -Infinity;
      for (const s of A.concat(B)) for (const p of s.pts) { e0 = Math.min(e0, p[a]); e1 = Math.max(e1, p[a]); }
      // a nested split (not the whole glyph) may only be pulled in a little: its parts are fragments of
      // other characters and their measured spacing is unreliable (宀 over 夗 in 碗 was dragged a quarter down)
      const nested = sp !== leaves.splits[leaves.splits.length - 1];
      d = Math.max((nested ? -0.12 : -0.35) * (e1 - e0), Math.min(0.3 * (e1 - e0), d));
      if (d < 0) d = Math.max(d, floor - st.min);      // never closer than the floor
      if (Math.abs(d) > 1e-4) {
        const k = (e1 - e0) / (e1 - e0 + d), n0 = e0 - d / 2;
        for (const s of strokes) {
          const sh = inA(s) ? -d / 2 : inB(s) ? d / 2 : null;
          if (sh === null) continue;
          s.pts = s.pts.map(p => { const q = p.slice(); q[a] = e0 + (p[a] + sh - n0) * k; return q; });
        }
      }
      // (No void filling: bending one side of a part band by band made straight strokes wobble, and authentic
      // glyphs such as 鳴 and 唯 leave the pocket under a small 口 open. Fitting is rigid: variant choice + kerning.)
      out.spacing.push({ op: sp.op, kids: sp.kids.join(''), before: +(st.med / st.S).toFixed(2), target: tg ? +tg.rM.toFixed(2) : null, shift: +d.toFixed(3) });
    }
    // components may share bounding boxes but their strokes never cross (the later steps are smooth,
    // order-preserving maps, so this holds to the end)
    if (leaves.length > 1) out.uncrossed = resolveCrossings(strokes);

    // stroke VAE: rewrite each stroke the way 李陽冰 writes it, with learned variation (endpoints and
    // junctions are kept; js/strokevae.js)
    const VAE = global.ZhuanStrokeVAE;
    if (VAE && (P.lyb > 0 || P.strokeVar > 0 || P.strokeClean > 0)) {
      const before = strokes.map(s => s.pts);
      const vs = strokes.filter(s => !s.own);
      if (vs.length) out.restyled = VAE.restyleGlyph(vs, { amount: P.lyb, variation: P.strokeVar, clean: P.strokeClean, aspect: H / W, pen: P.weight / W, rng });
      keepStraight(strokes, before);
      if (leaves.length > 1) out.uncrossed = (out.uncrossed || 0) + resolveCrossings(strokes);
    }

    // spacing equalisation (均间): redistribute parallel strokes evenly (gentler on authentic forms)
    // A composed glyph is evened part by part, inside each part's own extent: evening the whole glyph at
    // once treated 女's crossing diagonals and 參's hatching as one set of levels, so 女 spread over two
    // thirds of 㜗 and 參 was squeezed. The split and the kerning set the parts' proportions; this keeps them.
    const ev = whole ? P.evenness * 0.4 : P.evenness;
    if (ev > 0) {
      const groups = new Map();
      for (const s of strokes) { const k = leaves.length > 1 ? s.comp : 0; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(s); }
      for (const g of groups.values()) {
        const fy = evenMap(collectLevels(g, 'y'), ev);
        const fx = evenMap(collectLevels(g, 'x'), ev);
        g.forEach(s => { s.pts = s.pts.map(([x, y]) => [fx(x), fy(y)]); });
      }
    }
    // organic hand variation: smooth displacement field keeps junctions joined
    const amp = 0.011 * P.randomness;
    if (amp > 0) {
      const nf = noiseField(rng, amp);
      const before = strokes.map(s => s.pts);
      strokes.forEach(s => { s.pts = s.pts.map(([x, y]) => { const d = nf(x, y); return [x + d[0], y + d[1]]; }); });
      keepStraight(strokes, before);
    }
    // 上紧下松: upper part denser, lower strokes hang long
    if (P.topDensity) {
      const g = 1 + P.topDensity;
      strokes.forEach(s => { s.pts = s.pts.map(([x, y]) => [x, Math.pow(Math.min(1, Math.max(0, y)), g) + (y < 0 ? y : y > 1 ? y - 1 : 0)]); });
    }
    // fullness: push strokes to the frame (印篆 / 缪篆) or pull to the centre (sparse)
    if (P.fullness) {
      const f = fullMap(P.fullness);
      strokes.forEach(s => { s.pts = s.pts.map(([x, y]) => [f(x), f(y)]); });
    }
    // the organic noise above can bring a near-touching pair back across: check once more
    if (leaves.length > 1) out.uncrossed = (out.uncrossed || 0) + resolveCrossings(strokes);
    // map to the cell
    const m = P.margin, mx = (opt.marginX != null ? opt.marginX : m), my = (opt.marginY != null ? opt.marginY : m);
    const iw = W - 2 * mx, ih = H - 2 * my;
    let inkLen = 0;
    for (const s of strokes) s.pts = s.pts.map(([x, y]) => [mx + x * iw, my + y * ih]);
    // roundness of turns for smooth (traced) strokes (polyline strokes get it from filletPath); the angular
    // look (roundness 0.2) squares their turns the same way
    {
      const r = P.roundness == null ? 0.85 : P.roundness;
      const k = r < 0.85 ? Math.pow(r / 0.85, 1.3) : 1 + (r - 0.85) / 0.15 * 1.2;
      if (Math.abs(k - 1) > 0.02) {
        const before = strokes.map(s => s.pts), changed = [];
        strokes.forEach((s, i) => {
          if (!s.smooth) return;
          const np = roundTurns(s.pts, s.closed, k, P.weight);
          if (np !== s.pts) { s.pts = np; changed.push(i); }
        });
        dragJoints(strokes, before, changed, P.weight * 0.8);
      }
    }
    for (const s of strokes) {
      const smooth = s.smooth && !P.angular;
      s.cmds = smooth ? splinePath(s.pts, s.closed, P.tension) : filletPath(s.pts, s.closed, P.roundness);
      for (let i = 1; i < s.pts.length; i++) inkLen += Math.hypot(s.pts[i][0] - s.pts[i - 1][0], s.pts[i][1] - s.pts[i - 1][1]);
      if (s.closed && s.pts.length > 2) inkLen += Math.hypot(s.pts[0][0] - s.pts[s.pts.length - 1][0], s.pts[0][1] - s.pts[s.pts.length - 1][1]);
    }
    // crowding: share of the cell the ink would cover; very dense glyphs get proportionally thinner
    // strokes (a glyph-level factor, so they still scale with everything else)
    const coverage = inkLen * P.weight / (iw * ih);
    // above the default (0.7) the slider also lowers the density at which thinning starts
    const tc = P.thinCrowded || 0, C0 = tc > 0.7 ? 0.34 - 0.4 * (tc - 0.7) : 0.34;
    let cf = coverage > C0 ? Math.max(0.45, Math.pow(C0 / coverage, 0.8)) : 1;
    cf = 1 - (P.thinCrowded || 0) * (1 - cf);
    out.coverage = +coverage.toFixed(3); out.widthScale = +cf.toFixed(3);
    // Width policy: an even pen, as a calligrapher writes it.
    //  · learned per-stroke factors are mostly measurement (ink blobs where strokes run together, worn
    //    edges), so they are compressed toward 1 by widthVar;
    //  · outer strokes (the frame of the glyph) are never thinner than the pen;
    //  · crowding thins the inner strokes most and the frame least, so a dense glyph keeps a firm outline.
    const outer = outerStrokes(strokes);
    const wv = P.widthVar == null ? 0.25 : P.widthVar;
    // a stroke with no measured width of its own (traced fonts, hand-built strokes) gets the brush's
    // pattern instead: long strokes and verticals a little heavier, short ticks lighter
    const lens = strokes.map(s => { let L = 0; for (let i = 1; i < s.pts.length; i++) L += Math.hypot(s.pts[i][0] - s.pts[i - 1][0], s.pts[i][1] - s.pts[i - 1][1]); return L; }).sort((a, b) => a - b);
    const medLen = lens[lens.length >> 1] || 1;
    strokes.forEach((s, i) => {
      const own = Math.abs(Math.log(Math.max(0.3, s.wf || 1))) > 0.03;
      let f = Math.exp(wv * Math.log(own ? Math.max(0.3, s.wf) : penPattern(s, medLen)));
      f = Math.max(0.6, Math.min(1.25, f));
      if (outer[i]) f = Math.max(1, f);
      const c = cf < 1 ? Math.max(0.4, Math.pow(cf, outer[i] ? 0.6 : 1.25)) : 1;
      s.wf = +(f * c).toFixed(3);
      s.outer = outer[i];
    });
    out.strokes = strokes;
    return out;
  }

  /* which strokes form the outline of the glyph: a good share of their length runs along the ink box's
   * edge band, or they span most of the box (a frame or a long leg) */
  function outerStrokes(strokes) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of strokes) for (const [x, y] of s.pts) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    const bw = x1 - x0, bh = y1 - y0, band = 0.12 * Math.min(bw, bh);
    return strokes.map(s => {
      let L = 0, Lo = 0, sx0 = Infinity, sx1 = -Infinity, sy0 = Infinity, sy1 = -Infinity;
      for (let i = 0; i < s.pts.length; i++) {
        const [x, y] = s.pts[i];
        sx0 = Math.min(sx0, x); sx1 = Math.max(sx1, x); sy0 = Math.min(sy0, y); sy1 = Math.max(sy1, y);
        if (!i) continue;
        const [px, py] = s.pts[i - 1], d = Math.hypot(x - px, y - py), mx = (x + px) / 2, my = (y + py) / 2;
        L += d;
        if (mx - x0 < band || x1 - mx < band || my - y0 < band || y1 - my < band) Lo += d;
      }
      return L > 0 && (Lo / L >= 0.3 || (sx1 - sx0) >= 0.75 * bw || (sy1 - sy0) >= 0.75 * bh);
    });
  }

  /* Where strokes of different components cross, shrink the smaller component away from the crossings
   * (about the corner of its box farthest from them) a step at a time, until none are left.
   * Strokes carry .comp (component id). Returns the number of shrink steps taken. */
  function resolveCrossings(strokes) {
    const orient = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    const segsOf = (s) => { const p = s.closed ? s.pts.concat([s.pts[0]]) : s.pts; const o = []; for (let i = 1; i < p.length; i++) o.push([p[i - 1], p[i]]); return o; };
    const boxOf = (ss) => { let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity; for (const s of ss) for (const [x, y] of s.pts) { a = Math.min(a, x); b = Math.min(b, y); c = Math.max(c, x); d = Math.max(d, y); } return [a, b, c, d]; };
    let steps = 0;
    for (let it = 0; it < 24; it++) {
      const groups = {};
      strokes.forEach(s => (groups[s.comp] = groups[s.comp] || []).push(s));
      const ids = Object.keys(groups);
      if (ids.length < 2) return steps;
      const boxes = {}, segs = {};
      for (const id of ids) { boxes[id] = boxOf(groups[id]); segs[id] = groups[id].flatMap(segsOf); }
      const hits = {};   // victim id → crossing points
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
        const A = boxes[ids[i]], B = boxes[ids[j]];
        if (A[2] < B[0] || B[2] < A[0] || A[3] < B[1] || B[3] < A[1]) continue;
        const pts = [];
        for (const [p, q] of segs[ids[i]]) for (const [r, t] of segs[ids[j]]) {
          if (Math.max(p[0], q[0]) < Math.min(r[0], t[0]) || Math.max(r[0], t[0]) < Math.min(p[0], q[0]) || Math.max(p[1], q[1]) < Math.min(r[1], t[1]) || Math.max(r[1], t[1]) < Math.min(p[1], q[1])) continue;
          const o1 = orient(p, q, r), o2 = orient(p, q, t), o3 = orient(r, t, p), o4 = orient(r, t, q);
          if (o1 * o2 < 0 && o3 * o4 < 0) { const u = o1 / (o1 - o2); pts.push([r[0] + (t[0] - r[0]) * u, r[1] + (t[1] - r[1]) * u]); }
        }
        if (!pts.length) continue;
        const area = (b) => (b[2] - b[0]) * (b[3] - b[1]);
        const v = area(A) <= area(B) ? ids[i] : ids[j];
        (hits[v] = hits[v] || []).push(...pts);
      }
      const vs = Object.keys(hits);
      if (!vs.length) return steps;
      for (const v of vs) {
        const P = hits[v], cx = P.reduce((s, p) => s + p[0], 0) / P.length, cy = P.reduce((s, p) => s + p[1], 0) / P.length;
        const b = boxes[v];
        const corners = [[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]];
        const an = corners.reduce((m, c) => Math.hypot(c[0] - cx, c[1] - cy) > Math.hypot(m[0] - cx, m[1] - cy) ? c : m);
        for (const s of groups[v]) s.pts = s.pts.map(([x, y]) => [an[0] + (x - an[0]) * 0.93, an[1] + (y - an[1]) * 0.93]);
      }
      steps++;
    }
    return steps;
  }

  /* Spacing between two neighbouring components A (left/top) and B (right/bottom) along an axis.
   *  med, min: clearance between A's trailing edge and B's leading edge, measured band by band across
   *            the axis where both have ink (min = 10th percentile, robust to one stray tip);
   *  S:        the typical gap between neighbouring parallel strokes inside the parts (均間).
   * The ratios med/S and min/S do not depend on scale, pen or cell shape, so they can be learned from
   * authentic glyphs and applied to composed ones. Strokes: [{pts:[[x,y]…], closed}] in any units. */
  function pairSpacing(A, B, axis) {
    const a = axis === 'x' ? 0 : 1, o = 1 - a;
    let m0 = Infinity, m1 = -Infinity;
    for (const s of A.concat(B)) for (const q of s.pts) { m0 = Math.min(m0, q[0], q[1]); m1 = Math.max(m1, q[0], q[1]); }
    const step = Math.max(1e-6, (m1 - m0) / 160);
    const dense = (strokes) => {
      const out = [];
      for (const s of strokes) {
        const p = s.closed ? s.pts.concat([s.pts[0]]) : s.pts;
        for (let i = 1; i < p.length; i++) {
          const n = Math.max(1, Math.ceil(Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]) / step));
          for (let k = 0; k < n; k++) { const t = k / n; out.push([p[i - 1][0] + (p[i][0] - p[i - 1][0]) * t, p[i - 1][1] + (p[i][1] - p[i - 1][1]) * t]); }
        }
        if (p.length) out.push(p[p.length - 1]);
      }
      return out;
    };
    const box = (P) => { let l0 = Infinity, l1 = -Infinity, c0 = Infinity, c1 = -Infinity; for (const q of P) { l0 = Math.min(l0, q[a]); l1 = Math.max(l1, q[a]); c0 = Math.min(c0, q[o]); c1 = Math.max(c1, q[o]); } return [l0, l1, c0, c1]; };
    const pa = dense(A), pb = dense(B);
    if (pa.length < 4 || pb.length < 4) return null;
    const ba = box(pa), bb = box(pb);
    const lo = Math.max(ba[2], bb[2]), hi = Math.min(ba[3], bb[3]);
    const extent = Math.max(ba[1], bb[1]) - Math.min(ba[0], bb[0]);
    if (!(hi - lo > 0.15 * Math.max(ba[3] - ba[2], bb[3] - bb[2]))) return null;
    const N = 20, amax = new Array(N).fill(-Infinity), bmin = new Array(N).fill(Infinity);
    const bin = (v) => Math.floor((v - lo) / (hi - lo) * N);
    for (const q of pa) { const k = bin(q[o]); if (k >= 0 && k < N && q[a] > amax[k]) amax[k] = q[a]; }
    for (const q of pb) { const k = bin(q[o]); if (k >= 0 && k < N && q[a] < bmin[k]) bmin[k] = q[a]; }
    const cl = []; for (let k = 0; k < N; k++) if (amax[k] > -Infinity && bmin[k] < Infinity) cl.push(bmin[k] - amax[k]);
    if (cl.length < 3) return null;
    cl.sort((p, q) => p - q);
    // inner spacing: scan lines across each part, gaps between consecutive crossings
    const gaps = [];
    for (const [S, bx] of [[A, ba], [B, bb]]) {
      for (let k = 1; k < 12; k++) {
        const v = bx[2] + (bx[3] - bx[2]) * k / 12, xs = [];
        for (const s of S) {
          const p = s.closed ? s.pts.concat([s.pts[0]]) : s.pts;
          for (let i = 1; i < p.length; i++) {
            const d0 = p[i - 1][o] - v, d1 = p[i][o] - v;
            if ((d0 < 0) !== (d1 < 0)) xs.push(p[i - 1][a] + (p[i][a] - p[i - 1][a]) * d0 / (d0 - d1));
          }
        }
        xs.sort((p, q) => p - q);
        for (let i = 1; i < xs.length; i++) if (xs[i] - xs[i - 1] > 0.02 * extent) gaps.push(xs[i] - xs[i - 1]);
      }
    }
    if (gaps.length < 3) return null;
    gaps.sort((p, q) => p - q);
    return { med: cl[cl.length >> 1], min: cl[Math.floor(cl.length * 0.1)], S: gaps[gaps.length >> 1], prof: { lo, hi, N, amax, bmin, spanA: [ba[2], ba[3]], spanB: [bb[2], bb[3]] } };
  }

  function setStrokeModel(m) { strokeModel = m; }

  global.Zhuan = {
    OPS, Library, parseExpr, parseStroke, strokeToString, compileComponent, makeGlyph, cmdsToD, flatten,
    filletPath, splinePath, roundTurns, mulberry32, hash, DEFAULTS, leafRefs, collectLevels, setStrokeModel, pairSpacing,
    DEFAULT_INNER
  };
})(typeof window !== 'undefined' ? window : globalThis);
