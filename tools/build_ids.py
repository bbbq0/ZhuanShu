"""Build data/ids.js – character decompositions for composing unseen characters.

Source: cjkvi-ids  ids.txt  (GPLv2, https://github.com/cjkvi/cjkvi-ids), cached in tools/cache/ids/.
Modern reduced radical forms are mapped back to the full forms that small seal writes
(氵→水, 亻→人, 扌→手, 艹→艸, 辶→辵, 阝→阜 on the left / 邑 on the right …): in seal script a
component keeps its full shape and is only squeezed.

usage: python tools/build_ids.py
"""
import os, re, json

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, 'cache', 'ids', 'ids.txt')
OUT = os.path.join(os.path.dirname(HERE), 'data', 'ids.js')

OPS = {'⿰': 2, '⿱': 2, '⿲': 3, '⿳': 3, '⿴': 2, '⿵': 2, '⿶': 2, '⿷': 2, '⿸': 2, '⿹': 2, '⿺': 2, '⿻': 2}
SEAL = {
    '氵': '水', '氺': '水', '亻': '人', '𠆢': '人', '扌': '手', '龵': '手', '忄': '心', '⺗': '心', '犭': '犬',
    '纟': '糸', '糹': '糸', '讠': '言', '訁': '言', '钅': '金', '釒': '金', '饣': '食', '飠': '食',
    '礻': '示', '衤': '衣', '艹': '艸', '⺾': '艸', '⺿': '艸', '䒑': '艸', '⺮': '竹', '灬': '火',
    '爫': '爪', '罒': '网', '⺲': '网', '冈': '网', '刂': '刀', '⺉': '刀', '攵': '攴', '⺧': '牛', '牜': '牛',
    '𧾷': '足', '⻊': '足', '辶': '辵', '⻌': '辵', '⻍': '辵', '⻎': '辵', '⺼': '肉', '冫': '仌',
    '丬': '爿', '耂': '老', '⺩': '玉', '𤣩': '玉', '覀': '襾', '⻗': '雨', '⺶': '羊', '⺷': '羊', '𦍌': '羊',
    '⺈': '刀', '⺁': '厂', '⺆': '冂', '㇒': '丿', '⺊': '卜', '⺌': '小', '⺍': '小', '尣': '尢', '彑': '彐',
    '⺕': '彐', '⺝': '月', '⺻': '聿', '肀': '聿', '⺺': '聿', '镸': '長', '⻑': '長', '⻖': '阜', '⻏': '邑',
    '⺄': '乙', '乚': '乙', '⺀': '八', '丷': '八', '龷': '廾', '⺮': '竹', '⺙': '攴', '⺡': '水', '⺘': '手',
    '⺨': '犬', '⺅': '人', '⺖': '心', '⻗': '雨', '⻂': '衣', '⻘': '青', '⻟': '食', '⻠': '食', '⻢': '馬',
    '⻰': '龍', '⻜': '飛', '⻛': '風', '⻚': '頁', '⻔': '門', '⻆': '角', '⻅': '見', '⻉': '貝', '⻋': '車',
}


def parse(s):
    """IDS string → nested list [op, kids…] or a single char."""
    it = iter(list(s))

    def node():
        c = next(it)
        if c in OPS:
            return [c] + [node() for _ in range(OPS[c])]
        return c
    try:
        t = node()
        rest = list(it)
        return t if not rest else None
    except StopIteration:
        return None


def seal(t, pos=None):
    if isinstance(t, str):
        if t == '阝':
            return '阜' if pos == 'L' else '邑'
        return SEAL.get(t, t)
    op, kids = t[0], t[1:]
    out = [op]
    for i, k in enumerate(kids):
        p = None
        if op in '⿰⿲':
            p = 'L' if i == 0 else 'R'
        out.append(seal(k, p))
    return out


def unparse(t):
    return t if isinstance(t, str) else t[0] + ''.join(unparse(k) for k in t[1:])


def main():
    ids = {}
    for line in open(SRC, encoding='utf-8'):
        if not line.startswith('U+'):
            continue
        parts = line.rstrip('\n').split('\t')
        if len(parts) < 3:
            continue
        ch = parts[1]
        cp = ord(ch[0]) if len(ch) == 1 else 0
        if not (0x3400 <= cp <= 0x9FFF or 0x20000 <= cp <= 0x2FFFF):
            continue
        alts = []
        for a in parts[2:]:
            a = re.sub(r'\[[^\]]*\]', '', a).strip()
            if not a or a[0] not in OPS or a.startswith('^'):
                continue
            if re.search(r'[①-⑳？]', a):   # unencoded parts: unusable
                continue
            t = parse(a)
            if t is None:
                continue
            s = unparse(seal(t))
            if s not in alts:
                alts.append(s)
        if alts:
            ids[ch] = alts if len(alts) > 1 else alts[0]
    # keep the BMP ideographs plus whatever components they reference (transitively)
    keep, stack = set(), [c for c in ids if ord(c) <= 0x9FFF]
    while stack:
        c = stack.pop()
        if c in keep or c not in ids:
            continue
        keep.add(c)
        for a in (ids[c] if isinstance(ids[c], list) else [ids[c]]):
            stack.extend(x for x in a if x not in OPS)
    ids = {c: ids[c] for c in ids if c in keep}
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'w', encoding='utf-8') as f:
        f.write('/* Ideographic Description Sequences, from cjkvi-ids (GPLv2, github.com/cjkvi/cjkvi-ids),\n'
                ' * with reduced radical forms mapped back to full seal components. Built by tools/build_ids.py */\n')
        f.write('window.ZHUAN_IDS=' + json.dumps(ids, ensure_ascii=False, separators=(',', ':')) + ';\n')
    print('wrote', OUT, len(ids), 'entries', os.path.getsize(OUT), 'bytes')


if __name__ == '__main__':
    main()
