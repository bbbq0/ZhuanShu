"""Component-placement model: learns how two parts are put together (⿰ side by side, ⿱ one over the other).

Training rows come from the app (js/db.js buildComponents): every authentic glyph that splits cleanly into
its two IDS parts gives the glyph's box and each part's box. Each part is described by its *stand-alone*
form (js/placement.js refForm: its own character, or a component sample cut from another glyph), so the
model learns the step from "what the part looks like alone" to "where and how big it sits in a glyph":

  input   features of part A (19) + part B (19) + [is ⿱, is 李陽冰]
  output  mean and log-variance of  cut, a1, b0  (along the split, 0..1 of the glyph)
                                    aC, aE, bC, bE  (each part's centre and extent across it)

Loss is the Gaussian negative log-likelihood, so the browser can draw placements with the spread authentic
glyphs show. Held-out *characters* (not rows) measure how well it generalises to unseen pairs.

Export the rows first (the app, served by tools/serve.py, in a browser console):
    see README "Placement model" — writes data/placement-train.json
Run:  tools/.venv/Scripts/python.exe tools/train_placement.py      (CPU, under a minute)
Writes data/placement-model.js.
"""
import base64, json, math, os, random, sys, time

import numpy as np
import torch
import torch.nn as nn

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = ['cut', 'a1', 'b0', 'aC', 'aE', 'bC', 'bE']
SOURCES = {'shuowen', 'learned', 'liyangbing'}      # 六書通 (mixed, partly informal styles) is left out
LYB_REPEAT = 4
HID = 96


def targets(r):
    a = 1 if r['op'] == '⿱' else 0
    c = 1 - a
    G, A, B = r['G'], r['A'], r['B']
    lo, span = G[a], max(1e-6, G[a + 2] - G[a])
    clo, cspan = G[c], max(1e-6, G[c + 2] - G[c])
    return [r['cut'], (A[a + 2] - lo) / span, (B[a] - lo) / span,
            ((A[c] + A[c + 2]) / 2 - clo) / cspan, (A[c + 2] - A[c]) / cspan,
            ((B[c] + B[c + 2]) / 2 - clo) / cspan, (B[c + 2] - B[c]) / cspan]


class Net(nn.Module):
    def __init__(self, n_in):
        super().__init__()
        self.l1 = nn.Linear(n_in, HID); self.l2 = nn.Linear(HID, HID); self.l3 = nn.Linear(HID, 2 * len(OUT))
        self.act = nn.SiLU(); self.drop = nn.Dropout(0.15)

    def forward(self, x):
        h = self.drop(self.act(self.l2(self.drop(self.act(self.l1(x))))))
        mu, lv = self.l3(h).chunk(2, 1)
        return mu, lv.clamp(-12, 2)


