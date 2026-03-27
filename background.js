// background.js — Page Archiver crawl engine (Manifest V3 service worker)
// HTML parsing is delegated to offscreen.js because DOMParser is unavailable
// in service workers.

// ── State ─────────────────────────────────────────────────────────────────────

let crawlState     = null;
let stopFlag       = false;
let keepAliveId    = null;
let offscreenReady = false;

// ── Message handler ───────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Messages addressed to the offscreen doc are not for us
  if (msg.target === 'offscreen') return false;

  if (msg.action === 'startCrawl') {
    if (crawlState?.status === 'running') {
      sendResponse({ error: 'Already running' });
      return;
    }
    stopFlag = false;
    runCrawl(msg.config).catch(console.error);
    sendResponse({ queued: true });
    return;
  }

  if (msg.action === 'stop') {
    stopFlag = true;
    sendResponse({ success: true });
    return;
  }

  if (msg.action === 'getStatus') {
    sendResponse(statusSnapshot());
    return;
  }
});

// ── Entry point ───────────────────────────────────────────────────────────────

async function runCrawl(config) {
  const { startUrl, baseDir, maxDepth, sameDomainOnly, stripScripts, includeCss } = config;

  crawlState = {
    status:           'running',
    config,
    visited:          new Set(),
    imageMap:         new Map(),   // canonicalImgUrl → savedFilename | null
    cssMap:           new Map(),   // canonicalCssUrl  → savedFilename | null
    pagesDownloaded:  0,
    imagesDownloaded: 0,
    cssDownloaded:    0,
    errors:           [],
    currentUrl:       startUrl,
  };

  startKeepAlive();
  broadcast();

  try {
    await ensureOffscreenDocument();

    const startDomain = new URL(startUrl).hostname;
    await crawlPage(startUrl, 0, {
      baseDir, maxDepth, sameDomainOnly, stripScripts, includeCss,
      startDomain, isRoot: true, tabId: config.tabId,
    });

    if (!stopFlag) await generateIndexFile(config.startUrl, baseDir, crawlState);

    crawlState.status = stopFlag ? 'stopped' : 'complete';
  } catch (err) {
    crawlState.status = 'error';
    crawlState.errors.push(err.message);
  } finally {
    stopKeepAlive();
    closeOffscreenDocument();
    broadcast();
  }
}

// ── Page crawler ──────────────────────────────────────────────────────────────

