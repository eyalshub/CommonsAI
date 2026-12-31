// Renders the system map from the local roadmap page (docs/diagrams/commons-parts.html) and writes
// assets/system-map.png (still) and assets/system-map.gif (animated loop). Needs Chrome and ffmpeg.
// Run: node scripts/system-map.ts [--still]
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { openChrome } from "./lib/cdp.ts";

const W = 1480, H = 1070, FRAMES = 90, FPS = 18;
const root = resolve(import.meta.dirname, "..");
const page = pathToFileURL(join(root, "docs/diagrams/commons-parts.html")).href;

// Runs in the page: keeps only the map, moves each piece's label outward so it clears its circle, the ring and the spokes,
// and installs window.frame(t) that draws one moment of the loop (t in [0,1)).
const setup = String.raw`(() => {
  const svg = document.querySelector('#map').cloneNode(true);
  svg.querySelectorAll(':scope > :not(ellipse):not(line):not(circle):not(text):not(path):not(g.cl)').forEach(e => e.remove());
  svg.querySelectorAll(':scope > circle:not([r="46"])').forEach(e => e.remove());
  svg.querySelectorAll('circle').forEach(c => { if (+c.getAttribute('r') < 9 || !c.getAttribute('stroke')) c.remove(); }); // the roadmap's trace tokens and count dots
  // the four outside nodes move out to the corners, clear of the areas' labels
  svg.querySelectorAll(':scope > circle[r="46"]').forEach(c => {
    const x = +c.getAttribute('cx'), y = +c.getAttribute('cy'), dx = x < 680 ? -70 : 70, dy = y < 530 ? -30 : 30;
    [c, c.nextElementSibling, c.nextElementSibling.nextElementSibling].forEach(e => e.setAttribute('transform', 'translate(' + dx + ' ' + dy + ') ' + (e.getAttribute('transform') || '')));
    c.setAttribute('cx', x + dx); c.setAttribute('cy', y + dy); c.removeAttribute('transform');
  });
  svg.setAttribute('viewBox', '-60 -10 1480 1070');
  svg.querySelectorAll('g.cl').forEach(g => g.classList.remove('sel'));
  document.body.innerHTML = '';
  document.body.style.cssText = 'margin:0;background:#fff;overflow:hidden';
  svg.setAttribute('width', ${W}); svg.setAttribute('height', ${H});
  svg.style.cssText = 'display:block;width:${W}px;height:${H}px';
  document.body.append(svg);
  const NS = 'http://www.w3.org/2000/svg', el = (n, a) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); return e; };

  // labels: radially outward from the cluster's centre, anchored on the side they sit
  const clusters = [...svg.querySelectorAll('g.cl')].map(g => {
    const h = g.querySelector('.halo'), cx = +h.getAttribute('cx'), cy = +h.getAttribute('cy'), R = +h.getAttribute('r');
    // the public map shows what is built: drop pieces on a branch, not started or a known gap, and the roadmap's state badges
    const all = [...g.querySelectorAll('.sat')], keep = all.filter(s => !['#3f4a9c', '#b3261e', '#a5abb5'].includes(s.querySelector('circle').getAttribute('stroke')));
    const c0 = all[0].querySelector('circle'), a0 = Math.atan2(+c0.getAttribute('cy') - cy, +c0.getAttribute('cx') - cx);
    all.filter(s => !keep.includes(s)).forEach(s => s.remove());
    keep.forEach((s, i) => {
      const [c, ...rest] = s.querySelectorAll('circle'), a = a0 + i * 2 * Math.PI / keep.length;
      const dx = cx + R * Math.cos(a) - +c.getAttribute('cx'), dy = cy + R * Math.sin(a) - +c.getAttribute('cy');
      rest.forEach(b => b.remove()); [...s.querySelectorAll('text')].slice(0, -1).forEach(b => b.remove());
      Object.entries({ fill: '#fff', stroke: '#4b4f58', 'stroke-width': 1.6, 'stroke-dasharray': '' }).forEach(([k, v]) => c.setAttribute(k, v));
      c.setAttribute('cx', +c.getAttribute('cx') + dx); c.setAttribute('cy', +c.getAttribute('cy') + dy);
      s.querySelectorAll(':scope > :not(circle):not(text)').forEach(e => e.setAttribute('transform', 'translate(' + dx + ' ' + dy + ') ' + (e.getAttribute('transform') || '')));
      s.querySelectorAll('text').forEach(t => t.setAttribute('x', +t.getAttribute('x') + dx));
    });
    keep.forEach(s => {
      const c = s.querySelector('circle'), x = +c.getAttribute('cx'), y = +c.getAttribute('cy');
      const t = [...s.querySelectorAll('text')].at(-1), d = Math.hypot(x - cx, y - cy) || 1, ux = (x - cx) / d, uy = (y - cy) / d;
      const lx = x + ux * 32, ly = y + uy * 32;
      t.setAttribute('x', lx.toFixed(1));
      t.setAttribute('y', (ly + 4.5 + uy * 6).toFixed(1));
      t.style.textAnchor = ux > 0.38 ? 'start' : ux < -0.38 ? 'end' : 'middle';
      t.style.stroke = '#fff'; t.style.strokeWidth = '4px'; t.style.paintOrder = 'stroke';
      s.append(t); // labels drawn above the piece's own circle
    });
    return { g, cx, cy, color: g.querySelector('.corec').getAttribute('fill'), line: h.getAttribute('stroke'), core: g.querySelector('.core'), halo: h };
  });
  // every label above every circle
  const labels = el('g', {}); svg.append(labels);
  svg.querySelectorAll('.sat > text:last-child').forEach(t => {
    labels.append(t); const b = t.getBBox(); // a white card under each label, so the ring and spokes never cross its letters
    labels.insertBefore(el('rect', { x: b.x - 4, y: b.y - 1, width: b.width + 8, height: b.height + 2, rx: 5, fill: '#fff', 'fill-opacity': .94 }), t);
  });

  const gw = clusters.find(c => Math.abs(c.cx - 680) < 1 && Math.abs(c.cy - 530) < 1), outer = clusters.filter(c => c !== gw);
  const ring = svg.querySelector(':scope > ellipse'), spokes = [...svg.querySelectorAll(':scope > line')];
  const ext = [...svg.querySelectorAll(':scope > circle')].map(c => ({ x: +c.getAttribute('cx'), y: +c.getAttribute('cy') }));
  const you = ext.find(p => p.x < 680 && p.y < 530), prov = ext.find(p => p.x > 680 && p.y < 530);

  const fx = el('g', {}); svg.insertBefore(fx, labels); // above the areas, below the labels
  const top = el('g', {}); svg.append(top);
  const pulses = outer.map(c => el('circle', { r: 8, fill: c.line, stroke: '#fff', 'stroke-width': 2.5 }));
  const rings = outer.map(c => el('circle', { cx: c.cx, cy: c.cy, fill: 'none', stroke: c.line, 'stroke-width': 3 }));
  rings.forEach(r => fx.append(r)); pulses.forEach(p => fx.append(p));
  const req = el('circle', { r: 9, fill: '#15171c', stroke: '#fff', 'stroke-width': 2.5 }); top.append(req);
  const ripple = el('circle', { cx: 680, cy: 530, fill: 'none', stroke: gw.line, 'stroke-width': 3 }); fx.append(ripple);

  const lerp = (a, b, u) => a + (b - a) * u, ease = u => u < .5 ? 2 * u * u : 1 - (-2 * u + 2) ** 2 / 2;
  // a point on the edge of a circle of radius r around (x,y), toward (tx,ty)
  const edge = (x, y, tx, ty, r) => { const d = Math.hypot(tx - x, ty - y); return [x + (tx - x) / d * r, y + (ty - y) / d * r]; };
  window.frame = t => {
    ring.setAttribute('stroke-dashoffset', (-t * 23 * 6).toFixed(2));
    spokes.forEach(s => s.setAttribute('stroke-dashoffset', (t * 10 * 4).toFixed(2)));
    clusters.forEach((c, i) => c.halo.setAttribute('stroke-dashoffset', ((i % 2 ? 1 : -1) * t * 16 * 3).toFixed(2)));
    // the gateway breathes; each area lights up as its pulse arrives
    const s = 1 + 0.035 * Math.sin(t * 2 * Math.PI * 2);
    gw.core.setAttribute('transform', 'translate(680 530) scale(' + s.toFixed(4) + ') translate(-680 -530)');
    outer.forEach((c, i) => {
      const u = ((t * 2 - i / outer.length) % 1 + 1) % 1, [x0, y0] = edge(680, 530, c.cx, c.cy, 152), [x1, y1] = edge(c.cx, c.cy, 680, 530, 104);
      const k = ease(Math.min(1, u / 0.6)), p = pulses[i];
      p.setAttribute('cx', lerp(x0, x1, k).toFixed(1)); p.setAttribute('cy', lerp(y0, y1, k).toFixed(1));
      p.setAttribute('opacity', u < 0.6 ? 1 : 0);
      const glow = u >= 0.6 ? Math.sin((u - 0.6) / 0.4 * Math.PI) : 0;
      c.halo.setAttribute('fill-opacity', (0.72 + 0.26 * glow).toFixed(3));
      const w = u >= 0.6 ? (u - 0.6) / 0.4 : 0;
      rings[i].setAttribute('r', (104 + 26 * w).toFixed(1)); rings[i].setAttribute('stroke-opacity', u >= 0.6 ? (0.7 * (1 - w)).toFixed(3) : 0);
      c.core.setAttribute('transform', 'translate(' + c.cx + ' ' + c.cy + ') scale(' + (1 + 0.06 * glow).toFixed(4) + ') translate(' + -c.cx + ' ' + -c.cy + ')');
    });
    // one request: you -> gateway -> model provider -> gateway -> you
    const legs = [[you, { x: 680, y: 530 }, 46, 70], [{ x: 680, y: 530 }, prov, 70, 46], [prov, { x: 680, y: 530 }, 46, 70], [{ x: 680, y: 530 }, you, 70, 46]];
    const L = Math.min(3.999, t * 4), [a, b, ra, rb] = legs[Math.floor(L)], u = ease(L % 1);
    const [x0, y0] = edge(a.x, a.y, b.x, b.y, ra), [x1, y1] = edge(b.x, b.y, a.x, a.y, rb);
    req.setAttribute('cx', lerp(x0, x1, u).toFixed(1)); req.setAttribute('cy', lerp(y0, y1, u).toFixed(1));
    req.setAttribute('fill', Math.floor(L) < 2 ? '#15171c' : '#0b7a3b');
    const r = (t * 4) % 1; ripple.setAttribute('r', (70 + r * 60).toFixed(1)); ripple.setAttribute('stroke-opacity', (0.5 * (1 - r)).toFixed(3));
  };
  window.frame(0);
  return clusters.length;
})()`;

const b = await openChrome(W, H);
try {
  await b.send("Page.navigate", { url: page });
  await b.until("document.querySelectorAll('#map g.cl').length > 0", 20_000);
  await b.js("document.fonts.ready.then(() => 1)");
  console.log("areas:", await b.js(setup));
  const still = process.argv.includes("--still");
  await b.js("window.frame(0)");
  writeFileSync(join(root, "assets/system-map.png"), await b.png());
  if (!still) {
    const dir = join(b.work, "frames");
    mkdirSync(dir);
    for (let i = 0; i < FRAMES; i++) {
      await b.js(`window.frame(${i / FRAMES})`);
      writeFileSync(join(dir, `f${String(i).padStart(3, "0")}.png`), await b.png());
    }
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(dir, "f%03d.png"), "-vf", "scale=1100:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=full[p];[b][p]paletteuse=dither=none", "-loop", "0", join(root, "assets/system-map.gif")]);
  }
} finally {
  await b.close();
}
