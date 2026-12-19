'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { diffHighlights, normalizeNewlines, splitFileLines } = require('./diff');

const DEFAULT_PIPE = '\\\\.\\pipe\\gentle-live';

const DEFAULTS = {
  maxConnections: 8,
  connectionTimeoutMs: 2000,
  bindTimeoutMs: 1500,
  documentSyncTimeoutMs: 250,
  maxFrameBytes: 1024 * 1024,
  maxContentBytes: 256 * 1024,
  maxPayloadBytes: 512 * 1024,
  maxPathChars: 8192,
  maxHighlightLines: 200,
  maxDecoratedDocuments: 50,
};

const DEFAULT_CONTEXT_LINES = 2;
const MAX_HOVER_LINES = 20;
const MAX_HOVER_LINE_CHARS = 300;

const BANNED_DIRECTORIES = new Set([
  '.git',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.npm',
  '.yarn',
  '.pki',
  '.password-store',
  'password-store',
  'secrets',
  '.secrets',
  'credentials',
  '.credentials',
  '.1password',
  '.bitwarden',
  'gcloud',
  '.terraform',
]);

const BANNED_NAMES = new Set([
  '.env',
  '.envrc',
  '.npmrc',
  '.yarnrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htpasswd',
  '.pgpass',
  '.my.cnf',
  '.dockercfg',
  '.dockerconfigjson',
  'credentials',
  'credentials.json',
  'secrets.json',
  'secrets.yml',
  'secrets.yaml',
  'service-account.json',
  'service_account.json',
  'known_hosts',
  'authorized_keys',
  'tokens.json',
  'key.json',
  'key.txt',
  'private.key',
]);

const BANNED_SUFFIXES = [
  '.env',
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.ppk',
  '.kdbx',
  '.gpg',
  '.age',
  '.crt',
  '.cer',
  '.der',
  '.ovpn',
  '.mobileconfig',
  '.secret',
  '.secrets',
  '.token',
  '.p8',
];

function resolveEndpoint(platform, env = {}) {
  if (platform === 'win32') {
    return env.GENTLE_LIVE_SOCKET || DEFAULT_PIPE;
  }
  const cacheHome = env.XDG_CACHE_HOME || path.posix.join(os.homedir(), '.cache');
  return env.GENTLE_LIVE_SOCKET || path.posix.join(cacheHome, 'nvim', 'gentle-live.sock');
}

function validateEndpoint(platform, address) {
  if (typeof address !== 'string' || address.length === 0 || address.length > 1024 || address.includes('\0')) {
    return { ok: false, reason: 'invalid endpoint' };
  }
  if (platform === 'win32') {
    if (!/^\\\\\.\\pipe\\[A-Za-z0-9._-]+(?:\\[A-Za-z0-9._-]+)*$/.test(address)) {
      return { ok: false, reason: 'not a local Windows named pipe' };
    }
    const name = address.slice('\\\\.\\pipe\\'.length);
    if (name.split('\\').some((segment) => !segment || segment === '.' || segment === '..')) {
      return { ok: false, reason: 'invalid pipe name' };
    }
    return { ok: true };
  }
  if (!address.startsWith('/') || address.startsWith('//')) {
    return { ok: false, reason: 'not an absolute local Unix socket path' };
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(address)) {
    return { ok: false, reason: 'remote or URL endpoint' };
  }
  if (address.includes('\\')) {
    return { ok: false, reason: 'not a local Unix socket path' };
  }
  return { ok: true };
}

function stripExtendedPrefix(value) {
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(value)) return value.slice(4);
  return value;
}

function hasControlChars(value) {
  return /[\u0000-\u001f]/.test(value);
}

function isLocalAbsolutePath(platform, value, maxChars) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxChars) return false;
  if (hasControlChars(value)) return false;
  if (platform === 'win32') {
    const candidate = stripExtendedPrefix(value);
    if (/^\\\\/.test(candidate)) return false;
    if (!/^[A-Za-z]:[\\/]/.test(candidate)) return false;
    if (candidate.slice(2).includes(':')) return false;
    return true;
  }
  if (/^\\\\/.test(value) || value.startsWith('//')) return false;
  return value.startsWith('/');
}

function normalizeForCompare(platform, value) {
  let normalized = stripExtendedPrefix(value);
  if (platform === 'win32') {
    normalized = normalized.replace(/\//g, '\\').toLowerCase();
    while (normalized.length > 3 && normalized.endsWith('\\')) normalized = normalized.slice(0, -1);
    if (/^[a-z]:$/.test(normalized)) normalized += '\\';
    return normalized;
  }
  if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.replace(/\/+$/, '');
  return normalized;
}

function segmentsOf(platform, value) {
  let cleaned = stripExtendedPrefix(value);
  if (platform === 'win32') {
    cleaned = cleaned.replace(/\//g, '\\');
    if (/^[A-Za-z]:/.test(cleaned)) cleaned = cleaned.slice(2);
    return cleaned.split('\\').filter((segment) => segment.length > 0);
  }
  return cleaned.split('/').filter((segment) => segment.length > 0);
}

function cleanSegment(segment) {
  return segment.toLowerCase().replace(/[. ]+$/g, '');
}

function isBannedName(segment) {
  const clean = cleanSegment(segment);
  if (!clean) return false;
  if (BANNED_NAMES.has(clean)) return true;
  if (clean === '.env' || clean.startsWith('.env')) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/.test(clean)) return true;
  for (const suffix of BANNED_SUFFIXES) {
    if (clean.endsWith(suffix)) return true;
  }
  return false;
}

function hasBannedSegments(platform, value) {
  const segments = segmentsOf(platform, value);
  for (let index = 0; index < segments.length; index += 1) {
    const clean = cleanSegment(segments[index]);
    if (!clean) continue;
    if (BANNED_DIRECTORIES.has(clean) || clean.startsWith('.env')) return true;
    if (index === segments.length - 1 && isBannedName(segments[index])) return true;
  }
  return false;
}

function realpathLocal(value) {
  const candidate = stripExtendedPrefix(value);
  if (typeof fs.realpathSync.native === 'function') return fs.realpathSync.native(candidate);
  return fs.realpathSync(candidate);
}

function isWithinRoot(rootCanonical, fileCanonical, platform) {
  const root = normalizeForCompare(platform, rootCanonical);
  const file = normalizeForCompare(platform, fileCanonical);
  if (file === root) return false;
  const separator = platform === 'win32' ? '\\' : '/';
  const prefix = root.endsWith(separator) ? root : root + separator;
  return file.startsWith(prefix);
}

function sameFilePath(a, b, platform) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return normalizeForCompare(platform, a) === normalizeForCompare(platform, b);
}

