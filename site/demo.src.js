// Browser demo: photo -> TTF, entirely client-side.
// Reuses the repo's own pure modules (blob-core, metrics, winding, assemble);
// only capture is re-implemented on Canvas because sharp is Node-only.
// Build: npm run build:demo
import { potrace, init as initPotrace } from 'esm-potrace-wasm';
import svgpathLib from 'svgpath';
const { connectedComponents, mergeParts, orderBlobs } = require('../src/blob-core');
const { placeGlyph, band } = require('../src/metrics');
const { buildTTF } = require('../src/assemble');

// assemble.js wraps its result in Buffer.from(); give the browser a minimal stand-in
if (typeof globalThis.Buffer === 'undefined') {
  globalThis.Buffer = { from: (u8) => new Uint8Array(u8) };
}

const MAX_SIDE = 2800;
const PAD = 8;

const $ = (id) => document.getElementById(id);

// ---------- capture (Canvas port of src/capture.js) ----------

function toGray(imgData) {
  const { data, width, height } = imgData;
  const g = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) {
    g[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
  }
  return g;
}

function normalise(g) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < g.length; i++) hist[g[i]]++;
  const total = g.length;
  let lo = 0, hi = 255, acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total * 0.01) { lo = v; break; } }
  acc = 0;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= total * 0.01) { hi = v; break; } }
  const range = Math.max(1, hi - lo);
  const out = new Uint8Array(g.length);
  for (let i = 0; i < g.length; i++) {
    out[i] = Math.max(0, Math.min(255, Math.round(((g[i] - lo) * 255) / range)));
  }
  return out;
}

function grayToCanvas(g, width, height) {
  const c = document.createElement('canvas');
  c.width = width; c.height = height;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(width, height);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) {
    img.data[p] = img.data[p + 1] = img.data[p + 2] = g[i];
    img.data[p + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// local background estimate: heavy downscale then upscale (canvas bilinear)
function localBackground(grayCanvas, width, height) {
  const sw = Math.max(1, Math.round(width / 32));
  const sh = Math.max(1, Math.round(height / 32));
  const small = document.createElement('canvas');
  small.width = sw; small.height = sh;
  small.getContext('2d').drawImage(grayCanvas, 0, 0, sw, sh);
  const big = document.createElement('canvas');
  big.width = width; big.height = height;
  const bctx = big.getContext('2d');
  bctx.imageSmoothingEnabled = true;
  bctx.imageSmoothingQuality = 'high';
  bctx.drawImage(small, 0, 0, width, height);
  return toGray(bctx.getImageData(0, 0, width, height));
}

function morph(ink, width, height, grow) {
  const out = new Uint8Array(ink);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const l = x > 0 && ink[p - 1], r = x < width - 1 && ink[p + 1];
      const u = y > 0 && ink[p - width], d = y < height - 1 && ink[p + width];
      if (grow && !ink[p] && (l || r || u || d)) out[p] = 1;
      if (!grow && ink[p] && !(l && r && u && d)) out[p] = 0;
    }
  }
  return out;
}

function binarize(imgData, { delta = 40, cap = 165 } = {}) {
  const { width, height } = imgData;
  const gray = normalise(toGray(imgData));
  const bg = localBackground(grayToCanvas(gray, width, height), width, height);
  let ink = new Uint8Array(width * height);
  for (let i = 0; i < ink.length; i++) {
    if (gray[i] < cap && gray[i] < bg[i] - delta) ink[i] = 1;
  }
  ink = morph(morph(ink, width, height, true), width, height, false);
  return ink;
}

// ---------- segmentation (shared blob-core) ----------

function segmentImage(imgData, delta) {
  const { width, height } = imgData;
  const ink = binarize(imgData, { delta });
  const minArea = Math.max(30, Math.round(width * height * 3e-6));
  let boxes = connectedComponents(ink, width, height, minArea);
  boxes = boxes.filter((b) => b.x1 - b.x0 + 1 >= 4 && b.y1 - b.y0 + 1 >= 4);
  boxes = mergeParts(boxes);
  return { ink, blobs: orderBlobs(boxes), width };
}

function cropToImageData(ink, imgWidth, blob) {
  const w = blob.x1 - blob.x0 + 1, h = blob.y1 - blob.y0 + 1;
  const cw = w + 2 * PAD, ch = h + 2 * PAD;
  const img = new ImageData(cw, ch);
  img.data.fill(255);
  for (let y = 0; y < h; y++) {
    const src = (blob.y0 + y) * imgWidth + blob.x0;
    for (let x = 0; x < w; x++) {
      if (ink[src + x]) {
        const p = ((y + PAD) * cw + (x + PAD)) * 4;
        img.data[p] = img.data[p + 1] = img.data[p + 2] = 0;
      }
    }
  }
  return img;
}