async function crawlPage(url, depth, opts) {
  if (stopFlag) return;

  const normUrl = normalizePageUrl(url);
  if (crawlState.visited.has(normUrl)) return;
  crawlState.visited.add(normUrl);
  crawlState.currentUrl = normUrl;
  broadcast();

  const { baseDir, maxDepth, sameDomainOnly, stripScripts, includeCss, startDomain, isRoot, tabId } = opts;

  // ── Fetch ───────────────────────────────────────────────────────
  // Root page: read from the live tab DOM so authentication is handled
  // transparently — the tab is already logged in and has rendered the page.
  // Linked pages: fetch with session cookies so protected sub-pages work too.
  let html, resolvedUrl;
  try {
    if (isRoot && tabId) {
      const result = await getTabHtml(tabId);
      html        = result.html;
      resolvedUrl = result.url;
    } else {
      // credentials:'include' sends the user's cookies — extension host_permissions
      // allow cross-origin credentialed requests, bypassing CORS restrictions.
      const resp = await fetch(normUrl, { credentials: 'include' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const ct = resp.headers.get('content-type') || '';
      if (!ct.includes('text/html')) return;
      resolvedUrl = resp.url;
      html        = await resp.text();
    }
  } catch (err) {
    pushError(`Fetch failed [${shortUrl(normUrl)}]: ${err.message}`);
    return;
  }

  const baseUrl  = resolvedUrl || normUrl;
  const htmlPath = pageToLocalPath(isRoot ? normUrl : baseUrl, baseDir, isRoot);

  // ── Parse via offscreen document ────────────────────────────────
  let processed;
  try {
    processed = await parseViaOffscreen(html, baseUrl, {
      stripScripts, depth, maxDepth, sameDomainOnly, startDomain,
    });
  } catch (err) {
    pushError(`Parse failed [${shortUrl(normUrl)}]: ${err.message}`);
    return;
  }

  const { imageUrls, cssUrls, linkUrls } = processed;
  let finalHtml = processed.html;

  // ── Compute relative prefix for assets ─────────────────────────
  // e.g. depth 0 → "", depth 1 → "../", depth 2 → "../../"
  const prefix = '../'.repeat(pathDepth(htmlPath));

  // ── Download images, replace __IMG_N__ placeholders ────────────
  for (let i = 0; i < imageUrls.length; i++) {
    if (stopFlag) break;
    const name  = await fetchAndSaveImage(imageUrls[i], baseDir);
    const local = name ? `${prefix}images/${name}` : imageUrls[i]; // fallback: keep original
    finalHtml   = replaceAll(finalHtml, `__IMG_${i}__`, local);
  }

  // ── Handle CSS placeholders ─────────────────────────────────────
  for (let i = 0; i < cssUrls.length; i++) {
    if (stopFlag) break;
    let local;
    if (includeCss) {
      const name = await fetchAndSaveCss(cssUrls[i], baseDir);
      local = name ? `${prefix}css/${name}` : cssUrls[i];
    } else {
      local = cssUrls[i]; // restore original remote URL
    }
    finalHtml = replaceAll(finalHtml, `__CSS_${i}__`, local);
  }

  // ── Save HTML ───────────────────────────────────────────────────
  try {
    await saveText(finalHtml, htmlPath, 'text/html;charset=utf-8');
    crawlState.pagesDownloaded++;
    broadcast();
  } catch (err) {
    pushError(`Save failed [${shortUrl(normUrl)}]: ${err.message}`);
  }

  // ── Recurse ─────────────────────────────────────────────────────
  for (const link of linkUrls) {
    if (stopFlag) break;
    if (!crawlState.visited.has(normalizePageUrl(link))) {
      await crawlPage(link, depth + 1, { ...opts, isRoot: false });
    }
  }
}

// ── Offscreen document ────────────────────────────────────────────────────────

async function ensureOffscreenDocument() {
  if (offscreenReady) return;

  // Chrome 116+ — check whether one already exists (e.g. after SW restart)
  try {
    const ctxs = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    if (ctxs.length > 0) { offscreenReady = true; return; }
  } catch {}

  await chrome.offscreen.createDocument({
    url:           'offscreen.html',
    reasons:       ['DOM_PARSER'],
    justification: 'Parse fetched HTML to extract and rewrite image/link URLs',
  });
  offscreenReady = true;
}

function closeOffscreenDocument() {
  if (!offscreenReady) return;
  chrome.offscreen.closeDocument().catch(() => {});
  offscreenReady = false;
}

function parseViaOffscreen(html, baseUrl, options) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(
      { target: 'offscreen', action: 'processHtml', html, baseUrl, options },
      (response) => {
        if (chrome.runtime.lastError) {
          return reject(new Error(chrome.runtime.lastError.message));
        }
        if (!response?.ok) {
          return reject(new Error(response?.error || 'Offscreen processing failed'));
        }
        resolve(response);
      }
    );
  });
}

// ── Tab DOM reader ────────────────────────────────────────────────────────────

/**
 * Reads the HTML from the already-loaded tab using chrome.scripting.
 * This handles authenticated pages (the tab is already logged in),
 * captures the rendered DOM (including any JS-driven content), and
 * avoids an unnecessary network round-trip for the root page.
 */
async function getTabHtml(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => ({
      html: '<!DOCTYPE html>\n' + document.documentElement.outerHTML,
      url:  document.URL,
    }),
  });
  return result;
}

// ── Image downloading ─────────────────────────────────────────────────────────

