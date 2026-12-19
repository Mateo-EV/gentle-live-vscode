'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');
const { spawn } = require('node:child_process');

const { sendChange, waitFor } = require('./helpers');

function readLines(stream) {
  const lines = [];
  const waiters = [];
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          parsed = { event: 'text', text: line };
        }
        const waiter = waiters.shift();
        if (waiter) waiter(parsed);
        else lines.push(parsed);
      }
      newline = buffer.indexOf('\n');
    }
  });

  return {
    next(timeoutMs = 5000) {
      if (lines.length > 0) return Promise.resolve(lines.shift());
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out waiting for child line')), timeoutMs);
        waiters.push((line) => {
          clearTimeout(timer);
          resolve(line);
        });
      });
    },
  };
}

test('child-owned scratch receiver talks over the real local pipe using same Pi framing', async () => {
  const child = spawn(process.execPath, [path.join(__dirname, 'transport-child.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out = readLines(child.stdout);
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });

  let childScratch = null;
  try {
    const ready = await out.next(6000);
    assert.equal(ready.event, 'ready', stderr);
    assert.ok(ready.endpoint.startsWith('\\\\.\\pipe\\') || path.isAbsolute(ready.endpoint));
    if (process.platform === 'win32') {
      assert.match(ready.endpoint, /^\\\\.\\pipe\\gentle-live-child-/);
    }
    childScratch = path.dirname(ready.workspace);

    const canonicalRoot = fs.realpathSync.native(ready.workspace);
    const canonicalFile = fs.realpathSync.native(ready.file);
    await sendChange(ready.endpoint, {
      kind: 'change',
      project: canonicalRoot,
      path: canonicalFile,
      before: '',
      after: 'from pi\nsecond line\n',
    });

    const highlight = await out.next(4000);
    assert.equal(highlight.event, 'highlight', stderr);
    assert.equal(highlight.filePath, canonicalFile);
    assert.deepEqual(highlight.addedLines, [0, 1]);
    assert.equal(highlight.isWholeLine, true);
    assert.equal(highlight.showPreserveFocus, true);
    assert.equal(highlight.openWithPreviewFalse, true);
    assert.equal(highlight.webviewPanelCalls, 0);
    assert.equal(highlight.applyEdits, 0);
    assert.equal(highlight.saves, 0);
    assert.ok(
      highlight.decorations.some(
        (decoration) =>
          decoration.backgroundColor === 'diffEditor.insertedLineBackground' && decoration.isWholeLine === true
      )
    );
    assert.ok(
      highlight.decorations.some((decoration) => decoration.borderColor === 'diffEditor.removedTextBackground')
    );

    child.stdin.write(`${JSON.stringify({ action: 'stop' })}\n`);
    const stopped = await out.next(4000);
    assert.equal(stopped.event, 'stopped');
    assert.equal(stopped.removed, true);
    assert.equal(stopped.decorationsCleared, true);
    assert.equal(stopped.decorationTypesDisposed, true);
    assert.equal(stopped.webviewPanelCalls, 0);
    assert.equal(fs.existsSync(childScratch), false);

    const exit = await exited;
    assert.equal(exit.code, 0, stderr);
    assert.equal(stderr, '');
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([exited, waitFor(() => false, { timeout: 1500 }).catch(() => undefined)]);
    }
    if (childScratch) {
      try {
        fs.rmSync(childScratch, { recursive: true, force: true });
      } catch {
        // Child already removed its scratch directory.
      }
    }
  }
});