def main():
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    torch.manual_seed(1); np.random.seed(1); random.seed(1)
    rows = json.load(open(os.path.join(ROOT, 'data', 'placement-train.json'), encoding='utf-8'))
    # traced seal fonts too, except ones saved as off by default (a different style: squared seal-carving)
    off = set()
    for fn in os.listdir(os.path.join(ROOT, 'data')):
        if fn.startswith('db-font-') and fn.endswith('.js'):
            with open(os.path.join(ROOT, 'data', fn), encoding='utf-8') as fh:
                if '"optIn":true' in fh.read(4000):
                    off.add('font-' + fn[len('db-font-'):-3])
    rows = [r for r in rows if r['part'] in SOURCES or (r['part'].startswith('font-') and r['part'] not in off)]
    X, Y, CH, LYB = [], [], [], []
    for r in rows:
        t = targets(r)
        if not all(-0.3 < v < 1.3 for v in t):
            continue
        lyb = 1.0 if r['part'] == 'liyangbing' else 0.0
        X.append(r['fa'] + r['fb'] + [1.0 if r['op'] == '⿱' else 0.0, lyb]); Y.append(t); CH.append(r['ch']); LYB.append(lyb)
    X, Y = np.asarray(X, np.float32), np.asarray(Y, np.float32)
    n = len(X)
    chars = sorted(set(CH)); random.shuffle(chars)
    val_chars = set(chars[:len(chars) // 7])
    vi = np.array([i for i in range(n) if CH[i] in val_chars]); ti = np.array([i for i in range(n) if CH[i] not in val_chars])
    ti = np.concatenate([ti] + [ti[np.asarray(LYB)[ti] == 1]] * (LYB_REPEAT - 1))
    print(f'{n} rows ({sum(LYB):.0f} 李陽冰), {len(chars)} characters; held out {len(val_chars)} characters ({len(vi)} rows)')

    xm, xs = X[ti].mean(0), X[ti].std(0) + 1e-3
    xm[-1], xs[-1] = 0.0, 1.0                                    # style flag stays 0..1
    Xn = (X - xm) / xs
    Xt, Yt, Xv, Yv = map(torch.from_numpy, (Xn[ti], Y[ti], Xn[vi], Y[vi]))

    m = Net(X.shape[1])
    opt = torch.optim.AdamW(m.parameters(), lr=2e-3, weight_decay=1e-3)
    EPOCHS, BS = int(os.environ.get('EPOCHS', 400)), 128
    best, best_state, t0 = 1e9, None, time.time()
    for ep in range(EPOCHS):
        m.train()
        perm = torch.randperm(len(Xt))
        for k in range(0, len(perm), BS):
            b = perm[k:k + BS]
            mu, lv = m(Xt[b])
            loss = (0.5 * (lv + (Yt[b] - mu) ** 2 / lv.exp())).mean()
            opt.zero_grad(); loss.backward(); opt.step()
        m.eval()
        with torch.no_grad():
            mu, lv = m(Xv)
            nll = (0.5 * (lv + (Yv - mu) ** 2 / lv.exp())).mean().item()
        if nll < best:
            best, best_state, best_ep = nll, {k: v.clone() for k, v in m.state_dict().items()}, ep + 1
        if ep % 50 == 49:
            print(f'epoch {ep + 1}: val NLL {nll:.3f} (best {best:.3f} @ {best_ep})  ({time.time() - t0:.0f}s)', flush=True)
    m.load_state_dict(best_state); m.eval()

    with torch.no_grad():
        mu, lv = m(Xv)
    mu, sd = mu.numpy(), np.exp(0.5 * lv.numpy())
    base = Y[ti].mean(0)
    mae = np.abs(mu - Y[vi]).mean(0); bmae = np.abs(base - Y[vi]).mean(0)
    cover = (np.abs(mu - Y[vi]) < sd).mean(0)                    # ~68% if the spread is honest
    print('held-out characters, mean abs error (model / always-the-average):')
    report = {}
    for k, name in enumerate(OUT):
        print(f'  {name:4s} {mae[k]:.3f} / {bmae[k]:.3f}   within 1 sd: {cover[k] * 100:.0f}%')
        report[name] = {'mae': round(float(mae[k]), 4), 'baseline': round(float(bmae[k]), 4), 'within1sd': round(float(cover[k]), 3)}

    layers = {}
    for name in ['l1', 'l2', 'l3']:
        lin = getattr(m, name)
        W = lin.weight.detach().numpy().astype('<f4')
        layers[name] = {'in': W.shape[1], 'out': W.shape[0], 'W': base64.b64encode(W.tobytes()).decode(),
                        'b': base64.b64encode(lin.bias.detach().numpy().astype('<f4').tobytes()).decode()}
    out = {'outputs': OUT, 'act': 'silu', 'trained': time.strftime('%Y-%m-%d'), 'rows': n, 'heldOut': report, 'heldOutChars': ''.join(sorted(val_chars)),
           'xMean': [round(float(v), 6) for v in xm], 'xStd': [round(float(v), 6) for v in xs], 'layers': layers}
    path = os.path.join(ROOT, 'data', 'placement-model.js')
    with open(path, 'w', encoding='utf-8') as fh:
        fh.write('/* Component-placement model weights, generated by tools/train_placement.py. Row-major float32, base64. */\n')
        fh.write('window.ZHUAN_PLACEMENT = ' + json.dumps(out, ensure_ascii=False) + ';\n')
    print(f'wrote {path} ({os.path.getsize(path) // 1024} KB)')


if __name__ == '__main__':
    main()
