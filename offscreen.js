// offscreen.js — DOM parser context for Page Archiver
// Runs as a hidden Chrome offscreen document so DOMParser is available.

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'offscreen') return false;

  if (msg.action === 'processHtml') {
    try {
      sendResponse({ ok: true, ...processHtml(msg.html, msg.baseUrl, msg.options) });
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
    return true;
  }

  return false;
});

/**
 * Parses raw HTML, strips unwanted nodes, replaces all asset URLs with
 * numbered placeholders (__IMG_N__, __CSS_N__), and extracts outbound links.
 *
 * background.js downloads each asset, then string-replaces placeholders
 * with local relative paths before saving the HTML file.
 */
function processHtml(html, baseUrl, options) {
  const {
    stripScripts   = true,
    depth          = 0,
    maxDepth       = 0,
    sameDomainOnly = true,
    startDomain    = '',
  } = options;

  const parser = new DOMParser();
  const doc    = parser.parseFromString(html, 'text/html');

  // Remove <base> — we manage all relative paths ourselves
  doc.querySelectorAll('base').forEach(el => el.remove());

  if (stripScripts) {
    doc.querySelectorAll('script, noscript').forEach(el => el.remove());
  }

  // ── Shared placeholder registry ──────────────────────────────────────────
  // Deduplication: same URL on the same page reuses the same placeholder.
  const imageUrls     = [];
  const imageIndexMap = new Map(); // absUrl (no-frag) → index

  function placeholder(rawVal, keepFragment = false) {
    if (!rawVal || rawVal.startsWith('data:')) return null;
    try {
      // Separate fragment from file URL (used for SVG sprites: file.svg#icon)
      const fragIdx  = rawVal.indexOf('#');
      const rawFile  = fragIdx > 0 ? rawVal.slice(0, fragIdx) : rawVal;
      const fragment = keepFragment && fragIdx > 0 ? rawVal.slice(fragIdx) : '';

      const abs = new URL(rawFile, baseUrl).href;
      if (!abs.startsWith('http')) return null;

      if (!imageIndexMap.has(abs)) {
        imageIndexMap.set(abs, imageUrls.length);
        imageUrls.push(abs);
      }
      return `__IMG_${imageIndexMap.get(abs)}__${fragment}`;
    } catch { return null; }
  }

  // ── <img src> ─────────────────────────────────────────────────────────────
  doc.querySelectorAll('img[src]').forEach(img => {
    const ph = placeholder(img.getAttribute('src'));
    if (ph) img.setAttribute('src', ph);
    img.removeAttribute('srcset');
  });

  // ── Lazy-loaded images ────────────────────────────────────────────────────
  // Sites defer real src using data-* attributes to avoid loading off-screen images.
  const LAZY_ATTRS = ['data-src', 'data-lazy-src', 'data-lazy', 'data-original',
                      'data-image', 'data-bg', 'data-background-image'];
  LAZY_ATTRS.forEach(attr => {
    doc.querySelectorAll(`[${attr}]`).forEach(el => {
      const ph = placeholder(el.getAttribute(attr));
      if (!ph) return;
      el.setAttribute(attr, ph);
      // Also promote to src/style so the image is visible when offline
      const tag = el.tagName.toLowerCase();
      if ((tag === 'img' || tag === 'source') && !el.getAttribute('src')) {
        el.setAttribute('src', ph);
      }
    });
  });

  // ── <picture><source> ─────────────────────────────────────────────────────
  doc.querySelectorAll('picture source').forEach(src => {
    const ph = placeholder(src.getAttribute('src'));
    if (ph) src.setAttribute('src', ph); else src.removeAttribute('src');
    src.removeAttribute('srcset');
  });

  // ── SVG <use xlink:href> / <use href> (sprite sheets) ────────────────────
  // Pattern: <use href="icons.svg#icon-name"> or <use xlink:href="...#...">
  // We download the SVG file and keep the fragment so the icon still resolves.
  doc.querySelectorAll('use').forEach(use => {
    for (const attr of ['href', 'xlink:href']) {
      const val = use.getAttribute(attr);
      if (!val) continue;
      const ph = placeholder(val, /*keepFragment=*/true);
      if (ph) use.setAttribute(attr, ph);
    }
  });

  // ── <svg><image href> / <svg><image xlink:href> ───────────────────────────
  doc.querySelectorAll('image').forEach(svgImg => {
    for (const attr of ['href', 'xlink:href']) {
      const val = svgImg.getAttribute(attr);
      if (!val) continue;
      const ph = placeholder(val);
      if (ph) svgImg.setAttribute(attr, ph);
    }
  });

  // ── Favicons and apple-touch icons ────────────────────────────────────────
  doc.querySelectorAll('link[rel*="icon"][href]').forEach(link => {
    const ph = placeholder(link.getAttribute('href'));
    if (ph) link.setAttribute('href', ph);
  });

  // ── OG / Twitter card images ──────────────────────────────────────────────
  doc.querySelectorAll(
    'meta[property="og:image"][content], meta[name="twitter:image"][content]'
  ).forEach(meta => {
    const ph = placeholder(meta.getAttribute('content'));
    if (ph) meta.setAttribute('content', ph);
  });

  // ── <video poster> ────────────────────────────────────────────────────────
  doc.querySelectorAll('video[poster]').forEach(video => {
    const ph = placeholder(video.getAttribute('poster'));
    if (ph) video.setAttribute('poster', ph);
  });

  // ── <input type="image"> ──────────────────────────────────────────────────
  doc.querySelectorAll('input[type="image"][src]').forEach(input => {
    const ph = placeholder(input.getAttribute('src'));
    if (ph) input.setAttribute('src', ph);
  });

  // ── Inline style= attribute url() ────────────────────────────────────────
  doc.querySelectorAll('[style]').forEach(el => {
    const style = el.getAttribute('style') || '';
    if (!style.includes('url(')) return;
    el.setAttribute('style', replaceCssUrls(style, baseUrl, placeholder));
  });

  // ── Inline <style> block url() (background images, etc.) ─────────────────
  // Skips @font-face blocks — fonts aren't useful for the Claude-context use case
  // and bloat the archive with dozens of large binary files.
  doc.querySelectorAll('style').forEach(styleEl => {
    if (!styleEl.textContent?.includes('url(')) return;
    styleEl.textContent = replaceCssUrls(
      stripFontFaceUrls(styleEl.textContent),
      baseUrl,
      placeholder
    );
  });

  // ── CSS <link rel="stylesheet"> ──────────────────────────────────────────
  const cssUrls = [];
  doc.querySelectorAll('link[rel="stylesheet"][href]').forEach(link => {
    const href = link.getAttribute('href');
    if (!href || href.startsWith('data:')) return;
    try {
      const abs = new URL(href, baseUrl).href;
      if (!abs.startsWith('http')) return;
      link.setAttribute('href', `__CSS_${cssUrls.length}__`);
      cssUrls.push(abs);
    } catch {}
  });

  // ── Outbound link extraction ──────────────────────────────────────────────
  const linkUrls = [];
  if (depth < maxDepth) {
    const seen = new Set();
    doc.querySelectorAll('a[href]').forEach(a => {
      try {
        const href = a.getAttribute('href') || '';
        if (/^(#|mailto:|tel:|javascript:|data:)/i.test(href)) return;
        const abs  = new URL(href, baseUrl).href;
        if (!abs.startsWith('http')) return;
        const norm = normalizeUrl(abs);
        if (sameDomainOnly && new URL(norm).hostname !== startDomain) return;
        if (!seen.has(norm)) { seen.add(norm); linkUrls.push(norm); }
      } catch {}
    });
  }

  return {
    html:      '<!DOCTYPE html>\n' + doc.documentElement.outerHTML,
    imageUrls,
    cssUrls,
    linkUrls,
    title:     doc.title,
  };
}

// ── CSS url() helpers ─────────────────────────────────────────────────────────

/**
 * Replaces every url(...) reference in a CSS string with an __IMG_N__ placeholder.
 * `placeholderFn` is the shared registry function from processHtml.
 */
function replaceCssUrls(css, baseUrl, placeholderFn) {
  // Matches: url("..."), url('...'), url(...)
  return css.replace(/url\(\s*(['"]?)([^'")\s]+)\1\s*\)/g, (match, _quote, rawUrl) => {
    if (rawUrl.startsWith('data:')) return match;
    try {
      const abs = new URL(rawUrl, baseUrl).href;
      if (!abs.startsWith('http')) return match;
      const ph = placeholderFn(rawUrl);
      return ph ? `url(${ph})` : match;
    } catch { return match; }
  });
}

/**
 * Blanks out url() references inside @font-face blocks so they are not
 * treated as images to download.
 */
function stripFontFaceUrls(css) {
  return css.replace(/@font-face\s*\{[^}]*\}/gi, block =>
    block.replace(/url\([^)]+\)/g, 'url(data:,)')
  );
}

// ── URL normalisation ─────────────────────────────────────────────────────────

function normalizeUrl(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    if (u.pathname !== '/' && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
    return u.href;
  } catch { return url.split('#')[0]; }
}
