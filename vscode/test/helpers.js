'use strict';

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

class MockThemeColor {
  constructor(id) {
    this.id = id;
  }
}

class MockUri {
  constructor(fsPath, scheme = 'file') {
    this.fsPath = fsPath;
    this.scheme = scheme;
    this.path = fsPath.replace(/\\/g, '/');
  }

  static file(fsPath) {
    return new MockUri(fsPath, 'file');
  }

  toString() {
    return `${this.scheme}://${this.path}`;
  }
}

class MockRange {
  constructor(startLine, startCharacter, endLine, endCharacter) {
    this.start = { line: startLine, character: startCharacter };
    this.end = { line: endLine, character: endCharacter };
  }
}

class MockPosition {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}

class MockSelection extends MockRange {
  constructor(anchorOrLine, activeOrCharacter, activeLine, activeCharacter) {
    let anchorLine;
    let anchorCharacter;
    let activeLineValue;
    let activeCharacterValue;
    if (anchorOrLine && typeof anchorOrLine === 'object') {
      anchorLine = anchorOrLine.line;
      anchorCharacter = anchorOrLine.character;
      activeLineValue = activeOrCharacter.line;
      activeCharacterValue = activeOrCharacter.character;
    } else {
      anchorLine = anchorOrLine;
      anchorCharacter = activeOrCharacter;
      activeLineValue = activeLine;
      activeCharacterValue = activeCharacter;
    }
    const anchorBeforeActive =
      anchorLine < activeLineValue || (anchorLine === activeLineValue && anchorCharacter <= activeCharacterValue);
    const startLine = anchorBeforeActive ? anchorLine : activeLineValue;
    const startCharacter = anchorBeforeActive ? anchorCharacter : activeCharacterValue;
    const endLine = anchorBeforeActive ? activeLineValue : anchorLine;
    const endCharacter = anchorBeforeActive ? activeCharacterValue : anchorCharacter;
    super(startLine, startCharacter, endLine, endCharacter);
    this.anchor = new MockPosition(anchorLine, anchorCharacter);
    this.active = new MockPosition(activeLineValue, activeCharacterValue);
  }
}

class MockDecorationType {
  constructor(options) {
    this.options = options;
    this.disposed = false;
  }

  dispose() {
    this.disposed = true;
  }
}

function samePath(a, b) {
  if (process.platform === 'win32') {
    return a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();
  }
  return a === b;
}

function makeMockDocument(filePath, content, { isDirty = false } = {}) {
  let text = content;
  let dirty = isDirty;
  let saveCalls = 0;

  return {
    uri: MockUri.file(filePath),
    fileName: filePath,
    isUntitled: false,
    get isDirty() {
      return dirty;
    },
    set isDirty(value) {
      dirty = Boolean(value);
    },
    get isModified() {
      return dirty;
    },
    get lineCount() {
      return text.split(/\r\n|\r|\n/).length;
    },
    getText() {
      return text;
    },
    setTextForTest(value) {
      text = value;
    },
    get saveCalls() {
      return saveCalls;
    },
    async save() {
      saveCalls += 1;
      return true;
    },
  };
}

