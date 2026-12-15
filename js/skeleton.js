/* Bitmap → centerline strokes.
 *
 * Seal strokes have (nearly) uniform width, so the medial axis of the ink IS the
 * brush path. This module turns a binary bitmap of one glyph (from an outline
 * font, a vector tracing of 說文 seal forms, or a photo of a rubbing) into a set of
 * smooth, densely sampled centerline strokes:
 *
 *   1. clean   – blur+threshold to remove jaggies, drop specks, fill pin-holes
 *   2. thin    – Zhang–Suen to a 1-px skeleton; stroke width ≈ ink / skeleton length
 *   3. graph   – junction pixels are clustered into nodes, runs between them become edges
 *   4. prune   – remove spurs, tiny loops, contract junction "bubbles", merge degree-2 nodes
 *   5. joints  – trim the wobbly skeleton near junctions and re-attach at the node centre
 *   6. strokes – at every junction pair edges that continue smoothly (a stroke passes
 *                through a crossing or T); chain them into long strokes, cycles → closed
 *   7. fit     – resample, Gaussian-smooth, then keep points adaptively (curvature driven)
 *
 * Output coordinates are in bitmap pixels; callers normalise.
 */
(function (global) {
  'use strict';

  const N8 = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];

  /* ---------- bitmap utilities ---------- */
  function blurThreshold(img, W, H, r) {
    if (r < 1) return img;
    // separable box blur, twice
    let a = new Float32Array(W * H); for (let i = 0; i < W * H; i++) a[i] = img[i];
    const tmp = new Float32Array(W * H);
    for (let pass = 0; pass < 2; pass++) {
      for (let y = 0; y < H; y++) {
        let s = 0; const row = y * W;
        for (let x = -r; x <= r; x++) s += a[row + Math.min(W - 1, Math.max(0, x))];
        for (let x = 0; x < W; x++) {
          tmp[row + x] = s / (2 * r + 1);
          s += a[row + Math.min(W - 1, x + r + 1)] - a[row + Math.max(0, x - r)];
        }
      }
      for (let x = 0; x < W; x++) {
        let s = 0;
        for (let y = -r; y <= r; y++) s += tmp[Math.min(H - 1, Math.max(0, y)) * W + x];
        for (let y = 0; y < H; y++) {
          a[y * W + x] = s / (2 * r + 1);
          s += tmp[Math.min(H - 1, y + r + 1) * W + x] - tmp[Math.max(0, y - r) * W + x];
        }
      }
    }
    const out = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) out[i] = a[i] >= 0.5 ? 1 : 0;
    return out;
  }

  // label connected components of pixels with value v; conn 4 or 8
  function components(img, W, H, v, conn) {
    const lab = new Int32Array(W * H).fill(-1);
    const comps = [];
    const nb = conn === 4 ? [[1, 0], [-1, 0], [0, 1], [0, -1]] : N8;
    const stack = [];
    for (let i = 0; i < W * H; i++) {
      if (img[i] !== v || lab[i] >= 0) continue;
      const id = comps.length, px = [];
      let border = false;
      lab[i] = id; stack.push(i);
      while (stack.length) {
        const j = stack.pop(); px.push(j);
        const x = j % W, y = (j / W) | 0;
        if (x === 0 || y === 0 || x === W - 1 || y === H - 1) border = true;
        for (const [dx, dy] of nb) {
          const X = x + dx, Y = y + dy;
          if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
          const k = Y * W + X;
          if (img[k] === v && lab[k] < 0) { lab[k] = id; stack.push(k); }
        }
      }
      comps.push({ px, border });
    }
    return comps;
  }

  function zhangSuen(src, W, H) {
    const img = src.slice();
    const at = (x, y) => (x < 0 || y < 0 || x >= W || y >= H) ? 0 : img[y * W + x];
    let changed = true;
    const del = [];
    while (changed) {
      changed = false;
      for (let pass = 0; pass < 2; pass++) {
        del.length = 0;
        for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
          if (!img[y * W + x]) continue;
          const p2 = at(x, y - 1), p3 = at(x + 1, y - 1), p4 = at(x + 1, y), p5 = at(x + 1, y + 1),
            p6 = at(x, y + 1), p7 = at(x - 1, y + 1), p8 = at(x - 1, y), p9 = at(x - 1, y - 1);
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (B < 2 || B > 6) continue;
          let A = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6) + (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2);
          if (A !== 1) continue;
          if (pass === 0) { if (p2 * p4 * p6 || p4 * p6 * p8) continue; }
          else { if (p2 * p4 * p8 || p2 * p6 * p8) continue; }
          del.push(y * W + x);
        }
        if (del.length) { changed = true; for (const i of del) img[i] = 0; }
      }
    }
    // remove redundant corner pixels (staircase) so most pixels have exactly 2 neighbours
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      if (!img[y * W + x]) continue;
      const n = at(x, y - 1), e = at(x + 1, y), s = at(x, y + 1), w = at(x - 1, y);
      if ((n && e && !at(x - 1, y + 1) && !s && !w) || (e && s && !at(x - 1, y - 1) && !n && !w) ||
        (s && w && !at(x + 1, y - 1) && !n && !e) || (w && n && !at(x + 1, y + 1) && !s && !e)) {
        // pixel is the elbow of an L of 4-neighbours: removable if it doesn't disconnect
        const cnt = n + e + s + w + at(x + 1, y + 1) + at(x - 1, y + 1) + at(x - 1, y - 1) + at(x + 1, y - 1);
        if (cnt === 2) img[y * W + x] = 0;
      }
    }
    return img;
  }

  /* ---------- skeleton graph ---------- */
  function buildGraph(sk, W, H) {
    const on = (x, y) => x >= 0 && y >= 0 && x < W && y < H && sk[y * W + x] === 1;
    const deg = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (sk[y * W + x]) {
      let d = 0; for (const [dx, dy] of N8) if (on(x + dx, y + dy)) d++;
      deg[y * W + x] = d;
    }
    const nodeOf = new Int32Array(W * H).fill(-1);
    const nodes = [];
    // cluster node pixels (deg != 2)
    for (let i = 0; i < W * H; i++) {
      if (!sk[i] || deg[i] === 2 || nodeOf[i] >= 0) continue;
      const id = nodes.length, st = [i], px = [];
      nodeOf[i] = id;
      while (st.length) {
        const j = st.pop(); px.push(j);
        const x = j % W, y = (j / W) | 0;
        for (const [dx, dy] of N8) {
          if (!on(x + dx, y + dy)) continue;
          const k = (y + dy) * W + x + dx;
          if (deg[k] !== 2 && nodeOf[k] < 0) { nodeOf[k] = id; st.push(k); }
        }
      }
      let sx = 0, sy = 0; for (const j of px) { sx += j % W; sy += (j / W) | 0; }
      nodes.push({ x: sx / px.length, y: sy / px.length, px, edges: [] });
    }
    const edges = [];
    const used = new Uint8Array(W * H);
    const walk = (startNode, from, first) => {
      const pts = [[nodes[startNode].x, nodes[startNode].y], [from % W, (from / W) | 0]];
      let prev = from, cur = first;
      while (true) {
        if (nodeOf[cur] >= 0) { pts.push([nodes[nodeOf[cur]].x, nodes[nodeOf[cur]].y]); return { a: startNode, b: nodeOf[cur], pts }; }
        used[cur] = 1;
        const cx = cur % W, cy = (cur / W) | 0;
        pts.push([cx, cy]);
        let nx = -1;
        for (const [dx, dy] of N8) {
          if (!on(cx + dx, cy + dy)) continue;
          const j = (cy + dy) * W + cx + dx;
          if (j === prev || (nodeOf[j] < 0 && used[j])) continue;
          if (nodeOf[j] >= 0 && nodeOf[j] === nodeOf[prev] && pts.length < 4) continue;
          nx = j; if (nodeOf[j] < 0) break;
        }
        if (nx < 0) return { a: startNode, b: -1, pts };
        prev = cur; cur = nx;
      }
    };
    nodes.forEach((nd, id) => {
      for (const p of nd.px) {
        const x = p % W, y = (p / W) | 0;
        for (const [dx, dy] of N8) {
          if (!on(x + dx, y + dy)) continue;
          const j = (y + dy) * W + x + dx;
          if (nodeOf[j] >= 0 || used[j]) continue;
          const e = walk(id, p, j);
          if (e.b < 0) continue;
          e.pts.splice(1, 1); // drop the raw node pixel, keep centroid
          edges.push(e);
        }
      }
    });
    // pure loops without any node pixel
    for (let i = 0; i < W * H; i++) {
      if (!sk[i] || deg[i] !== 2 || used[i] || nodeOf[i] >= 0) continue;
      const id = nodes.length;
      nodes.push({ x: i % W, y: (i / W) | 0, px: [i], edges: [] });
      nodeOf[i] = id;
      const x = i % W, y = (i / W) | 0;
      for (const [dx, dy] of N8) {
        if (!on(x + dx, y + dy)) continue;
        const j = (y + dy) * W + x + dx;
        const e = walk(id, i, j);
        if (e.b >= 0) { e.pts.splice(1, 1); edges.push(e); }
        break;
      }
    }
    edges.forEach((e, k) => { e.id = k; e.alive = true; nodes[e.a].edges.push(k); nodes[e.b].edges.push(k); });
    nodes.forEach(n => { n.alive = true; });
    return { nodes, edges };
  }

  const plen = (p) => { let L = 0; for (let i = 1; i < p.length; i++) L += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]); return L; };

  function prune(G, w) {
    const { nodes, edges } = G;
    const deg = (n) => nodes[n].edges.length;
    const kill = (e) => {
      e.alive = false;
      for (const n of [e.a, e.b]) { const L = nodes[n].edges; const i = L.indexOf(e.id); if (i >= 0) L.splice(i, 1); if (e.a === e.b) { const j = L.indexOf(e.id); if (j >= 0) L.splice(j, 1); } }
    };
    let changed = true, guard = 0;
    while (changed && guard++ < 200) {
      changed = false;
      for (const e of edges) {
        if (!e.alive) continue;
        const L = plen(e.pts);
        const da = deg(e.a), db = deg(e.b);
        if (e.a === e.b) {
          if (L < 2.6 * w) { kill(e); changed = true; }
          continue;
        }
        // spur: free end hanging off a junction
        if ((da === 1 && db >= 3) || (db === 1 && da >= 3)) {
          if (L < 1.25 * w) { kill(e); changed = true; continue; }
        }
        // isolated speck
        if (da === 1 && db === 1 && L < 0.9 * w) { kill(e); changed = true; continue; }
        // junction bubble: two junctions very close → contract
        if (da >= 3 && db >= 3 && L < 0.85 * w) {
          const A = nodes[e.a], B = nodes[e.b];
          kill(e);
          A.x = (A.x + B.x) / 2; A.y = (A.y + B.y) / 2;
          for (const k of B.edges.slice()) {
            const f = edges[k];
            if (f.a === e.b) { f.a = e.a; f.pts[0] = [A.x, A.y]; }
            if (f.b === e.b) { f.b = e.a; f.pts[f.pts.length - 1] = [A.x, A.y]; }
            A.edges.push(k);
          }
          for (const k of A.edges) { const f = edges[k]; if (f.a === e.a) f.pts[0] = [A.x, A.y]; if (f.b === e.a) f.pts[f.pts.length - 1] = [A.x, A.y]; }
          B.edges = []; B.alive = false;
          changed = true;
        }
      }
      // merge degree-2 nodes
      nodes.forEach((n, id) => {
        if (!n.alive || n.edges.length !== 2) return;
        const [k1, k2] = n.edges;
        if (k1 === k2) return;
        const e1 = edges[k1], e2 = edges[k2];
        if (!e1.alive || !e2.alive) return;
        const p1 = e1.b === id ? e1.pts : e1.pts.slice().reverse();
        const o1 = e1.b === id ? e1.a : e1.b;
        const p2 = e2.a === id ? e2.pts : e2.pts.slice().reverse();
        const o2 = e2.a === id ? e2.b : e2.a;
        e1.pts = p1.concat(p2.slice(1)); e1.a = o1; e1.b = o2;
        e2.alive = false;
        const L2 = nodes[o2].edges; const ix = L2.indexOf(k2); if (ix >= 0) L2[ix] = k1;
        if (o1 === o2 && o1 === id) { /* became a pure loop */ }
        n.edges = []; n.alive = false;
        if (o1 === id || o2 === id) { n.alive = true; n.edges = [k1, k1]; }
        changed = true;
      });
    }
  }

  // arc-length point along polyline from its start
  function pointAt(p, d) {
    let acc = 0;
    for (let i = 1; i < p.length; i++) {
      const s = Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1]);
      if (acc + s >= d) { const t = (d - acc) / (s || 1); return [p[i - 1][0] + (p[i][0] - p[i - 1][0]) * t, p[i - 1][1] + (p[i][1] - p[i - 1][1]) * t]; }
      acc += s;
    }
    return p[p.length - 1];
  }

  function trimJoints(G, w) {
    const { nodes, edges } = G;
    const r = 0.8 * w;
    for (const e of edges) {
      if (!e.alive) continue;
      const L = plen(e.pts);
      for (const end of [0, 1]) {
        const n = nodes[end ? e.b : e.a];
        if (n.edges.length < 3) continue;
        if (L < 2.4 * r) continue;
        let p = end ? e.pts.slice().reverse() : e.pts;
        let k = 1;
        while (k < p.length - 2 && Math.hypot(p[k][0] - n.x, p[k][1] - n.y) < r) k++;
        p = [[n.x, n.y]].concat(p.slice(k));
        e.pts = end ? p.reverse() : p;
      }
    }
  }

  function chainStrokes(G, w) {
    const { nodes, edges } = G;
    const live = edges.filter(e => e.alive);
    // direction of an edge leaving node n
    const dirAt = (e, atStart) => {
      const p = atStart ? e.pts : e.pts.slice().reverse();
      const L = plen(p);
      const q = pointAt(p, Math.min(L * 0.5, 2.2 * w));
      const dx = q[0] - p[0][0], dy = q[1] - p[0][1], m = Math.hypot(dx, dy) || 1;
      return [dx / m, dy / m];
    };
    const partner = new Map(); // key "edgeId:end" -> "edgeId:end"
    nodes.forEach((n, id) => {
      if (!n.alive || n.edges.length < 3) return;
      const ends = [];
      const seen = new Map();
      for (const k of n.edges) {
        const e = edges[k];
        if (!e.alive) continue;
        const c = (seen.get(k) || 0);
        seen.set(k, c + 1);
        const atStart = e.a === id && (e.b !== id || c === 0);
        ends.push({ key: k + ':' + (atStart ? 0 : 1), d: dirAt(e, atStart) });
      }
      const pairs = [];
      for (let i = 0; i < ends.length; i++) for (let j = i + 1; j < ends.length; j++) {
        const c = -(ends[i].d[0] * ends[j].d[0] + ends[i].d[1] * ends[j].d[1]); // 1 = straight through
        pairs.push({ i, j, c });
      }
      pairs.sort((p, q) => q.c - p.c);
      const taken = new Set();
      for (const pr of pairs) {
        if (pr.c < 0.72) break; // ≤ ~44° bend
        if (taken.has(pr.i) || taken.has(pr.j)) continue;
        taken.add(pr.i); taken.add(pr.j);
        partner.set(ends[pr.i].key, ends[pr.j].key);
        partner.set(ends[pr.j].key, ends[pr.i].key);
      }
    });
    const done = new Set();
    const strokes = [];
    const follow = (k, fromEnd) => {
      // traverse edge k starting at end `fromEnd` and keep following partners
      const out = [];
      let cur = k, start = fromEnd, closed = false;
      while (true) {
        done.add(cur);
        const e = edges[cur];
        const p = start === 0 ? e.pts : e.pts.slice().reverse();
        if (out.length) out.push(...p.slice(1)); else out.push(...p);
        const exitKey = cur + ':' + (1 - start);
        const nx = partner.get(exitKey);
        if (!nx) break;
        const [ek, eend] = nx.split(':').map(Number);
        if (done.has(ek)) { closed = ek === k; break; }
        cur = ek; start = eend;
      }
      return { pts: out, closed };
    };
    // start from ends that have no partner
    for (const e of live) {
      if (done.has(e.id)) continue;
      if (!partner.has(e.id + ':0')) strokes.push(follow(e.id, 0));
      else if (!partner.has(e.id + ':1')) strokes.push(follow(e.id, 1));
    }
    for (const e of live) if (!done.has(e.id)) {
      const s = follow(e.id, 0);
      const f = s.pts[0], l = s.pts[s.pts.length - 1];
      if (Math.hypot(f[0] - l[0], f[1] - l[1]) < 1.5) s.closed = true;
      strokes.push(s);
    }
    // a single self-loop edge with no partners is also closed
    for (const s of strokes) {
      const f = s.pts[0], l = s.pts[s.pts.length - 1];
      if (!s.closed && s.pts.length > 8 && Math.hypot(f[0] - l[0], f[1] - l[1]) < 0.5 && plen(s.pts) > 3 * w) s.closed = true;
    }
    return strokes;
  }

  // join open strokes whose ends face each other across a small break (broken by damage, not by design)
  function bridgeGaps(strokes, maxGap) {
    const dirEnd = (p, atEnd) => {
      const L = plen(p), d = Math.min(L * 0.4, maxGap * 1.2);
      const q = atEnd ? p.slice().reverse() : p;
      const a = q[0], b = pointAt(q, d);
      const dx = a[0] - b[0], dy = a[1] - b[1], m = Math.hypot(dx, dy) || 1;
      return [dx / m, dy / m]; // pointing outward from the stroke
    };
    let changed = true;
    while (changed) {
      changed = false;
      let best = null;
      for (let i = 0; i < strokes.length; i++) for (let j = i; j < strokes.length; j++) {
        const A = strokes[i], B = strokes[j];
        if (A.closed || B.closed) continue;
        for (const ea of [0, 1]) for (const eb of [0, 1]) {
          if (i === j && ea === eb) continue;
          const pa = ea ? A.pts[A.pts.length - 1] : A.pts[0], pb = eb ? B.pts[B.pts.length - 1] : B.pts[0];
          const g = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]);
          if (g > maxGap || g < 0.5) continue;
          const da = dirEnd(A.pts, ea), db = dirEnd(B.pts, eb);
          const gx = (pb[0] - pa[0]) / g, gy = (pb[1] - pa[1]) / g;
          // both ends must point at each other, and the strokes must continue each other
          const c1 = da[0] * gx + da[1] * gy, c2 = -(db[0] * gx + db[1] * gy), c3 = -(da[0] * db[0] + da[1] * db[1]);
          if (c1 < 0.75 || c2 < 0.75 || c3 < 0.6) continue;
          const score = g / maxGap - (c1 + c2 + c3) / 3;
          if (!best || score < best.score) best = { i, j, ea, eb, score };
        }
      }
      if (best) {
        const A = strokes[best.i], B = strokes[best.j];
        if (best.i === best.j) { A.closed = true; }
        else {
          const pa = best.ea ? A.pts : A.pts.slice().reverse();
          const pb = best.eb ? B.pts.slice().reverse() : B.pts;
          A.pts = pa.concat(pb);
          strokes.splice(best.j, 1);
        }
        changed = true;
      }
    }
    return strokes;
  }

  /* ---------- curve fitting ---------- */
  function resample(p, step, closed) {
    const q = closed ? p.concat([p[0]]) : p;
    const L = plen(q);
    const n = Math.max(2, Math.round(L / step));
    const out = [];
    for (let i = 0; i <= n; i++) out.push(pointAt(q, L * i / n));
    if (closed) out.pop();
    return out;
  }

  function gaussSmooth(p, sigma, closed) {
    const n = p.length;
    if (n < 4 || sigma < 0.3) return p;
    const r = Math.ceil(sigma * 2.5);
    const k = []; let ks = 0;
    for (let i = -r; i <= r; i++) { const v = Math.exp(-i * i / (2 * sigma * sigma)); k.push(v); ks += v; }
    const get = (i) => {
      if (closed) return p[((i % n) + n) % n];
      if (i < 0) return [2 * p[0][0] - p[-i][0], 2 * p[0][1] - p[-i][1]];          // odd reflection keeps the end fixed
      if (i >= n) { const j = 2 * (n - 1) - i; return [2 * p[n - 1][0] - p[j][0], 2 * p[n - 1][1] - p[j][1]]; }
      return p[i];
    };
    const out = [];
    for (let i = 0; i < n; i++) {
      let x = 0, y = 0;
      for (let j = -r; j <= r; j++) { const q = get(Math.max(-(n - 1), Math.min(2 * (n - 1), i + j))); x += q[0] * k[j + r]; y += q[1] * k[j + r]; }
      out.push([x / ks, y / ks]);
    }
    return out;
  }

  function rdp(pts, eps) {
    if (pts.length < 3) return pts.slice();
    const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
    const st = [[0, pts.length - 1]];
    while (st.length) {
      const [a, b] = st.pop();
      const A = pts[a], B = pts[b];
      const dx = B[0] - A[0], dy = B[1] - A[1], L = Math.hypot(dx, dy);
      let mi = -1, md = 0;
      for (let i = a + 1; i < b; i++) {
        const d = L > 1e-9 ? Math.abs(dy * (pts[i][0] - A[0]) - dx * (pts[i][1] - A[1])) / L : Math.hypot(pts[i][0] - A[0], pts[i][1] - A[1]);
        if (d > md) { md = d; mi = i; }
      }
      if (md > eps && mi > 0) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
    }
    return pts.filter((_, i) => keep[i]);
  }

  // keep points adaptively: RDP for shape, plus a maximum spacing so the spline stays well-behaved
  function adaptivePoints(p, eps, maxSeg, closed) {
    let q = closed ? p.concat([p[0]]) : p;
    q = rdp(q, eps);
    const out = [q[0]];
    for (let i = 1; i < q.length; i++) {
      const a = out[out.length - 1], b = q[i];
      const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const k = Math.ceil(d / maxSeg);
      for (let j = 1; j < k; j++) out.push([a[0] + (b[0] - a[0]) * j / k, a[1] + (b[1] - a[1]) * j / k]);
      out.push(b);
    }
    if (closed) out.pop();
    return out;
  }

  /**
   * traceBitmap(img, W, H, opt) → { strokes:[{pts:[[x,y]..], closed}], width, box:[x0,y0,x1,y1] } | null
   * img: Uint8Array, 1 = ink.  opt: { eps (px), maxSeg (px), blur (px) }
   */
  // A dot blob → a short centre-line along its principal axis, or null when the blob is not dot-like
  // (ragged or hollow: fill ratio of its oriented box below 0.5, or too elongated to be a dot).
  function dotStroke(px, W, w) {
    let mx = 0, my = 0; const n = px.length;
    for (const j of px) { mx += j % W; my += (j / W) | 0; } mx /= n; my /= n;
    let a = 0, b = 0, c = 0;
    for (const j of px) { const x = j % W - mx, y = ((j / W) | 0) - my; a += x * x; b += x * y; c += y * y; }
    a /= n; b /= n; c /= n;
    const th = 0.5 * Math.atan2(2 * b, a - c), ux = Math.cos(th), uy = Math.sin(th);
    let lo = 1e9, hi = -1e9, lo2 = 1e9, hi2 = -1e9;
    for (const j of px) { const x = j % W - mx, y = ((j / W) | 0) - my; const t = x * ux + y * uy, s = -x * uy + y * ux; lo = Math.min(lo, t); hi = Math.max(hi, t); lo2 = Math.min(lo2, s); hi2 = Math.max(hi2, s); }
    const L = hi - lo + 1, T = hi2 - lo2 + 1;
    if (n / (L * T) < 0.5 || L > 3.2 * T) return null;
    const half = Math.max(0.2 * w, (L - T) / 2 + 0.15 * T);
    return { pts: [[mx - ux * half, my - uy * half], [mx, my], [mx + ux * half, my + uy * half]], closed: false, sw: Math.min(T, 1.6 * w), dot: true };
  }

  function traceBitmap(img0, W, H, opt) {
    opt = opt || {};
    let img = blurThreshold(img0, W, H, opt.blur != null ? opt.blur : Math.max(1, Math.round(W / 220)));
    let ink = 0; for (let i = 0; i < W * H; i++) ink += img[i];
    if (ink < 30) return null;
    let sk = zhangSuen(img, W, H);
    let sl = 0; for (let i = 0; i < W * H; i++) sl += sk[i];
    let w = ink / Math.max(1, sl);
    // drop specks, fill pin-holes (both are scan/tracing noise), then re-thin. A small blob that is solid and
    // compact (a dot, 丶, the four dots in 𡇒) is kept aside and returned as a short stroke along its main axis.
    let touched = false;
    const dotMin = (opt.dotMin != null ? opt.dotMin : 0.8) * w * w;
    const dots = [];
    for (const c of components(img, W, H, 1, 8)) {
      if (opt.dots !== false && c.px.length >= dotMin && c.px.length < 7 * w * w) { const d = dotStroke(c.px, W, w); if (d) { d.px = c.px; dots.push(d); } }
      if (c.px.length < 1.6 * w * w) { for (const j of c.px) img[j] = 0; touched = true; }
    }
    for (const c of components(img, W, H, 0, 4)) if (!c.border && c.px.length < 0.9 * w * w) { for (const j of c.px) img[j] = 1; touched = true; }
    if (touched) {
      ink = 0; for (let i = 0; i < W * H; i++) ink += img[i];
      sk = zhangSuen(img, W, H);
      sl = 0; for (let i = 0; i < W * H; i++) sl += sk[i];
      w = ink / Math.max(1, sl);
    }
    // damaged sources (rubbings, worn stone): heal hairline cracks with a morphological closing
    if (opt.close) {
      const r = opt.close * w;
      const inv = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) inv[i] = img[i] ? 0 : 1;
      const dOut = distanceTransform(inv, W, H);          // distance of background pixels to ink
      const dil = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) dil[i] = img[i] || dOut[i] <= r ? 1 : 0;
      const dIn = distanceTransform(dil, W, H);           // erode back
      for (let i = 0; i < W * H; i++) img[i] = dil[i] && dIn[i] > r ? 1 : img[i];
      ink = 0; for (let i = 0; i < W * H; i++) ink += img[i];
      sk = zhangSuen(img, W, H);
      sl = 0; for (let i = 0; i < W * H; i++) sl += sk[i];
      w = ink / Math.max(1, sl);
    }
    let x0 = W, y0 = H, x1 = 0, y1 = 0;
    for (let i = 0; i < W * H; i++) if (img[i]) { const x = i % W, y = (i / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }

    const G = buildGraph(sk, W, H);
    prune(G, w);
    trimJoints(G, w);
    let strokes = chainStrokes(G, w);
    if (opt.bridge !== false) strokes = bridgeGaps(strokes, w * (opt.bridge || 2.2));
    const eps = opt.eps != null ? opt.eps : Math.max(0.35, w * 0.05);
    const maxSeg = opt.maxSeg != null ? opt.maxSeg : Math.max(4, w * 0.9);
    const dt = distanceTransform(img, W, H);
    const minLen = (opt.minLen != null ? opt.minLen : 0.6) * w;
    const smoothK = opt.smooth != null ? opt.smooth : 0.32;
    strokes = strokes.filter(s => plen(s.pts) > minLen)
      .map(s => {
        let p = resample(s.pts, 1, s.closed);
        // local stroke width: 2 × distance-to-edge along the centreline (ends and joints excluded)
        const ws = [];
        const skip = Math.ceil(w);
        for (let i = s.closed ? 0 : skip; i < p.length - (s.closed ? 0 : skip); i++) {
          const x = Math.round(p[i][0]), y = Math.round(p[i][1]);
          if (x >= 0 && y >= 0 && x < W && y < H && img[y * W + x]) ws.push(dt[y * W + x]);
        }
        ws.sort((a, b) => a - b);
        const sw = ws.length >= 3 ? 2 * ws[ws.length >> 1] : null;
        p = gaussSmooth(p, Math.max(1.2, smoothK * w), s.closed);
        p = adaptivePoints(p, eps, maxSeg, s.closed);
        return { pts: p, closed: s.closed && p.length > 3, sw };
      });
    // dot blobs that no traced stroke passes through (pruned as specks or isolated short edges)
    for (const d of dots) {
      const own = new Set(d.px); delete d.px;
      const hit = strokes.some(s => s.pts.some(p => own.has(Math.round(p[1]) * W + Math.round(p[0]))));
      if (!hit) strokes.push(d);
    }
    // glyph width = length-weighted median of per-stroke widths (more robust than ink/skeleton)
    const sws = strokes.filter(s => s.sw).map(s => ({ v: s.sw, L: plen(s.pts) })).sort((a, b) => a.v - b.v);
    let gw = w;
    if (sws.length) { const tot = sws.reduce((a, b) => a + b.L, 0); let acc = 0; for (const o of sws) { acc += o.L; if (acc >= tot / 2) { gw = o.v; break; } } }
    return { strokes, width: gw, box: [x0, y0, x1, y1] };
  }

  // Euclidean-ish distance transform (two-pass chamfer 5-7-11, /5): distance from ink pixel to nearest background
  function distanceTransform(img, W, H) {
    const INF = 1e9, d = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) d[i] = img[i] ? INF : 0;
    const fw = [[-1, 0, 5], [0, -1, 5], [-1, -1, 7], [1, -1, 7], [-2, -1, 11], [-1, -2, 11], [1, -2, 11], [2, -1, 11]];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x; if (!d[i]) continue;
      let m = d[i];
      for (const [dx, dy, c] of fw) { const X = x + dx, Y = y + dy; const v = (X < 0 || Y < 0 || X >= W) ? 0 : d[Y * W + X]; if (v + c < m) m = v + c; }
      d[i] = m;
    }
    for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x; if (!d[i]) continue;
      let m = d[i];
      for (const [dx, dy, c] of fw) { const X = x - dx, Y = y - dy; const v = (X < 0 || Y >= H || X >= W) ? 0 : d[Y * W + X]; if (v + c < m) m = v + c; }
      d[i] = m;
    }
    for (let i = 0; i < W * H; i++) d[i] = d[i] / 5 - 0.5;
    return d;
  }

  /* ---------- raster helpers for browsers ---------- */
  function bitmapFromCanvas(g, W, H, opt) {
    opt = opt || {};
    const d = g.getImageData(0, 0, W, H).data;
    const img = new Uint8Array(W * H);
    const lum = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) {
      const a = d[i * 4 + 3] / 255;
      lum[i] = (0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]) * a + 255 * (1 - a);
    }
    let thr = opt.threshold;
    if (thr == null) thr = otsu(lum);
    for (let i = 0; i < W * H; i++) img[i] = opt.invert ? (lum[i] > thr ? 1 : 0) : (lum[i] < thr ? 1 : 0);
    return img;
  }

  function otsu(lum) {
    const hist = new Float64Array(256);
    for (const v of lum) hist[Math.max(0, Math.min(255, v | 0))]++;
    const total = lum.length;
    let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sB = 0, wB = 0, best = 0, thr = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = total - wB; if (!wF) break;
      sB += t * hist[t];
      const mB = sB / wB, mF = (sum - sB) / wF;
      const v = wB * wF * (mB - mF) * (mB - mF);
      if (v > best) { best = v; thr = t; }
    }
    return thr + 0.5;
  }

  global.ZhuanSkeleton = { traceBitmap, bitmapFromCanvas, otsu, zhangSuen, components, distanceTransform };
})(typeof window !== 'undefined' ? window : globalThis);
