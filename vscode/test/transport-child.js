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

function emit(event) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

const mock = createMockHost({
  workspaceRoot: workspace,
  onWebviewPost: ({ panel, message }) => {
    if (emitted || !message || message.type !== 'review') return;
    emitted = true;
    const show = mock.workspaceState.showCalls.at(-1);
    const reveal = panel.revealCalls.at(-1);
    emit({
      event: 'review',
      endpoint,
      workspace,
      file,
      panelType: panel.viewType,
      panelTitle: panel.title,
      rows: message.rows,
      hunkCount: message.hunkCount,
      activeHunk: message.activeHunk,
      truncated: message.truncated,
      filePath: message.filePath,
      showPreserveFocus: Boolean(show && show.options && show.options.preserveFocus),
      openWithPreviewFalse: Boolean(show && show.options && show.options.preview === false),
      revealPreserveFocus: Boolean(reveal && reveal.preserveFocus),
      enableCommandUris: Boolean(panel.options && panel.options.enableCommandUris),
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
    try {
      fs.rmSync(scratch, { recursive: true, force: true });
    } catch {
      // The parent records the path if cleanup fails.
    }
    emit({
      event: 'stopped',
      removed: !fs.existsSync(scratch),
      panelsDisposed: mock.webviewPanels.length > 0 && mock.webviewPanels.every((panel) => panel.disposed),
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