// ---------- trace + build ----------

async function traceCrop(img) {
  const svg = await potrace(img, {
    turdsize: 6,
    alphamax: 1.05,
    opticurve: 1,
    opttolerance: 0.2,
    extractcolors: false,
  });
  const m = /d="([^"]+)"/.exec(svg);
  if (!m) return '';
  // potrace SVG uses <g transform="translate(0,H) scale(0.1,-0.1)">; undo it
  return svgpathLib(m[1]).scale(0.1, -0.1).translate(0, img.height).round(1).toString();
}

// how thick the pen was, in font units: ink area over half its outline
function penUnits(img, char) {
  const { width: w, height: h, data } = img;
  const on = (x, y) => data[(y * w + x) * 4] === 0;
  let area = 0, edge = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    if (!on(x, y)) continue;
    area++;
    edge += !on(x - 1, y) + !on(x + 1, y) + !on(x, y - 1) + !on(x, y + 1);
  }
  const [bot, top] = band(char);
  return edge ? ((2.4 * area) / edge) * ((top - bot) / (h - 2 * PAD)) : 40;
}

async function buildFont(imgData, chars, name, delta, onProgress) {
  const { ink, blobs, width } = segmentImage(imgData, delta);
  const wanted = [...chars.normalize('NFC').replace(/\s+/g, '')].filter((c) => [...c].length === 1);
  const n = Math.min(blobs.length, wanted.length);
  const glyphs = [];
  const pens = [];
  const seen = new Set();
  for (let i = 0; i < n; i++) {
    const char = wanted[i];
    if (seen.has(char)) continue;
    onProgress(`tracing ${i + 1}/${n}…`);
    const crop = cropToImageData(ink, width, blobs[i]);
    const d = await traceCrop(crop);
    if (!d) continue;
    seen.add(char);
    pens.push(penUnits(crop, char));
    glyphs.push({ char, ...placeGlyph(d, { width: crop.width, height: crop.height }, PAD, char) });
  }
  if (!glyphs.length) throw new Error('no glyphs traced');
  return { glyphs, wanted: [...new Set(wanted)], pen: pens.sort((a, b) => a - b)[pens.length >> 1], ttf: buildTTF(name, glyphs), glyphCount: glyphs.length, blobCount: blobs.length, wantedCount: wanted.length };
}

// ---------- UI ----------

let lastImage = null;
let busy = false;
let fontSeq = 0;

