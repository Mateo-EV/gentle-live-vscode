'use strict';

const crypto = require('node:crypto');

const REVIEW_VIEW_TYPE = 'gentleLive.review';
const REVIEW_TITLE_PREFIX = 'Gentle Live Review';

function createNonce() {
  return crypto.randomBytes(16).toString('base64').replace(/[^A-Za-z0-9]/g, '');
}

function buildReviewHtml(nonce) {
  const csp = `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none';`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${REVIEW_TITLE_PREFIX}</title>
<style nonce="${nonce}">
  :root {
    color-scheme: light dark;
  }
  body {
    margin: 0;
    padding: 0;
    color: var(--vscode-foreground);
    background: var(--vscode-editor-background);
    font-family: var(--vscode-font-family);
  }
  .toolbar {
    position: sticky;
    top: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    border-bottom: 1px solid var(--vscode-panel-border, transparent);
    background: var(--vscode-sideBar-background, var(--vscode-editor-background));
  }
  .path {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
  }
  .status {
    flex: 0 0 auto;
    font-size: 12px;
    opacity: 0.85;
  }
  .actions {
    display: flex;
    gap: 4px;
  }
  button {
    color: var(--vscode-button-foreground);
    background: var(--vscode-button-background);
    border: 1px solid var(--vscode-button-border, transparent);
    border-radius: 2px;
    padding: 2px 8px;
    font: inherit;
    cursor: pointer;
  }
  button:hover {
    background: var(--vscode-button-hoverBackground);
  }
  button:focus-visible {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: 1px;
  }
  .rows {
    display: block;
    overflow-x: auto;
    padding-bottom: 12px;
  }
  .review-row {
    display: flex;
    align-items: stretch;
    line-height: 1.5;
    min-height: 1.5em;
    font-family: var(--vscode-editor-font-family);
    font-size: var(--vscode-editor-font-size);
  }
  .review-row .gutter {
    flex: 0 0 2ch;
    padding: 0 0.5ch;
    text-align: center;
    user-select: none;
  }
  .review-row .text {
    flex: 1 1 auto;
    min-height: 1.5em;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .review-row.removed {
    background: var(--vscode-diffEditor-removedLineBackground, rgba(255, 0, 0, 0.18));
    color: var(--vscode-diffEditor-removedTextForeground, var(--vscode-foreground));
  }
  .review-row.added {
    background: var(--vscode-diffEditor-insertedLineBackground, rgba(0, 255, 0, 0.16));
    color: var(--vscode-diffEditor-insertedTextForeground, var(--vscode-foreground));
  }
  .review-row.removed .gutter {
    color: var(--vscode-diffEditor-removedTextForeground, var(--vscode-errorForeground));
  }
  .review-row.added .gutter {
    color: var(--vscode-diffEditor-insertedTextForeground, var(--vscode-testing-iconPassed));
  }
  .review-row.context {
    background: transparent;
    color: var(--vscode-foreground);
  }
</style>
</head>
<body>
<header class="toolbar">
  <span class="path" id="review-path"></span>
  <span class="status" id="review-status"></span>
  <span class="actions">
    <button id="review-prev" type="button" title="Previous change" aria-label="Previous change">Previous</button>
    <button id="review-next" type="button" title="Next change" aria-label="Next change">Next</button>
  </span>
</header>
<main id="review-rows" class="rows" role="list" aria-label="Gentle Live inline review"></main>
<script nonce="${nonce}">
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const pathEl = document.getElementById('review-path');
  const statusEl = document.getElementById('review-status');
  const rowsEl = document.getElementById('review-rows');
  const prevButton = document.getElementById('review-prev');
  const nextButton = document.getElementById('review-next');
  let activeHunk = null;

  function render(message) {
    pathEl.textContent = typeof message.filePath === 'string' ? message.filePath : '';
    const rows = Array.isArray(message.rows) ? message.rows : [];
    const hunkCount = typeof message.hunkCount === 'number' ? message.hunkCount : 0;
    const currentHunk = typeof message.activeHunk === 'number' ? message.activeHunk : 0;
    if (hunkCount > 0) {
      statusEl.textContent = 'Change ' + (currentHunk + 1) + ' of ' + hunkCount + (message.truncated ? ' (truncated)' : '');
    } else {
      statusEl.textContent = message.truncated ? 'Review truncated' : 'No changes';
    }
    rowsEl.textContent = '';
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const kind = row.kind === 'removed' ? 'removed' : row.kind === 'added' ? 'added' : 'context';
      const rowEl = document.createElement('div');
      rowEl.className = 'review-row ' + kind;
      rowEl.setAttribute('role', 'listitem');
      if (typeof row.hunk === 'number') rowEl.setAttribute('data-hunk', String(row.hunk));
      const gutterEl = document.createElement('span');
      gutterEl.className = 'gutter ' + kind;
      gutterEl.textContent = kind === 'removed' ? '-' : kind === 'added' ? '+' : ' ';
      const textEl = document.createElement('span');
      textEl.className = 'text';
      textEl.textContent = typeof row.text === 'string' ? row.text : '';
      rowEl.appendChild(gutterEl);
      rowEl.appendChild(textEl);
      rowsEl.appendChild(rowEl);
    }
    activeHunk = hunkCount > 0 ? currentHunk : null;
    if (activeHunk !== null) {
      const target = rowsEl.querySelector('[data-hunk="' + String(activeHunk) + '"]');
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'center' });
      }
    }
  }

  window.addEventListener('message', function (event) {
    const message = event.data;
    if (!message || typeof message !== 'object' || message.type !== 'review') return;
    render(message);
  });
  prevButton.addEventListener('click', function () {
    vscode.postMessage({ type: 'navigate', direction: 'previous' });
  });
  nextButton.addEventListener('click', function () {
    vscode.postMessage({ type: 'navigate', direction: 'next' });
  });
  vscode.postMessage({ type: 'ready' });
}());
</script>
</body>
</html>`;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isReadyMessage(message) {
  return isPlainObject(message) && message.type === 'ready' && Object.keys(message).length === 1;
}

function readNavigateDirection(message) {
  if (!isPlainObject(message) || message.type !== 'navigate') return 0;
  if (Object.keys(message).length !== 2) return 0;
  if (message.direction === 'previous') return -1;
  if (message.direction === 'next') return 1;
  return 0;
}

function normalizeState(state) {
  return {
    type: 'review',
    filePath: typeof state.filePath === 'string' ? state.filePath : '',
    rows: Array.isArray(state.rows)
      ? state.rows.map((row) => ({
          kind: row.kind === 'removed' ? 'removed' : row.kind === 'added' ? 'added' : 'context',
          text: typeof row.text === 'string' ? row.text : '',
          oldLine: typeof row.oldLine === 'number' ? row.oldLine : null,
          newLine: typeof row.newLine === 'number' ? row.newLine : null,
          hunk: typeof row.hunk === 'number' ? row.hunk : 0,
        }))
      : [],
    hunkCount: typeof state.hunkCount === 'number' ? state.hunkCount : 0,
    activeHunk: typeof state.activeHunk === 'number' ? state.activeHunk : 0,
    truncated: Boolean(state.truncated),
  };
}

function createReviewManager(host, options = {}) {
  const records = new Map();
  const onNavigate = typeof options.onNavigate === 'function' ? options.onNavigate : null;
  let lastKey = null;
  let disposed = false;

  function viewColumn() {
    if (host.ViewColumn && typeof host.ViewColumn.Beside === 'number') return host.ViewColumn.Beside;
    return -2;
  }

  function postState(record) {
    if (!record || record.closing || !record.state) return;
    try {
      const result = record.panel.webview.postMessage(record.state);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch {
      // The panel may already be disposed.
    }
  }

  function handleMessage(record, message) {
    if (!record || record.closing || disposed) return;
    if (isReadyMessage(message)) {
      record.ready = true;
      postState(record);
      return;
    }
    const direction = readNavigateDirection(message);
    if (direction === 0) return;
    lastKey = record.key;
    if (onNavigate) {
      try {
        onNavigate(record.key, direction);
      } catch {
        // Navigation is best effort.
      }
    }
  }

  function cleanupRecord(record) {
    for (const registration of record.disposables) {
      try {
        if (registration && typeof registration.dispose === 'function') registration.dispose();
      } catch {
        // Already disposed.
      }
    }
    record.disposables = [];
    record.state = null;
    record.ready = false;
  }

  function close(key) {
    const record = records.get(key);
    if (!record) return;
    record.closing = true;
    records.delete(key);
    if (lastKey === key) lastKey = null;
    cleanupRecord(record);
    try {
      record.panel.dispose();
    } catch {
      // Already disposed.
    }
  }

  function closeAll() {
    for (const key of [...records.keys()]) close(key);
    lastKey = null;
  }

  function show(key, title, state) {
    if (disposed) return false;
    let record = records.get(key);
    if (!record) {
      if (!host.window || typeof host.window.createWebviewPanel !== 'function') return false;
      let panel;
      try {
        panel = host.window.createWebviewPanel(
          REVIEW_VIEW_TYPE,
          title,
          { viewColumn: viewColumn(), preserveFocus: true },
          {
            enableScripts: true,
            enableCommandUris: false,
            localResourceRoots: [],
            retainContextWhenHidden: false,
          }
        );
      } catch {
        return false;
      }
      if (!panel || !panel.webview) return false;
      record = {
        key,
        panel,
        state: null,
        ready: false,
        closing: false,
        disposables: [],
      };
      records.set(key, record);
      const register = (registration) => {
        if (registration && typeof registration.dispose === 'function') {
          record.disposables.push(registration);
        }
      };
      if (typeof panel.webview.onDidReceiveMessage === 'function') {
        register(panel.webview.onDidReceiveMessage((message) => handleMessage(record, message)));
      }
      if (typeof panel.onDidDispose === 'function') {
        register(
          panel.onDidDispose(() => {
            if (record.closing) return;
            records.delete(key);
            if (lastKey === key) lastKey = null;
            cleanupRecord(record);
          })
        );
      }
      if (typeof panel.onDidChangeViewState === 'function') {
        register(
          panel.onDidChangeViewState((event) => {
            const current = event && event.webviewPanel ? event.webviewPanel : panel;
            if (current && current.active === true) lastKey = key;
            if (current && current.visible === true && record.ready) postState(record);
          })
        );
      }
      panel.webview.html = buildReviewHtml(createNonce());
    }
    record.state = normalizeState(state);
    if (typeof title === 'string' && title.length > 0) record.panel.title = title;
    try {
      if (typeof record.panel.reveal === 'function') record.panel.reveal(viewColumn(), true);
    } catch {
      // Revealing is best effort.
    }
    lastKey = key;
    postState(record);
    return true;
  }

  function update(key, state, title) {
    if (disposed) return false;
    const record = records.get(key);
    if (!record) return false;
    record.state = normalizeState(state);
    if (typeof title === 'string' && title.length > 0) record.panel.title = title;
    postState(record);
    return true;
  }

  function getActiveKey() {
    if (disposed) return null;
    for (const record of records.values()) {
      if (record.panel && record.panel.active === true) return record.key;
    }
    if (lastKey && records.has(lastKey)) return lastKey;
    return null;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    closeAll();
  }

  return {
    show,
    update,
    close,
    closeAll,
    dispose,
    getActiveKey,
  };
}

module.exports = {
  REVIEW_VIEW_TYPE,
  REVIEW_TITLE_PREFIX,
  buildReviewHtml,
  isReadyMessage,
  readNavigateDirection,
  createReviewManager,
};