function createMockHost(options = {}) {
  const workspaceRoot = options.workspaceRoot;
  const workspaceState = {
    isTrusted: options.isTrusted !== false,
    workspaceFolders: workspaceRoot
      ? [
          {
            uri: MockUri.file(workspaceRoot),
            name: path.basename(workspaceRoot),
            index: 0,
          },
        ]
      : undefined,
    textDocuments: [],
    openCalls: [],
    showCalls: [],
    applyEditCalls: [],
  };

  const visibleTextEditors = [];
  const activeListeners = new Set();
  const visibleListeners = new Set();
  const documentListeners = new Set();
  const contexts = new Map();
  const contextCalls = [];

  const host = {
    onDecoration: options.onDecoration || null,
    ThemeColor: MockThemeColor,
    Range: MockRange,
    Position: MockPosition,
    Selection: MockSelection,
    Uri: MockUri,
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    TextEditorRevealType: {
      Default: 0,
      InCenter: 1,
      InCenterIfOutsideViewport: 2,
      AtTop: 3,
    },
    OverviewRulerLane: { Left: 1, Center: 2, Right: 4, Full: 7 },
    Disposable: class Disposable {
      constructor(dispose) {
        this._dispose = dispose;
        this.disposed = false;
      }

      dispose() {
        if (this.disposed) return;
        this.disposed = true;
        if (this._dispose) this._dispose();
      }
    },
    env: {
      remoteName: options.remoteName,
    },
    workspace: workspaceState,
    window: {},
    commands: {},
  };

  const messages = [];
  const statusItems = [];
  const decorationTypes = [];
  const editors = [];
  const webviewPanels = [];

  host.window.createWebviewPanel = (viewType, title, showOptions, panelOptions) => {
    let html = '';
    const htmlHistory = [];
    const postedMessages = [];
    const receiveListeners = new Set();
    const disposeListeners = new Set();
    const viewStateListeners = new Set();
    const revealCalls = [];
    const asWebviewUriCalls = [];
    const webview = {
      cspSource: 'vscode-webview-test',
      options: panelOptions,
      get html() {
        return html;
      },
      set html(value) {
        html = String(value);
        htmlHistory.push(html);
      },
      postMessage(message) {
        postedMessages.push(message);
        if (typeof options.onWebviewPost === 'function') {
          options.onWebviewPost({ panel, message });
        }
        return Promise.resolve(true);
      },
      onDidReceiveMessage(listener) {
        receiveListeners.add(listener);
        return {
          dispose() {
            receiveListeners.delete(listener);
          },
        };
      },
      asWebviewUri(uri) {
        asWebviewUriCalls.push(uri);
        return uri;
      },
    };
    const panel = {
      viewType,
      title,
      options: panelOptions,
      showOptions,
      webview,
      htmlHistory,
      postedMessages,
      revealCalls,
      asWebviewUriCalls,
      active: false,
      visible: false,
      disposed: false,
      disposeCalls: 0,
      reveal(viewColumn, preserveFocus) {
        revealCalls.push({ viewColumn, preserveFocus });
        panel.visible = true;
        if (preserveFocus !== true) {
          panel.active = true;
          for (const other of webviewPanels) {
            if (other !== panel) other.active = false;
          }
        }
      },
      onDidDispose(listener) {
        disposeListeners.add(listener);
        return {
          dispose() {
            disposeListeners.delete(listener);
          },
        };
      },
      onDidChangeViewState(listener) {
        viewStateListeners.add(listener);
        return {
          dispose() {
            viewStateListeners.delete(listener);
          },
        };
      },
      dispose() {
        if (panel.disposed) return;
        panel.disposed = true;
        panel.disposeCalls += 1;
        panel.visible = false;
        panel.active = false;
        for (const listener of [...disposeListeners]) listener();
        disposeListeners.clear();
        receiveListeners.clear();
        viewStateListeners.clear();
      },
      sendMessageForTest(message) {
        for (const listener of [...receiveListeners]) listener(message);
      },
      setActiveForTest(value) {
        panel.active = Boolean(value);
        if (panel.active) {
          for (const other of webviewPanels) {
            if (other !== panel) other.active = false;
          }
        }
        for (const listener of [...viewStateListeners]) listener({ webviewPanel: panel });
      },
      fireViewStateForTest() {
        for (const listener of [...viewStateListeners]) listener({ webviewPanel: panel });
      },
    };
    webviewPanels.push(panel);
    return panel;
  };

  host.window.createStatusBarItem = (alignment, priority) => {
    const item = {
      alignment,
      priority,
      text: '',
      tooltip: '',
      command: '',
      shown: false,
      disposed: false,
      show() {
        this.shown = true;
      },
      hide() {
        this.shown = false;
      },
      dispose() {
        this.disposed = true;
      },
    };
    statusItems.push(item);
    return item;
  };

  host.window.createTextEditorDecorationType = (decorationOptions) => {
    const type = new MockDecorationType(decorationOptions);
    decorationTypes.push(type);
    return type;
  };

  host.window.showTextDocument = async (document, showOptions) => {
    workspaceState.showCalls.push({ document, options: showOptions });
    let currentSelection = new MockSelection(0, 0, 0, 0);
    const selectionAssignments = [];
    const editor = {
      document,
      decorationCalls: [],
      decorations: new Map(),
      revealCalls: [],
      selectionAssignments,
      setDecorations(type, ranges) {
        const copy = Array.isArray(ranges) ? ranges.slice() : ranges;
        editor.decorationCalls.push({ type, ranges: copy });
        editor.decorations.set(type, copy);
        if (host.onDecoration) host.onDecoration(editor, type, copy);
      },
      revealRange(range, revealType) {
        editor.revealCalls.push({ range, type: revealType });
      },
    };
    Object.defineProperty(editor, 'selection', {
      enumerable: true,
      configurable: true,
      get() {
        return currentSelection;
      },
      set(value) {
        currentSelection = value;
        selectionAssignments.push(value);
      },
    });
    editors.push(editor);
    if (!visibleTextEditors.includes(editor)) visibleTextEditors.push(editor);
    return editor;
  };

  host.window.showInformationMessage = (message) => {
    messages.push({ level: 'info', message });
    return Promise.resolve(undefined);
  };
  host.window.showWarningMessage = (message) => {
    messages.push({ level: 'warning', message });
    return Promise.resolve(undefined);
  };
  host.window.showErrorMessage = (message) => {
    messages.push({ level: 'error', message });
    return Promise.resolve(undefined);
  };

  host.workspace.openTextDocument = async (uri) => {
    workspaceState.openCalls.push(uri);
    const existing = workspaceState.textDocuments.find((doc) => samePath(doc.uri.fsPath, uri.fsPath));
    if (existing) return existing;
    const content = fs.readFileSync(uri.fsPath, 'utf8');
    const doc = makeMockDocument(uri.fsPath, content);
    workspaceState.textDocuments.push(doc);
    return doc;
  };
  host.workspace.applyEdit = async () => {
    workspaceState.applyEditCalls.push(true);
    return true;
  };

  host.window.activeTextEditor = undefined;
  host.window.visibleTextEditors = visibleTextEditors;
  host.window.onDidChangeActiveTextEditor = (listener) => {
    activeListeners.add(listener);
    return {
      dispose() {
        activeListeners.delete(listener);
      },
    };
  };
  host.window.onDidChangeVisibleTextEditors = (listener) => {
    visibleListeners.add(listener);
    return {
      dispose() {
        visibleListeners.delete(listener);
      },
    };
  };
  host.workspace.onDidChangeTextDocument = (listener) => {
    documentListeners.add(listener);
    return {
      dispose() {
        documentListeners.delete(listener);
      },
    };
  };

  const registeredCommands = new Map();
  host.commands.registerCommand = (name, handler) => {
    registeredCommands.set(name, handler);
    return {
      dispose() {
        if (registeredCommands.get(name) === handler) registeredCommands.delete(name);
      },
    };
  };
  host.commands.executeCommand = async (command, ...args) => {
    if (command === 'setContext') {
      const [key, value] = args;
      contextCalls.push({ key, value });
      contexts.set(key, value);
    }
    return undefined;
  };
  host.commands.invoke = async (name, ...args) => {
    const handler = registeredCommands.get(name);
    if (!handler) throw new Error(`command not registered: ${name}`);
    return handler(...args);
  };
  host.commands.has = (name) => registeredCommands.has(name);
  host.commands.names = () => [...registeredCommands.keys()];

  return {
    host,
    workspaceState,
    messages,
    statusItems,
    decorationTypes,
    editors,
    visibleTextEditors,
    webviewPanels,
    contextCalls,
    fireWebviewMessage(panel, message) {
      panel.sendMessageForTest(message);
    },
    fireWebviewReady(panel) {
      panel.sendMessageForTest({ type: 'ready' });
    },
    postedReviews(panel) {
      return panel.postedMessages.filter((message) => message && message.type === 'review');
    },
    getContext(key = 'gentleLive.hasChanges') {
      return contexts.get(key);
    },
    fireActiveEditor(editor) {
      host.window.activeTextEditor = editor;
      for (const listener of [...activeListeners]) listener(editor);
    },
    fireVisibleEditors(editorsList) {
      if (Array.isArray(editorsList)) {
        visibleTextEditors.length = 0;
        visibleTextEditors.push(...editorsList);
      }
      for (const listener of [...visibleListeners]) listener(visibleTextEditors);
    },
    fireDocumentChange(document) {
      for (const listener of [...documentListeners]) {
        listener({ document, contentChanges: [] });
      }
    },
    listenerCounts() {
      return {
        active: activeListeners.size,
        visible: visibleListeners.size,
        document: documentListeners.size,
      };
    },
  };
}

