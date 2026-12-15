(function () {
  'use strict';
  const Z = window.Zhuan;
  const $ = (id) => document.getElementById(id);

  /* ---------------- presets ---------------- */
  const PRESETS = {
    xiaozhuan: { weight: 4.6, aspect: 1.38, evenness: 0.3, topDensity: 0.08, gap: 0.04, margin: 8, randomness: 0.4, balance: 0.6, thinCrowded: 0.7, widthVar: 0.25, archetype: 0.5 },
    yuzhu: { weight: 7.5, aspect: 1.34, evenness: 0.4, topDensity: 0.05, gap: 0.05, margin: 9, randomness: 0.3, balance: 0.6, thinCrowded: 0.8, widthVar: 0.2, archetype: 0.6 },
    tiexian: { weight: 2.4, aspect: 1.45, evenness: 0.45, topDensity: 0.15, gap: 0.05, margin: 10, randomness: 0.25, balance: 0.6, thinCrowded: 0.4, widthVar: 0.15, archetype: 0.5 },
    miuzhuan: { weight: 6, aspect: 1.0, evenness: 0.7, topDensity: 0, gap: 0.03, margin: 4, randomness: 0.2, balance: 0.8, thinCrowded: 0.8, widthVar: 0.1, archetype: 0.2 }
  };
  const SLIDERS = ['weight', 'aspect', 'evenness', 'topDensity', 'gap', 'margin', 'randomness', 'balance', 'thinCrowded', 'widthVar', 'archetype', 'strokeVar', 'strokeClean', 'placement', 'perLine', 'charGap', 'lineGap', 'border'];
  const CHECKS = ['randomVariants', 'transparent', 'skeleton', 'showConstructed', 'integrate'];
  const OTHER = ['layout', 'sealType', 'ink', 'paper', 'sealColor', 'preset'];
  const DEFAULT_UI = Object.assign({}, PRESETS.xiaozhuan, {
    preset: 'xiaozhuan', randomVariants: true, transparent: false, skeleton: false, useLearned: true, showConstructed: false, integrate: true, strokeVar: 0.4, strokeClean: 0.7, placement: 1,
    layout: 'vertical', perLine: 4, charGap: 0.08, lineGap: 0.3, sealType: 'zhu', border: 1.4,
    ink: '#1b1b1b', paper: '#f6efdf', sealColor: '#b3261e'
  });

  /* ---------------- state ---------------- */
  let seed = 1;
  let rerolls = {}, variantPick = {};
  let lib;
  let custom = loadJSON('zhuan.custom', { components: {}, chars: {}, override: [] });
  const fontState = { family: null, cache: {}, n: 0 };
  let lastRender = null;

  function loadJSON(k, d) { try { return Object.assign(d, JSON.parse(localStorage.getItem(k)) || {}); } catch (e) { return d; } }
  function saveJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } }

  /* ---------------- learned glyph database ---------------- */
  // data/db-*.js parts + samples learned in this browser that are not yet saved to disk
  const db = new window.ZhuanDB.GlyphDB();
  const localLearned = loadJSON('zhuan.learned', { samples: [] });
  let strokeModel = null;
  function loadDB() {
    const parts = (window.ZHUAN_DB_PARTS || []).map(p => ({ ...p, samples: (p.samples || []).slice() }));
    let learned = parts.find(p => p.name === 'learned');
    if (!learned) { learned = { name: 'learned', title: 'Learned from pictures', samples: [] }; parts.push(learned); }
    const have = new Set(learned.samples.map(s => s.ch + '|' + s.ref));
    for (const s of localLearned.samples) if (!have.has(s.ch + '|' + s.ref)) learned.samples.push(s);
    db.disabled = disabledSources(parts);
    db.parts = []; db.load(parts);
  }
  /* The component index (~15 s) and the stroke archetypes (~2.5 s) are derived from the data; a copy kept in
   * the browser is reused while the data, the sources switched on and the code are unchanged (db.cacheKey). */
  let saveTimer = null;
  async function prepareDerived() {
    const key = db.cacheKey(lib.ids, 'sm:' + window.ZhuanStrokes.StrokeModel.prototype.learn.toString());
    let hit = null;
    try { hit = await window.ZhuanDB.idb.get(key); } catch (e) { /* no IndexedDB: build every time */ }
    strokeModel = new window.ZhuanStrokes.StrokeModel();
    if (hit) { db.adoptComponents(hit.components); Object.assign(strokeModel, hit.strokes); }
    else {
      strokeModel.learn(db);
      db.buildComponents(lib.ids);
      clearTimeout(saveTimer);   // store it after the page has drawn
      saveTimer = setTimeout(() => window.ZhuanDB.idb.put(key, { components: db.componentState(),
        strokes: { proto: strokeModel.proto, count: strokeModel.count, examples: strokeModel.examples, keyCount: strokeModel.keyCount } }).catch(e => console.warn('cache', e)), 1500);
    }
    Z.setStrokeModel(strokeModel);
    return !!hit;
  }
  // The sources are fixed: every clean source is always on, and the off-by-default ones (六書通: forms of
  // many periods; 印章方篆: squared seal-carving) stay out. The one exception is the 繆篆 seal-carving
  // style, which draws whole characters from 印章方篆 first (方正 stays as the fallback). 方篆 never feeds the
  // parts index, so switching style reuses the cached index instead of rebuilding it.
  const CARVING_FONT = 'font-yzfz';
  function carvingStyle() { return !!loadJSON('zhuan.carving', { on: false }).on; }
  function disabledSources(parts) {
    const carving = carvingStyle(), off = new Set();
    for (const p of parts) if (p.optIn && !(carving && p.name === CARVING_FONT)) off.add(p.name);
    db.styleFirst = carving ? CARVING_FONT : null;
    return off;
  }
  function setCarving(on) {
    if (on === carvingStyle()) return;
    saveJSON('zhuan.carving', { on });
    db.disabled = disabledSources(db.parts);
    dbChanged();
  }  function learnedPart() { return db.part('learned'); }
  function stripSample(s) { const o = { ch: s.ch, src: s.src, ref: s.ref, w: s.w, s: s.s }; if (s.g) o.g = s.g; return o; }
  async function serverAvailable() { try { const r = await fetch('api/ping', { cache: 'no-store' }); return r.ok; } catch (e) { return false; } }
  async function saveLearnedToDisk() {
    const part = { name: 'learned', title: 'Learned from pictures', samples: learnedPart().samples.map(stripSample) };
    const body = '/* Samples learned from pictures in the app ("Learn from picture"); rewritten by the app via tools/serve.py. */\n' +
      '(window.ZHUAN_DB_PARTS = window.ZHUAN_DB_PARTS || []).push(' + JSON.stringify(part) + ');\n';
    const r = await fetch('api/save?file=data/db-learned.js', { method: 'POST', body });
    if (!r.ok) throw new Error('save failed: ' + r.status);
    localLearned.samples = []; saveJSON('zhuan.learned', localLearned); // now on disk
    return part.samples.length;
  }
  function dbChanged() {
    db.reindex();
    lib.invalidate();
    updateDBInfo();
    $('stage').style.opacity = 0.4;
    prepareDerived().then(() => { lib.invalidate(); $('stage').style.opacity = ''; render(); });
  }
  // the sources in use, for information only (they are not switchable)
  function renderSources() {
    const el = $('dbSources'); if (!el) return;
    const parts = db.parts.filter(p => (p.samples || []).some(s => !s.x) && !db.disabled.has(p.name));
    el.innerHTML = '<span class="hint">Sources in use: ' + parts.map(p => escapeXML(p.title || p.name) + ((db.styleFirst ? p.name === db.styleFirst : p.preferred) ? ' (drawn first)' : '')).join(' · ') + '</span>';
  }  function updateDBInfo() {
    renderSources();
    const el = $('dbInfo'); if (!el) return;
    const per = db.parts.map(p => `${p.title || p.name}: ${(p.samples || []).length}`).join(' · ');
    el.textContent = `${db.count()} samples of ${db.chars().length} characters (${per}). ${localLearned.samples.length ? localLearned.samples.length + ' new samples are only in this browser so far.' : ''}`;
  }

  function buildLibrary() {
    const traced = lib ? lib.traced : {};
    lib = new Z.Library();
    lib.addComponents(window.ZHUAN_COMPONENTS);
    lib.addComponents(window.ZHUAN_EXTRA_COMPONENTS);
    lib.addChars(window.ZHUAN_CHARS);
    lib.addAliases(window.ZHUAN_ALIASES);
    if (window.ZHUAN_S2T) lib.addSimplified(window.ZHUAN_S2T);
    lib.addComponents(custom.components);
    (custom.override || []).forEach(n => lib.override.add(n));
    lib.addChars(custom.chars);
    lib.traced = traced;
    lib.preferTraced = $('fontPrefer') ? $('fontPrefer').checked : false;
    lib.db = db; lib.ids = window.ZHUAN_IDS || null;
    lib.useLearned = true;   // learned glyphs are always used (the switch was removed)
    lib.showConstructed = $('showConstructed') ? $('showConstructed').checked : false;
    window.__zhuan = { db, lib, Z };     // console handle for inspecting the library (debug only)
  }

  /* ---------------- UI wiring ---------------- */
  function ui() {
    const v = {};
    SLIDERS.forEach(k => v[k] = parseFloat($(k).value));
    CHECKS.forEach(k => v[k] = $(k).checked);
    OTHER.forEach(k => v[k] = $(k).value);
    return v;
  }
  function setUI(vals) {
    for (const k in vals) {
      const el = $(k); if (!el) continue;
      if (el.type === 'checkbox') el.checked = !!vals[k]; else el.value = vals[k];
    }
    updateOutputs();
  }
  function updateOutputs() {
    SLIDERS.forEach(k => { const o = $(k).parentElement.querySelector('output'); if (o) o.textContent = (+$(k).value).toFixed(k === 'perLine' ? 0 : 2).replace(/\.00$/, ''); });
    $('sealOpts').style.display = $('layout').value === 'seal' ? '' : 'none';
  }
  function persist() { saveJSON('zhuan.ui', Object.assign(ui(), { text: $('text').value, seed })); }

  /* ---------------- font tracing ---------------- */
  function renderHash(ch, font) {
    const c = renderHash.c || (renderHash.c = document.createElement('canvas'));
    c.width = c.height = 48;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.clearRect(0, 0, 48, 48); g.font = '40px ' + font; g.textBaseline = 'middle'; g.fillText(ch, 4, 24);
    const d = g.getImageData(0, 0, 48, 48).data; let h = 0;
    for (let i = 3; i < d.length; i += 4) h = (Math.imul(h, 31) + d[i]) | 0;
    return h;
  }
  function fontHas(ch, fam) {
    // if the family lacks the glyph the browser falls back to the generic family, so two generics disagree
    return renderHash(ch, `"${fam}", serif`) === renderHash(ch, `"${fam}", sans-serif`) &&
      renderHash(ch, `"${fam}", serif`) !== renderHash(ch, 'serif');
  }
  function ensureTraced(ch) {
    if (!fontState.family) return;
    const need = $('fontPrefer').checked || ($('fontFill').checked && !lib.candidates(ch).length);
    if (!need) return;
    const key = fontState.family + '|' + ch;
    if (!(key in fontState.cache)) {
      let t = null;
      try { if (fontHas(ch, fontState.family)) t = window.ZhuanTrace.trace(ch, fontState.family); } catch (e) { console.warn(e); }
      fontState.cache[key] = t;
    }
    const t = fontState.cache[key];
    if (t) lib.traced[ch] = t; else delete lib.traced[ch];
  }
  async function useFamily(fam, label) {
    fontState.family = fam;
    lib.traced = {};
    if (!fontHas('永', fam) && !fontHas('一', fam)) {
      $('fontMsg').textContent = `Font "${label || fam}" does not seem to be available, or has no CJK glyphs.`;
    } else $('fontMsg').textContent = `Using font "${label || fam}". Missing characters will be traced.`;
    render();
  }

  /* ---------------- layout ---------------- */
  function tokens(text) {
    const lines = text.replace(/\r/g, '').split('\n');
    return lines.map(l => Array.from(l).filter(c => c !== '\t'));
  }

  function computeCells(P) {
    const lines = tokens($('text').value);
    const cells = [];
    let idx = 0;
    const out = { cells, W: 0, H: 0, seal: null };
    if (P.layout === 'seal') {
      const chars = lines.flat().filter(c => c.trim());
      const n = Math.max(1, chars.length);
      const rows = Math.ceil(Math.sqrt(n)), cols = Math.ceil(n / rows);
      const base = Math.floor(n / cols), rem = n % cols;
      const counts = []; for (let c = 0; c < cols; c++) counts.push(base + (c >= cols - rem ? 1 : 0));
      const S = 100 * Math.max(rows, cols) * 1.05;
      const bw = P.border * P.weight;
      const pad = S * 0.045 + (P.sealType === 'zhu' ? bw : 0);
      const cw = (S - 2 * pad) / cols;
      let k = 0;
      for (let c = 0; c < cols; c++) {
        const ch = (S - 2 * pad) / counts[c];
        const x = S - pad - (c + 1) * cw;
        for (let r = 0; r < counts[c]; r++) {
          if (k >= chars.length) break;
          cells.push({ ch: chars[k], i: k, x, y: pad + r * ch, w: cw, h: ch });
          k++;
        }
      }
      out.W = out.H = S; out.seal = { S, bw };
      return out;
    }
    const cw = 100, chh = 100 * P.aspect, pad = 24;
    const per = Math.max(1, P.perLine | 0);
    const flows = [];
    for (const l of lines) {
      if (!l.length) { flows.push([]); continue; }
      for (let s = 0; s < l.length; s += per) flows.push(l.slice(s, s + per));
    }
    while (flows.length > 1 && !flows[flows.length - 1].length) flows.pop();
    const maxLen = Math.max(1, ...flows.map(f => f.length));
    if (P.layout === 'horizontal') {
      const sx = cw * (1 + P.charGap), sy = chh + 100 * P.lineGap;
      flows.forEach((f, li) => f.forEach((c, j) => { cells.push({ ch: c, i: idx++, x: pad + j * sx, y: pad + li * sy, w: cw, h: chh }); }));
      out.W = 2 * pad + (maxLen - 1) * sx + cw; out.H = 2 * pad + (flows.length - 1) * sy + chh;
    } else {
      const sx = cw + 100 * P.lineGap, sy = chh * (1 + P.charGap);
      const nc = flows.length;
      flows.forEach((f, li) => f.forEach((c, j) => { cells.push({ ch: c, i: idx++, x: pad + (nc - 1 - li) * sx, y: pad + j * sy, w: cw, h: chh }); }));
      out.W = 2 * pad + (nc - 1) * sx + cw; out.H = 2 * pad + (maxLen - 1) * sy + chh;
    }
    return out;
  }

  /* ---------------- render ---------------- */
  function glyphParams(u) {
    return {
      // turns keep the source's roundness; no sparse/full warp, no angular squaring (removed from the page)
      weight: u.weight, roundness: 0.85, aspect: u.aspect, fullness: 0, evenness: u.evenness,
      topDensity: u.topDensity, gap: u.gap, margin: u.margin, randomness: u.randomness,
      randomVariants: u.randomVariants, angular: false,
      balance: u.balance, thinCrowded: u.thinCrowded, widthVar: u.widthVar, integrate: u.integrate, archetype: u.archetype, lyb: 0, strokeVar: u.strokeVar, strokeClean: u.strokeClean, placement: u.placement
    };
  }

  function generate() {
    const u = ui();
    const P = Object.assign(glyphParams(u), { layout: u.layout, perLine: u.perLine, charGap: u.charGap, lineGap: u.lineGap, sealType: u.sealType, border: u.border });
    lib.preferTraced = $('fontPrefer').checked;
    if (lib.showConstructed !== u.showConstructed) { lib.showConstructed = u.showConstructed; lib.invalidate(); }
    const L = computeCells(P);
    const glyphs = [];
    for (const c of L.cells) {
      if (!c.ch.trim()) { glyphs.push(null); continue; }
      ensureTraced(c.ch);
      const s = Z.hash(seed, c.i, rerolls[c.i] || 0, c.ch);
      const opt = { w: c.w, h: c.h, variant: variantPick[c.i] };
      if (P.layout === 'seal') { opt.marginX = Math.min(u.margin, c.w * 0.08) * 0.6; opt.marginY = Math.min(u.margin, c.h * 0.08) * 0.6; }
      const g = Z.makeGlyph(lib, c.ch, P, s, opt);
      g.x = c.x; g.y = c.y; g.i = c.i;
      glyphs.push(g);
    }
    return { u, P, L, glyphs };
  }

  function svgString(R, forExport) {
    const { u, P, L, glyphs } = R;
    const f = (v) => +v.toFixed(2);
    const W = f(L.W), H = f(L.H);
    let ink = u.ink, bg = forExport && u.transparent ? null : u.paper;
    const parts = [];
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">`);
    parts.push(`<title>${escapeXML(glyphs.filter(Boolean).map(g => g.ch).join(''))} · 篆書</title>`);
    if (bg && !(L.seal && forExport && u.transparent)) parts.push(`<rect width="100%" height="100%" fill="${bg}"/>`);
    if (L.seal) {
      const { S, bw } = L.seal;
      if (u.sealType === 'bai') {
        parts.push(`<rect x="0" y="0" width="${f(S)}" height="${f(S)}" rx="${f(u.weight * 0.8)}" fill="${u.sealColor}"/>`);
        ink = u.paper;
      } else {
        ink = u.sealColor;
        if (bw > 0) parts.push(`<rect x="${f(bw / 2)}" y="${f(bw / 2)}" width="${f(S - bw)}" height="${f(S - bw)}" rx="${f(bw * 0.8)}" fill="none" stroke="${u.sealColor}" stroke-width="${f(bw)}"/>`);
      }
    }
    parts.push(`<g fill="none" stroke="${ink}" stroke-width="${f(u.weight)}" stroke-linecap="round" stroke-linejoin="round">`);
    for (const g of glyphs) {
      if (!g) continue;
      parts.push(`<g class="glyph" data-i="${g.i}" data-char="${escapeXML(g.ch)}" transform="translate(${f(g.x)} ${f(g.y)})">`);
      if (!forExport) parts.push(`<rect class="hit" width="${f(g.w)}" height="${f(g.h)}" fill="transparent" stroke="none"/>`);
      if (g.missing) {
        if (!forExport) parts.push(`<rect x="10" y="10" width="${f(g.w - 20)}" height="${f(g.h - 20)}" stroke="#c9b89a" stroke-width="1" stroke-dasharray="4 4"/><text x="${f(g.w / 2)}" y="${f(g.h / 2)}" font-size="40" text-anchor="middle" dominant-baseline="middle" fill="#c9b89a" stroke="none">${escapeXML(g.ch)}</text>`);
      } else {
        // per-stroke width factor (learned thin strokes, crowded-glyph thinning) scales with the pen
        for (const s of g.strokes) parts.push(`<path d="${Z.cmdsToD(s.cmds)}"${s.wf && Math.abs(s.wf - 1) > 0.005 ? ` stroke-width="${f(u.weight * s.wf)}"` : ''}/>`);
      }
      parts.push('</g>');
    }
    parts.push('</g>');
    if (!forExport && u.skeleton) {
      parts.push('<g class="skel" pointer-events="none">');
      for (const g of glyphs) {
        if (!g || g.missing) continue;
        parts.push(`<g transform="translate(${f(g.x)} ${f(g.y)})">`);
        for (const s of g.strokes) {
          parts.push(`<path d="${Z.cmdsToD(s.cmds)}" fill="none" stroke="#1f6feb" stroke-width="0.7"/>`);
          parts.push(`<polyline points="${s.pts.map(p => f(p[0]) + ',' + f(p[1])).join(' ')}${s.closed ? ' ' + f(s.pts[0][0]) + ',' + f(s.pts[0][1]) : ''}" fill="none" stroke="#e5534b" stroke-width="0.4" stroke-dasharray="1.5 1.5"/>`);
          for (const p of s.pts) parts.push(`<circle cx="${f(p[0])}" cy="${f(p[1])}" r="1.3" fill="${s.smooth ? '#1f6feb' : '#e5534b'}"/>`);
        }
        parts.push('</g>');
      }
      parts.push('</g>');
    }
    parts.push('</svg>');
    return parts.join('\n');
  }
  function escapeXML(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  // a slider fires many input events while dragged: draw at most once per frame, with the latest values
  let renderQueued = false;
  function renderSoon() { if (renderQueued) return; renderQueued = true; requestAnimationFrame(() => { renderQueued = false; render(); }); }
  function render() {
    updateOutputs();
    const R = generate();
    lastRender = R;
    $('stage').innerHTML = svgString(R, false);
    const svg = $('stage').querySelector('svg');
    svg.removeAttribute('width'); svg.removeAttribute('height');
    svg.style.width = Math.min(R.L.W * 1.6, 2000) + 'px';
    // status
    const forms = [], miss = [];
    R.glyphs.forEach(g => {
      if (!g) return;
      if (g.missing) miss.push(g.ch);
      else {
        const tag = { learned: 'learned', composed: 'composed', hand: 'hand-built', font: 'traced font' }[g.kind] || '';
        const src = g.kind === 'learned' && g.sample ? ' · ' + (db.samples(g.form.split(' ')[0]).find(s => s.id === g.sample) || {}).src : '';
        const thin = g.widthScale < 0.97 ? ` · width×${g.widthScale}` : '';
        forms.push(`${g.ch}${g.form && g.form[0] !== g.ch ? '→' + g.form : (g.form && g.form.includes('=') ? ' ' + g.form.slice(1).trim() : '')} (${tag}${src}${thin})${g.nCand > 1 ? ` [${g.candIndex + 1}/${g.nCand}]` : ''}${g.missingParts ? ' ⚠ missing part ' + g.missingParts.join('') : ''}${g.lowConfidence ? ` ⚠ guess from ${g.fragments} fragments – no authentic sample of its parts` : ''}`);
      }
    });
    $('status').innerHTML = escapeXML(forms.join(' · ')) +
      (miss.length ? ` <span class="miss">Not in library: ${escapeXML([...new Set(miss)].join(' '))}. Add them in the Glyph editor or load a seal font under “Trace a font”.</span>` : '');
    persist();
  }

  /* ---------------- export ---------------- */
  function download(name, data, type) {
    const blob = data instanceof Blob ? data : new Blob([data], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function baseName() {
    const t = lastRender.glyphs.filter(Boolean).map(g => g.ch).join('').slice(0, 12) || 'zhuan';
    return 'zhuan-' + t;
  }
  function exportSVG() { download(baseName() + '.svg', '<?xml version="1.0" encoding="UTF-8"?>\n' + svgString(lastRender, true), 'image/svg+xml'); }
  function exportPNG() {
    const svg = svgString(lastRender, true);
    const scale = Math.max(1, Math.min(20, +$('pngScale').value || 4));
    const img = new Image();
    const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = Math.round(lastRender.L.W * scale); c.height = Math.round(lastRender.L.H * scale);
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      c.toBlob(b => download(baseName() + '.png', b), 'image/png');
    };
    img.src = url;
  }
  function exportJSON() {
    const R = lastRender, r2 = (v) => +v.toFixed(3);
    const data = {
      format: 'zhuan-centerlines/1',
      note: 'Coordinates in SVG user units (y down). Each stroke: control points + cubic Bézier path, drawn with a round pen of width penWidth.',
      seed, params: R.u, width: R.L.W, height: R.L.H, penWidth: R.u.weight,
      glyphs: R.glyphs.filter(g => g && !g.missing).map(g => ({
        char: g.ch, form: g.form, x: r2(g.x), y: r2(g.y), width: r2(g.w), height: r2(g.h),
        strokes: g.strokes.map(s => ({
          type: s.smooth ? 'catmull-rom' : 'filleted-polyline', closed: s.closed,
          width: r2(R.u.weight * (s.wf || 1)),
          points: s.pts.map(p => [r2(p[0]), r2(p[1])]),
          bezier: s.cmds.map(c => [c[0], ...c.slice(1).map(r2)]),
          svgPath: Z.cmdsToD(s.cmds)
        }))
      }))
    };
    download(baseName() + '.json', JSON.stringify(data, null, 1), 'application/json');
  }
  function exportDXF() {
    const R = lastRender, H = R.L.H, w = R.u.weight;
    const out = ['0', 'SECTION', '2', 'HEADER', '9', '$INSUNITS', '70', '4', '0', 'ENDSEC', '0', 'SECTION', '2', 'ENTITIES'];
    for (const g of R.glyphs) {
      if (!g || g.missing) continue;
      for (const s of g.strokes) {
        const sw = w * (s.wf || 1);
        for (const line of Z.flatten(s.cmds, 12)) {
          out.push('0', 'POLYLINE', '8', 'ZHUAN', '66', '1', '70', '0', '40', sw.toFixed(3), '41', sw.toFixed(3));
          for (const p of line) out.push('0', 'VERTEX', '8', 'ZHUAN', '10', (g.x + p[0]).toFixed(3), '20', (H - g.y - p[1]).toFixed(3), '30', '0');
          out.push('0', 'SEQEND', '8', 'ZHUAN');
        }
      }
    }
    out.push('0', 'ENDSEC', '0', 'EOF');
    download(baseName() + '.dxf', out.join('\r\n'), 'application/dxf');
  }

  /* ---------------- library tab ---------------- */
  /* Thousands of glyphs at several ms each would block the page for a minute, so the tab only lays out empty
   * chips; a glyph is drawn when its chip scrolls into view, a few ms of work per frame. Drawn glyphs are
   * cached for the same library and settings, so reopening the tab is instant. */
  const libView = { lib: null, key: '', cache: new Map(), queue: [], obs: null, busy: false, P: null, h: 0 };
  function libGlyph(ch) {
    let s = libView.cache.get(ch);
    if (s == null) {
      const P = libView.P, h = libView.h;
      let paths = '', form = ch;
      try {
        const g = Z.makeGlyph(lib, ch, P, 7, { w: 100, h });
        paths = g.strokes.map(s => `<path d="${Z.cmdsToD(s.cmds, 1)}"/>`).join(''); form = g.form || ch;
      } catch (e) { /* leave the chip empty */ }
      s = { paths, form };
      libView.cache.set(ch, s);
    }
    return s;
  }
  function libFill(chip) {
    if (chip.dataset.done) return;
    chip.dataset.done = '1';
    const g = libGlyph(chip.dataset.ch);
    chip.title = g.form;
    chip.querySelector('g').innerHTML = g.paths;
  }
  function libPump() {
    const t0 = performance.now();
    const vh = window.innerHeight;
    while (libView.queue.length && performance.now() - t0 < 12) {
      const c = libView.queue.shift(), r = c.getBoundingClientRect();
      // scrolled past before its turn (a fast scroll): wait until it is in view again
      if (r.bottom < -400 || r.top > vh + 400) { libView.obs.observe(c); continue; }
      libFill(c);
    }
    if (libView.queue.length) requestAnimationFrame(libPump); else libView.busy = false;
  }
  function renderLibrary() {
    const u = ui(), P = Object.assign(glyphParams(u), { randomness: 0, randomVariants: false });
    const key = JSON.stringify(P);
    if (libView.lib !== lib || libView.key !== key) { libView.lib = lib; libView.key = key; libView.cache.clear(); }
    libView.P = P; libView.h = 100 * P.aspect;
    const all = lib.allChars();
    const q = ($('libFilter') && $('libFilter').value.trim()) || '';
    const list = q ? all.filter(ch => q.includes(ch) || ch.includes(q)) : all;
    $('libCount').textContent = `${all.length} characters and components: ${db.chars().length} learned from authentic examples (${db.count()} samples), the rest hand-built. ` +
      `${window.ZHUAN_IDS ? Object.keys(window.ZHUAN_IDS).length + ' more can be composed from their parts (IDS) when the parts are known.' : ''}` +
      (q ? ` Showing ${list.length}.` : '');
    const h = libView.h;
    // the pen is centred on the glyph's outline: pad the box by a full stroke width so edge strokes aren't clipped
    const sw = Math.max(4, P.weight), pad = sw;
    const head = `<svg viewBox="${-pad} ${-pad} ${100 + 2 * pad} ${(h + 2 * pad).toFixed(1)}"><g fill="none" stroke="#1b1b1b" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">`;
    $('library').innerHTML = list.map(ch => {
      const c = libView.cache.get(ch);   // already drawn: put it in straight away
      return `<div class="chip" data-ch="${escapeXML(ch)}"${c ? ` data-done="1" title="${escapeXML(c.form)}"` : ''}>${head}${c ? c.paths : ''}</g></svg><span>${escapeXML(ch)}</span></div>`;
    }).join('');
    libView.queue = [];
    if (libView.obs) libView.obs.disconnect();
    libView.obs = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) { libView.obs.unobserve(en.target); if (!en.target.dataset.done) libView.queue.push(en.target); }
      if (libView.queue.length && !libView.busy) { libView.busy = true; requestAnimationFrame(libPump); }
    }, { rootMargin: '400px 0px' });
    $('library').querySelectorAll('.chip:not([data-done])').forEach(c => libView.obs.observe(c));
  }

  /* ---------------- editor ---------------- */
  const ed = { strokes: [], active: -1, drag: null };
  function edDraw() {
    const pad = $('pad');
    let s = '<g stroke="#eee6d6" stroke-width="0.3">';
    for (let i = 0; i <= 100; i += 10) s += `<line x1="${i}" y1="0" x2="${i}" y2="100" ${i === 50 ? 'stroke="#e2d2b0"' : ''}/><line x1="0" y1="${i}" x2="100" y2="${i}" ${i === 50 ? 'stroke="#e2d2b0"' : ''}/>`;
    s += '</g><rect x="0" y="0" width="100" height="100" fill="none" stroke="#d8ccb2" stroke-width="0.5"/>';
    const rnd = 0.85;
    ed.strokes.forEach((st, si) => {
      const cmds = st.smooth ? Z.splinePath(st.pts, st.closed) : Z.filletPath(st.pts, st.closed, rnd);
      s += `<path d="${Z.cmdsToD(cmds)}" fill="none" stroke="${si === ed.active ? '#8c2f22' : '#1b1b1b'}" stroke-opacity="${si === ed.active ? 0.85 : 0.6}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`;
    });
    ed.strokes.forEach((st, si) => st.pts.forEach((p, pi) => {
      s += `<circle data-s="${si}" data-p="${pi}" cx="${p[0]}" cy="${p[1]}" r="${si === ed.active ? 1.9 : 1.4}" fill="${si === ed.active ? '#1f6feb' : '#9aa7b8'}" stroke="#fff" stroke-width="0.4" style="cursor:move"/>`;
    }));
    pad.innerHTML = s;
  }
  function edSyncText() { $('edDSL').value = ed.strokes.map(s => Z.strokeToString(s, 1)).join('\n'); }
  function edFromText() {
    ed.strokes = $('edDSL').value.split('\n').map(l => l.trim()).filter(Boolean).map(Z.parseStroke).filter(s => s.pts.length);
    ed.active = Math.min(ed.active, ed.strokes.length - 1);
    edDraw();
  }
  function padPoint(e) {
    const pad = $('pad'), pt = pad.createSVGPoint();
    pt.x = e.clientX; pt.y = e.clientY;
    const p = pt.matrixTransform(pad.getScreenCTM().inverse());
    return [Math.round(Math.max(-5, Math.min(105, p.x))), Math.round(Math.max(-5, Math.min(105, p.y)))];
  }
  function edMsg(t) { $('edMsg').textContent = t; }
  function edLoad() {
    const name = $('edName').value.trim();
    if (!name) return;
    if (lib.components[name] && (!lib.chars[name] || lib.override.has(name))) {
      ed.strokes = lib.comp(name).variants[0].map(s => ({ pts: s.pts.map(p => p.slice()), smooth: s.smooth, closed: s.closed }));
      edMsg(`Loaded component “${name}”.`);
    } else if (lib.candidates(name).length) {
      const g = Z.makeGlyph(lib, name, { randomness: 0, randomVariants: false, evenness: 0, fullness: 0, topDensity: 0, margin: 0, gap: 0.04 }, 1, { w: 100, h: 100, variant: 0 });
      ed.strokes = g.strokes.map(s => ({ pts: s.pts.map(p => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]), smooth: s.smooth, closed: s.closed, wf: s.wf }));
      edMsg(`Flattened “${g.form}” into strokes. Saving stores these strokes as an override.`);
      $('edIDS').value = (lib.chars[name] || [])[0] || '';
    } else { ed.strokes = []; edMsg(`“${name}” is not in the library yet. Draw it, or compose it from existing parts.`); }
    ed.active = ed.strokes.length - 1;
    edSyncText(); edDraw();
  }
  function saveCustom() {
    saveJSON('zhuan.custom', custom);
    buildLibrary(); render();
    if ($('tab-library').classList.contains('active')) renderLibrary();
  }
  function wireEditor() {
    const pad = $('pad');
    pad.addEventListener('pointerdown', (e) => {
      const t = e.target;
      if (t.tagName === 'circle') {
        const si = +t.dataset.s, pi = +t.dataset.p;
        if (e.altKey) { ed.strokes[si].pts.splice(pi, 1); if (!ed.strokes[si].pts.length) ed.strokes.splice(si, 1); ed.active = Math.min(si, ed.strokes.length - 1); edSyncText(); edDraw(); return; }
        ed.active = si; ed.drag = { si, pi };
        pad.setPointerCapture(e.pointerId);
        edDraw(); return;
      }
      if (ed.active < 0) { ed.strokes.push({ pts: [], smooth: false, closed: false }); ed.active = ed.strokes.length - 1; }
      ed.strokes[ed.active].pts.push(padPoint(e));
      edSyncText(); edDraw();
    });
    pad.addEventListener('pointermove', (e) => {
      if (!ed.drag) return;
      ed.strokes[ed.drag.si].pts[ed.drag.pi] = padPoint(e);
      edDraw();
    });
    pad.addEventListener('pointerup', () => { if (ed.drag) { ed.drag = null; edSyncText(); } });
    $('edNew').onclick = () => { ed.strokes.push({ pts: [], smooth: false, closed: false }); ed.active = ed.strokes.length - 1; edDraw(); };
    $('edSmooth').onclick = () => { const s = ed.strokes[ed.active]; if (s) { s.smooth = !s.smooth; edSyncText(); edDraw(); } };
    $('edClose').onclick = () => { const s = ed.strokes[ed.active]; if (s) { s.closed = !s.closed; edSyncText(); edDraw(); } };
    $('edUndo').onclick = () => { const s = ed.strokes[ed.active]; if (s) { s.pts.pop(); if (!s.pts.length) { ed.strokes.splice(ed.active, 1); ed.active = ed.strokes.length - 1; } edSyncText(); edDraw(); } };
    $('edDel').onclick = () => { if (ed.active >= 0) { ed.strokes.splice(ed.active, 1); ed.active = ed.strokes.length - 1; edSyncText(); edDraw(); } };
    $('edClear').onclick = () => { ed.strokes = []; ed.active = -1; edSyncText(); edDraw(); };
    $('edDSL').addEventListener('input', edFromText);
    $('edLoad').onclick = edLoad;
    $('edSave').onclick = () => {
      const name = $('edName').value.trim();
      const strokes = ed.strokes.filter(s => s.pts.length).map(s => Z.strokeToString(s, 1));
      if (!name || !strokes.length) return edMsg('Give a name and at least one stroke.');
      custom.components[name] = strokes;
      if (!custom.override.includes(name)) custom.override.push(name);
      delete custom.chars[name];
      saveCustom(); edMsg(`Saved strokes for “${name}”. They now override the built-in form and every character that uses it as a part.`);
    };
    $('edSaveIDS').onclick = () => {
      const name = $('edName').value.trim(), ids = $('edIDS').value.trim();
      if (!name || !ids) return edMsg('Give a name and an IDS expression.');
      try { Z.parseExpr(ids); } catch (e) { return edMsg('Cannot parse: ' + e.message); }
      custom.chars[name] = [ids];
      custom.override = custom.override.filter(n => n !== name);
      delete custom.components[name];
      saveCustom();
      const g = Z.makeGlyph(lib, name, {}, 1);
      edMsg(g.missingParts ? `Saved, but these parts are unknown: ${g.missingParts.join(' ')}` : `Saved composition ${name} = ${ids}.`);
    };
    $('edRemove').onclick = () => {
      const name = $('edName').value.trim();
      delete custom.components[name]; delete custom.chars[name];
      custom.override = custom.override.filter(n => n !== name);
      saveCustom(); edMsg(`Removed custom entry for “${name}” (built-in form restored if any).`);
    };
    $('edExport').onclick = () => download('zhuan-custom-library.json', JSON.stringify(custom, null, 1), 'application/json');
    $('edImport').onchange = async (e) => {
      const f = e.target.files[0]; if (!f) return;
      try {
        const d = JSON.parse(await f.text());
        Object.assign(custom.components, d.components || {});
        Object.assign(custom.chars, d.chars || {});
        custom.override = [...new Set([...(custom.override || []), ...(d.override || [])])];
        saveCustom(); edMsg('Imported custom library.');
      } catch (err) { edMsg('Import failed: ' + err.message); }
      e.target.value = '';
    };
  }

  /* ---------------- strokes tab ---------------- */
  function renderStrokes() {
    const ZS = window.ZhuanStrokes, m = strokeModel;
    const T = 96;
    const toPath = (pts, sx, sy, ox, oy) => pts.map((p, i) => (i ? 'L' : 'M') + (ox + p[0] * sx).toFixed(1) + ' ' + (oy + p[1] * sy).toFixed(1)).join('');
    $('strokeTypes').innerHTML = Object.keys(ZS.TYPES).map(t => {
      const proto = m.proto[t];
      let protoSvg = '';
      // archetypes live in a chord frame (start→end left→right); show them in their usual writing direction
      const ang = { v: 90, dl: 120, dr: 60, bowL: 90, bowR: 90, turnHV: 45, turnVH: 45, leg: 90 }[t] || 0;
      if (proto) {
        const a = ang * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
        const rot = proto.map(([x, y]) => [x * c - y * s, x * s + y * c]);
        let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const [x, y] of rot) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
        const k = 70 / Math.max(x1 - x0, y1 - y0, 0.3);
        protoSvg = `<path d="${toPath(rot.map(([x, y]) => [x - (x0 + x1) / 2, y - (y0 + y1) / 2]), k, k, T / 2, T / 2)}" stroke="#c0392b" stroke-width="3" fill="none" stroke-linecap="round"/>`;
      }
      const ex = (m.examples[t] || []).slice(0, 6).map(e => {
        let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9; for (const [x, y] of e.pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
        const s = 34 / Math.max(x1 - x0, y1 - y0, 1);
        return `<svg viewBox="0 0 40 40" width="40" height="40" title="${escapeXML(e.ch)}"><path d="${toPath(e.pts.map(([x, y]) => [x - x0, y - y0]), s, s, 3, 3)}" stroke="#222" stroke-width="2.2" fill="none" stroke-linecap="round"/></svg>`;
      }).join('');
      return `<div class="stype"><svg viewBox="0 0 ${T} ${T}" width="${T}" height="${T}"><rect width="${T}" height="${T}" fill="#fbf7ee"/>${protoSvg}</svg>
        <div><b>${ZS.TYPES[t]}</b> <span class="hint">${t} · ${m.count[t] || 0} learned</span><div class="ex">${ex || '<span class="hint">no examples yet (default shape)</span>'}</div></div></div>`;
    }).join('');
  }

  /* ---------------- init ---------------- */
  function init() {
    loadDB();
    buildLibrary();
    window.ZhuanScanner.init({
      db: () => db,
      addSamples: async (samples) => {
        const part = learnedPart();
        for (const s of samples) { part.samples.push(s); localLearned.samples.push(stripSample(s)); }
        saveJSON('zhuan.learned', localLearned);
        dbChanged();
        if (await serverAvailable()) { try { await saveLearnedToDisk(); updateDBInfo(); } catch (e) { console.warn(e); } }
      }
    });
    updateDBInfo();
    $('dbExport').onclick = () => download('zhuan-learned-samples.json', JSON.stringify({ format: 'zhuan-db/1', samples: learnedPart().samples.map(stripSample) }, null, 0), 'application/json');
    $('dbImport').onchange = async (e) => {
      const f = e.target.files[0]; if (!f) return;
      try {
        const d = JSON.parse(await f.text());
        const part = learnedPart(), have = new Set(part.samples.map(s => s.ch + '|' + s.ref));
        let n = 0; for (const s of d.samples || []) if (s.ch && s.s && !have.has(s.ch + '|' + s.ref)) { part.samples.push(s); localLearned.samples.push(stripSample(s)); n++; }
        saveJSON('zhuan.learned', localLearned); dbChanged(); $('scMsg').textContent = `Imported ${n} samples.`;
      } catch (err) { $('scMsg').textContent = 'Import failed: ' + err.message; }
      e.target.value = '';
    };
    const renderReview = () => {
      const f = $('dbFilter').value.trim();
      const part = learnedPart();
      const list = part.samples.filter(s => !f || f.includes(s.ch) || (s.src || '').includes(f));
      $('dbReview').innerHTML = list.slice(0, 600).map((s, i) => {
        const strokes = db.parsed(s).map(st => `<path d="${Z.cmdsToD(st.smooth ? Z.splinePath(st.pts, st.closed) : Z.filletPath(st.pts, st.closed, 0.8), 1)}" stroke-width="${(s.w || 4) * (st.wf || 1)}"/>`).join('');
        return `<div class="rv" title="${escapeXML(s.ch + ' · ' + (s.src || '') + ' ' + (s.ref || ''))}"><svg viewBox="-5 -5 110 110"><g fill="none" stroke="#1b1b1b" stroke-linecap="round" stroke-linejoin="round">${strokes}</g></svg>` +
          `<span>${escapeXML(s.ch)} <small>${escapeXML((s.src || '').slice(0, 6))}</small></span><button data-del="${escapeXML(s.id || '')}" title="delete this sample">×</button></div>`;
      }).join('') + (list.length > 600 ? `<p class="hint">…${list.length - 600} more; filter to narrow down.</p>` : '');
    };
    $('dbReviewBtn').onclick = renderReview;
    $('dbFilter').addEventListener('input', renderReview);
    $('dbReview').addEventListener('click', async (e) => {
      const id = e.target.dataset && e.target.dataset.del; if (!id) return;
      const part = learnedPart(), s = part.samples.find(x => x.id === id); if (!s) return;
      part.samples = part.samples.filter(x => x !== s);
      localLearned.samples = localLearned.samples.filter(x => !(x.ch === s.ch && x.ref === s.ref));
      saveJSON('zhuan.learned', localLearned);
      dbChanged(); renderReview();
      if (await serverAvailable()) { try { await saveLearnedToDisk(); } catch (err) { /* ignore */ } }
    });
    $('dbRemoveSrc').onclick = async () => {
      const src = $('scSource').value.trim(); if (!src) { $('scMsg').textContent = 'Type the source name first.'; return; }
      const part = learnedPart(), before = part.samples.length;
      part.samples = part.samples.filter(s => s.src !== src);
      localLearned.samples = localLearned.samples.filter(s => s.src !== src);
      saveJSON('zhuan.learned', localLearned);
      dbChanged();
      if (await serverAvailable()) { try { await saveLearnedToDisk(); } catch (e) { /* ignore */ } }
      $('scMsg').textContent = `Removed ${before - part.samples.length} samples from “${src}”.`; updateDBInfo();
    };
    $('dbSave').onclick = async () => {
      try { const n = await saveLearnedToDisk(); $('scMsg').textContent = `Saved ${n} learned samples to data/db-learned.js.`; updateDBInfo(); }
      catch (e) { $('scMsg').textContent = 'Saving to disk needs the local server (python tools/serve.py). Use Export instead.'; }
    };
    const saved = loadJSON('zhuan.ui', {});
    setUI(Object.assign({}, DEFAULT_UI, saved));
    if (saved.text) $('text').value = saved.text;
    if (saved.seed) seed = saved.seed;
    $('seed').value = seed;

    SLIDERS.concat(CHECKS).forEach(k => $(k).addEventListener('input', () => {
      if (PRESETS.xiaozhuan[k] !== undefined) $('preset').value = 'custom';
      renderSoon();
    }));
    ['layout', 'sealType', 'ink', 'paper', 'sealColor'].forEach(k => $(k).addEventListener('input', renderSoon));
    $('preset').addEventListener('change', () => { const v = $('preset').value, p = PRESETS[v]; if (p) setUI(p); if (v !== 'custom') setCarving(v === 'miuzhuan'); render(); });
    let tt; $('text').addEventListener('input', () => { clearTimeout(tt); tt = setTimeout(() => { rerolls = {}; variantPick = {}; render(); }, 150); });
    $('gen').onclick = () => { seed = (Math.random() * 1e9) | 0; $('seed').value = seed; rerolls = {}; variantPick = {}; render(); };
    $('seed').addEventListener('change', () => { seed = parseInt($('seed').value, 10) || 0; rerolls = {}; variantPick = {}; render(); });
    $('stage').addEventListener('click', (e) => {
      const g = e.target.closest('g.glyph'); if (!g) return;
      const i = +g.dataset.i;
      const gl = lastRender.glyphs.find(x => x && x.i === i);
      if (e.shiftKey && gl && gl.nCand > 1) variantPick[i] = (gl.candIndex + 1) % gl.nCand;
      else rerolls[i] = (rerolls[i] || 0) + 1;
      render();
    });
    document.querySelectorAll('[data-export]').forEach(b => b.onclick = () => ({ svg: exportSVG, png: exportPNG, json: exportJSON, dxf: exportDXF })[b.dataset.export]());
    document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => {
      document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('active', x === b));
      document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
      if (b.dataset.tab === 'library') renderLibrary();
      if (b.dataset.tab === 'strokes') renderStrokes();
      if (b.dataset.tab === 'editor' && !ed.strokes.length) edLoad();
    });
    let libFilterT = 0;
    $('libFilter').addEventListener('input', () => { clearTimeout(libFilterT); libFilterT = setTimeout(renderLibrary, 200); });
    $('library').addEventListener('click', (e) => {
      const c = e.target.closest('.chip'); if (!c) return;
      $('text').value += c.dataset.ch; render();
    });
    // fonts
    $('fontFile').onchange = async (e) => {
      const f = e.target.files[0]; if (!f) return;
      try {
        const fam = 'ZhuanUserFont' + (++fontState.n);
        const face = new FontFace(fam, await f.arrayBuffer());
        await face.load(); document.fonts.add(face);
        fontState.cache = {};
        useFamily(fam, f.name);
      } catch (err) { $('fontMsg').textContent = 'Could not load font: ' + err.message; }
      e.target.value = '';
    };
    $('fontUse').onclick = () => { const n = $('fontFamily').value.trim(); if (n) { fontState.cache = {}; useFamily(n); } };
    ['fontFill', 'fontPrefer'].forEach(k => $(k).addEventListener('change', () => { lib.traced = {}; render(); }));

    wireEditor();
    $('stage').innerHTML = '<p class="hint" style="padding:2em">Preparing the glyph database… (the first load after a data change takes about 15 s; later loads reuse it)</p>';
    prepareDerived().then(() => { lib.invalidate(); render(); });
  }
  init();
})();
