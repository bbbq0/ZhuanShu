"""Fetch public-domain Shuowen small-seal SVGs from Wikimedia Commons.

Files are named  <char>-seal.svg  (Ancient Chinese Characters project; PD / CC0).
Phase 1: list  Category:Shuowen seal script characters (SVG)  (+ radicals subcategory).
Phase 2 (--probe): ask the API which other <char>-seal.svg titles exist for a range of chars.
Downloads are serial and slow (Wikimedia asks bots to be gentle); re-running resumes.

usage:  python tools/fetch_commons.py [--probe 4E00-9FFF] [--delay 1.5]
"""
import json, os, time, urllib.parse, urllib.request, argparse, urllib.error

UA = 'ZhuanShuGlyphBuilder/0.2 (single-user offline research script; serial, low rate)'
API = 'https://commons.wikimedia.org/w/api.php'
FILEPATH = 'https://commons.wikimedia.org/wiki/Special:FilePath/'
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'cache', 'commons', 'seal')
MANIFEST = os.path.join(HERE, 'cache', 'commons', 'manifest.json')
CATS = ['Category:Shuowen seal script characters (SVG)', 'Category:Shuowen seal script radicals (SVG)']


def get(url, tries=6):
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA})
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            wait = int(e.headers.get('Retry-After') or 0) or 30 * (i + 1)
            print('  %s; wait %ss' % (e, wait), flush=True)
            time.sleep(wait)
        except Exception as e:
            print('  %s; wait 20s' % e, flush=True)
            time.sleep(20)
    return None


def api(params):
    params = dict(params, format='json', formatversion=2, maxlag=5)
    data = get(API + '?' + urllib.parse.urlencode(params))
    return json.loads(data) if data else None


def save(man, path=None):
    json.dump(man, open(path or MANIFEST, 'w', encoding='utf-8'), ensure_ascii=False, indent=0)


