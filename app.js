'use strict';

const API = 'https://commons.wikimedia.org/w/api.php';
const STORAGE_KEY = 'randomImages.saved.v1';
const THUMB_WIDTH = 400;
// Commons namespace 6 also holds PDFs, audio, video and DjVu scans; keep only pictures.
const IMAGE_MIMES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml', 'image/tiff',
]);
const DOWNLOAD_CONCURRENCY = 3;

const $ = (id) => document.getElementById(id);

// ---------- storage ----------

function loadSaved() {
  try {
    const list = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

let saved = loadSaved();
const savedTitles = () => new Set(saved.map((r) => r.title));

function persist() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  $('saved-count').textContent = saved.length;
}

function keep(record) {
  if (!savedTitles().has(record.title)) {
    saved.push({ ...record, savedAt: new Date().toISOString() });
    persist();
  }
}

function unkeep(title) {
  saved = saved.filter((r) => r.title !== title);
  persist();
}

// Keep several open tabs in sync.
window.addEventListener('storage', (e) => {
  if (e.key !== STORAGE_KEY) return;
  saved = loadSaved();
  persist();
  renderPulled();
  renderSaved();
});

// ---------- Commons API ----------

async function api(params) {
  const url = new URL(API);
  const all = { format: 'json', formatversion: '2', origin: '*', ...params };
  for (const [k, v] of Object.entries(all)) url.searchParams.set(k, v);
  const res = await fetchWithRetry(url);
  const data = await res.json();
  if (data.error) throw new Error(data.error.info || 'Commons API error');
  return data;
}

const stripQuery = (u) => (u ? u.split('?')[0] : u);

function htmlToText(html) {
  if (!html) return '';
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return doc.body.textContent.replace(/\s+/g, ' ').trim();
}

function toRecord(page) {
  const info = page.imageinfo && page.imageinfo[0];
  if (!info || !IMAGE_MIMES.has(info.mime)) return null;
  const meta = info.extmetadata || {};
  const val = (k) => (meta[k] ? meta[k].value : '');
  return {
    title: page.title,
    pageUrl: info.descriptionurl,
    originalUrl: stripQuery(info.url),
    thumbUrl: stripQuery(info.thumburl || info.url),
    width: info.width,
    height: info.height,
    bytes: info.size,
    mime: info.mime,
    artist: htmlToText(val('Artist')),
    license: val('LicenseShortName'),
    licenseUrl: val('LicenseUrl'),
    description: htmlToText(val('ImageDescription')).slice(0, 500),
  };
}

async function fetchRandomImages(count, onProgress) {
  const found = new Map();
  for (let round = 0; round < 15 && found.size < count; round++) {
    const need = count - found.size;
    // Over-ask a bit since some results are not images.
    const batch = Math.min(50, Math.ceil(need * 1.5) + 3);
    const data = await api({
      action: 'query',
      generator: 'random',
      grnnamespace: '6',
      grnlimit: String(batch),
      prop: 'imageinfo',
      iiprop: 'url|mime|size|extmetadata',
      iiurlwidth: String(THUMB_WIDTH),
      iiextmetadatafilter: 'Artist|LicenseShortName|LicenseUrl|ImageDescription',
      // Queries with iiurlwidth are CDN-cached for an hour, which would make every
      // "random" pull identical. A unique requestid gives each pull its own URL.
      requestid: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    });
    for (const page of (data.query && data.query.pages) || []) {
      const rec = toRecord(page);
      if (rec && !found.has(rec.title) && found.size < count) found.set(rec.title, rec);
    }
    onProgress(found.size);
  }
  return [...found.values()];
}

// Wikimedia only serves thumbnails at these widths, and throttles bulk downloads
// of full-size originals. See https://www.mediawiki.org/wiki/Common_thumbnail_sizes
const THUMB_STEPS = [20, 40, 60, 120, 250, 330, 500, 960, 1280, 1920, 3840];

// Width to request so Commons returns a real thumbnail, not the original file.
// Returns null when the image is too small for any thumbnail step.
function thumbWidthFor(rec, maxWidth) {
  if (rec.mime === 'image/svg+xml' || !rec.width) return maxWidth; // vectors render at any size
  if (rec.width > maxWidth) return maxWidth;
  const below = THUMB_STEPS.filter((s) => s < rec.width);
  return below.length ? below[below.length - 1] : null;
}

// Resolve download URLs at a max width (or originals). Titles are grouped by
// requested width since iiurlwidth applies per request; 50 titles per request.
async function resolveDownloadUrls(records, size) {
  const urls = new Map();
  if (size === 'original') {
    for (const r of records) urls.set(r.title, r.originalUrl);
    return urls;
  }
  const groups = new Map();
  for (const r of records) {
    const w = thumbWidthFor(r, Number(size));
    if (w == null) urls.set(r.title, r.originalUrl);
    else groups.set(w, [...(groups.get(w) || []), r]);
  }
  for (const [width, group] of groups) {
    for (let i = 0; i < group.length; i += 50) {
      const data = await api({
        action: 'query',
        titles: group.slice(i, i + 50).map((r) => r.title).join('|'),
        prop: 'imageinfo',
        iiprop: 'url',
        iiurlwidth: String(width),
      });
      for (const page of (data.query && data.query.pages) || []) {
        const info = page.imageinfo && page.imageinfo[0];
        if (info) urls.set(page.title, stripQuery(info.thumburl || info.url));
      }
    }
  }
  return urls;
}

// ---------- rendering ----------

let pulled = [];

function formatBytes(n) {
  if (!n) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const c of children) if (c != null) node.append(c);
  return node;
}

