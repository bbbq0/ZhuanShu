"""Flag traces whose strokes fell apart (worn stone, lost joins).

For every sample of a database file, count its pieces: groups of strokes that touch each other (centre-lines
closer than TOL units of the 0..100 box). A clean trace of 利 has two (禾 and 刀); a worn-stone trace whose
joins were lost has many more. The sample's `fl` is its piece count minus that of the cleanest reference
sample of the same character (說文 by default). js/db.js counts a sample with fl >= 2 as rough: drawn only
when nothing else can draw the character, and never learned from.

usage:  python tools/flag_broken.py data/db-liyangbing.js [--ref data/db-shuowen.js] [--dry-run]
"""
import argparse, json, math, os, re, sys

TOL = 4.0


def load(path):
    txt = open(path, encoding='utf-8').read()
    m = re.search(r'\.push\(', txt)
    start = m.end()
    end = txt.rstrip().rfind(');')
    return txt, start, end, json.loads(txt[start:end])


def strokes(sample):
    out = []
    for s in sample['s']:
        t = s.strip().lstrip('~')
        t = re.sub(r'\sw[\d.]+\s*$', '', t)
        t = re.sub(r'z\s*$', '', t, flags=re.I)
        n = [float(v) for v in re.split(r'[\s,]+', t.strip()) if v]
        pts = [(n[i], n[i + 1]) for i in range(0, len(n) - 1, 2)]
        if pts:
            out.append(pts)
    return out


def pieces(sts):
    """number of groups of mutually touching strokes"""
    n = len(sts)
    parent = list(range(n))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i
    boxes = [(min(p[0] for p in s) - TOL, min(p[1] for p in s) - TOL, max(p[0] for p in s) + TOL, max(p[1] for p in s) + TOL) for s in sts]
    for i in range(n):
        for j in range(i + 1, n):
            a, b = boxes[i], boxes[j]
            if a[0] > b[2] or b[0] > a[2] or a[1] > b[3] or b[1] > a[3] or find(i) == find(j):
                continue
            if any(math.hypot(p[0] - q[0], p[1] - q[1]) < TOL for p in sts[i] for q in sts[j]):
                parent[find(i)] = find(j)
    return len({find(i) for i in range(n)})


def is_rough(s):
    return (s.get('f') is not None and s['f'] < 0.84) or (s.get('b') is not None and s['b'] > 0.05) or bool(s.get('x'))


def main():
    sys.stdout.reconfigure(encoding='utf-8')
    ap = argparse.ArgumentParser()
    ap.add_argument('db')
    ap.add_argument('--ref', default='data/db-shuowen.js')
    ap.add_argument('--dry-run', action='store_true')
    a = ap.parse_args()
    ref = {}
    for s in load(a.ref)[3]['samples']:
        if not is_rough(s):
            k = pieces(strokes(s))
            ref[s['ch']] = min(k, ref.get(s['ch'], k))
    txt, start, end, part = load(a.db)
    flagged = []
    for s in part['samples']:
        if s['ch'] not in ref:
            s.pop('fl', None)
            continue
        fl = max(0, pieces(strokes(s)) - ref[s['ch']])
        s['fl'] = fl
        if fl >= 2 and not s.get('x'):
            flagged.append(f"{s['ch']}+{fl}")
    print(f"{len(flagged)} of {len(part['samples'])} samples have 2+ extra pieces: {' '.join(flagged)}")
    if not a.dry_run:
        body = json.dumps(part, ensure_ascii=False, separators=(',', ':'))
        open(a.db, 'w', encoding='utf-8', newline='\n').write(txt[:start] + body + txt[end:])
        print('written', a.db)


if __name__ == '__main__':
    sys.exit(main())