def fetch_liushutong(a):
    """六書通 (Liushutong) seal variants: files are numbered ACC-Lnnnnn.svg; the character comes from
    the file's single-character category. Several files can depict one character (variant forms)."""
    out = os.path.join(HERE, 'cache', 'commons', 'lst')
    mpath = os.path.join(HERE, 'cache', 'commons', 'manifest-lst.json')
    os.makedirs(out, exist_ok=True)
    man = json.load(open(mpath, encoding='utf-8')) if os.path.exists(mpath) else {}
    files = man.setdefault('files', {})   # title -> {ch, thumb}
    if not man.get('listed'):
        cont = {}
        while True:
            r = api(dict({'action': 'query', 'list': 'categorymembers', 'cmtitle': 'Category:Liushutong script characters (SVG)',
                          'cmtype': 'file', 'cmlimit': 500}, **cont))
            if not r:
                break
            for m in r['query']['categorymembers']:
                files.setdefault(m['title'], {})
            if 'continue' not in r:
                break
            cont = r['continue']
            time.sleep(a.delay)
        man['listed'] = True
        save(man, mpath)
        print('liushutong files listed:', len(files), flush=True)
    need = [t for t, v in files.items() if 'ch' not in v]
    for i in range(0, len(need), 50):
        batch = need[i:i + 50]
        r = api({'action': 'query', 'titles': '|'.join(batch), 'prop': 'categories|imageinfo', 'cllimit': 'max',
                 'iiprop': 'url', 'iiurlwidth': 500})
        if r:
            for p in r['query']['pages']:
                chars = [c['title'][9:] for c in p.get('categories', []) if len(c['title']) == 10]
                ii = (p.get('imageinfo') or [{}])[0]
                files[p['title']] = {'ch': chars[0] if len(chars) == 1 else '', 'thumb': ii.get('thumburl', '')}
        save(man, mpath)
        if (i // 50) % 10 == 0:
            print('  metadata', i + len(batch), '/', len(need), flush=True)
        time.sleep(a.delay)
    n = 0
    for t, v in sorted(files.items()):
        if not v.get('ch') or not v.get('thumb'):
            continue
        num = t[len('File:ACC-'):-4]
        fn = os.path.join(out, '%04x-%s.png' % (ord(v['ch']), num))
        if os.path.exists(fn):
            continue
        data = get(v['thumb'])
        if not data or data[:8] != b'\x89PNG\r\n\x1a\n':
            continue
        open(fn, 'wb').write(data)
        n += 1
        if n % 50 == 0:
            print('  downloaded', n, flush=True)
        time.sleep(a.delay)
    print('liushutong done; new files', n, flush=True)


LYB_TITLES = ['File:NDL2554262 唐李少温篆書謙卦碑.(1).pdf', 'File:NDL2554263 唐李少温篆書謙卦碑.(2).pdf']


def fetch_liyangbing(a):
    """李陽冰 (Li Yangbing, courtesy name 少溫) 謙卦碑 rubbing albums, scanned by the National Diet Library
    (public domain). Each PDF page is fetched as a standard-size JPEG rendering, not the 125 MB originals."""
    out = os.path.join(HERE, 'cache', 'commons', 'liyangbing')
    os.makedirs(out, exist_ok=True)
    n = 0
    for title in LYB_TITLES:
        r = api({'action': 'query', 'titles': title, 'prop': 'imageinfo', 'iiprop': 'size'})
        if not r:
            print('  could not read', title, flush=True)
            continue
        pages = (r['query']['pages'][0].get('imageinfo') or [{}])[0].get('pagecount') or 0
        tag = title.split(' ')[0][5:]                      # NDL2554262
        print(title, 'pages', pages, flush=True)
        for pg in range(1, pages + 1):
            fn = os.path.join(out, '%s-p%02d.jpg' % (tag, pg))
            if os.path.exists(fn):
                continue
            r = api({'action': 'query', 'titles': title, 'prop': 'imageinfo', 'iiprop': 'url',
                     'iiurlwidth': 1920, 'iiurlparam': 'page%d-1920px' % pg})
            ii = (r['query']['pages'][0].get('imageinfo') or [{}])[0] if r else {}
            if not ii.get('thumburl'):
                print('  no rendering for page', pg, flush=True)
                continue
            time.sleep(a.delay)
            data = get(ii['thumburl'])
            if not data or data[:3] != b'\xff\xd8\xff':
                print('  skip page', pg, flush=True)
                continue
            open(fn, 'wb').write(data)
            n += 1
            print('  page', pg, '%.1f MB' % (len(data) / 1048576), flush=True)
            time.sleep(a.delay)
    print('liyangbing done; new pages', n, flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--probe', default='')
    ap.add_argument('--set', default='seal', choices=['seal', 'lst', 'lyb'],
                    help='seal = 說文 small seal (<char>-seal.svg); lst = 六書通 variants (ACC-Lnnnnn.svg); '
                         'lyb = 李陽冰 謙卦碑 rubbing albums (NDL scans, page renderings)')
    ap.add_argument('--delay', type=float, default=1.5)
    ap.add_argument('--contact', default=os.environ.get('ZHUAN_CONTACT', ''),
                    help='email or URL for the User-Agent (Wikimedia policy); default: $ZHUAN_CONTACT')
    a = ap.parse_args()
    global UA
    if a.contact:
        UA = 'ZhuanShuGlyphBuilder/0.2 (personal research; contact: %s)' % a.contact
    else:
        print('note: no contact set (ZHUAN_CONTACT); Wikimedia may rate-limit anonymous scripts', flush=True)
    if a.set == 'lst':
        return fetch_liushutong(a)
    if a.set == 'lyb':
        return fetch_liyangbing(a)
    os.makedirs(OUT, exist_ok=True)
    man = json.load(open(MANIFEST, encoding='utf-8')) if os.path.exists(MANIFEST) else {}
    exist = man.setdefault('exist', {})

    if not man.get('listed'):
        for cat in CATS:
            cont = {}
            while True:
                r = api(dict({'action': 'query', 'list': 'categorymembers', 'cmtitle': cat,
                              'cmtype': 'file', 'cmlimit': 500}, **cont))
                if not r:
                    break
                for m in r['query']['categorymembers']:
                    t = m['title']
                    if t.endswith('-seal.svg'):
                        c = t[5:-9]
                        if len(c) == 1:
                            exist[c] = t
                if 'continue' not in r:
                    break
                cont = r['continue']
                time.sleep(a.delay)
            print(cat, '→ total', len(exist), flush=True)
        man['listed'] = True
        save(man)

    if a.probe:
        lo, hi = [int(x, 16) for x in a.probe.split('-')]
        checked = set(man.setdefault('checked', []))
        todo = [chr(c) for c in range(lo, hi + 1) if chr(c) not in checked and chr(c) not in exist]
        for i in range(0, len(todo), 50):
            batch = todo[i:i + 50]
            r = api({'action': 'query', 'titles': '|'.join('File:%s-seal.svg' % c for c in batch)})
            if not r:
                continue
            for p in r['query']['pages']:
                if not p.get('missing'):
                    t = p['title']
                    exist[t[5:t.index('-seal')]] = t
            checked.update(batch)
            man['checked'] = sorted(checked)
            if (i // 50) % 10 == 0:
                save(man)
                print('  probed', i + len(batch), '/', len(todo), 'known', len(exist), flush=True)
            time.sleep(a.delay)
        save(man)

    # Wikimedia asks automated clients to use standard thumbnail sizes, not originals:
    # resolve 500px PNG thumbnails 50 titles at a time, then fetch them serially.
    thumbs = man.setdefault('thumbs', {})
    need = [c for c in exist if c not in thumbs]
    for i in range(0, len(need), 50):
        batch = need[i:i + 50]
        r = api({'action': 'query', 'prop': 'imageinfo', 'iiprop': 'url', 'iiurlwidth': 500,
                 'titles': '|'.join(exist[c] for c in batch)})
        if r:
            for p in r['query']['pages']:
                ii = (p.get('imageinfo') or [{}])[0]
                if ii.get('thumburl'):
                    t = p['title']
                    thumbs[t[5:t.index('-seal')]] = ii['thumburl']
        save(man)
        time.sleep(a.delay)
    print('thumb urls', len(thumbs), flush=True)

    n = 0
    for c in sorted(thumbs, key=ord):
        fn = os.path.join(OUT, '%04x.png' % ord(c))
        if os.path.exists(fn):
            continue
        data = get(thumbs[c])
        if not data or data[:8] != b'\x89PNG\r\n\x1a\n':
            print('  skip', c, flush=True)
            continue
        open(fn, 'wb').write(data)
        n += 1
        if n % 50 == 0:
            print('  downloaded', n, flush=True)
        time.sleep(a.delay)
    print('done; new files', n, 'known', len(exist), flush=True)


if __name__ == '__main__':
    main()