async function fileToImageData(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.drawImage(bmp, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

// The font being worked on: letters from the photo, and any drawn again by hand.
let made = null;
const redone = new Map();

async function showFont() {
  const name = ($('demo-name').value.trim() || 'My Hand').slice(0, 40);
  const glyphs = made.glyphs.filter((g) => !redone.has(g.char)).concat([...redone.values()]);
  const ttf = buildTTF(name, glyphs);
  const family = `demo-font-${++fontSeq}`;
  const face = new FontFace(family, ttf.buffer ? ttf.buffer : ttf);
  await face.load();
  document.fonts.add(face);
  $('demo-preview').style.fontFamily = `'${family}', cursive`;
  const link = $('demo-download');
  if (link.href.startsWith('blob:')) URL.revokeObjectURL(link.href);
  link.href = URL.createObjectURL(new Blob([ttf], { type: 'font/ttf' }));
  link.download = `${name.replace(/[^\p{L}\p{N}_-]+/gu, '') || 'MyHand'}.ttf`;

  const have = new Set(glyphs.map((g) => g.char));
  const box = $('demo-letters');
  box.textContent = '';
  for (const char of made.wanted) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lt' + (have.has(char) ? '' : ' none');
    b.setAttribute('aria-pressed', String(char === redoChar));
    b.setAttribute('aria-label', have.has(char) ? `Redo ${char}` : `Draw the missing ${char}`);
    const big = document.createElement('span');
    big.style.fontFamily = `'${family}'`;
    big.textContent = have.has(char) ? char : '+';
    if (!have.has(char)) big.style.fontFamily = 'inherit';
    const small = document.createElement('small');
    small.textContent = char;
    b.append(big, small);
    b.addEventListener('click', () => openRedo(char));
    box.append(b);
  }
}

async function run() {
  if (!lastImage || busy) return;
  busy = true;
  const status = $('demo-status');
  const result = $('demo-result');
  try {
    status.textContent = 'Reading the page…';
    await initPotrace();
    made = await buildFont(lastImage, $('demo-chars').value, 'My Hand', Number($('demo-delta').value),
      (t) => { status.textContent = t[0].toUpperCase() + t.slice(1); });
    await showFont();
    result.hidden = false;
    $('demo-drop').classList.add('done');
    $('demo-drop').querySelector('.hand').textContent = 'Use a different photo';
    const { glyphCount, blobCount, wantedCount } = made;
    status.textContent = blobCount === wantedCount
      ? `Your font is ready, with ${glyphCount} letters.`
      : `Found ${blobCount} marks in the photo, but you listed ${wantedCount} letters. If the letters below look mixed up, change the list to match your page, or move the ink slider.`;
  } catch (e) {
    result.hidden = true;
    status.textContent = 'That photo didn’t work. Try more light, a darker pen, or crop it to just the letters.';
    console.error(e);
  } finally {
    busy = false;
  }
}

// ---------- redo one letter ----------

let redoChar = '';
let strokes = [];

function drawPad() {
  const c = $('redo-pad'), ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  // writing lines: where this letter should sit
  const [bot, top] = band(redoChar || 'A');
  const y = (u) => 560 - u * 0.62;
  ctx.strokeStyle = '#d9d2c5'; ctx.lineWidth = 3; ctx.setLineDash([]);
  ctx.beginPath(); ctx.moveTo(40, y(0)); ctx.lineTo(680, y(0)); ctx.stroke();
  ctx.setLineDash([10, 12]);
  for (const u of new Set([top, bot].filter(Boolean))) { ctx.beginPath(); ctx.moveTo(40, y(u)); ctx.lineTo(680, y(u)); ctx.stroke(); }
  ctx.setLineDash([]);
  paint(ctx, penWidth());
}

function bounds() {
  const pts = strokes.flat();
  return { x0: Math.min(...pts.map((p) => p[0])), x1: Math.max(...pts.map((p) => p[0])), y0: Math.min(...pts.map((p) => p[1])), y1: Math.max(...pts.map((p) => p[1])) };
}

// match the pen used in the photo once the drawing is scaled to size
function penWidth() {
  const [bot, top] = band(redoChar || 'A'), pen = Math.min((made && made.pen) || 40, (top - bot) * 0.7);
  if (!strokes.length) return 20;
  const b = bounds();
  return Math.max(8, Math.min(60, (pen * (b.y1 - b.y0)) / (top - bot - pen)));
}

function paint(ctx, w) {
  ctx.strokeStyle = ctx.fillStyle = '#000'; ctx.lineWidth = w; ctx.lineCap = ctx.lineJoin = 'round';
  for (const s of strokes) {
    ctx.beginPath();
    if (s.length === 1) { ctx.arc(s[0][0], s[0][1], w * 0.6, 0, 7); ctx.fill(); continue; }
    ctx.moveTo(...s[0]);
    for (let i = 1; i < s.length - 1; i++) ctx.quadraticCurveTo(s[i][0], s[i][1], (s[i][0] + s[i + 1][0]) / 2, (s[i][1] + s[i + 1][1]) / 2);
    ctx.lineTo(...s[s.length - 1]);
    ctx.stroke();
  }
}

function openRedo(char) {
  redoChar = char; strokes = [];
  $('redo').hidden = false;
  $('redo-title').textContent = `Draw your ${char}`;
  $('redo-back').hidden = !redone.has(char);
  for (const b of $('demo-letters').children) b.setAttribute('aria-pressed', String(b.lastChild.textContent === char));
  drawPad();
  $('redo').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function closeRedo() { redoChar = ''; $('redo').hidden = true; }

async function placeInk(ink, width, box) {
  const crop = cropToImageData(ink, width, box);
  const d = await traceCrop(crop);
  if (!d) throw new Error('nothing traced');
  redone.set(redoChar, { char: redoChar, ...placeGlyph(d, { width: crop.width, height: crop.height }, PAD, redoChar) });
  const done = redoChar;
  closeRedo();
  await showFont();
  $('demo-status').textContent = `Your new ${done} is in the font.`;
}

async function useDrawing() {
  if (!strokes.length) { $('redo-title').textContent = `Draw your ${redoChar} on the pad first`; return; }
  const c = document.createElement('canvas');
  c.width = c.height = 720;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 720, 720);
  paint(ctx, penWidth());
  const { data } = ctx.getImageData(0, 0, 720, 720);
  const ink = new Uint8Array(720 * 720);
  const box = { x0: 720, y0: 720, x1: 0, y1: 0 };
  for (let i = 0; i < ink.length; i++) {
    if (data[i * 4] > 128) continue;
    ink[i] = 1;
    const x = i % 720, y = (i / 720) | 0;
    box.x0 = Math.min(box.x0, x); box.x1 = Math.max(box.x1, x); box.y0 = Math.min(box.y0, y); box.y1 = Math.max(box.y1, y);
  }
  await placeInk(ink, 720, box);
}

async function usePhoto(file) {
  const { ink, blobs, width } = segmentImage(await fileToImageData(file), Number($('demo-delta').value));
  const biggest = blobs.sort((a, b) => b.area - a.area)[0];
  if (!biggest) { $('redo-title').textContent = 'No letter found in that photo. Try a closer one with more light.'; return; }
  await placeInk(ink, width, biggest);
}

function wireRedo() {
  const pad = $('redo-pad');
  const at = (e) => { const r = pad.getBoundingClientRect(); return [((e.clientX - r.left) / r.width) * 720, ((e.clientY - r.top) / r.height) * 720]; };
  let on = false;
  pad.addEventListener('pointerdown', (e) => { e.preventDefault(); on = true; try { pad.setPointerCapture(e.pointerId); } catch {} strokes.push([at(e)]); drawPad(); });
  pad.addEventListener('pointermove', (e) => {
    if (!on) return;
    const s = strokes[strokes.length - 1], p = at(e), q = s[s.length - 1];
    if (Math.hypot(p[0] - q[0], p[1] - q[1]) > 5) { s.push(p); drawPad(); }
  });
  for (const ev of ['pointerup', 'pointercancel']) pad.addEventListener(ev, () => { on = false; });
  $('redo-clear').addEventListener('click', () => { strokes = []; drawPad(); });
  $('redo-close').addEventListener('click', closeRedo);
  $('redo-use').addEventListener('click', () => useDrawing().catch(() => { $('redo-title').textContent = 'That one didn’t trace. Try drawing it a little bigger.'; }));
  $('redo-back').addEventListener('click', () => { redone.delete(redoChar); closeRedo(); showFont(); });
  $('redo-photo').addEventListener('click', () => $('redo-file').click());
  $('redo-file').addEventListener('change', async (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) usePhoto(f).catch(() => { $('redo-title').textContent = 'That photo didn’t work. Try a closer one with more light.'; }); });
}