async function fetchAndSaveImage(imgUrl, baseDir) {
  const key = canonicalAssetUrl(imgUrl);
  if (crawlState.imageMap.has(key)) return crawlState.imageMap.get(key);

  let filename = deriveFilename(imgUrl);
  filename     = uniqueFilename(filename, new Set(crawlState.imageMap.values()));

  try {
    const resp = await fetch(imgUrl, { credentials: 'include' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

    // If the server returned HTML, we got redirected to an auth/error page.
    // Saving it would produce a .html file, not a real image — bail out.
    const ct = resp.headers.get('content-type') || '';
    if (ct.includes('text/html')) {
      throw new Error(`server returned HTML (auth redirect?) — image skipped`);
    }

    const blob = await resp.blob();

    // Always derive extension from actual content-type so Chrome can't
    // override the filename extension with a mismatched type.
    const ext = mimeToExt(blob.type);
    if (ext) filename = stripExt(filename) + ext;
    else if (!hasKnownImageExt(filename)) filename += '.bin';

    await saveBlob(blob, `${baseDir}/images/${filename}`);
    crawlState.imageMap.set(key, filename);
    crawlState.imagesDownloaded++;
    broadcast();
    return filename;
  } catch (err) {
    pushError(`Image failed [${shortUrl(imgUrl)}]: ${err.message}`);
    crawlState.imageMap.set(key, null);
    return null;
  }
}

// ── CSS downloading ───────────────────────────────────────────────────────────

async function fetchAndSaveCss(cssUrl, baseDir) {
  const key = canonicalAssetUrl(cssUrl);
  if (crawlState.cssMap.has(key)) return crawlState.cssMap.get(key);

  let filename = deriveFilename(cssUrl);
  if (!filename.toLowerCase().endsWith('.css')) filename += '.css';
  filename = uniqueFilename(filename, new Set(crawlState.cssMap.values()));

  try {
    const resp = await fetch(cssUrl, { credentials: 'include' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const text = await resp.text();
    // Known limitation: url() references inside CSS are not rewritten.
    await saveText(text, `${baseDir}/css/${filename}`, 'text/css;charset=utf-8');
    crawlState.cssMap.set(key, filename);
    crawlState.cssDownloaded++;
    broadcast();
    return filename;
  } catch (err) {
    pushError(`CSS failed [${shortUrl(cssUrl)}]: ${err.message}`);
    crawlState.cssMap.set(key, null);
    return null;
  }
}

// ── Index file ────────────────────────────────────────────────────────────────

async function generateIndexFile(startUrl, baseDir, state) {
  const date   = new Date().toISOString().slice(0, 10);
  const domain = new URL(startUrl).hostname;

  const lines = [
    `# Archive: ${domain}`,
    '',
    `- **Archived:** ${date}`,
    `- **Source:** ${startUrl}`,
    `- **Pages:** ${state.pagesDownloaded}`,
    `- **Images:** ${state.imagesDownloaded}`,
  ];

  if (state.cssDownloaded > 0) lines.push(`- **Stylesheets:** ${state.cssDownloaded}`);
  lines.push('', '## Pages', '');

  const normStart = normalizePageUrl(startUrl);
  for (const url of state.visited) {
    const isRoot  = url === normStart;
    const local   = pageToLocalPath(url, baseDir, isRoot);
    const relPath = local.slice(baseDir.length + 1);
    const label   = (() => { try { return new URL(url).pathname || '/'; } catch { return url; } })();
    lines.push(`- [\`${label}\`](${relPath}) — <${url}>`);
  }

  if (state.errors.length > 0) {
    lines.push('', '## Errors', '');
    state.errors.forEach(e => lines.push(`- ${e}`));
  }

  lines.push('', '---', '_Generated by Page Archiver._', '');
  await saveText(lines.join('\n'), `${baseDir}/_index.md`, 'text/markdown;charset=utf-8');
}

// ── Download helpers ──────────────────────────────────────────────────────────

async function saveText(text, filename, mimeType = 'text/plain;charset=utf-8') {
  return saveBlob(new Blob([text], { type: mimeType }), filename);
}

/**
 * Converts a Blob to a base64 data URL.
 * URL.createObjectURL is unavailable in MV3 service workers, so we use
 * arrayBuffer() + btoa() which are both available.
 */
async function blobToDataUrl(blob) {
  const buf    = await blob.arrayBuffer();
  const bytes  = new Uint8Array(buf);
  const chunks = [];
  // Process in 8 KB chunks to avoid spreading a huge array onto the call stack
  for (let i = 0; i < bytes.length; i += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(chunks.join(''))}`;
}

/**
 * Downloads a Blob to ~/Downloads/<filename> and waits for completion.
 * TIP: Disable "Ask where to save each file" in chrome://settings/downloads
 * for silent downloads — otherwise Chrome prompts for every single file.
 */
async function saveBlob(blob, filename) {
  const dataUrl = await blobToDataUrl(blob);

  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      { url: dataUrl, filename, saveAs: false, conflictAction: 'overwrite' },
      (downloadId) => {
        if (chrome.runtime.lastError || downloadId == null) {
          return reject(new Error(chrome.runtime.lastError?.message ?? 'Download did not start'));
        }

        const onChange = (delta) => {
          if (delta.id !== downloadId) return;
          const st = delta.state?.current;
          if (st === 'complete') {
            chrome.downloads.onChanged.removeListener(onChange);
            resolve();
          } else if (st === 'interrupted') {
            chrome.downloads.onChanged.removeListener(onChange);
            reject(new Error(`Interrupted: ${delta.error?.current ?? 'unknown'}`));
          }
        };

        chrome.downloads.onChanged.addListener(onChange);
      }
    );
  });
}

// ── Path utilities ────────────────────────────────────────────────────────────

function pageToLocalPath(url, baseDir, isRoot) {
  if (isRoot) return `${baseDir}/index.html`;
  try {
    const parsed = new URL(url);
    let path     = parsed.pathname.replace(/^\//, '').replace(/\/$/, '');
    if (!path) return `${baseDir}/index.html`;
    const parts  = path.split('/').map(p => sanitize(decodeURISafe(p))).filter(Boolean);
    if (!parts.length) return `${baseDir}/index.html`;
    const last   = parts[parts.length - 1];
    const ext    = last.includes('.') ? last.split('.').pop().toLowerCase() : '';
    if (['html', 'htm', 'php', 'asp', 'aspx'].includes(ext)) {
      return `${baseDir}/${parts.join('/')}`;
    }
    return `${baseDir}/${parts.join('/')}/index.html`;
  } catch {
    return `${baseDir}/page-${Date.now()}/index.html`;
  }
}

/** Number of directory levels between baseDir root and the HTML file. */
function pathDepth(htmlLocalPath) {
  return htmlLocalPath.split('/').length - 2;
}

// ── Filename utilities ────────────────────────────────────────────────────────

function deriveFilename(url) {
  try {
    const raw = new URL(url).pathname.split('/').filter(Boolean).pop() || 'asset';
    return sanitize(decodeURISafe(raw)) || 'asset';
  } catch { return 'asset'; }
}

function uniqueFilename(filename, usedSet) {
  let unique = filename, n = 1;
  while (usedSet.has(unique)) unique = bumpFilename(filename, n++);
  return unique;
}

function bumpFilename(filename, n) {
  const dot = filename.lastIndexOf('.');
  return dot > 0
    ? `${filename.slice(0, dot)}_${n}${filename.slice(dot)}`
    : `${filename}_${n}`;
}

function stripExt(filename) {
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(0, dot) : filename;
}

function hasKnownImageExt(filename) {
  const ext = (filename.split('.').pop() || '').toLowerCase();
  return ['jpg','jpeg','png','gif','webp','svg','ico','bmp','tiff','avif','heic'].includes(ext);
}

function sanitize(name) {
  return name
    .replace(/[<>:"/\\|?*\x00-\x1f\x80-\x9f]/g, '_')
    .replace(/^\.+/, '_')
    .replace(/\s+/g, '_')
    .slice(0, 100) || 'asset';
}

function decodeURISafe(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function canonicalAssetUrl(url) {
  try { const u = new URL(url); return `${u.origin}${u.pathname}`; }
  catch { return url.split('?')[0].split('#')[0]; }
}

function normalizePageUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    if (u.pathname !== '/' && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
    return u.href;
  } catch { return url.split('#')[0]; }
}

function mimeToExt(mime) {
  return ({
    'image/jpeg':               '.jpg',
    'image/jpg':                '.jpg',
    'image/png':                '.png',
    'image/gif':                '.gif',
    'image/webp':               '.webp',
    'image/svg+xml':            '.svg',
    'image/svg':                '.svg',
    'text/xml':                 '.svg',   // some servers serve SVGs as text/xml
    'application/xml':          '.svg',   // or application/xml
    'image/x-icon':             '.ico',
    'image/vnd.microsoft.icon': '.ico',
    'image/bmp':                '.bmp',
    'image/tiff':               '.tiff',
    'image/avif':               '.avif',
  })[mime.split(';')[0].trim().toLowerCase()] || '';
}

// ── String utility ────────────────────────────────────────────────────────────

/** replaceAll polyfill — String.prototype.replaceAll needs ES2021 */
function replaceAll(str, search, replacement) {
  return str.split(search).join(replacement);
}

// ── Status ────────────────────────────────────────────────────────────────────

function statusSnapshot() {
  if (!crawlState) return null;
  return {
    status:           crawlState.status,
    config:           crawlState.config,
    pagesVisited:     crawlState.visited.size,
    pagesDownloaded:  crawlState.pagesDownloaded,
    imagesDownloaded: crawlState.imagesDownloaded,
    cssDownloaded:    crawlState.cssDownloaded,
    currentUrl:       crawlState.currentUrl,
    errors:           crawlState.errors.slice(-20),
  };
}

function broadcast() {
  chrome.runtime.sendMessage({ action: 'statusUpdate', data: statusSnapshot() })
    .catch(() => {}); // popup may be closed — that's fine
}

function pushError(msg) {
  crawlState.errors.push(msg);
  console.warn('[PageArchiver]', msg);
}

function shortUrl(url) {
  return url.length > 60 ? url.slice(0, 57) + '…' : url;
}

// ── Keep-alive ────────────────────────────────────────────────────────────────

function startKeepAlive() {
  keepAliveId = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20_000);
}

function stopKeepAlive() {
  clearInterval(keepAliveId);
  keepAliveId = null;
}