function card(rec, isKept, onToggle) {
  const box = el('input', { type: 'checkbox', checked: isKept });
  const root = el('div', { className: 'card' + (isKept ? ' kept' : '') });

  const setKept = (v) => {
    box.checked = v;
    root.classList.toggle('kept', v);
    onToggle(v);
  };
  box.addEventListener('change', () => setKept(box.checked));

  const img = el('img', { src: rec.thumbUrl, alt: rec.title, loading: 'lazy' });
  const thumb = el('div', { className: 'thumb', title: 'Click to keep / unkeep' }, img);
  thumb.addEventListener('click', () => setKept(!box.checked));

  const name = rec.title.replace(/^File:/, '');
  const link = el('a', { href: rec.pageUrl, target: '_blank', rel: 'noopener', textContent: name });
  const sub = [
    rec.width && `${rec.width}×${rec.height}`,
    formatBytes(rec.bytes),
    rec.license,
  ].filter(Boolean).join(' · ');

  root.append(
    thumb,
    el('div', { className: 'meta' },
      el('div', { className: 'title' }, link),
      rec.artist ? el('div', { className: 'sub', textContent: `by ${rec.artist}` }) : null,
      el('div', { className: 'sub', textContent: sub }),
      el('label', { className: 'keep' }, box, 'Keep'),
    ),
  );
  return root;
}

function renderPulled() {
  const titles = savedTitles();
  $('pull-grid').replaceChildren(...pulled.map((rec) =>
    card(rec, titles.has(rec.title), (v) => (v ? keep(rec) : unkeep(rec.title)))));
}

function renderSaved() {
  const grid = $('saved-grid');
  if (!saved.length) {
    grid.replaceChildren();
    $('saved-status').textContent = 'Nothing saved yet. Pull some images and tick the ones you like.';
    return;
  }
  $('saved-status').textContent = '';
  // Newest first. Unticking removes on the next render, so a misclick can be undone.
  grid.replaceChildren(...[...saved].reverse().map((rec) =>
    card(rec, true, (v) => (v ? keep(rec) : unkeep(rec.title)))));
}

function showView(name) {
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.view === name);
  $('view-pull').hidden = name !== 'pull';
  $('view-saved').hidden = name !== 'saved';
  if (name === 'saved') renderSaved();
  else renderPulled();
}

// ---------- downloads ----------

