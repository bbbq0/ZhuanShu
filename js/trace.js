/* Font → centerline tracer.
 * Renders a character with a user-supplied seal-script font and traces it with the same
 * skeleton pipeline used for pictures (ZhuanSkeleton), normalised like learned samples.
 */
(function (global) {
  'use strict';
  const S = 320;

  /** trace(ch, fontFamily) -> {s:[stroke strings], width} or null */
  function trace(ch, family) {
    const c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#fff'; g.fillRect(0, 0, S, S);
    g.fillStyle = '#000'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = `${Math.round(S * 0.8)}px "${family}"`;
    g.fillText(ch, S / 2, S / 2);
    const bmp = global.ZhuanSkeleton.bitmapFromCanvas(g, S, S, { threshold: 128 });
    const t = global.ZhuanSkeleton.traceBitmap(bmp, S, S);
    if (!t || !t.strokes.length) return null;
    const sm = global.ZhuanLearn.sampleFromTrace(t, { ch, refH: S * 0.62, src: 'font:' + family });
    return { s: sm.s, width: sm.w };
  }

  global.ZhuanTrace = { trace };
})(window);
