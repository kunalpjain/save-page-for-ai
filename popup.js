// popup.js — Page Archiver UI controller

let currentTab = null;

// ── Init ──────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
  // Get active tab info
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab;

  const title = tab.title || 'archive';
  document.getElementById('page-title').textContent = title;
  document.getElementById('page-url').textContent = tab.url || '';
  document.getElementById('dir-name').value = sanitizeDirName(title);

  // Sync range ↔ number inputs
  const depthRange = document.getElementById('depth-range');
  const depthNum   = document.getElementById('depth');
  depthRange.addEventListener('input', () => { depthNum.value = depthRange.value; });
  depthNum.addEventListener('input', () => {
    const v = Math.max(0, Math.min(5, parseInt(depthNum.value) || 0));
    depthNum.value = v;
    depthRange.value = v;
  });

  // Buttons
  document.getElementById('start-btn').addEventListener('click', startCrawl);
  document.getElementById('stop-btn').addEventListener('click', stopCrawl);
  document.getElementById('reset-btn').addEventListener('click', resetToSetup);
  document.getElementById('stopped-reset-btn').addEventListener('click', resetToSetup);
  document.getElementById('error-reset-btn').addEventListener('click', resetToSetup);

  // Restore saved options
  restoreOptions();

  // Listen for status updates from background
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.action === 'statusUpdate') handleStatusUpdate(msg.data);
  });

  // Check if a crawl is already running
  try {
    const status = await chrome.runtime.sendMessage({ action: 'getStatus' });
    if (status?.status === 'running') showProgressView(status);
  } catch (_) {}
});

// ── Options persistence ───────────────────────────────────────────────────────

function restoreOptions() {
  chrome.storage.local.get(['sameDomain', 'stripScripts', 'includeCss', 'depth'], (opts) => {
    if (opts.sameDomain    !== undefined) document.getElementById('same-domain').checked    = opts.sameDomain;
    if (opts.stripScripts  !== undefined) document.getElementById('strip-scripts').checked  = opts.stripScripts;
    if (opts.includeCss    !== undefined) document.getElementById('include-css').checked    = opts.includeCss;
    if (opts.depth         !== undefined) {
      document.getElementById('depth').value       = opts.depth;
      document.getElementById('depth-range').value = opts.depth;
    }
  });
}

function saveOptions(config) {
  chrome.storage.local.set({
    sameDomain:   config.sameDomainOnly,
    stripScripts: config.stripScripts,
    includeCss:   config.includeCss,
    depth:        config.maxDepth,
  });
}

// ── Actions ───────────────────────────────────────────────────────────────────

async function startCrawl() {
  const dirName = document.getElementById('dir-name').value.trim();
  if (!dirName) {
    document.getElementById('dir-name').focus();
    document.getElementById('dir-name').style.borderColor = '#ea4335';
    setTimeout(() => { document.getElementById('dir-name').style.borderColor = ''; }, 1500);
    return;
  }

  const config = {
    startUrl:      currentTab.url,
    tabId:         currentTab.id,
    pageTitle:     currentTab.title || dirName,
    baseDir:       dirName,
    maxDepth:      parseInt(document.getElementById('depth').value) || 0,
    sameDomainOnly: document.getElementById('same-domain').checked,
    stripScripts:  document.getElementById('strip-scripts').checked,
    includeCss:    document.getElementById('include-css').checked,
  };

  saveOptions(config);
  showProgressView({ status: 'running', pagesDownloaded: 0, imagesDownloaded: 0, cssDownloaded: 0 });

  try {
    await chrome.runtime.sendMessage({ action: 'startCrawl', config });
  } catch (e) {
    showError(e.message || 'Failed to start crawl');
  }
}

async function stopCrawl() {
  try {
    await chrome.runtime.sendMessage({ action: 'stop' });
  } catch (_) {}
}

function resetToSetup() {
  showView('setup-view');
}

// ── Views ─────────────────────────────────────────────────────────────────────

function showView(id) {
  document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'));
  document.getElementById(id).classList.remove('hidden');
}

function showProgressView(status) {
  showView('progress-view');
  updateProgressView(status);
}

function updateProgressView(status) {
  if (!status) return;
  document.getElementById('stat-pages').textContent  = `Pages: ${status.pagesDownloaded || 0}`;
  document.getElementById('stat-images').textContent = `Images: ${status.imagesDownloaded || 0}`;

  const errEl = document.getElementById('stat-errors');
  const errCount = status.errors?.length || 0;
  if (errCount > 0) {
    errEl.textContent = `${errCount} error${errCount > 1 ? 's' : ''}`;
    errEl.classList.remove('hidden');
  }

  if (status.currentUrl) {
    const el = document.getElementById('current-url');
    try {
      const u = new URL(status.currentUrl);
      el.textContent = u.hostname + u.pathname;
    } catch {
      el.textContent = status.currentUrl;
    }
    el.title = status.currentUrl;
  }
}

function showComplete(status) {
  showView('complete-view');

  const dir = status.config?.baseDir || 'archive';
  document.getElementById('save-path').textContent = `~/Downloads/${dir}/`;

  const pages  = status.pagesDownloaded  || 0;
  const images = status.imagesDownloaded || 0;
  const css    = status.cssDownloaded    || 0;
  const parts  = [`${pages} page${pages !== 1 ? 's' : ''}`, `${images} image${images !== 1 ? 's' : ''}`];
  if (css > 0) parts.push(`${css} stylesheet${css !== 1 ? 's' : ''}`);
  document.getElementById('complete-stats').textContent = parts.join(' · ');

  const errors = status.errors || [];
  const errEl  = document.getElementById('error-summary');
  if (errors.length > 0) {
    errEl.classList.remove('hidden');
    errEl.innerHTML = `<strong>${errors.length} error(s):</strong><br>` +
      errors.slice(0, 8).map(e => escapeHtml(e)).join('<br>');
  }
}

function showStopped(status) {
  showView('stopped-view');
  const pages  = status.pagesDownloaded  || 0;
  const images = status.imagesDownloaded || 0;
  document.getElementById('stopped-stats').textContent =
    `Saved ${pages} page${pages !== 1 ? 's' : ''} and ${images} image${images !== 1 ? 's' : ''} before stopping.`;
}

function showError(message) {
  showView('error-view');
  document.getElementById('error-message').textContent = message;
}

function handleStatusUpdate(data) {
  if (!data) return;
  if      (data.status === 'running')  updateProgressView(data);
  else if (data.status === 'complete') showComplete(data);
  else if (data.status === 'stopped')  showStopped(data);
  else if (data.status === 'error')    showError(data.errors?.[0] || 'Unknown error');
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function sanitizeDirName(name) {
  return name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'archive';
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}