function saveBlob(blob, filename) {
  const a = el('a', { href: URL.createObjectURL(blob), download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

const stamp = () => new Date().toISOString().slice(0, 10);

function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildCsv(records, fileNames = new Map(), errors = new Map()) {
  const header = ['#', 'File in zip', 'Title', 'Commons page', 'Author', 'License', 'License URL',
    'Description', 'Original URL', 'Original size', 'Saved at', 'Note'];
  const rows = records.map((r, i) => [
    i + 1, fileNames.get(r.title) || '', r.title.replace(/^File:/, ''), r.pageUrl, r.artist,
    r.license, r.licenseUrl, r.description, r.originalUrl,
    r.width ? `${r.width}x${r.height}` : '', r.savedAt || '', errors.get(r.title) || '',
  ]);
  // BOM so Excel reads UTF-8 correctly.
  return '﻿' + [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n');
}

function safeFileName(title, url, index) {
  const ext = (url.split('/').pop().match(/\.([a-z0-9]{2,5})$/i) || [, 'jpg'])[1].toLowerCase();
  const base = title.replace(/^File:/, '').replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').slice(0, 120).trim();
  return `${String(index + 1).padStart(3, '0')} - ${base}.${ext}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Commons throttles thumbnail generation with 429s; back off and retry.
async function fetchWithRetry(url, attempts = 4) {
  for (let i = 0; ; i++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (res.ok) return res;
    res.body?.cancel(); // release the connection before retrying
    if ((res.status !== 429 && res.status < 500) || i >= attempts - 1) {
      throw new Error(res.status === 429 ? 'rate limited by Wikimedia (HTTP 429)' : `HTTP ${res.status}`);
    }
    await sleep(1000 * 2 ** i);
  }
}

async function downloadZip() {
  if (!saved.length) return;
  if (typeof JSZip === 'undefined') {
    alert('The zip library failed to load. Check your connection and reload.');
    return;
  }
  const size = $('dl-size').value;
  if (size === 'original') {
    const total = saved.reduce((s, r) => s + (r.bytes || 0), 0);
    if (!confirm(`Original files total about ${formatBytes(total)}. Continue?`)) return;
  }

  const buttons = [$('dl-zip'), $('dl-csv')];
  buttons.forEach((b) => (b.disabled = true));
  const status = $('saved-status');
  try {
    status.textContent = 'Looking up download links…';
    const records = [...saved];
    const urls = await resolveDownloadUrls(records, size);
    // Wikimedia throttles bulk downloads of originals, so keep a 1920px fallback.
    const fallbacks = size === 'original' ? await resolveDownloadUrls(records, '1920') : new Map();
    const zip = new JSZip();
    const fileNames = new Map();
    const errors = new Map();
    let done = 0;
    let next = 0;

    async function grab(rec, url, i, attempts) {
      const res = await fetchWithRetry(url, attempts);
      const name = safeFileName(rec.title, url, i);
      zip.file(name, await res.arrayBuffer());
      fileNames.set(rec.title, name);
    }

    async function worker() {
      while (next < records.length) {
        const i = next++;
        const rec = records[i];
        const url = urls.get(rec.title);
        const fallback = fallbacks.get(rec.title);
        try {
          if (!url) throw new Error('file no longer on Commons');
          try {
            await grab(rec, url, i, fallback && fallback !== url ? 2 : 4);
          } catch (err) {
            if (!fallback || fallback === url) throw err;
            await grab(rec, fallback, i, 4);
            errors.set(rec.title, `original unavailable (${err.message}); saved 1920px version`);
          }
        } catch (err) {
          errors.set(rec.title, err.message);
        }
        done++;
        status.textContent = `Downloading ${done} / ${records.length}…`;
      }
    }
    await Promise.all(Array.from({ length: DOWNLOAD_CONCURRENCY }, worker));

    zip.file('images.csv', buildCsv(records, fileNames, errors));
    status.textContent = 'Building zip…';
    const blob = await zip.generateAsync({ type: 'blob' });
    saveBlob(blob, `random-images-${stamp()}.zip`);
    const failed = records.length - fileNames.size;
    status.textContent = `Done. ${fileNames.size} images plus images.csv.`
      + (failed ? ` ${failed} failed.` : '')
      + (errors.size ? ' See the "Note" column in images.csv for details.' : '');
  } catch (err) {
    status.textContent = `Download failed: ${err.message}`;
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

// ---------- wiring ----------

$('pull-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const count = Math.max(1, Math.min(200, parseInt($('pull-count').value, 10) || 25));
  const btn = $('pull-btn');
  const status = $('pull-status');
  btn.disabled = true;
  status.textContent = 'Fetching…';
  try {
    pulled = await fetchRandomImages(count, (n) => (status.textContent = `Fetching… ${n} / ${count}`));
    status.textContent = pulled.length < count
      ? `Got ${pulled.length} images (fewer than asked; try again for more).`
      : `${pulled.length} random images.`;
    renderPulled();
  } catch (err) {
    status.textContent = `Could not fetch images: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => showView(tab.dataset.view));
}

$('dl-zip').addEventListener('click', downloadZip);

$('dl-csv').addEventListener('click', () => {
  if (!saved.length) return;
  saveBlob(new Blob([buildCsv(saved)], { type: 'text/csv;charset=utf-8' }), `random-images-${stamp()}.csv`);
});

$('export-json').addEventListener('click', () => {
  saveBlob(new Blob([JSON.stringify(saved, null, 2)], { type: 'application/json' }),
    `random-images-${stamp()}.json`);
});

$('import-json').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const list = JSON.parse(await file.text());
    if (!Array.isArray(list)) throw new Error('expected a list');
    const have = savedTitles();
    const added = list.filter((r) => r && r.title && r.pageUrl && r.thumbUrl && !have.has(r.title));
    saved.push(...added);
    persist();
    renderSaved();
    $('saved-status').textContent = `Imported ${added.length} new image(s).`;
  } catch (err) {
    alert(`Could not import: ${err.message}`);
  }
});

$('clear-saved').addEventListener('click', () => {
  if (!saved.length || !confirm(`Remove all ${saved.length} saved images from this browser?`)) return;
  saved = [];
  persist();
  renderSaved();
});

persist();
