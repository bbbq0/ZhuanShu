/* Picture scanner: learn seal glyphs from photos / scans / rubbings.
 *
 *  1. binarise   – Otsu threshold on luminance; ink polarity auto-detected (ink is the minority
 *                  class, so white-on-black rubbings work); red seals / ruling can be ignored
 *  2. cells      – columns and rows from blank gutters in the ink projection profiles, or a
 *                  user-given uniform grid; reading order vertical-RTL or horizontal-LTR
 *  3. glyphs     – connected ink components are assigned to the cell holding their centre, so
 *                  strokes that overflow a cell are kept whole and neighbours are not cut in
 *  4. trace      – each glyph is upscaled smoothly, traced to centre-lines (ZhuanSkeleton) and
 *                  normalised into a database sample (ZhuanLearn)
 *  5. layouts    – each sample is compared with the character's existing samples: it joins the
 *                  layout group it resembles or starts a new one; the user can force either way
 */
(function (global) {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const S = () => global.ZhuanSkeleton, LRN = () => global.ZhuanLearn;

  const st = { img: null, W: 0, H: 0, lum: null, ink: null, region: null, cells: [], results: [], scale: 1, drag: null, comps: null };
  let host = null;

  function msg(t) { $('scMsg').textContent = t; }

  function loadImage(src) {
    return new Promise((ok, bad) => { const im = new Image(); im.onload = () => ok(im); im.onerror = () => bad(new Error('cannot load image')); im.src = src; });
  }

  async function open(src, name) {
    st.img = await loadImage(src);
    st.W = st.img.naturalWidth; st.H = st.img.naturalHeight;
    st.region = null; st.cells = []; st.results = []; st.comps = null;
    if (name && !$('scSource').value) $('scSource').value = name;
    analyze(); draw();
    $('scResults').innerHTML = '';
    msg(`${st.W}×${st.H} px. Set the region / grid if needed, then “Detect cells”.`);
  }

  function analyze() {
    const c = document.createElement('canvas'); c.width = st.W; c.height = st.H;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(st.img, 0, 0);
    const d = g.getImageData(0, 0, st.W, st.H).data;
    const n = st.W * st.H, lum = new Float32Array(n);
    const noRed = $('scNoRed').checked;
    for (let i = 0; i < n; i++) {
      const r = d[i * 4], gg = d[i * 4 + 1], b = d[i * 4 + 2];
      lum[i] = 0.299 * r + 0.587 * gg + 0.114 * b;
      if (noRed && r - Math.max(gg, b) > 45) lum[i] = -1; // mark: red → treated as background later
    }
    const valid = lum.filter(v => v >= 0);
    const thr = S().otsu(valid);
    let dark = 0; for (const v of valid) if (v < thr) dark++;
    const pol = $('scPolarity').value;
    const inkDark = pol === 'dark' ? true : pol === 'light' ? false : dark < valid.length / 2;
    let ink = new Uint8Array(n);
    for (let i = 0; i < n; i++) ink[i] = lum[i] < 0 ? 0 : (inkDark ? (lum[i] < thr ? 1 : 0) : (lum[i] > thr ? 1 : 0));
    const dn = +$('scDenoise').value;
    if (dn > 0) ink = blurMask(ink, st.W, st.H, dn);
    st.lum = lum; st.ink = ink; st.inkDark = inkDark; st.comps = null;
  }

  function blurMask(m, W, H, r) {
    const a = new Float32Array(W * H), t = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) a[i] = m[i];
    for (let y = 0; y < H; y++) { let s = 0; const o = y * W; for (let x = -r; x <= r; x++) s += a[o + Math.min(W - 1, Math.max(0, x))]; for (let x = 0; x < W; x++) { t[o + x] = s; s += a[o + Math.min(W - 1, x + r + 1)] - a[o + Math.max(0, x - r)]; } }
    const out = new Uint8Array(W * H), k = (2 * r + 1) * (2 * r + 1);
    for (let x = 0; x < W; x++) { let s = 0; for (let y = -r; y <= r; y++) s += t[Math.min(H - 1, Math.max(0, y)) * W + x]; for (let y = 0; y < H; y++) { out[y * W + x] = s / k >= 0.5 ? 1 : 0; s += t[Math.min(H - 1, y + r + 1) * W + x] - t[Math.max(0, y - r) * W + x]; } }
    return out;
  }

  /* ---------- cell detection ---------- */
  function runs(profile, gapFrac, minRun) {
    const mx = Math.max(...profile) || 1, gap = mx * gapFrac;
    const out = []; let s = -1;
    for (let i = 0; i <= profile.length; i++) {
      const on = i < profile.length && profile[i] > gap;
      if (on && s < 0) s = i;
      if (!on && s >= 0) { out.push([s, i]); s = -1; }
    }
    return out.filter(r => r[1] - r[0] >= minRun);
  }
  function smooth(p, r) { const o = new Float32Array(p.length); for (let i = 0; i < p.length; i++) { let s = 0, n = 0; for (let k = -r; k <= r; k++) { const j = i + k; if (j >= 0 && j < p.length) { s += p[j]; n++; } } o[i] = s / n; } return o; }
  // merge runs separated by gaps that are much narrower than the typical gutter
  function mergeRuns(rs, minGap) {
    const out = [];
    for (const r of rs) { const l = out[out.length - 1]; if (l && r[0] - l[1] < minGap) l[1] = r[1]; else out.push(r.slice()); }
    return out;
  }
  // regular grids with noisy gutters (rubbings): find the pitch by autocorrelation of the
  // ink profile, then the phase whose cut lines cross the least ink
  function periodicSplit(p) {
    const n = p.length;
    let mean = 0; for (const v of p) mean += v; mean /= n;
    const q = Array.from(p, v => v - mean);
    const ac = (T) => { let s = 0, a = 0, b = 0; for (let i = 0; i + T < n; i++) { s += q[i] * q[i + T]; a += q[i] * q[i]; b += q[i + T] * q[i + T]; } return s / Math.sqrt(a * b || 1); };
    const lo = Math.max(8, Math.floor(n / 40)), hi = Math.floor(n / 1.5);
    const sc = []; for (let T = lo; T <= hi; T++) sc.push([T, ac(T)]);
    // local maxima; take the smallest period that is nearly as good as the best (avoid harmonics)
    const peaks = sc.filter((v, i) => i > 0 && i < sc.length - 1 && v[1] >= sc[i - 1][1] && v[1] >= sc[i + 1][1] && v[1] > 0.1);
    if (!peaks.length) return null;
    const best = Math.max(...peaks.map(v => v[1]));
    const T = peaks.find(v => v[1] >= best * 0.85)[0];
    let bp = 0, bc = Infinity;
    for (let ph = 0; ph < T; ph++) { let c = 0, k = 0; for (let x = ph; x < n; x += T) { c += p[x]; k++; } c /= k; if (c < bc) { bc = c; bp = ph; } }
    let cuts = []; for (let x = bp; x <= n; x += T) cuts.push(x);
    cuts = snapCuts(p, cuts, T * 0.3);
    if (cuts[0] > T * 0.4) cuts.unshift(0); if (n - cuts[cuts.length - 1] > T * 0.4) cuts.push(n);
    const out = []; for (let i = 0; i + 1 < cuts.length; i++) out.push([cuts[i], cuts[i + 1]]);
    return out.filter(r => r[1] - r[0] > T * 0.4);
  }
  // hand-cut or rubbed columns drift: move each cut to the emptiest spot nearby
  function snapCuts(p, cuts, rad) {
    const sp = smooth(p, Math.max(1, Math.round(rad / 4)));
    return cuts.map((c, i) => {
      if (c <= 0 || c >= p.length) return c;
      let best = c, bv = Infinity;
      const lo = Math.max(1, Math.round(c - rad)), hi = Math.min(p.length - 1, Math.round(c + rad));
      for (let x = lo; x <= hi; x++) { const v = sp[x] + 0.002 * Math.abs(x - c) * (sp[x] + 1); if (v < bv) { bv = v; best = x; } }
      return best;
    });
  }
  function snappedUniform(p, a, n) { // n cells over profile p (offset a), cuts snapped to gutters
    const T = p.length / n, cuts = [];
    for (let i = 0; i <= n; i++) cuts.push(Math.round(i * T));
    const s = snapCuts(p, cuts, T * 0.3);
    const out = []; for (let i = 0; i < n; i++) out.push([a + s[i], a + s[i + 1]]);
    return out;
  }
  function plausible(rs, n) {
    if (rs.length < 2) return false;
    const wd = rs.map(r => r[1] - r[0]).sort((a, b) => a - b), med = wd[(wd.length - 1) >> 1];
    return wd[wd.length - 1] < med * 1.8;
  }
  function uniform(a, b, n) { const out = []; for (let i = 0; i < n; i++) out.push([a + (b - a) * i / n, a + (b - a) * (i + 1) / n]); return out; }

  function detect() {
    if (!st.ink) return;
    const [rx0, ry0, rx1, ry1] = st.region || [0, 0, st.W, st.H];
    const W = st.W, ink = st.ink;
    const cols = +$('scCols').value | 0, rows = +$('scRows').value | 0;
    const vertical = $('scOrder').value === 'v';
    // primary axis: columns for vertical text, rows for horizontal text
    const prim = (a0, a1, b0, b1, alongX) => {
      const p = new Float32Array(a1 - a0);
      for (let a = a0; a < a1; a++) { let s = 0; for (let b = b0; b < b1; b++) s += alongX ? ink[b * W + a] : ink[a * W + b]; p[a - a0] = s; }
      return p;
    };
    let lines;
    const nPrim = vertical ? cols : rows;
    if (nPrim > 0) lines = snappedUniform(prim(vertical ? rx0 : ry0, vertical ? rx1 : ry1, vertical ? ry0 : rx0, vertical ? ry1 : rx1, vertical), vertical ? rx0 : ry0, nPrim);
    else {
      const p = smooth(prim(vertical ? rx0 : ry0, vertical ? rx1 : ry1, vertical ? ry0 : rx0, vertical ? ry1 : rx1, vertical), 2);
      let rs = runs(p, 0.03, 3);
      const wd = rs.map(r => r[1] - r[0]).sort((a, b) => a - b), med = wd[wd.length >> 1] || 10;
      rs = mergeRuns(rs, med * 0.22).filter(r => r[1] - r[0] > med * 0.35);
      if (!plausible(rs, p.length)) rs = periodicSplit(p) || rs;
      const base = vertical ? rx0 : ry0;
      lines = rs.map(r => [base + r[0], base + r[1]]);
    }
    const cells = [];
    for (const [a0, a1] of lines) {
      const nSec = vertical ? rows : cols;
      let segs;
      if (nSec > 0) segs = snappedUniform(prim(vertical ? ry0 : rx0, vertical ? ry1 : rx1, Math.round(a0), Math.round(a1), !vertical), vertical ? ry0 : rx0, nSec);
      else {
        const p = smooth(prim(vertical ? ry0 : rx0, vertical ? ry1 : rx1, Math.round(a0), Math.round(a1), !vertical), 1);
        const lw = a1 - a0;
        let rs = mergeRuns(runs(p, 0.02, 2), lw * 0.12);
        // pieces much shorter than a glyph are parts of a neighbour (二, 三, 小 …): merge with the nearer one
        let changed = true;
        while (changed && rs.length > 1) {
          changed = false;
          for (let i = 0; i < rs.length; i++) {
            if (rs[i][1] - rs[i][0] >= lw * 0.45) continue;
            const gp = i > 0 ? rs[i][0] - rs[i - 1][1] : Infinity, gn = i < rs.length - 1 ? rs[i + 1][0] - rs[i][1] : Infinity;
            if (gp === Infinity && gn === Infinity) break;
            if (gp <= gn) { rs[i - 1][1] = rs[i][1]; rs.splice(i, 1); } else { rs[i + 1][0] = rs[i][0]; rs.splice(i, 1); }
            changed = true; break;
          }
        }
        const base = vertical ? ry0 : rx0;
        segs = rs.map(r => [base + r[0], base + r[1]]);
      }
      for (const [b0, b1] of segs) cells.push(vertical ? { x0: a0, x1: a1, y0: b0, y1: b1 } : { x0: b0, x1: b1, y0: a0, y1: a1 });
    }
    // reading order
    if (vertical) cells.sort((p, q) => (q.x0 + q.x1) - (p.x0 + p.x1) || (p.y0 - q.y0));
    else cells.sort((p, q) => (p.y0 + p.y1) - (q.y0 + q.y1) || (p.x0 - q.x0));
    if (vertical) { // group into columns for stable order: columns right→left, top→bottom inside each
      const colsOf = new Map();
      for (const c of cells) { const k = lines.findIndex(l => Math.abs((l[0] + l[1]) / 2 - (c.x0 + c.x1) / 2) < 1); (colsOf.get(k) || colsOf.set(k, []).get(k)).push(c); }
      const ordered = [];
      [...colsOf.keys()].sort((a, b) => b - a).forEach(k => ordered.push(...colsOf.get(k).sort((p, q) => p.y0 - q.y0)));
      cells.length = 0; cells.push(...ordered);
    }
    cells.forEach(c => { c.skip = false; });
    st.cells = cells;
    assignComponents();
    labelCells();
    draw();
    msg(`${cells.length} cells. Type the text in reading order, click cells to skip, then “Trace cells”.`);
  }

  // connected components inside the region, each assigned to the cell holding its centre
  function assignComponents() {
    const [rx0, ry0, rx1, ry1] = (st.region || [0, 0, st.W, st.H]).map(Math.round);
    const w = rx1 - rx0, h = ry1 - ry0;
    const sub = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) sub[y * w + x] = st.ink[(y + ry0) * st.W + x + rx0];
    const comps = S().components(sub, w, h, 1, 8);
    for (const c of st.cells) { c.comps = []; c.box = null; }
    const areas = comps.map(c => c.px.length).sort((a, b) => a - b);
    const minA = Math.max(6, (areas[Math.floor(areas.length * 0.5)] || 20) * 0.15);
    const cws = st.cells.map(c => c.x1 - c.x0).sort((a, b) => a - b), chs = st.cells.map(c => c.y1 - c.y0).sort((a, b) => a - b);
    const mcw = cws[cws.length >> 1] || w, mch = chs[chs.length >> 1] || h;
    for (const c of comps) {
      if (c.px.length < minA) continue;
      let sx = 0, sy = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
      for (const j of c.px) { const x = j % w, y = (j / w) | 0; sx += x; sy += y; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      // far bigger than a cell: a border, ruling line or stone edge, not part of a character
      if (y1 - y0 > mch * 2.2 || x1 - x0 > mcw * 2.2) continue;
      const cx = sx / c.px.length + rx0, cy = sy / c.px.length + ry0;
      const cell = st.cells.find(k => cx >= k.x0 && cx < k.x1 && cy >= k.y0 && cy < k.y1);
      if (!cell) continue;
      // a component spanning several cells (a long vertical in a dense column) is clipped to its cell
      cell.comps.push({ px: c.px, w, ox: rx0, oy: ry0 });
      const b = [x0 + rx0, y0 + ry0, x1 + rx0 + 1, y1 + ry0 + 1];
      cell.box = cell.box ? [Math.min(cell.box[0], b[0]), Math.min(cell.box[1], b[1]), Math.max(cell.box[2], b[2]), Math.max(cell.box[3], b[3])] : b;
    }
  }

  function labelCells() {
    const chars = Array.from($('scText').value.replace(/[\s\r\n]/g, ''));
    let k = 0;
    for (const c of st.cells) {
      c.ch = null;
      if (c.skip || !c.box) continue;
      const ch = chars[k++];
      c.ch = (!ch || ch === '□' || ch === '?' || ch === '？') ? null : ch;
    }
  }

  /* ---------- drawing ---------- */
  function draw() {
    const cv = $('scCanvas');
    if (!st.img) return;
    const maxW = Math.min(cv.parentElement.clientWidth || 900, 1100);
    st.scale = Math.min(1, maxW / st.W);
    cv.width = Math.round(st.W * st.scale); cv.height = Math.round(st.H * st.scale);
    const g = cv.getContext('2d');
    g.drawImage(st.img, 0, 0, cv.width, cv.height);
    const s = st.scale;
    if (st.region) { const [a, b, c, d] = st.region; g.strokeStyle = '#1f6feb'; g.lineWidth = 2; g.setLineDash([6, 4]); g.strokeRect(a * s, b * s, (c - a) * s, (d - b) * s); g.setLineDash([]); }
    st.cells.forEach((c, i) => {
      g.strokeStyle = c.skip ? 'rgba(160,160,160,.7)' : 'rgba(230,80,60,.85)'; g.lineWidth = 1;
      g.strokeRect(c.x0 * s, c.y0 * s, (c.x1 - c.x0) * s, (c.y1 - c.y0) * s);
      if (c.box && !c.skip) { g.strokeStyle = 'rgba(40,170,90,.9)'; g.strokeRect(c.box[0] * s, c.box[1] * s, (c.box[2] - c.box[0]) * s, (c.box[3] - c.box[1]) * s); }
      g.font = `${Math.max(10, 14 * Math.min(1, s * 2))}px serif`; g.fillStyle = c.skip ? '#999' : '#e5534b';
      g.fillText((c.ch || (c.skip ? '×' : '·')) + '', c.x0 * s + 2, c.y0 * s + 13);
    });
  }

  /* ---------- tracing ---------- */
  function cellBitmap(c) {
    const pad = 4;
    const [bx0, by0, bx1, by1] = c.box;
    const w = Math.round(bx1 - bx0) + 2 * pad, h = Math.round(by1 - by0) + 2 * pad;
    // only this cell's components (neighbours' overflow excluded), clipped to the cell vertically
    const m = document.createElement('canvas'); m.width = w; m.height = h;
    const g = m.getContext('2d'); const id = g.createImageData(w, h);
    for (let i = 0; i < w * h; i++) { id.data[i * 4] = id.data[i * 4 + 1] = id.data[i * 4 + 2] = 255; id.data[i * 4 + 3] = 255; }
    for (const cp of c.comps) for (const j of cp.px) {
      const x = (j % cp.w) + cp.ox - Math.round(bx0) + pad, y = ((j / cp.w) | 0) + cp.oy - Math.round(by0) + pad;
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      const k = (y * w + x) * 4; id.data[k] = id.data[k + 1] = id.data[k + 2] = 0;
    }
    g.putImageData(id, 0, 0);
    // smooth upscale so the skeleton isn't built on pixel stairs
    const target = 300, sc = Math.max(1, Math.min(6, target / Math.max(w, h)));
    const W = Math.round(w * sc), H = Math.round(h * sc);
    const u = document.createElement('canvas'); u.width = W; u.height = H;
    const ug = u.getContext('2d', { willReadFrequently: true });
    ug.imageSmoothingEnabled = true; ug.imageSmoothingQuality = 'high';
    ug.drawImage(m, 0, 0, W, H);
    return { bmp: S().bitmapFromCanvas(ug, W, H, { threshold: 128 }), W, H, canvas: u, crop: cropSource(c) };
  }
  function cropSource(c) {
    const [x0, y0, x1, y1] = c.box;
    const k = document.createElement('canvas'); k.width = Math.round(x1 - x0); k.height = Math.round(y1 - y0);
    k.getContext('2d').drawImage(st.img, x0, y0, x1 - x0, y1 - y0, 0, 0, k.width, k.height);
    return k;
  }

  async function traceAll() {
    labelCells();
    const todo = st.cells.filter(c => !c.skip && c.box && c.ch);
    if (!todo.length) { msg('No labelled cells. Type the text first.'); return; }
    msg(`Tracing ${todo.length} glyphs…`);
    await new Promise(r => setTimeout(r, 20));
    const raw = [];
    for (const c of todo) {
      const b = cellBitmap(c);
      // close hairline cracks (< ~1 stroke width) and bridge broken strokes: pictures are worn
      const t = S().traceBitmap(b.bmp, b.W, b.H, { blur: Math.max(1, Math.round(Math.max(b.W, b.H) / 150)), close: 0.45, bridge: 2.4, smooth: +$('scSmooth').value, minLen: 1.1 });
      if (t && t.strokes.length) raw.push({ c, b, t });
    }
    const hs = raw.map(r => { let a = 1e9, z = -1e9; for (const s of r.t.strokes) for (const p of s.pts) { a = Math.min(a, p[1]); z = Math.max(z, p[1]); } return (z - a) / r.b.H; }).sort((a, b) => a - b);
    const refFrac = hs[Math.floor(hs.length * 0.6)] || 0.8;
    const src = $('scSource').value.trim() || 'picture';
    // glyph boxes far smaller than typical are segmentation failures (a lone stroke, a neighbour's part)
    const bw = raw.map(r => r.c.box[2] - r.c.box[0]).sort((a, b) => a - b), bh = raw.map(r => r.c.box[3] - r.c.box[1]).sort((a, b) => a - b);
    const mw = bw[bw.length >> 1], mh = bh[bh.length >> 1];
    const samples = raw.map(r => LRN().sampleFromTrace(r.t, { ch: r.c.ch, refH: refFrac * r.b.H, src, ref: src + '#' + (st.cells.indexOf(r.c) + 1) }));
    const qs = samples.map(quality), inks = qs.map(q => q.ink).sort((a, b) => a - b), medInk = inks[inks.length >> 1] || 1;
    st.results = raw.map((r, i) => {
      const sample = samples[i], q = qs[i];
      const fit = layoutFit(sample);
      const w = r.c.box[2] - r.c.box[0], h = r.c.box[3] - r.c.box[1];
      const notes = [];
      if ((h < mh * 0.5 && w < mw * 0.6) || w < mw * 0.25 || h < mh * 0.25 || h > mh * 1.9 || w > mw * 2.2) notes.push('box size far from typical');
      // damaged / broken traces: little ink for a glyph, or many short fragments
      if (q.ink < medInk * 0.4) notes.push('very little ink – probably damaged');
      if (q.short >= 3 && q.short / sample.s.length > 0.4) notes.push(`${q.short} short fragments – broken strokes`);
      if (notes.length) fit.note = '⚠ ' + notes.join('; ') + ' · ' + fit.note;
      return { ...r, sample, fit, accept: !notes.length, force: '' };
    });
    renderResults();
    $('scAdd').disabled = !st.results.length;
    msg(`Traced ${st.results.length} glyphs. Review, untick bad ones, then add them to the database.`);
  }

  function quality(sample) {
    let ink = 0, short = 0;
    for (const s of sample.s) {
      const p = LRN().parsePts(s); let L = 0;
      for (let i = 1; i < p.length; i++) L += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
      ink += L; if (L < 10) short++;
    }
    return { ink, short };
  }

  // which existing layout group (if any) does a new sample belong to?
  function layoutFit(sample) {
    const db = host.db();
    const groups = db.groups(sample.ch);
    if (!groups.length) return { group: -1, sim: 0, note: 'first sample of this character' };
    const d = LRN().descriptor(sample);
    let best = -1, bs = -1;
    groups.forEach((g, gi) => { const s = g.reduce((a, x) => a + LRN().similarity(d, LRN().descriptor(x)), 0) / g.length; if (s > bs) { bs = s; best = gi; } });
    return bs >= 0.72 ? { group: best, sim: bs, note: `joins layout group ${best + 1}/${groups.length} (similarity ${bs.toFixed(2)})` }
      : { group: -1, sim: bs, note: `NEW layout (best similarity ${bs.toFixed(2)}) – check it really is ${sample.ch}` };
  }

  function renderResults() {
    const box = $('scResults'); box.innerHTML = '';
    st.results.forEach((r, i) => {
      const card = document.createElement('div'); card.className = 'sc-card' + (r.fit.group < 0 && r.fit.sim > 0 ? ' newlayout' : '');
      const T = 110, cv = document.createElement('canvas'); cv.width = T * 2 + 6; cv.height = Math.round(T * 1.38);
      const g = cv.getContext('2d');
      // left: the source crop; right: traced centre-lines + control points
      const cr = r.b.crop, sc = Math.min(T / cr.width, cv.height / cr.height);
      g.drawImage(cr, (T - cr.width * sc) / 2, (cv.height - cr.height * sc) / 2, cr.width * sc, cr.height * sc);
      g.save(); g.translate(T + 6, 0);
      g.fillStyle = '#fbf7ee'; g.fillRect(0, 0, T, cv.height);
      const sx = T / 100, sy = cv.height / 100;
      for (const s of r.sample.s) {
        const pts = LRN().parsePts(s).map(p => [p[0] * sx, p[1] * sy]);
        const m = /w([\d.]+)\s*$/.exec(s), wf = m ? +m[1] : 1;
        g.strokeStyle = '#222'; g.lineCap = g.lineJoin = 'round'; g.lineWidth = Math.max(1, r.sample.w * sy * wf);
        g.beginPath(); pts.forEach((p, k) => k ? g.lineTo(...p) : g.moveTo(...p)); if (/\sz/.test(s)) g.closePath(); g.stroke();
        g.fillStyle = '#e5534b'; pts.forEach(p => g.fillRect(p[0] - 1, p[1] - 1, 2, 2));
      }
      g.restore();
      card.appendChild(cv);
      const meta = document.createElement('div');
      const np = r.sample.s.reduce((a, s) => a + LRN().parsePts(s).length, 0);
      meta.innerHTML = `<label><input type="checkbox" ${r.accept ? 'checked' : ''} data-k="accept"> <input value="${r.sample.ch}" data-k="ch" style="width:2.2em"></label>
        <span class="hint">${r.sample.s.length} strokes · ${np} pts</span><br><span class="hint">${r.fit.note}</span><br>
        <select data-k="force"><option value="">layout: automatic</option><option value="new">force a new layout group</option></select>`;
      meta.querySelectorAll('[data-k]').forEach(el => el.addEventListener('change', () => {
        if (el.dataset.k === 'accept') r.accept = el.checked;
        if (el.dataset.k === 'ch') { r.sample.ch = el.value.trim(); r.fit = layoutFit(r.sample); renderResults(); }
        if (el.dataset.k === 'force') r.force = el.value;
      }));
      card.appendChild(meta);
      box.appendChild(card);
    });
  }

  function addAccepted() {
    const out = [];
    for (const r of st.results) {
      if (!r.accept || !r.sample.ch) continue;
      const s = Object.assign({}, r.sample);
      if (r.force === 'new') s.g = 'g' + Date.now().toString(36) + out.length;
      out.push(s);
    }
    host.addSamples(out);
    msg(`Added ${out.length} samples to the database.`);
    $('scAdd').disabled = true;
  }

  function init(h) {
    host = h;
    $('scFile').onchange = (e) => { const f = e.target.files[0]; if (f) open(URL.createObjectURL(f), f.name.replace(/\.[^.]+$/, '')); e.target.value = ''; };
    $('scSample').onchange = (e) => { if (e.target.value) open(e.target.value, e.target.selectedOptions[0].textContent.split(' ')[0]); };
    ['scPolarity', 'scNoRed', 'scDenoise'].forEach(k => $(k).addEventListener('change', () => { if (st.img) { analyze(); if (st.cells.length) detect(); else draw(); } }));
    $('scDetect').onclick = detect;
    $('scText').addEventListener('input', () => { labelCells(); draw(); });
    $('scTrace').onclick = traceAll;
    $('scAdd').onclick = addAccepted;
    const cv = $('scCanvas');
    const pos = (e) => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) / r.width * st.W, (e.clientY - r.top) / r.height * st.H]; };
    cv.addEventListener('pointerdown', (e) => { if (!st.img) return; st.drag = { p0: pos(e), moved: false }; cv.setPointerCapture(e.pointerId); });
    cv.addEventListener('pointermove', (e) => {
      if (!st.drag) return; const p = pos(e);
      if (Math.hypot(p[0] - st.drag.p0[0], p[1] - st.drag.p0[1]) > 6) {
        st.drag.moved = true;
        st.region = [Math.min(p[0], st.drag.p0[0]), Math.min(p[1], st.drag.p0[1]), Math.max(p[0], st.drag.p0[0]), Math.max(p[1], st.drag.p0[1])];
        draw();
      }
    });
    cv.addEventListener('pointerup', (e) => {
      if (!st.drag) return; const d = st.drag; st.drag = null;
      if (!d.moved) { // click: toggle a cell
        const [x, y] = d.p0; const c = st.cells.find(k => x >= k.x0 && x < k.x1 && y >= k.y0 && y < k.y1);
        if (c) { c.skip = !c.skip; labelCells(); draw(); }
      } else msg('Region set. “Detect cells” to split it.');
    });
    window.addEventListener('resize', draw);
  }

  global.ZhuanScanner = { init, state: st, open, detect, traceAll, addAccepted, setRegion: (r) => { st.region = r; draw(); } };
})(window);