function normalizeText(text) {
  return normalizeNewlines(text);
}

function createReceiver(host, options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const settings = {
    maxConnections: DEFAULT_HIGHLIGHT(options.maxConnections, DEFAULTS.maxConnections),
    connectionTimeoutMs: DEFAULT_HIGHLIGHT(options.connectionTimeoutMs, DEFAULTS.connectionTimeoutMs),
    bindTimeoutMs: DEFAULT_HIGHLIGHT(options.bindTimeoutMs, DEFAULTS.bindTimeoutMs),
    documentSyncTimeoutMs: DEFAULT_HIGHLIGHT(options.documentSyncTimeoutMs, DEFAULTS.documentSyncTimeoutMs),
    maxFrameBytes: DEFAULT_HIGHLIGHT(options.maxFrameBytes, DEFAULTS.maxFrameBytes),
    maxContentBytes: DEFAULT_HIGHLIGHT(options.maxContentBytes, DEFAULTS.maxContentBytes),
    maxPayloadBytes: DEFAULT_HIGHLIGHT(options.maxPayloadBytes, DEFAULTS.maxPayloadBytes),
    maxPathChars: DEFAULT_HIGHLIGHT(options.maxPathChars, DEFAULTS.maxPathChars),
    maxHighlightLines: DEFAULT_HIGHLIGHT(options.maxHighlightLines, DEFAULTS.maxHighlightLines),
    maxDecoratedDocuments: DEFAULT_HIGHLIGHT(options.maxDecoratedDocuments, DEFAULTS.maxDecoratedDocuments),
  };

  const state = {
    disposed: false,
    state: 'stopped',
    inactiveReason: null,
    listening: false,
    server: null,
    starting: null,
    endpoint: '',
    socketPath: null,
    roots: [],
    connections: new Set(),
    tracked: new Map(),
    accepted: 0,
    ignored: 0,
    busyNotified: false,
    invalidNotified: false,
    inactiveNotified: false,
    errorNotified: false,
  };

  let decorationTypes = null;
  let statusBar = null;
  let disposables = [];
  let eventDisposables = [];
  const decoratedEditors = new Set();
  const activeWaits = new Set();
  const pendingSyncTargets = new Map();
  let contextValue = null;
  let anyContextValue = null;

  function getStatus() {
    return {
      state: state.state,
      listening: state.listening,
      accepted: state.accepted,
      ignored: state.ignored,
    };
  }

  function ignoreEvent() {
    state.ignored += 1;
  }

  function statusMessage() {
    const counts = `changes: ${state.accepted}, ignored: ${state.ignored}`;
    switch (state.state) {
      case 'listening':
        return `Gentle Live: listening (${counts}).`;
      case 'busy':
        return "Gentle Live: listener busy — the address is already in use by another receiver (Neovim or another VS Code window). Stop it, then run 'Gentle Live: Start'.";
      case 'invalid-endpoint':
        return 'Gentle Live: invalid GENTLE_LIVE_SOCKET. Use a local named pipe on Windows or a local Unix socket path, not TCP or a remote address.';
      case 'inactive':
        return state.inactiveReason === 'untrusted'
          ? 'Gentle Live: stopped — open a trusted local folder to start.'
          : 'Gentle Live: stopped — open a local folder to start.';
      case 'error':
        return "Gentle Live: could not listen. Check GENTLE_LIVE_SOCKET and stop any competing receiver, then run 'Gentle Live: Start'.";
      case 'stopped':
        return `Gentle Live: stopped (${counts}).`;
      default:
        return `Gentle Live: inactive (${counts}).`;
    }
  }

  function updateStatusBar() {
    if (!statusBar) return;
    switch (state.state) {
      case 'listening':
        statusBar.text = '$(broadcast) Gentle Live: listening';
        statusBar.tooltip = `Gentle Live: listening (${state.accepted} changes). Run 'Gentle Live: Stop' to release the address.`;
        break;
      case 'busy':
        statusBar.text = '$(warning) Gentle Live: address busy';
        statusBar.tooltip =
          "Gentle Live: address busy. Stop the other receiver (Neovim or another VS Code window), then run 'Gentle Live: Start'.";
        break;
      case 'invalid-endpoint':
        statusBar.text = '$(error) Gentle Live: invalid endpoint';
        statusBar.tooltip =
          'Gentle Live: GENTLE_LIVE_SOCKET must be a local named pipe (Windows) or a local Unix socket path.';
        break;
      case 'inactive':
        if (state.inactiveReason === 'untrusted') {
          statusBar.text = '$(shield) Gentle Live: untrusted workspace';
          statusBar.tooltip = 'Gentle Live: open a trusted local folder to listen for Pi changes.';
        } else {
          statusBar.text = '$(circle-slash) Gentle Live: no local workspace';
          statusBar.tooltip = 'Gentle Live: open a trusted local folder to listen for Pi changes.';
        }
        break;
      case 'error':
        statusBar.text = '$(error) Gentle Live: listener error';
        statusBar.tooltip = "Gentle Live: could not listen. Check GENTLE_LIVE_SOCKET, then run 'Gentle Live: Start'.";
        break;
      default:
        statusBar.text = '$(circle-slash) Gentle Live: stopped';
        statusBar.tooltip = "Gentle Live: stopped. Run 'Gentle Live: Start' to listen.";
        break;
    }
  }

  function ensureUi() {
    if (!statusBar) {
      statusBar = host.window.createStatusBarItem(
        host.StatusBarAlignment ? host.StatusBarAlignment.Left : 1,
        100
      );
      statusBar.command = 'gentleLive.status';
      statusBar.show();
    }
    if (disposables.length === 0) {
      const register = (name, handler) => {
        const registration = host.commands.registerCommand(name, handler);
        if (registration && typeof registration.dispose === 'function') disposables.push(registration);
      };
      register('gentleLive.start', async () => start({ explicit: true }));
      register('gentleLive.stop', async () => {
        await stop();
        if (!state.disposed) host.window.showInformationMessage('Gentle Live: stopped.');
        return getStatus();
      });
      register('gentleLive.status', async () => {
        host.window.showInformationMessage(statusMessage());
        return getStatus();
      });
      register('gentleLive.previous', async () => navigate(-1));
      register('gentleLive.next', async () => navigate(1));
      register('gentleLive.clear', async () => {
        clearFileHighlights();
        return true;
      });
      register('gentleLive.clearAll', async () => {
        clearAllHighlights();
        return true;
      });
    }
    updateStatusBar();
  }

  function eligibility() {
    if (!host.workspace || host.workspace.isTrusted !== true) return { ok: false, reason: 'untrusted' };
    if (host.env && host.env.remoteName) return { ok: false, reason: 'no-local' };
    const folders = Array.isArray(host.workspace.workspaceFolders) ? host.workspace.workspaceFolders : [];
    if (folders.length === 0) return { ok: false, reason: 'no-local' };
    return { ok: true };
  }

  function resolveWorkspaceRoots() {
    const folders = Array.isArray(host.workspace.workspaceFolders) ? host.workspace.workspaceFolders : [];
    const roots = [];
    for (const folder of folders) {
      try {
        if (!folder || !folder.uri || folder.uri.scheme !== 'file') continue;
        const folderPath = folder.uri.fsPath;
        if (!isLocalAbsolutePath(platform, folderPath, settings.maxPathChars)) continue;
        const canonicalRoot = realpathLocal(folderPath);
        if (!isLocalAbsolutePath(platform, canonicalRoot, settings.maxPathChars)) continue;
        if (!fs.statSync(canonicalRoot).isDirectory()) continue;
        const key = normalizeForCompare(platform, canonicalRoot);
        if (!roots.some((root) => root.key === key)) {
          roots.push({ canonical: canonicalRoot, key });
        }
      } catch {
        // Non-existent or unreadable workspace folders are not listenable.
      }
    }
    return roots;
  }

  function documentKey(document) {
    if (!document || !document.uri || document.uri.scheme !== 'file') return null;
    const filePath = document.uri.fsPath;
    if (typeof filePath !== 'string' || filePath.length === 0) return null;
    try {
      return normalizeForCompare(platform, realpathLocal(filePath));
    } catch {
      return normalizeForCompare(platform, filePath);
    }
  }

  function readDocumentText(document) {
    if (!document || typeof document.getText !== 'function') return null;
    try {
      return normalizeText(document.getText());
    } catch {
      return null;
    }
  }

  function isDocumentClean(document) {
    return Boolean(document) && document.isDirty !== true && document.isModified !== true;
  }

  function entryMatchesDocument(entry, document) {
    if (!entry || entry.stale || !isDocumentClean(document)) return false;
    const text = readDocumentText(document);
    return text !== null && text === entry.lastAfter;
  }

  function makeLineRange(line, afterLines) {
    const lineCount = Math.max(1, afterLines.length);
    const index = Math.max(0, Math.min(lineCount - 1, line));
    const text = afterLines[index] || '';
    return new host.Range(index, 0, index, text.length);
  }

  function buildRemovedHover(segment) {
    const md = new host.MarkdownString();
    md.isTrusted = false;
    md.supportHtml = false;
    if (segment.kind === 'newline') {
      md.appendMarkdown(`**Gentle Live:** EOF: final newline ${segment.newlineKind}.`);
      return md;
    }
    const removed = Array.isArray(segment.removedLines) ? segment.removedLines : [];
    md.appendMarkdown('**Gentle Live — removed lines**\n\n');
    const lineLimit = Math.min(removed.length, MAX_HOVER_LINES);
    for (let index = 0; index < lineLimit; index += 1) {
      const text = String(removed[index]);
      md.appendMarkdown('- ');
      if (text.length > MAX_HOVER_LINE_CHARS) {
        md.appendText(text.slice(0, MAX_HOVER_LINE_CHARS));
        md.appendMarkdown(` … (line truncated, ${text.length} chars)\n`);
      } else {
        md.appendText(text);
        md.appendMarkdown('\n');
      }
    }
    if (removed.length > MAX_HOVER_LINES) {
      const more = removed.length - MAX_HOVER_LINES;
      md.appendMarkdown(
        `\n… and ${more} more removed line${more === 1 ? '' : 's'} (truncated).`
      );
    }
    return md;
  }

  function buildPlanDecorations(entry) {
    const plan = entry.highlights || { hunks: [], truncated: false, omittedLines: 0 };
    const afterLines = splitFileLines(entry.lastAfter);
    const added = [];
    const anchor = [];
    const accent = [];
    for (const hunk of plan.hunks || []) {
      for (const segment of hunk.segments || []) {
        for (const addedLine of segment.addedLines || []) {
          added.push({ range: makeLineRange(addedLine.line, afterLines) });
        }
        if (segment.kind === 'delete' || segment.kind === 'newline' || segment.kind === 'replace') {
          const option = {
            range: makeLineRange(segment.anchorLine, afterLines),
            hoverMessage: buildRemovedHover(segment),
          };
          if (segment.kind === 'replace') accent.push(option);
          else anchor.push(option);
        }
      }
    }
    if (plan.truncated) {
      const suffix = plan.omittedLines > 0 ? ` (${plan.omittedLines} omitted)` : '';
      const noteMarkdown = `**Gentle Live:** more changes were truncated at the highlight limit${suffix}.`;
      const target = accent[accent.length - 1] || anchor[anchor.length - 1] || added[added.length - 1];
      if (target) {
        if (target.hoverMessage) {
          target.hoverMessage.appendMarkdown(`\n\n${noteMarkdown}`);
        } else {
          const md = new host.MarkdownString();
          md.isTrusted = false;
          md.supportHtml = false;
          md.appendMarkdown(noteMarkdown);
          target.hoverMessage = md;
        }
      }
    }
    return { added, anchor, accent };
  }

  function ensureDecorationTypes() {
    if (decorationTypes) return decorationTypes;
    if (
      !host.window ||
      typeof host.window.createTextEditorDecorationType !== 'function' ||
      typeof host.ThemeColor !== 'function'
    ) {
      return null;
    }
    decorationTypes = {
      added: host.window.createTextEditorDecorationType({
        backgroundColor: new host.ThemeColor('gentleLive.addedLineBackground'),
        isWholeLine: true,
      }),
      removedAnchor: host.window.createTextEditorDecorationType({
        backgroundColor: new host.ThemeColor('gentleLive.removedLineBackground'),
        borderStyle: 'solid',
        borderWidth: '0 0 0 2px',
        borderColor: new host.ThemeColor('gentleLive.removedAccent'),
        isWholeLine: true,
      }),
      modifiedAccent: host.window.createTextEditorDecorationType({
        borderStyle: 'solid',
        borderWidth: '0 0 0 2px',
        borderColor: new host.ThemeColor('gentleLive.removedAccent'),
        isWholeLine: true,
      }),
    };
    return decorationTypes;
  }

  function disposeDecorationTypes() {
    const types = decorationTypes;
    decorationTypes = null;
    if (!types) return;
    for (const type of Object.values(types)) {
      try {
        if (type && typeof type.dispose === 'function') type.dispose();
      } catch {
        // Already disposed.
      }
    }
  }

  function collectEditors() {
    const editors = new Set();
    const visible = Array.isArray(host.window.visibleTextEditors) ? host.window.visibleTextEditors : [];
    for (const editor of visible) {
      if (editor) editors.add(editor);
    }
    if (host.window.activeTextEditor) editors.add(host.window.activeTextEditor);
    for (const editor of decoratedEditors) {
      if (editor) editors.add(editor);
    }
    return [...editors];
  }

  function clearAllDecorations() {
    const types = decorationTypes;
    if (!types) return;
    for (const editor of collectEditors()) {
      if (!editor || typeof editor.setDecorations !== 'function') continue;
      try {
        editor.setDecorations(types.added, []);
        editor.setDecorations(types.removedAnchor, []);
        editor.setDecorations(types.modifiedAccent, []);
      } catch {
        // Editor may already be disposed.
      }
    }
    decoratedEditors.clear();
  }

  function refreshVisibleDecorations() {
    const types = decorationTypes;
    if (!types) return;
    for (const editor of collectEditors()) {
      if (!editor || !editor.document || typeof editor.setDecorations !== 'function') continue;
      const key = documentKey(editor.document);
      const entry = key ? state.tracked.get(key) : null;
      const decorations =
        entry && entryMatchesDocument(entry, editor.document)
          ? buildPlanDecorations(entry)
          : { added: [], anchor: [], accent: [] };
      try {
        editor.setDecorations(types.added, decorations.added);
        editor.setDecorations(types.removedAnchor, decorations.anchor);
        editor.setDecorations(types.modifiedAccent, decorations.accent);
      } catch {
        // Editor may already be disposed.
      }
      decoratedEditors.add(editor);
    }
  }

  function refreshEntryHighlights(entry) {
    entry.highlights = diffHighlights(entry.baseline, entry.lastAfter, {
      maxLines: settings.maxHighlightLines,
      contextLines: DEFAULT_CONTEXT_LINES,
    });
    const hunkCount = Array.isArray(entry.highlights.hunks) ? entry.highlights.hunks.length : 0;
    if (hunkCount === 0 || entry.activeHunk < 0 || entry.activeHunk >= hunkCount) entry.activeHunk = 0;
  }

  function markEntryStale(key) {
    const entry = state.tracked.get(key);
    if (!entry) return;
    entry.stale = true;
    refreshVisibleDecorations();
    updateNavigationContext();
  }

  function invalidateEntry(key) {
    if (!state.tracked.has(key)) return;
    state.tracked.delete(key);
    refreshVisibleDecorations();
    updateNavigationContext();
  }

  function clearFileHighlights() {
    const editor = host.window.activeTextEditor;
    const key = editor && editor.document ? documentKey(editor.document) : null;
    if (!key || !state.tracked.has(key)) return false;
    state.tracked.delete(key);
    if (decorationTypes) refreshVisibleDecorations();
    updateNavigationContext();
    return true;
  }

  function clearAllHighlights() {
    state.tracked.clear();
    if (decorationTypes) refreshVisibleDecorations();
    else clearAllDecorations();
    updateNavigationContext();
  }

  function touchTracked(key, entry) {
    if (state.tracked.has(key)) state.tracked.delete(key);
    state.tracked.set(key, entry);
    while (state.tracked.size > settings.maxDecoratedDocuments) {
      const oldestKey = state.tracked.keys().next().value;
      state.tracked.delete(oldestKey);
    }
  }

  function handleDocumentChanged(document) {
    if (state.disposed || !state.listening || !document) return;
    const key = documentKey(document);
    if (!key) return;
    const entry = state.tracked.get(key);
    if (!entry) return;
    if (!isDocumentClean(document)) {
      invalidateEntry(key);
      return;
    }
    const text = readDocumentText(document);
    if (text === null) {
      invalidateEntry(key);
      return;
    }
    if (text !== entry.lastAfter) {
      const pending = pendingSyncTargets.get(key);
      if (pending && pending.has(text)) return;
      markEntryStale(key);
      return;
    }
    refreshVisibleDecorations();
    updateNavigationContext();
  }

  function getActiveSafeState() {
    if (state.disposed || !state.listening) return null;
    const editor = host.window.activeTextEditor;
    if (!editor || !editor.document) return null;
    const key = documentKey(editor.document);
    if (!key) return null;
    const entry = state.tracked.get(key);
    if (
      !entry ||
      !entry.highlights ||
      !Array.isArray(entry.highlights.hunks) ||
      entry.highlights.hunks.length === 0
    ) {
      return null;
    }
    if (!entryMatchesDocument(entry, editor.document)) return null;
    return { editor, key, entry, document: editor.document };
  }

  function setHasChanges(value) {
    const next = Boolean(value);
    if (contextValue === next) return;
    contextValue = next;
    if (host.commands && typeof host.commands.executeCommand === 'function') {
      try {
        const result = host.commands.executeCommand('setContext', 'gentleLive.hasChanges', next);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch {
        // Context updates are best effort.
      }
    }
  }

  function setHasAnyChanges(value) {
    const next = Boolean(value);
    if (anyContextValue === next) return;
    anyContextValue = next;
    if (host.commands && typeof host.commands.executeCommand === 'function') {
      try {
        const result = host.commands.executeCommand('setContext', 'gentleLive.hasAnyChanges', next);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch {
        // Context updates are best effort.
      }
    }
  }

  function updateNavigationContext() {
    const active = getActiveSafeState();
    setHasChanges(
      Boolean(active && active.entry.highlights && active.entry.highlights.hunks.length > 0)
    );
    let any = false;
    for (const entry of state.tracked.values()) {
      if (!entry.stale && entry.highlights && entry.highlights.hunks.length > 0) {
        any = true;
        break;
      }
    }
    setHasAnyChanges(any);
  }

  function isRangeVisible(editor, range) {
    const visible = Array.isArray(editor.visibleRanges) ? editor.visibleRanges : [];
    if (visible.length === 0) return false;
    return visible.some((candidate) => {
      if (!candidate || !candidate.start || !candidate.end) return false;
      return range.end.line >= candidate.start.line && range.start.line <= candidate.end.line;
    });
  }

  function navigate(direction) {
    if (state.disposed || !state.listening) return false;
    const active = getActiveSafeState();
    if (!active) return false;
    const { editor, entry } = active;
    const hunks = entry.highlights.hunks;
    const hunkCount = hunks.length;
    if (hunkCount === 0) return false;
    if (direction > 0) entry.activeHunk = (entry.activeHunk + 1) % hunkCount;
    else entry.activeHunk = (entry.activeHunk - 1 + hunkCount) % hunkCount;
    const hunk = hunks[entry.activeHunk] || hunks[0];
    const afterLines = splitFileLines(entry.lastAfter);
    const lineCount = Math.max(1, entry.highlights.newLineCount || afterLines.length || 1);
    const line = Math.max(0, Math.min(lineCount - 1, hunk.anchorLine));
    const range = makeLineRange(line, afterLines);
    try {
      editor.selection = new host.Selection(range.start, range.start);
    } catch {
      return false;
    }
    if (!isRangeVisible(editor, range)) {
      try {
        const revealType =
          host.TextEditorRevealType && typeof host.TextEditorRevealType.InCenter === 'number'
            ? host.TextEditorRevealType.InCenter
            : 1;
        if (typeof editor.revealRange === 'function') editor.revealRange(range, revealType);
      } catch {
        // Revealing is best effort; selection still moved.
      }
    }
    updateNavigationContext();
    return true;
  }

  function waitForDocumentSync(document, after) {
    const target = normalizeText(after);
    const check = () => {
      if (state.disposed || !state.listening) return 'cancel';
      if (!isDocumentClean(document)) return 'reject';
      const text = readDocumentText(document);
      if (text === null) return 'reject';
      if (text === target) return 'ok';
      return null;
    };
    const immediate = check();
    if (immediate === 'ok') return Promise.resolve(true);
    if (immediate === 'reject' || immediate === 'cancel') return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      let registration = null;
      let timer = null;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (registration && typeof registration.dispose === 'function') {
          try {
            registration.dispose();
          } catch {
            // Listener may already be gone.
          }
        }
        activeWaits.delete(cancel);
        resolve(result);
      };
      const cancel = () => finish(false);
      activeWaits.add(cancel);
      timer = setTimeout(() => finish(false), settings.documentSyncTimeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
      if (host.workspace && typeof host.workspace.onDidChangeTextDocument === 'function') {
        try {
          registration = host.workspace.onDidChangeTextDocument((event) => {
            if (!event || event.document !== document) return;
            const status = check();
            if (status === 'ok') finish(true);
            else if (status === 'reject' || status === 'cancel') finish(false);
          });
        } catch {
          registration = null;
        }
      }
      const status = check();
      if (status === 'ok') finish(true);
      else if (status === 'reject' || status === 'cancel') finish(false);
    });
  }

  function registerListenerEvents() {
    if (eventDisposables.length > 0) return;
    const add = (registration) => {
      if (registration && typeof registration.dispose === 'function') eventDisposables.push(registration);
    };
    try {
      if (host.window && typeof host.window.onDidChangeActiveTextEditor === 'function') {
        add(
          host.window.onDidChangeActiveTextEditor(() => {
            if (state.disposed || !state.listening) return;
            refreshVisibleDecorations();
            updateNavigationContext();
          })
        );
      }
      if (host.window && typeof host.window.onDidChangeVisibleTextEditors === 'function') {
        add(
          host.window.onDidChangeVisibleTextEditors(() => {
            if (state.disposed || !state.listening) return;
            refreshVisibleDecorations();
            updateNavigationContext();
          })
        );
      }
      if (host.workspace && typeof host.workspace.onDidChangeTextDocument === 'function') {
        add(
          host.workspace.onDidChangeTextDocument((event) => {
            if (state.disposed || !state.listening) return;
            if (event && event.document) handleDocumentChanged(event.document);
          })
        );
      }
    } catch {
      // Optional event APIs unavailable in minimal hosts.
    }
  }

  function releaseListenerEvents() {
    for (const registration of eventDisposables) {
      try {
        if (registration && typeof registration.dispose === 'function') registration.dispose();
      } catch {
        // Already disposed.
      }
    }
    eventDisposables = [];
  }

  function cancelWaits() {
    for (const cancel of [...activeWaits]) {
      try {
        cancel();
      } catch {
        // Already settled.
      }
    }
    activeWaits.clear();
    pendingSyncTargets.clear();
  }

  function validateMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
    if (message.kind !== 'change') return false;
    const { project, path: targetPath, before, after } = message;
    if (
      typeof project !== 'string' ||
      typeof targetPath !== 'string' ||
      typeof before !== 'string' ||
      typeof after !== 'string'
    ) {
      return false;
    }
    if (!project || !targetPath) return false;
    if (project.length > settings.maxPathChars || targetPath.length > settings.maxPathChars) return false;
    if (before === after) return false;
    const beforeBytes = Buffer.byteLength(before, 'utf8');
    const afterBytes = Buffer.byteLength(after, 'utf8');
    if (beforeBytes > settings.maxContentBytes || afterBytes > settings.maxContentBytes) return false;
    if (beforeBytes + afterBytes > settings.maxPayloadBytes) return false;
    return true;
  }

  function decodeFrame(frame) {
    if (!frame || frame.length === 0) return null;
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(frame);
    } catch {
      return null;
    }
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return null;
    }
    return validateMessage(message) ? message : null;
  }

  async function handleEvent(message) {
    if (state.disposed || !state.listening) {
      ignoreEvent();
      return;
    }
    if (!host.workspace || host.workspace.isTrusted !== true || (host.env && host.env.remoteName)) {
      ignoreEvent();
      return;
    }

    const { project, path: rawPath, before, after } = message;

    if (!isLocalAbsolutePath(platform, project, settings.maxPathChars)) {
      ignoreEvent();
      return;
    }
    let projectCanonical;
    try {
      projectCanonical = realpathLocal(project);
      if (!isLocalAbsolutePath(platform, projectCanonical, settings.maxPathChars)) {
        ignoreEvent();
        return;
      }
      if (!fs.statSync(projectCanonical).isDirectory()) {
        ignoreEvent();
        return;
      }
    } catch {
      ignoreEvent();
      return;
    }
    const projectKey = normalizeForCompare(platform, projectCanonical);
    const projectRoots = state.roots.filter(
      (root) => root.key === projectKey || isWithinRoot(projectCanonical, root.canonical, platform)
    );
    if (projectRoots.length === 0) {
      ignoreEvent();
      return;
    }

    if (!isLocalAbsolutePath(platform, rawPath, settings.maxPathChars)) {
      ignoreEvent();
      return;
    }
    if (segmentsOf(platform, rawPath).some((segment) => segment === '..')) {
      ignoreEvent();
      return;
    }
    if (hasBannedSegments(platform, rawPath)) {
      ignoreEvent();
      return;
    }

    let canonicalFile;
    try {
      canonicalFile = realpathLocal(rawPath);
      if (!isLocalAbsolutePath(platform, canonicalFile, settings.maxPathChars)) {
        ignoreEvent();
        return;
      }
    } catch {
      ignoreEvent();
      return;
    }
    const matchedRoot = projectRoots.find((root) =>
      isWithinRoot(root.canonical, canonicalFile, platform)
    );
    if (!matchedRoot) {
      ignoreEvent();
      return;
    }
    if (hasBannedSegments(platform, canonicalFile)) {
      ignoreEvent();
      return;
    }

    let fileSize;
    try {
      const linkStat = fs.lstatSync(canonicalFile);
      if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
        ignoreEvent();
        return;
      }
      const fileStat = fs.statSync(canonicalFile);
      if (!fileStat.isFile()) {
        ignoreEvent();
        return;
      }
      fileSize = fileStat.size;
    } catch {
      ignoreEvent();
      return;
    }
    if (fileSize > settings.maxContentBytes) {
      ignoreEvent();
      return;
    }

    let bytes;
    try {
      bytes = fs.readFileSync(canonicalFile);
    } catch {
      ignoreEvent();
      return;
    }
    if (bytes.length > settings.maxContentBytes || bytes.includes(0)) {
      ignoreEvent();
      return;
    }
    let diskText;
    try {
      diskText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      ignoreEvent();
      return;
    }
    if (diskText !== after) {
      ignoreEvent();
      return;
    }

    const openDocuments = Array.isArray(host.workspace.textDocuments) ? host.workspace.textDocuments : [];
    const existing = openDocuments.find(
      (doc) => doc && doc.uri && doc.uri.scheme === 'file' && sameFilePath(doc.uri.fsPath, canonicalFile, platform)
    );
    const canonicalKey = normalizeForCompare(platform, canonicalFile);
    if (existing) {
      if (existing.isDirty === true || existing.isModified === true) {
        invalidateEntry(canonicalKey);
        updateNavigationContext();
        ignoreEvent();
        return;
      }
      if (typeof existing.getText === 'function') {
        let existingText;
        try {
          existingText = existing.getText();
        } catch {
          ignoreEvent();
          return;
        }
        if (normalizeText(existingText) !== normalizeText(after)) {
          const pendingTarget = normalizeText(after);
          let pending = pendingSyncTargets.get(canonicalKey);
          if (!pending) {
            pending = new Set();
            pendingSyncTargets.set(canonicalKey, pending);
          }
          pending.add(pendingTarget);
          let synced;
          try {
            synced = await waitForDocumentSync(existing, after);
          } finally {
            pending.delete(pendingTarget);
            if (pending.size === 0) pendingSyncTargets.delete(canonicalKey);
          }
          if (state.disposed || !state.listening) {
            ignoreEvent();
            return;
          }
          if (!synced || !isDocumentClean(existing)) {
            if (!isDocumentClean(existing)) invalidateEntry(canonicalKey);
            else markEntryStale(canonicalKey);
            ignoreEvent();
            return;
          }
        }
      }
    }

    let document;
    try {
      document = await host.workspace.openTextDocument(host.Uri.file(canonicalFile));
    } catch {
      ignoreEvent();
      return;
    }
    if (!document) {
      ignoreEvent();
      return;
    }
    if (document.isDirty === true || document.isModified === true) {
      invalidateEntry(canonicalKey);
      updateNavigationContext();
      ignoreEvent();
      return;
    }
    let documentText;
    try {
      documentText = document.getText();
    } catch {
      ignoreEvent();
      return;
    }
    if (normalizeText(documentText) !== normalizeText(after)) {
      ignoreEvent();
      return;
    }

    let editor;
    try {
      editor = await host.window.showTextDocument(document, { preview: false, preserveFocus: true });
    } catch {
      ignoreEvent();
      return;
    }
    if (!editor || !editor.document) {
      ignoreEvent();
      return;
    }

    const normalizedBefore = normalizeText(before);
    const normalizedAfter = normalizeText(after);
    let entry = state.tracked.get(canonicalKey);
    if (!entry) {
      entry = {
        canonicalFile,
        baseline: normalizedBefore,
        lastAfter: normalizedAfter,
        highlights: { hunks: [], truncated: false, omittedLines: 0, newLineCount: 1, firstChangedLine: null },
        activeHunk: 0,
      };
    } else if (entry.lastAfter !== normalizedBefore) {
      entry.canonicalFile = canonicalFile;
      entry.baseline = normalizedBefore;
      entry.lastAfter = normalizedAfter;
      entry.activeHunk = 0;
    } else {
      entry.canonicalFile = canonicalFile;
      entry.lastAfter = normalizedAfter;
    }
    entry.stale = false;
    ensureDecorationTypes();
    touchTracked(canonicalKey, entry);
    refreshEntryHighlights(entry);
    refreshVisibleDecorations();

    const rawRevealLine =
      entry.highlights.hunks.length > 0 ? entry.highlights.hunks[0].anchorLine : null;
    if (rawRevealLine !== null && typeof editor.revealRange === 'function') {
      try {
        const lineCount =
          typeof document.lineCount === 'number' && document.lineCount > 0 ? document.lineCount : 1;
        const revealLine = Math.max(0, Math.min(lineCount - 1, rawRevealLine));
        const revealType = host.TextEditorRevealType
          ? host.TextEditorRevealType.InCenterIfOutsideViewport
          : 2;
        editor.revealRange(new host.Range(revealLine, 0, revealLine, 0), revealType);
      } catch {
        // Revealing is best effort; opening and decorations still count.
      }
    }
    updateNavigationContext();
    state.accepted += 1;
    updateStatusBar();
  }

  function processFrame(frame) {
    const message = decodeFrame(frame);
    if (!message) return false;
    void handleEvent(message).catch(() => {
      ignoreEvent();
    });
    return true;
  }

  function handleConnection(socket, server) {
    if (state.disposed || !state.listening || state.server !== server) {
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
      return;
    }
    if (state.connections.size >= settings.maxConnections) {
      ignoreEvent();
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
      return;
    }

    state.connections.add(socket);
    let chunks = [];
    let size = 0;
    let frameSeen = false;
    let rejected = false;
    let cleaned = false;

    const rejectOnce = () => {
      if (rejected) return;
      rejected = true;
      ignoreEvent();
    };
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      state.connections.delete(socket);
    };

    try {
      socket.setTimeout(settings.connectionTimeoutMs, () => {
        try {
          socket.destroy();
        } catch {
          // Already closed.
        }
      });
    } catch {
      // Timeout setup failed; the connection remains bounded by the frame cap.
    }

    socket.on('close', cleanup);
    socket.on('error', () => {
      cleanup();
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
    });
    socket.on('end', () => {
      if (!frameSeen) rejectOnce();
      cleanup();
    });
    socket.on('data', (chunk) => {
      if (frameSeen || cleaned) return;
      const newlineIndex = chunk.indexOf(0x0a);
      if (newlineIndex === -1) {
        size += chunk.length;
        if (size > settings.maxFrameBytes) {
          frameSeen = true;
          rejectOnce();
          cleanup();
          try {
            socket.destroy();
          } catch {
            // Already closed.
          }
          return;
        }
        chunks.push(chunk);
        return;
      }

      const linePart = chunk.subarray(0, newlineIndex);
      size += linePart.length;
      frameSeen = true;
      if (size > settings.maxFrameBytes) {
        rejectOnce();
        chunks = [];
        cleanup();
        try {
          socket.destroy();
        } catch {
          // Already closed.
        }
        return;
      }
      chunks.push(linePart);
      const frame = Buffer.concat(chunks, size);
      chunks = [];
      size = 0;
      cleanup();
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
      if (!processFrame(frame)) rejectOnce();
    });
  }

  function closeServer(server) {
    return new Promise((resolve) => {
      if (!server) {
        resolve();
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 300);
      if (timer && typeof timer.unref === 'function') timer.unref();
      if (!server.listening) {
        try {
          server.close(finish);
        } catch {
          finish();
        }
        return;
      }
      try {
        server.close(finish);
      } catch {
        finish();
      }
    });
  }

  async function start({ explicit = false } = {}) {
    ensureUi();
    if (state.disposed) return getStatus();
    if (state.listening && state.server) return getStatus();
    if (state.starting) return state.starting;

    state.starting = (async () => {
      const eligible = eligibility();
      if (!eligible.ok) {
        state.state = 'inactive';
        state.inactiveReason = eligible.reason;
        state.listening = false;
        updateStatusBar();
        if (explicit && !state.inactiveNotified) {
          state.inactiveNotified = true;
          host.window.showWarningMessage(
            'Gentle Live: open a trusted local folder to start. Remote and untrusted workspaces are not listened to.'
          );
        }
        return getStatus();
      }

      const roots = resolveWorkspaceRoots();
      if (roots.length === 0) {
        state.state = 'inactive';
        state.inactiveReason = 'no-local';
        state.listening = false;
        updateStatusBar();
        if (explicit && !state.inactiveNotified) {
          state.inactiveNotified = true;
          host.window.showWarningMessage(
            'Gentle Live: open a trusted local folder to start. Remote and untrusted workspaces are not listened to.'
          );
        }
        return getStatus();
      }

      const endpoint = resolveEndpoint(platform, env);
      const endpointCheck = validateEndpoint(platform, endpoint);
      if (!endpointCheck.ok) {
        state.state = 'invalid-endpoint';
        state.listening = false;
        updateStatusBar();
        if (!state.invalidNotified) {
          state.invalidNotified = true;
          host.window.showWarningMessage(
            'Gentle Live: invalid GENTLE_LIVE_SOCKET. Use a local named pipe on Windows or a local Unix socket path, not TCP or a remote address.'
          );
        }
        return getStatus();
      }

      if (platform !== 'win32') {
        try {
          fs.mkdirSync(path.posix.dirname(endpoint), { recursive: true, mode: 0o700 });
        } catch {
          // The bind below reports an actionable error if the directory is unusable.
        }
      }

      const server = net.createServer((socket) => handleConnection(socket, server));
      if (typeof net.Server === 'function') server.maxConnections = settings.maxConnections;
      server.on('error', () => {
        // Runtime errors after binding must not crash the extension host.
      });

      const bindResult = await new Promise((resolve) => {
        let settled = false;
        let timer;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          server.removeListener('listening', onListening);
          server.removeListener('error', onError);
          resolve(result);
        };
        const onListening = () => finish({ ok: true });
        const onError = (error) => finish({ ok: false, code: error && error.code });
        server.once('listening', onListening);
        server.once('error', onError);
        timer = setTimeout(() => finish({ ok: false, code: 'ETIMEDOUT' }), settings.bindTimeoutMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
        try {
          server.listen(endpoint);
        } catch (error) {
          finish({ ok: false, code: error && error.code });
        }
      });

      if (!bindResult.ok) {
        await closeServer(server);
        if (bindResult.code === 'EADDRINUSE' || bindResult.code === 'EACCES') {
          state.state = 'busy';
          state.listening = false;
          updateStatusBar();
          if (!state.busyNotified) {
            state.busyNotified = true;
            host.window.showWarningMessage(
              "Gentle Live: listener busy — the address is already in use by another receiver (Neovim or another VS Code window). Stop it, then run 'Gentle Live: Start'."
            );
          }
        } else {
          state.state = 'error';
          state.listening = false;
          updateStatusBar();
          if (!state.errorNotified) {
            state.errorNotified = true;
            host.window.showWarningMessage(
              "Gentle Live: could not start listening. Check that GENTLE_LIVE_SOCKET points to a usable local address, then run 'Gentle Live: Start'."
            );
          }
        }
        return getStatus();
      }

      if (platform !== 'win32') {
        try {
          fs.chmodSync(endpoint, 0o600);
        } catch {
          await closeServer(server);
          state.state = 'error';
          state.listening = false;
          updateStatusBar();
          if (!state.errorNotified) {
            state.errorNotified = true;
            host.window.showWarningMessage(
              "Gentle Live: could not secure the local socket. Stop any competing receiver, then run 'Gentle Live: Start'."
            );
          }
          return getStatus();
        }
      }

      if (state.disposed) {
        await closeServer(server);
        return getStatus();
      }

      state.server = server;
      state.endpoint = endpoint;
      state.roots = roots;
      state.socketPath = platform !== 'win32' ? endpoint : null;
      state.listening = true;
      state.state = 'listening';
      state.busyNotified = false;
      state.errorNotified = false;
      registerListenerEvents();
      updateNavigationContext();
      updateStatusBar();
      if (explicit) host.window.showInformationMessage('Gentle Live: listening.');
      return getStatus();
    })().finally(() => {
      state.starting = null;
    });

    return state.starting;
  }

  async function stop() {
    if (state.disposed) return getStatus();
    const starting = state.starting;
    if (starting) {
      try {
        await starting;
      } catch {
        // Start already reported its own result.
      }
    }

    const server = state.server;
    state.server = null;
    state.listening = false;
    state.roots = [];
    state.endpoint = '';
    cancelWaits();
    releaseListenerEvents();
    for (const socket of [...state.connections]) {
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
    }
    state.connections.clear();
    state.tracked.clear();
    clearAllDecorations();
    disposeDecorationTypes();
    updateNavigationContext();
    if (server) await closeServer(server);
    if (platform !== 'win32' && state.socketPath) {
      try {
        const stat = fs.lstatSync(state.socketPath);
        if (stat.isSocket()) fs.unlinkSync(state.socketPath);
      } catch {
        // The socket was already removed by the owner.
      }
      state.socketPath = null;
    }
    state.state = 'stopped';
    state.busyNotified = false;
    state.starting = null;
    updateStatusBar();
    return getStatus();
  }

  async function activate() {
    if (state.disposed) return getStatus();
    ensureUi();
    await start({ explicit: false });
    return getStatus();
  }

  async function dispose() {
    if (state.disposed) {
      if (state.starting) {
        try {
          await state.starting;
        } catch {
          // Start already settled.
        }
      }
      return;
    }
    state.disposed = true;
    if (state.starting) {
      try {
        await state.starting;
      } catch {
        // Start already settled.
      }
    }
    const server = state.server;
    state.server = null;
    state.listening = false;
    state.roots = [];
    state.endpoint = '';
    cancelWaits();
    releaseListenerEvents();
    for (const socket of [...state.connections]) {
      try {
        socket.destroy();
      } catch {
        // Already closed.
      }
    }
    state.connections.clear();
    state.tracked.clear();
    clearAllDecorations();
    disposeDecorationTypes();
    updateNavigationContext();
    if (server) await closeServer(server);
    if (platform !== 'win32' && state.socketPath) {
      try {
        const stat = fs.lstatSync(state.socketPath);
        if (stat.isSocket()) fs.unlinkSync(state.socketPath);
      } catch {
        // Already removed.
      }
      state.socketPath = null;
    }
    state.state = 'stopped';
    if (statusBar) {
      try {
        statusBar.hide();
        statusBar.dispose();
      } catch {
        // Already disposed.
      }
      statusBar = null;
    }
    for (const disposable of disposables) {
      try {
        if (disposable && typeof disposable.dispose === 'function') disposable.dispose();
      } catch {
        // Already disposed.
      }
    }
    disposables = [];
  }

  return {
    activate,
    start,
    stop,
    dispose,
    getStatus,
    statusMessage,
  };
}

function DEFAULT_HIGHLIGHT(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  return fallback;
}

module.exports = {
  DEFAULTS,
  resolveEndpoint,
  validateEndpoint,
  createReceiver,
};
