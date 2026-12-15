"""Stroke-level VAE: learns how a single seal-script stroke is written.

Every centre-line stroke of the clean samples (說文, pictures learned in the app, 李陽冰) is resampled to
N points along its length and put in its own frame: start at (0,0), chord along +x, scaled by arc length.
That frame keeps only *how* the stroke bends, not where it sits or how big it is.

  encoder  (64 shape values + condition)      -> mean / log-variance of a 10-d latent
  decoder  (latent + condition)               -> 64 shape values (32 control points)
  condition = [style is 李陽冰, log stroke length]

In the browser (js/strokevae.js) a stroke of the glyph being drawn is encoded, a latent is drawn near it
and decoded in 李陽冰's style; the result is fitted back onto the stroke's own endpoints, so joints hold.
The output is control points, never pixels.

Run:  tools/.venv/Scripts/python.exe tools/train_strokes.py   (CPU, a few minutes)
Writes data/stroke-vae.js.
"""
import base64, json, math, os, random, re, sys, time

import numpy as np
import torch
import torch.nn as nn

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
N = 32
ZDIM = 10
HID = 192
REF_ASPECT = 1.38            # the 0..100 sample box is stretched horizontally by this much (js/learn.js)
SOURCES = ['db-shuowen.js', 'db-learned.js', 'db-liyangbing.js']   # 六書通 (mixed, partly informal styles) is left out
# seal fonts traced with tools/harvest.html (clean, consistent strokes) are learned from too
SOURCES += sorted(f for f in os.listdir(os.path.join(ROOT, 'data')) if f.startswith('db-font-') and f.endswith('.js'))
LYB_REPEAT = 6               # 李陽冰 has far fewer strokes; show them more often


def load_part(fn):
    s = open(os.path.join(ROOT, 'data', fn), encoding='utf-8').read()
    i = s.index('.push(') + 6
    j = s.rindex(');')
    return json.loads(s[i:j])


def rough(sm):
    f, b, h = sm.get('f'), sm.get('b'), sm.get('h')
    c = sm.get('c')
    return ((f is not None and f < 0.84) or (b is not None and b > 0.05) or (h is not None and (h < 0 or h >= 2))
            or (c is not None and c < 0.8) or bool(sm.get('x')) or (sm.get('fl') or 0) >= 2)


def parse_stroke(s):
    s = s.strip()
    if s.startswith('~'):
        s = s[1:]
    m = re.search(r'\sw([\d.]+)\s*$', ' ' + s)
    if m:
        s = (' ' + s)[:m.start()].strip()
    if re.search(r'z\s*$', s, re.I):
        return None                                   # closed loops are not modelled
    n = [float(v) for v in re.split(r'[\s,]+', s.strip()) if v]
    return [(n[i] / REF_ASPECT, n[i + 1]) for i in range(0, len(n) - 1, 2)]


def canonical(p):
    a, b = p[0], p[-1]
    dx, dy = b[0] - a[0], b[1] - a[1]
    rev = dy < 0 if abs(dy) > abs(dx) * 0.6 else dx < 0
    return p[::-1] if rev else p


def resample(p, n):
    p = np.asarray(p, dtype=np.float64)
    seg = np.hypot(*(p[1:] - p[:-1]).T)
    cum = np.concatenate([[0], np.cumsum(seg)])
    L = cum[-1]
    d = np.linspace(0, L, n)
    return np.stack([np.interp(d, cum, p[:, 0]), np.interp(d, cum, p[:, 1])], 1), L


def to_frame(p):
    """start (0,0), chord along +x, unit arc length; y > 0 = right of the walking direction"""
    q, L = resample(p, N)
    a, b = q[0], q[-1]
    c = math.hypot(*(b - a))
    if L < 1e-6 or c < 0.15 * L:
        return None, L
    ux, uy = (b - a) / c
    r = q - a
    return np.stack([(r[:, 0] * ux + r[:, 1] * uy) / L, (-r[:, 0] * uy + r[:, 1] * ux) / L], 1), L


def build():
    X, C, meta = [], [], {}
    for fn in SOURCES:
        part = load_part(fn)
        if part.get('optIn'):                     # a different style, off by default (squared seal-carving font)
            print(f'{fn}: skipped (off-by-default style)')
            continue
        lyb = 1.0 if part['name'] == 'liyangbing' else 0.0
        kept = skipped = 0
        for sm in part['samples']:
            if rough(sm):
                skipped += 1
                continue
            for st in sm['s']:
                p = parse_stroke(st)
                if not p or len(p) < 2:
                    continue
                p = canonical(p)
                q, L = to_frame(p)
                if q is None or L < 9:                   # dots and near-closed curls
                    continue
                for _ in range(LYB_REPEAT if lyb else 1):
                    X.append(q.reshape(-1))
                    C.append([lyb, math.log(L / 40)])
                kept += 1
        meta[part['name']] = {'strokes': kept, 'roughSamplesSkipped': skipped}
        print(f'{fn}: {kept} strokes, {skipped} rough samples skipped', flush=True)
    return np.asarray(X, np.float32), np.asarray(C, np.float32), meta


