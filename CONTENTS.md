# ZhuanShu 篆書生成器

Small-seal script generator: a browser app that draws seal-script characters as SVG strokes, learned from traced sources (說文, 李陽冰, traced seal fonts) and two small models. Full documentation: [README.md](README.md).

| Path | What it is |
|---|---|
| `index.html` | The app (entry point). Serve the folder and open it: `python tools/serve.py 8765`, then http://localhost:8765/index.html |
| `js/` | App code: `engine.js` (glyph construction), `db.js` (learned glyph database), `app.js` (UI), `strokevae.js` / `placement.js` (models in the browser) |
| `css/` | Page style |
| `data/` | Glyph databases (`db-*.js`, traced fonts in `db-font-*.js`), model weights, IDS decompositions, simplified→traditional table |
| `fonts/` | Seal font files used for tracing (personal study only; see README licence note) |
| `tools/` | Harvest / tracing pages, training scripts (`train_strokes.py`, `train_placement.py`), the local server, download caches; `tools/.venv` holds PyTorch (CPU) for training |
| `samples/` | Sample images |
| `specimen.html` | Specimen sheet |
| `.claude/launch.json` | Preview server config for Claude Code |