async function newPhoto(file) {
  try { lastImage = await fileToImageData(file); } catch { $('demo-status').textContent = 'That file isn’t a photo this browser can open. Try a JPG or PNG.'; return; }
  redone.clear(); closeRedo();
  run();
}

function wire() {
  const zone = $('demo-drop');
  const input = $('demo-file');
  zone.addEventListener('click', () => input.click());
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', async (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    const f = e.dataTransfer.files[0];
    if (f) newPhoto(f);
  });
  input.addEventListener('change', async () => {
    const f = input.files[0]; input.value = '';
    if (f) newPhoto(f);
  });
  let t = null;
  const rerun = () => { clearTimeout(t); t = setTimeout(run, 350); };
  $('demo-delta').addEventListener('input', rerun);
  $('demo-chars').addEventListener('input', rerun);
  let n = null;
  $('demo-name').addEventListener('input', () => { clearTimeout(n); n = setTimeout(() => { if (made) showFont(); }, 350); });
  wireRedo();
}

// ---------- self-test (headless verification, #selftest) ----------

async function selftest() {
  const LETTERS = {
    A: 'M15,130 L50,15 L85,130 M30,92 L70,88',
    b: 'M25,10 L26,130 M25,75 C55,60 75,80 73,100 C71,122 45,133 26,118',
    g: 'M78,68 C60,55 30,60 27,90 C25,115 45,125 60,120 C72,116 78,105 78,90 M78,65 L78,150 C76,175 45,180 35,165',
    o: 'M50,70 C25,70 20,95 25,112 C32,132 68,132 75,112 C80,95 75,70 50,70',
  };
  const c = document.createElement('canvas');
  c.width = 900; c.height = 340;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#f2eee6'; ctx.fillRect(0, 0, 900, 340);
  ctx.strokeStyle = '#1c1c22'; ctx.lineWidth = 9; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  Object.values(LETTERS).forEach((d, i) => {
    ctx.save();
    ctx.translate(60 + i * 210, 60);
    ctx.stroke(new Path2D(d));
    ctx.restore();
  });
  try {
    await initPotrace();
    const { ttf, glyphCount } = await buildFont(
      ctx.getImageData(0, 0, 900, 340), 'Abgo', 'Self Test', 40, () => {}
    );
    const u8 = new Uint8Array(ttf.buffer ? ttf.buffer : ttf);
    const magicOK = u8[0] === 0 && u8[1] === 1 && u8[2] === 0 && u8[3] === 0;
    $('demo-status').textContent = magicOK && glyphCount === 4
      ? 'SELFTEST-PASS 4 glyphs, valid ttf'
      : `SELFTEST-FAIL glyphs=${glyphCount} magic=${magicOK}`;
  } catch (e) {
    $('demo-status').textContent = 'SELFTEST-FAIL ' + e.message;
  }
}

wire();
if (location.hash === '#selftest') selftest();