class VAE(nn.Module):
    def __init__(self):
        super().__init__()
        self.e1 = nn.Linear(2 * N + 2, HID); self.e2 = nn.Linear(HID, HID); self.e3 = nn.Linear(HID, 2 * ZDIM)
        self.d1 = nn.Linear(ZDIM + 2, HID); self.d2 = nn.Linear(HID, HID); self.d3 = nn.Linear(HID, 2 * N)
        self.act = nn.SiLU()

    def encode(self, x, c):
        h = self.act(self.e2(self.act(self.e1(torch.cat([x, c], 1)))))
        mu, lv = self.e3(h).chunk(2, 1)
        return mu, lv.clamp(-8, 4)

    def decode(self, z, c):
        return self.d3(self.act(self.d2(self.act(self.d1(torch.cat([z, c], 1))))))

    def forward(self, x, c):
        mu, lv = self.encode(x, c)
        z = mu + torch.randn_like(mu) * (0.5 * lv).exp()
        return self.decode(z, c), mu, lv


def shape_loss(y, x):
    """points plus their step vectors (how the stroke turns), per stroke"""
    yp, xp = y.view(-1, N, 2), x.view(-1, N, 2)
    pts = ((yp - xp) ** 2).sum(-1).mean(1)
    stp = (((yp[:, 1:] - yp[:, :-1]) - (xp[:, 1:] - xp[:, :-1])) ** 2).sum(-1).mean(1) * (N - 1) ** 2 * 0.05
    return pts + stp


def main():
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    torch.manual_seed(1); np.random.seed(1); random.seed(1)
    torch.set_num_threads(max(1, os.cpu_count() or 1))
    X, C, meta = build()
    n = len(X)
    idx = np.random.permutation(n)
    nv = max(500, n // 20)
    vi, ti = idx[:nv], idx[nv:]
    Xt, Ct, Xv, Cv = map(torch.from_numpy, (X[ti], C[ti], X[vi], C[vi]))
    print(f'{n} training rows ({len(ti)} train / {nv} val)', flush=True)

    m = VAE()
    opt = torch.optim.Adam(m.parameters(), lr=2e-3)
    EPOCHS, BS = int(os.environ.get('EPOCHS', 150)), 512
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=2e-3, total_steps=EPOCHS * math.ceil(len(ti) / BS))
    BETA = 2e-4                                          # small: keep shapes sharp, latent still smooth
    t0 = time.time()
    for ep in range(EPOCHS):
        m.train()
        perm = torch.randperm(len(Xt))
        beta = BETA * min(1.0, (ep + 1) / (EPOCHS * 0.3))
        tot = 0.0
        for k in range(0, len(perm), BS):
            b = perm[k:k + BS]
            y, mu, lv = m(Xt[b], Ct[b])
            rec = shape_loss(y, Xt[b]).mean()
            kl = (-0.5 * (1 + lv - mu ** 2 - lv.exp()).sum(1)).mean()
            loss = rec + beta * kl
            opt.zero_grad(); loss.backward(); opt.step(); sched.step()
            tot += loss.item() * len(b)
        if ep % 10 == 9 or ep == EPOCHS - 1:
            m.eval()
            with torch.no_grad():
                mu, lv = m.encode(Xv, Cv)
                y = m.decode(mu, Cv)
                err = (y - Xv).view(-1, N, 2).norm(dim=-1).mean().item()
                kl = (-0.5 * (1 + lv - mu ** 2 - lv.exp()).sum(1)).mean().item()
            print(f'epoch {ep + 1}: train {tot / len(Xt):.5f}  val point error {err * 100:.2f}% of stroke length  KL {kl:.1f}  ({time.time() - t0:.0f}s)', flush=True)

    # style shift check: how far does decoding a 說文 stroke as 李陽冰 move it?
    m.eval()
    with torch.no_grad():
        sel = Cv[:, 0] == 0
        mu, _ = m.encode(Xv[sel], Cv[sel])
        a = m.decode(mu, Cv[sel]); c2 = Cv[sel].clone(); c2[:, 0] = 1
        b = m.decode(mu, c2)
        shift = (a - b).view(-1, N, 2).norm(dim=-1).mean().item()
        rec_err = (a - Xv[sel]).view(-1, N, 2).norm(dim=-1).mean().item()
    print(f'style shift 說文 -> 李陽冰: {shift * 100:.2f}% of stroke length (reconstruction error {rec_err * 100:.2f}%)')

    layers = {}
    for name in ['e1', 'e2', 'e3', 'd1', 'd2', 'd3']:
        lin = getattr(m, name)
        W = lin.weight.detach().numpy().astype('<f4')
        layers[name] = {'in': W.shape[1], 'out': W.shape[0],
                        'W': base64.b64encode(W.tobytes()).decode(), 'b': base64.b64encode(lin.bias.detach().numpy().astype('<f4').tobytes()).decode()}
    out = {'N': N, 'zDim': ZDIM, 'refAspect': REF_ASPECT, 'cond': ['liyangbing', 'log(length/40)'], 'act': 'silu',
           'trained': time.strftime('%Y-%m-%d'), 'rows': n, 'valError': round(err, 4), 'styleShift': round(shift, 4),
           'sources': meta, 'layers': layers}
    path = os.path.join(ROOT, 'data', 'stroke-vae.js')
    with open(path, 'w', encoding='utf-8') as fh:
        fh.write('/* Stroke VAE weights, generated by tools/train_strokes.py (see that file). Row-major float32, base64. */\n')
        fh.write('window.ZHUAN_STROKE_VAE = ' + json.dumps(out, ensure_ascii=False) + ';\n')
    print(f'wrote {path} ({os.path.getsize(path) // 1024} KB)')


if __name__ == '__main__':
    main()
