'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { createReceiver } = require('../receiver');
const { createMockHost } = require('./helpers');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gentle-live-child-'));
const workspace = path.join(scratch, 'workspace');
fs.mkdirSync(workspace, { recursive: true });

const file = path.join(workspace, 'from-pi.txt');
const after = 'from pi\nsecond line\n';
fs.writeFileSync(file, after, 'utf8');

const endpoint =
  process.platform === 'win32'
    ? `\\\\.\\pipe\\gentle-live-child-${process.pid}-${crypto.randomUUID().slice(0, 8)}`
    : path.join(scratch, 'receiver.sock');

let emitted = false;
let stopped = false;
let receiver;
let mock;

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function decorationSummary() {
  return mock.decorationTypes.map((type) => ({
    backgroundColor: type.options && type.options.backgroundColor ? type.options.backgroundColor.id : null,
    borderColor: type.options && type.options.borderColor ? type.options.borderColor.id : null,
    isWholeLine: Boolean(type.options && type.options.isWholeLine),
    disposed: type.disposed,
  }));
}

mock = createMockHost({
  workspaceRoot: workspace,
  onDecoration: (editor, type, ranges) => {
    if (emitted) return;
    const backgroundColor = type.options && type.options.backgroundColor && type.options.backgroundColor.id;
    if (backgroundColor !== 'diffEditor.insertedLineBackground') return;
    if (!Array.isArray(ranges) || ranges.length === 0) return;
    emitted = true;
    const show = mock.workspaceState.showCalls.at(-1);
    emit({
      event: 'highlight',
      endpoint,
      workspace,
      file,
      filePath: editor.document.uri.fsPath,
      addedLines: ranges.map((option) => (option && option.range ? option.range.start.line : null)),
      isWholeLine: Boolean(type.options.isWholeLine),
      decorations: decorationSummary(),
      showPreserveFocus: Boolean(show && show.options && show.options.preserveFocus),
      openWithPreviewFalse: Boolean(show && show.options && show.options.preview === false),
      webviewPanelCalls: mock.webviewPanelCalls.length,
      applyEdits: mock.workspaceState.applyEditCalls.length,
      saves: mock.workspaceState.textDocuments.reduce((total, doc) => total + doc.saveCalls, 0),
    });
  },
});

async function stop() {
  if (stopped) return;
  stopped = true;
  try {
    if (receiver) await receiver.dispose();
  } finally {
    const decorationsCleared =
      mock.editors.length > 0 &&
      mock.editors.every((editor) =>
        [...editor.decorations.values()].every((ranges) => Array.isArray(ranges) && ranges.length === 0)
      );
    const decorationTypesDisposed =
      mock.decorationTypes.length > 0 && mock.decorationTypes.every((type) => type.disposed);
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch {
      // The parent records the path if cleanup fails.
    }
    emit({
      event: 'stopped',
      removed: !fs.existsSync(scratch),
      decorationsCleared,
      decorationTypesDisposed,
      webviewPanelCalls: mock.webviewPanelCalls.length,
      scratch,
    });
    process.exit(0);
  }
}

receiver = createReceiver(mock.host, {
  platform: process.platform,
  env: { GENTLE_LIVE_SOCKET: endpoint },
});

let stdinBuffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk;
  let newline = stdinBuffer.indexOf('\n');
  while (newline !== -1) {
    const line = stdinBuffer.slice(0, newline).trim();
    stdinBuffer = stdinBuffer.slice(newline + 1);
    if (line) {
      try {
        const command = JSON.parse(line);
        if (command && command.action === 'stop') void stop();
      } catch {
        // Ignore malformed control lines in the test child.
      }
    }
    newline = stdinBuffer.indexOf('\n');
  }
});
process.on('SIGTERM', () => {
  void stop();
});

const safety = setTimeout(() => {
  process.stderr.write('transport child timed out\n');
  process.exit(2);
}, 15000);
safety.unref();

receiver
  .activate()
  .then(() => {
    emit({ event: 'ready', endpoint, workspace, file, pid: process.pid });
  })
  .catch((error) => {
    process.stderr.write(`${error && error.stack ? error.stack : String(error)}\n`);
    process.exit(1);
  });