function createScratchWorkspace() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gentle-live-vscode-'));
  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  return {
    base,
    workspace,
    cleanup() {
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

function uniqueEndpoint(scratchDirectory, tag = 'test') {
  const id = `${process.pid}-${tag}-${crypto.randomUUID().slice(0, 8)}`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\gentle-live-${id}`;
  }
  return path.join(scratchDirectory, `${id}.sock`);
}

function connectAndSend(endpoint, data, { timeoutMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ path: endpoint });
    let settled = false;

    const finish = (info) => {
      if (settled) return;
      settled = true;
      resolve(info);
    };

    socket.setTimeout(timeoutMs, () => {
      socket.destroy();
      finish({ timeout: true });
    });
    socket.on('error', (error) => finish({ error: error.code || error.message }));
    socket.on('close', () => finish({ closed: true }));
    socket.on('connect', () => {
      if (data === undefined) socket.end();
      else socket.end(data);
    });
  });
}

async function sendChange(endpoint, payload) {
  return connectAndSend(endpoint, Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8'));
}

async function sendRaw(endpoint, data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return connectAndSend(endpoint, buffer);
}

async function waitFor(predicate, { timeout = 2000, interval = 5 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeout) {
      throw new Error('waitFor timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

async function listenRaw(endpoint) {
  const server = net.createServer((socket) => {
    server.connectionCount = (server.connectionCount || 0) + 1;
    socket.on('error', () => {});
    socket.on('data', () => {});
  });
  server.connectionCount = 0;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(endpoint, resolve);
  });
  return server;
}

async function closeRaw(server, endpoint) {
  await new Promise((resolve) => server.close(resolve));
  if (process.platform !== 'win32') {
    try {
      fs.unlinkSync(endpoint);
    } catch {
      // The test socket is already gone.
    }
  }
}

module.exports = {
  MockThemeColor,
  MockUri,
  MockRange,
  MockDecorationType,
  createMockHost,
  createScratchWorkspace,
  makeMockDocument,
  uniqueEndpoint,
  connectAndSend,
  sendChange,
  sendRaw,
  waitFor,
  listenRaw,
  closeRaw,
  samePath,
};
