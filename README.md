# 篆書生成器 · Zhuan Shu, a small-seal script generator

A dependency-free browser app that writes Chinese **small-seal script (小篆)**. Every character is a set of vector **centre-lines**: each stroke is a smooth spline of control points, drawn with one round pen of even width, as a seal-script brush or carving tool writes it. Nothing is a bitmap, so every glyph exports to SVG, PNG, JSON (control points and Béziers) or DXF at any size.

**Try it:** <https://dchneric.github.io/ZhuanShu/> (GitHub Pages, public data only; the first visit takes 15–30 s to prepare, then the browser keeps the result).

Glyphs are not drawn by hand. The app **traces authentic sources** (a 說文 corpus, a Tang stele, seal fonts you supply) into a database of centre-line strokes, **composes characters no source has** from parts cut out of the ones it knows, and uses two small neural networks, trained on those strokes, for stroke clean-up, variation and the placement of parts.

| | |
|---|---|
| ![The app with the seal fonts traced](docs/media/app-with-fonts.png) | ![The app with the public data only](docs/media/app-public-data.png) |
| **With the seal fonts traced** (see [Adding the seal fonts](#adding-the-seal-fonts)). 千字文, drawn from 方正小篆体 traces. | **From a fresh clone:** the same text from the public data, 說文 and 李陽冰 traces, with 宇, 宙, 昃 and 張 composed from parts. |
| ![A seal stamp in squared seal-carving style](docs/media/seal.svg) | ![Characters composed from parts](docs/media/composed.svg) |
| **Seal stamp** (朱文), 篆書生成, in the 繆篆 seal-carving style. | **Characters no source has,** each built from parts of other characters: 嘚 揾 姸 婻 峈 崀 嵂 暒 / 杺 梽 沨 淓 渟 湉 澔 璟. |

## Contents

- [Run](#run)
- [Using the app](#using-the-app)
- [Adding the seal fonts](#adding-the-seal-fonts)
- [How it works](#how-it-works)
  - [Stroke representation](#stroke-representation)
  - [Tracing: from ink to centre-lines](#tracing-from-ink-to-centre-lines)
  - [The glyph database](#the-glyph-database)
  - [Composing characters from parts](#composing-characters-from-parts)
  - [Stroke model (conditional VAE)](#stroke-model-conditional-vae)
  - [Placement model](#placement-model)
  - [From strokes to a glyph](#from-strokes-to-a-glyph)
- [Data sources](#data-sources)
- [Retraining the models](#retraining-the-models)
- [Known limits](#known-limits)
- [Repository layout](#repository-layout)
- [References](#references)
- [Licence](#licence)

## Run

Requirements: a desktop browser and Python 3 (only for the small local server; the app itself has no dependencies or build step).

```powershell
python tools/serve.py 8765
```

Then open <http://localhost:8765/>. `tools/serve.py` is Python's `http.server` plus a save endpoint, so the tracing tools can write the glyph database into `data/`.

The hosted copy at <https://dchneric.github.io/ZhuanShu/> is the same app served as static files: generating, layouts and exports all work, while the tools that write into `data/` (tracing, saving learned samples, exporting training rows) need the local server.

The first load builds a parts index from the database (about 15–30 s, with a "Preparing…" note). The browser keeps it in IndexedDB, so later loads show glyphs in about 2 s until the data changes.

## Using the app

Type text (traditional or simplified; simplified input is mapped to the traditional seal form), and press **Generate** for a new draw. Click a character to re-roll it; shift-click to step through its alternative forms (other layouts, other sources, a composed version).

**Style presets:** 小篆 small seal, 玉箸篆 jade-chopstick (thick, round), 鐵線篆 iron-wire (thin, taut) and 繆篆 seal-carving (squared; draws from 印章繁体方篆 when it is traced).

| control | what it does |
|---|---|
| **Stroke width**, **Stroke width variation** | Pen width; how much per-stroke width variation to keep. Even-pen sources get a brush's pattern instead (long strokes and verticals a little heavier) |
| **Height / width** | Cell proportion (small seal is about 1 : 1.3–1.5) |
| **Even spacing 均間** | Moves parallel strokes toward equal intervals (part by part in composed characters) |
| **Top-dense, long legs 上緊下鬆** | Compresses the top and lets the lower strokes hang |
| **Cell margin**, **Randomness** | Space around each glyph; the amount of hand variation and of drawn variation in layout and placement |
| **Thin crowded glyphs** | Thins dense glyphs (龍, 讀) so they don't clog; frames stay firm |
| **Typical stroke shapes** | Pulls each stroke toward the average shape of its stroke type (at most half a pen for traced strokes) |
| **Learned stroke variation**, **Clean strokes with the model** | The stroke model's two uses: drawn variation, and pulling strokes toward its clean rebuild |
| **Composed characters only:** **Component gap**, **Balance composed parts**, **Learned placement**, **Fit components together** | Act only on characters built from parts |

**Layout:** vertical columns (right to left), horizontal rows, or a square seal stamp (朱文 red or 白文 white), with characters per line and spacing. **Export:** SVG, PNG, JSON (control points, Béziers and per-stroke widths) and DXF.

**Tabs:**

| tab | what it holds |
|---|---|
| **About 篆書** | The visual grammar of small seal that the app models |
| **Library 字庫** | Every character the app can draw, with a search box; tiles are drawn as they scroll into view |
| **Learn from picture 學字** | Trace a photo of a rubbing or a calligraphy sheet into new samples (see [Tracing](#tracing-from-ink-to-centre-lines)) |
| **Strokes 筆畫** | The 17 stroke types and their learned archetypes |
| **Glyph editor 造字** | Hand-edit or create a character's strokes |
| **Trace a font 描字** | Fill in characters the database lacks from an installed or loaded seal font, traced on the fly |

## Adding the seal fonts

The repository does not include font files or anything traced from them: the fonts are commercial typefaces. Without them the app runs on the public data (說文, 李陽冰 and 六書通), as in the right-hand screenshot above. To get the setup of the left-hand screenshot, add your own licensed copies:

| font | slug | role |
|---|---|---|
| **方正小篆体** (FZXiaoZhuanTi, by 张永明) | `fzxz` | Preferred style: drawn first wherever it has the character, and its parts are preferred when composing |
| **汉仪篆书繁** (HYZhuanShuFan) | `hyzsf` | Second source, close to 說文 forms |
| **印章繁体方篆** (squared seal-carving) | `yzfz` | Off by default; used only by the 繆篆 preset, and never mixed into small-seal glyphs or the parts index |

1. Obtain the fonts under a licence that covers your use, and copy the `.ttf` files into a new `fonts/` folder at the repository root, named `方正小篆体.ttf`, `汉仪篆书繁.ttf` and `印章繁体方篆.ttf`.
2. Start `tools/serve.py` and open <http://localhost:8765/tools/harvest.html?set=font>.
3. For each font: pick it in the font list, set the options below, then **Trace** and **Save**. A full GB2312 font (6,763 characters) takes about 7 minutes; keep the tab in front, since background tabs are throttled. The file name sets the source name (`fzxz`, `hyzsf`, `yzfz`), so keep the names above.
   - 方正小篆体: keep **preferred style** ticked (the default).
   - 汉仪篆书繁: untick **preferred style**.
   - 印章繁体方篆: untick **preferred style** and tick **off by default (a different style)**.
4. Each font is saved as `data/db-font-<slug>.js` and listed in `data/font-sources.js`, which the app loads. Reload the app; the first load rebuilds the parts index.
5. Optionally retrain the two models (see [Retraining the models](#retraining-the-models)). The weights in the repository were trained on this full setup.

`fonts/`, `data/db-font-*.js` and `data/font-sources.js` are in `.gitignore`, so the traced data stays on your machine.

## How it works

**What is stored and what is computed.** Tracing runs once, offline: a source (a corpus, a rubbing, a font) is traced into centre-line strokes and the result is **baked into a database file** (`data/db-*.js`), plain text of control points. After that the app never looks at the source again; the database alone is the knowledge. The models are baked the same way (`data/stroke-vae.js`, `data/placement-model.js`). What runs in the browser:
- **once per data change:** the parts index, derived from the database and cached in IndexedDB;
- **on every draw:** choosing a form, composing it if needed, clean-up, variation and the layout warps. The random seed makes each draw reproducible.

| | baked into files | computed at run time |
|---|---|---|
| characters a source has | their traced strokes | choice of sample, blending, clean-up, variation |
| characters no source has | nothing | composed from the parts index on each draw |
| parts index | — | derived from the database, cached in the browser |
| stroke and placement models | weights | inference only |

### Stroke representation

A glyph is a list of strokes in a 0–100 box. A stroke is an open or closed polyline of control points, written in a compact text form (`~` = spline, `z` = closed, `w0.8` = width factor):

```
~22.4 8 22.7 13.1 23 19.6 … 78.8 8.6, ~23.9 57.4 25.6 57.5 … 76.2 57.2
```

It is drawn as a Catmull–Rom spline whose handle lengths are scaled by each segment's own chord, so densely sampled traced strokes never overshoot. Hand-built strokes (the small fallback library in `js/glyphs.js`) are polylines with filleted corners.

### Tracing: from ink to centre-lines

The same tracer (`js/skeleton.js`) serves photos, Wikimedia SVGs and font outlines.

1. **Binarise:** Otsu's threshold; ink polarity is detected, so white-on-black rubbings work; red seals and ruling lines are ignored.
2. **Cells** (photos): with a given column or row count the cuts are evenly spaced, then snapped to the emptiest nearby gutter; otherwise columns come from blank gutters, or from autocorrelation of the ink profile on noisy rubbings. Ink components are assigned to the cell that holds their centre.
3. **Skeleton:** clean the bitmap, close small cracks (photos and scans only), then Zhang–Suen thinning.
4. **Graph:** build the skeleton graph, prune spurs, contract junctions, and pair edges through each junction by continuity, so a stroke runs straight through a crossing. Broken stroke ends are bridged.
5. **Fit:** Gaussian-smooth and resample adaptively (a stroke keeps about 15–40 control points); measure each stroke's width.
6. **Score:** draw the trace back and compare it with the source ink. `f` is the F1 overlap (trace fidelity), `b` the share of ink in merged blobs, `h` the difference in enclosed spaces (an open 口 means a broken trace). A sample with `f` < 0.84, `b` > 0.05 or an `h` fault is **rough**: drawn only if nothing else can draw the character, and never learned from.

Source-specific steps:
- **Fonts:** before tracing, the ink is shrunk by 2 px on every side and the width added back afterwards. Strokes that only touch at a corner come apart, while a real joint, which overlaps by a full pen, holds. Without it, 詞 traced 言's second bar and 司's inner bar as one stroke. Fonts get no crack repair (their outlines are exact) and no enclosed-space check.
- **Simplified code points:** Chinese seal fonts map GB2312 and draw the traditional seal form there (the glyph at 词 is 詞). Each trace is filed under the character it shows, using `data/s2t.js` for clear cases and a per-font table, checked by eye, for the ~80 ambiguous ones (方正 draws 後 at 后, 汉仪 draws 后).
- **Worn stone (李陽冰):** flecks, fat compact chips and short isolated strokes are removed; fidelity is measured tolerantly, because rubbing edges are ragged. A consistency check (`c`, similarity to another sample of the character) and a review by eye (`x`) catch parts lost to damage. Lost joins are caught by `tools/flag_broken.py`: it counts each trace's pieces (groups of strokes that touch) and compares them with the clean 說文 sample of the character; a trace with two or more extra pieces gets `fl` ≥ 2 and is not drawn. 48 李陽冰 traces failed it, among them all three broken 利.

### The glyph database

`js/db.js` holds every sample by character and source.
- **Layout groups:** samples of a character are grouped by a 12 × 16 ink-distribution descriptor (cosine similarity ≥ 0.72), so two arrangements (⿰ and ⿱, say) are never averaged together. Generation can blend two samples of the same group (stroke matching, then interpolation), which gives learned rather than random variation.
- **Preferred source:** a preferred font's samples form their own groups and come first; other forms stay reachable with shift-click.
- **Parts index:** every clean sample is cut along its IDS decomposition (cjkvi-ids) into positional component samples: every ⿰水X character teaches "水 on the left", with its frame (where it sat in its slot) and the split ratio. A cut is accepted only if no stroke crosses it substantially and each part resembles a stand-alone sample of that component. Within each component-and-position pool, atypical samples (wrong number of enclosed spaces, low median similarity) are dropped. Enclosures (辵, 广, 門, 囗 …) are cut into an outer shape plus the box its inner part occupied.
- **Spacing statistics:** for every clean ⿰ / ⿱ split, the clearance between the parts' facing edges, measured band by band, relative to the spacing of parallel strokes inside the parts. In 說文, ⿰ pairs sit 1.33× their inner stroke spacing apart (closest approach 0.82×).

The index takes 15–30 s to build, so it is cached in IndexedDB under a hash of the data, the active sources and the building code.

### Composing characters from parts

A character with no clean sample is built from its IDS decomposition (`data/ids.js`), best option first: a learned positional sample of each part, a learned whole character fitted into the slot, the hand-built library, or a deeper decomposition.

1. **Split:** the cut position comes from the placement model, or from a ratio measured in authentic glyphs when that pair was seen; otherwise from stroke density.
2. **Variants that fit:** for a ⿰ / ⿱ pair, every pair of typical variants is tried and pairs whose facing edges keep an even gap along the seam are preferred, like a well-kerned letter pair.
3. **Frames:** a part cut from a glyph keeps where it sat in its source slot (a small 口 beside a tall part stays small and high).
4. **Kerning:** each two-part split, innermost first, closes or opens the seam until the closest approach matches the authentic statistics, never below about 1.3 pens. Parts are moved rigidly; nothing is bent.
5. **No crossings:** a final check shrinks the smaller of any crossing pair away from the crossing until none remain.

### Stroke model (conditional VAE)

`tools/train_strokes.py` trains a small variational autoencoder on single strokes (about 178,000 clean strokes from all sources except off-by-default ones).
- **Input:** a stroke resampled to 32 points in its own frame (start at the origin, chord along +x, unit arc length), plus a condition (style flag and stroke length).
- **Network:** a 2-layer MLP encoder (192 units, SiLU) to the mean and log-variance of a 10-d latent, and a mirrored decoder back to 32 control points. The loss is the point error plus a small, annealed KL term (β = 2·10⁻⁴), which keeps shapes sharp and the latent smooth. Validation error is 0.57 % of stroke length.
- **In the browser** (`js/strokevae.js`), for every open stroke:
  - *Clean:* move toward the model's own rebuild, decode(encode(stroke)). The model has only seen clean strokes, so tracing faults (jogs where strokes met, wiggles, overshoots at a turn) do not come back.
  - *Vary:* decode a latent drawn near the stroke's own, with temperature *Learned stroke variation*.
  - Only the difference from the rebuild is applied, capped at about one pen, and the stroke is fitted back onto its own endpoints; strokes that end on it are dragged along, so joints hold.

### Placement model

`tools/train_placement.py` trains an MLP (2 × 96 units, dropout 0.15) on every authentic ⿰ / ⿱ glyph that splits cleanly into two parts (9,761 rows from 5,218 characters).
- **Input:** each part's stand-alone form: proportions, amount of ink, how the ink spreads along and across the split (8 + 8 bins), stroke count.
- **Output:** a mean and a variance (Gaussian negative log-likelihood) for the cut, where each part starts and ends, and each part's centre and extent across the split.
- **Use:** the generator draws from the predicted spread, scaled by *Randomness*, so placements vary as much as authentic ones do.

On held-out characters (mean error, as a fraction of the glyph):

| | model | always the average |
|---|---|---|
| cut | 0.042 | 0.058 |
| first part's extent across | 0.050 | 0.115 |
| second part's extent across | 0.033 | 0.059 |

### From strokes to a glyph

After layout, every glyph goes through the same steps (`makeGlyph` in `js/engine.js`):
1. **Rule-based clean-up:** each traced stroke is split at its corners; nearly straight runs are refitted as a line or a single bow, each corner is rebuilt as one round turn, and tiny end curls are cut. Strokes that ended on a changed stroke move with it.
2. **Typical stroke shapes:** `js/strokes.js` classifies strokes into 17 types (點, 橫, 豎, 左斜, 右斜, 上弧橫, 下弧橫, 左弧豎, 右弧豎, 橫折, 豎折, 上圓轉, 下圓轉, 波曲, 垂腳, 圈, 回旋) and averages each type into an archetype; strokes are pulled toward theirs.
3. **Stroke model** (above), then the crossing check again.
4. **Even spacing (均間):** the levels of parallel strokes are moved toward equal intervals by a piecewise-linear map, per part in composed characters.
5. **Hand variation:** a smooth displacement field of at most one wave across the glyph, so junctions stay joined; runs that were straight are laid back on a straight line.
6. **上緊下鬆** warp, mapping into the cell, and widths: an even pen by default, outer strokes never thinner than the pen, dense glyphs thinned by coverage.

## Data sources

| file | source | glyphs |
|---|---|---|
| `data/db-shuowen.js` | Wikimedia Commons, *Category:Shuowen seal script characters (SVG)*: public-domain 說文 forms from the Ancient Chinese Characters project | 3,690 (median fidelity 0.94 precision, 0.88 recall) |
| `data/db-liyangbing.js` | 李陽冰 (Tang), 謙卦碑: two rubbing albums scanned by Japan's National Diet Library, public domain on Wikimedia Commons (*唐李少温篆書謙卦碑*) | 207 cells, 117 drawn; includes 亨 濟 盈 益 害 踰 裒 施 涉 鳴 鄰 征 志, which 說文 lacks |
| `data/db-liushutong.js` | Wikimedia Commons, *Category:Liushutong script characters (SVG)* (六書通) | 2,684 glyphs of 895 characters; an anthology of mixed periods, so not used for drawing or training |
| `data/ids.js` | cjkvi-ids `ids.txt` (GPLv2), with components mapped to their full seal forms (氵→水, 扌→手, 阝→阜/邑) | IDS for the CJK blocks |
| `data/s2t.js` | Windows' built-in simplified-to-traditional converter | 2,191 one-to-one pairs |
| `data/db-font-*.js` | your traced seal fonts (not in the repository) | 6,763 / 6,762 / 5,133 |

To rebuild the public corpora from Wikimedia Commons (serially, as standard thumbnails; Wikimedia asks automated clients to identify a contact):

```powershell
$env:ZHUAN_CONTACT = 'you@example.com'; python tools/fetch_commons.py            # 說文
python tools/fetch_commons.py --set lst                                          # 六書通
python tools/fetch_commons.py --set lyb                                          # 李陽冰 album pages
```

Then trace them with `tools/harvest.html` (說文, 六書通) and `tools/album.html` (李陽冰: finds the dark panels on each spread, splits them into characters, pairs the cells with the 周易·謙卦 text in reading order, cleans and traces them). After saving the 李陽冰 set, flag its broken traces:

```powershell
python -I tools/flag_broken.py data/db-liyangbing.js
```

## Retraining the models

The weights in `data/stroke-vae.js` and `data/placement-model.js` were trained on the full local setup, including the font traces. To retrain on your own data (CPU, a few minutes):

```powershell
python -m venv tools\.venv
tools\.venv\Scripts\python.exe -m pip install torch numpy --index-url https://download.pytorch.org/whl/cpu
tools\.venv\Scripts\python.exe -I tools\train_strokes.py        # stroke model, reads data/db-*.js
```

For the placement model, export its training rows from the running app first, in the browser console, then train:

```js
await ZhuanPlacement.exportRows(__zhuan.lib)    // writes data/placement-train.json
```

```powershell
tools\.venv\Scripts\python.exe -I tools\train_placement.py
```

## Known limits

- **Tracing follows the source:** worn stone gives broken or partial strokes. The quality gates catch the worst; the *Learn from picture* tab lists every sample for review.
- **Composed characters are guesses:** a character built from four or more fragments is flagged as low confidence. Parts squeezed far from their usual proportions can look cramped.
- **Mixed styles under 繆篆:** characters 印章繁体方篆 lacks are drawn in round small seal.
- **The picture scanner needs the text** typed in reading order; it does not recognise characters, and each cell must hold exactly one.
- **Not modelled:** 九疊篆, 懸針篆 and free 金文 forms; three-part and enclosure layouts use measured ratios and shapes, not the placement model.

## Repository layout

| path | contents |
|---|---|
| `index.html`, `css/style.css` | the app |
| `js/engine.js` | stroke format, IDS layout, composition, kerning, crossing checks, clean-up, warps, curves, widths |
| `js/db.js` | glyph database: sources, quality gates, layout groups, parts index, spacing statistics, IndexedDB cache |
| `js/skeleton.js`, `js/trace.js`, `js/scanner.js` | bitmap → centre-line tracer; picture scanner |
| `js/learn.js` | sample normalisation, layout descriptors and grouping, stroke matching and blending |
| `js/strokes.js` | stroke classifier and archetypes |
| `js/strokevae.js`, `js/placement.js` | the two models in the browser |
| `js/glyphs.js` | hand-built fallback library |
| `js/app.js` | UI, layouts, exporters, glyph editor |
| `data/` | glyph corpora, model weights, IDS, simplified-to-traditional table |
| `tools/serve.py` | local server with the save endpoint |
| `tools/harvest.html`, `tools/album.html`, `tools/fetch_commons.py`, `tools/build_ids.py`, `tools/flag_broken.py` | corpus and font tracing, Commons download, IDS build, broken-trace check |
| `tools/train_strokes.py`, `tools/train_placement.py` | model training (PyTorch) |
| `specimen.html` | specimen sheet of the hand-built library |
| `docs/media/` | the images in this README |

## References

- 許慎, 《說文解字》 (c. 100 CE): the standard reference for small-seal forms.
- Wikimedia Commons: *Category:Shuowen seal script characters (SVG)* and *Category:Liushutong script characters (SVG)* (Ancient Chinese Characters project); *唐李少温篆書謙卦碑*, National Diet Library rubbing albums.
- cjkvi-ids, <https://github.com/cjkvi/cjkvi-ids>, derived from the CHISE project, <http://www.chise.org/>.
- The Unicode Standard, *Ideographic Description Characters* (U+2FF0–U+2FFB).
- N. Otsu, "A threshold selection method from gray-level histograms", *IEEE Trans. Systems, Man, and Cybernetics* 9(1), 62–66, 1979.
- T. Y. Zhang and C. Y. Suen, "A fast parallel algorithm for thinning digital patterns", *Communications of the ACM* 27(3), 236–239, 1984.
- E. Catmull and R. Rom, "A class of local interpolating splines", in *Computer Aided Geometric Design*, Academic Press, 317–326, 1974.
- D. P. Kingma and M. Welling, "Auto-encoding variational Bayes", ICLR 2014.
- K. Sohn, H. Lee and X. Yan, "Learning structured output representation using deep conditional generative models", NeurIPS 2015.
- D. A. Nix and A. S. Weigend, "Estimating the mean and variance of the target probability distribution", *IEEE ICNN* 1994.

## Licence

The code is under the [MIT licence](LICENSE). `data/ids.js` is derived from cjkvi-ids and stays under GPLv2 ([data/LICENSE-ids.txt](data/LICENSE-ids.txt)). The 說文, 六書通 and 李陽冰 corpora are tracings of public-domain images. The seal fonts are not included; their own licences govern any use of them and of anything traced from them.
