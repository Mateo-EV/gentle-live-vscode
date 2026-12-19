'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');

const { createReceiver, resolveEndpoint, validateEndpoint } = require('../receiver');
const {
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
} = require('./helpers');

async function setup({ hostOptions = {}, receiverOptions = {}, endpoint, env, tag = 'test' } = {}) {
  const scratch = createScratchWorkspace();
  const selectedEndpoint = endpoint || uniqueEndpoint(scratch.base, tag);
  const mock = createMockHost({ workspaceRoot: scratch.workspace, ...hostOptions });
  const receiver = createReceiver(mock.host, {
    platform: process.platform,
    env: env || { GENTLE_LIVE_SOCKET: selectedEndpoint },
    documentSyncTimeoutMs: 100,
    ...receiverOptions,
  });

  return {
    scratch,
    endpoint: selectedEndpoint,
    mock,
    host: mock.host,
    receiver,
    async cleanup() {
      try {
        await receiver.dispose();
      } finally {
        scratch.cleanup();
      }
    },
  };
}

function canonical(filePath) {
  return fs.realpathSync.native(filePath);
}

function makeFrame(ctx, filePath, before, after, overrides = {}) {
  return {
    kind: 'change',
    project: canonical(ctx.scratch.workspace),
    path: canonical(filePath),
    before,
    after,
    ...overrides,
  };
}

async function sendFixture(ctx, file, before, after) {
  fs.writeFileSync(file, after, 'utf8');
  const existing = ctx.mock.workspaceState.textDocuments.find((doc) => sameDocumentPath(ctx, doc, file));
  if (existing) existing.setTextForTest(after);
  const accepted = ctx.receiver.getStatus().accepted;
  await sendChange(ctx.endpoint, makeFrame(ctx, file, before, after));
  await waitFor(() => ctx.receiver.getStatus().accepted === accepted + 1);
}

function sameDocumentPath(ctx, doc, file) {
  const left = doc.uri.fsPath.replace(/\\/g, '/').toLowerCase();
  const right = canonical(file).replace(/\\/g, '/').toLowerCase();
  return left === right;
}

function reviewRows(review) {
  return review.rows.map((row) => ({ kind: row.kind, text: row.text, hunk: row.hunk }));
}

function lastReview(ctx, panel = ctx.mock.webviewPanels.at(-1)) {
  return ctx.mock.postedReviews(panel).at(-1);
}

test('review panel uses bounded safe readonly red/green rendering without underline decorations or writes', async () => {
  const ctx = await setup({ tag: 'style' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'review.txt');
    const after = 'alpha\nbeta\n';
    fs.writeFileSync(file, after, 'utf8');

    await sendChange(ctx.endpoint, makeFrame(ctx, file, '', after));
    await waitFor(() => ctx.receiver.getStatus().accepted === 1);

    assert.equal(ctx.mock.decorationTypes.length, 0, 'no underline decoration types are created');
    assert.equal(ctx.mock.webviewPanels.length, 1);
    const panel = ctx.mock.webviewPanels[0];
    assert.equal(panel.viewType, 'gentleLive.review');
    assert.match(panel.title, /^Gentle Live Review:/);
    assert.match(panel.title, /review\.txt$/);
    assert.equal(panel.showOptions.preserveFocus, true);
    assert.equal(panel.options.enableScripts, true);
    assert.equal(panel.options.enableCommandUris, false);
    assert.deepEqual(panel.options.localResourceRoots, []);
    assert.equal(panel.options.retainContextWhenHidden, false);
    assert.equal(panel.revealCalls.length, 1);
    assert.equal(panel.revealCalls[0].preserveFocus, true);
    assert.equal(panel.asWebviewUriCalls.length, 0);

    const html = panel.webview.html;
    assert.match(html, /Content-Security-Policy/);
    assert.match(html, /default-src 'none'/);
    assert.match(html, /style-src 'nonce-[A-Za-z0-9]+'/);
    assert.match(html, /script-src 'nonce-[A-Za-z0-9]+'/);
    assert.ok(!/unsafe-inline|unsafe-eval/.test(html));
    assert.ok(!/https?:\/\//.test(html));
    assert.ok(!/command:|file:\/\//.test(html));
    assert.match(html, /--vscode-diffEditor-removedLineBackground/);
    assert.match(html, /--vscode-diffEditor-insertedLineBackground/);
    assert.match(html, /--vscode-diffEditor-removedTextForeground/);
    assert.match(html, /--vscode-diffEditor-insertedTextForeground/);
    assert.match(html, /textContent/);
    assert.ok(!/innerHTML|eval\(|new Function/.test(html));
    assert.ok(!/accept|discard|revert|rollback/i.test(html));
    assert.ok(!html.includes('alpha') && !html.includes('beta'), 'content is not embedded in HTML');
    assert.ok(!html.includes(canonical(file)) && !html.includes('review.txt'), 'path is not embedded in HTML');

    const review = lastReview(ctx, panel);
    assert.deepEqual(review.filePath, canonical(file));
    assert.equal(review.hunkCount, 1);
    assert.equal(review.activeHunk, 0);
    assert.equal(review.truncated, false);
    assert.deepEqual(reviewRows(review), [
      { kind: 'added', text: 'alpha', hunk: 0 },
      { kind: 'added', text: 'beta', hunk: 0 },
    ]);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), after);

    const postedBefore = ctx.mock.postedReviews(panel).length;
    ctx.mock.fireWebviewReady(panel);
    assert.equal(ctx.mock.postedReviews(panel).length, postedBefore + 1, 'ready reposts current review');
    assert.deepEqual(reviewRows(lastReview(ctx, panel)), reviewRows(review));
  } finally {
    await ctx.cleanup();
  }
});

test('positive create and edit through Pi framing open, reveal, accumulate review rows, and never edit/save', async () => {
  const ctx = await setup({ tag: 'positive' });
  try {
    await ctx.receiver.activate();
    assert.equal(ctx.receiver.getStatus().state, 'listening');

    const file = path.join(ctx.scratch.workspace, 'created.txt');
    const afterCreate = 'hello\nworld\n';
    fs.writeFileSync(file, afterCreate, 'utf8');

    await sendChange(ctx.endpoint, makeFrame(ctx, file, '', afterCreate));
    await waitFor(() => ctx.receiver.getStatus().accepted === 1);

    assert.equal(ctx.mock.workspaceState.openCalls.length, 1);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 1);
    assert.equal(ctx.mock.workspaceState.showCalls[0].options.preserveFocus, true);
    assert.equal(ctx.mock.workspaceState.showCalls[0].options.preview, false);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(ctx.mock.decorationTypes.length, 0);

    const document = ctx.mock.workspaceState.textDocuments[0];
    assert.equal(document.saveCalls, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), afterCreate);

    assert.equal(ctx.mock.webviewPanels.length, 1);
    const panel = ctx.mock.webviewPanels[0];
    const createdReview = lastReview(ctx, panel);
    assert.deepEqual(reviewRows(createdReview), [
      { kind: 'added', text: 'hello', hunk: 0 },
      { kind: 'added', text: 'world', hunk: 0 },
    ]);

    const editor = ctx.mock.editors[0];
    assert.equal(editor.selectionAssignments.length, 0);
    assert.ok(editor.revealCalls.length >= 1);

    const afterEdit = 'hello\nVS Code\nworld\n';
    fs.writeFileSync(file, afterEdit, 'utf8');
    document.setTextForTest(afterEdit);

    await sendChange(ctx.endpoint, makeFrame(ctx, file, afterCreate, afterEdit));
    await waitFor(() => ctx.receiver.getStatus().accepted === 2);

    assert.equal(ctx.mock.workspaceState.showCalls.length, 2);
    assert.equal(ctx.mock.workspaceState.showCalls[1].options.preserveFocus, true);
    assert.equal(ctx.mock.workspaceState.showCalls[1].options.preview, false);
    assert.equal(document.saveCalls, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(ctx.mock.webviewPanels.length, 1, 'one review panel is reused per file');
    assert.equal(panel.revealCalls.length, 2);
    assert.equal(panel.revealCalls[1].preserveFocus, true);

    const editedReview = lastReview(ctx, panel);
    assert.deepEqual(reviewRows(editedReview), [
      { kind: 'added', text: 'hello', hunk: 0 },
      { kind: 'added', text: 'VS Code', hunk: 0 },
      { kind: 'added', text: 'world', hunk: 0 },
    ]);
    assert.equal(editor.selectionAssignments.length, 0);
    assert.ok(editor.revealCalls.length >= 1);

    await ctx.host.commands.invoke('gentleLive.status');
    const statusMessage = ctx.mock.messages.at(-1);
    assert.equal(statusMessage.level, 'info');
    assert.match(statusMessage.message, /listening/i);
    assert.ok(!statusMessage.message.includes(ctx.scratch.workspace));
    assert.ok(!statusMessage.message.includes('created.txt'));

    const reviewCount = ctx.mock.postedReviews(panel).length;
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(panel.disposed, false, 'review panel persists for the session');
    assert.equal(ctx.mock.postedReviews(panel).length, reviewCount, 'no timer redraws review state');
    assert.deepEqual(reviewRows(lastReview(ctx, panel)), reviewRows(editedReview));
  } finally {
    await ctx.cleanup();
  }
});

test('accumulates per-file baseline to latest rows including red removed rows above green added rows', async () => {
  const ctx = await setup({ tag: 'accumulate' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'accumulate.txt');
    const initial = ['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'old', 'a9'].join('\n') + '\n';
    const after1 = ['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'first', 'a9'].join('\n') + '\n';
    const after2 = ['new0', 'new1', 'a0', 'a1', 'a2', 'changed3', 'a3', 'a4', 'a5', 'a6', 'a7', 'first'].join('\n') + '\n';

    await sendFixture(ctx, file, initial, after1);
    const panel = ctx.mock.webviewPanels[0];
    assert.deepEqual(reviewRows(lastReview(ctx, panel)), [
      { kind: 'context', text: 'a6', hunk: 0 },
      { kind: 'context', text: 'a7', hunk: 0 },
      { kind: 'removed', text: 'old', hunk: 0 },
      { kind: 'added', text: 'first', hunk: 0 },
      { kind: 'context', text: 'a9', hunk: 0 },
    ]);

    await sendFixture(ctx, file, after1, after2);
    assert.equal(ctx.mock.webviewPanels.length, 1, 'same file reuses its panel');
    const review = lastReview(ctx, panel);
    assert.equal(review.hunkCount, 2);
    assert.equal(review.activeHunk, 0);
    assert.deepEqual(reviewRows(review), [
      { kind: 'added', text: 'new0', hunk: 0 },
      { kind: 'added', text: 'new1', hunk: 0 },
      { kind: 'context', text: 'a0', hunk: 0 },
      { kind: 'context', text: 'a1', hunk: 0 },
      { kind: 'context', text: 'a2', hunk: 0 },
      { kind: 'added', text: 'changed3', hunk: 0 },
      { kind: 'context', text: 'a3', hunk: 0 },
      { kind: 'context', text: 'a4', hunk: 0 },
      { kind: 'context', text: 'a6', hunk: 1 },
      { kind: 'context', text: 'a7', hunk: 1 },
      { kind: 'removed', text: 'old', hunk: 1 },
      { kind: 'removed', text: 'a9', hunk: 1 },
      { kind: 'added', text: 'first', hunk: 1 },
    ]);
    const editor = ctx.mock.editors.at(-1);
    assert.equal(editor.selectionAssignments.length, 0);
    assert.ok(editor.revealCalls.length >= 1);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.textDocuments.at(-1).saveCalls, 0);

    const reviewCount = ctx.mock.postedReviews(panel).length;
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(panel.disposed, false);
    assert.equal(ctx.mock.postedReviews(panel).length, reviewCount, 'session accumulation does not expire on a timer');
    assert.deepEqual(reviewRows(lastReview(ctx, panel)), reviewRows(review));
  } finally {
    await ctx.cleanup();
  }
});

function makeLines(count, overrides = {}) {
  const lines = [];
  for (let index = 0; index < count; index += 1) {
    lines.push(Object.prototype.hasOwnProperty.call(overrides, index) ? overrides[index] : `l${index}`);
  }
  return lines.join('\n') + '\n';
}

test('previous and next navigation is scoped to the review view, wraps, and ignores invalid messages', async () => {
  const ctx = await setup({ tag: 'navigation' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'navigate.txt');
    const initial = makeLines(21);
    const after = makeLines(21, { 2: 'c2', 10: 'c10', 18: 'c18' });
    await sendFixture(ctx, file, initial, after);

    assert.equal(ctx.mock.webviewPanels.length, 1);
    const panel = ctx.mock.webviewPanels[0];
    const review = lastReview(ctx, panel);
    assert.equal(review.hunkCount, 3);
    assert.equal(review.activeHunk, 0);
    const html = panel.webview.html;
    assert.match(html, /id="review-prev"[^>]*>Previous</);
    assert.match(html, /id="review-next"[^>]*>Next</);
    assert.match(html, /type: 'navigate', direction: 'previous'/);
    assert.match(html, /type: 'navigate', direction: 'next'/);

    const navigate = (direction) => ctx.mock.fireWebviewMessage(panel, { type: 'navigate', direction });
    const expectations = [
      ['next', 1],
      ['next', 2],
      ['next', 0],
      ['previous', 2],
      ['previous', 1],
      ['previous', 0],
    ];
    for (const [direction, expected] of expectations) {
      navigate(direction);
      const updated = lastReview(ctx, panel);
      assert.equal(updated.activeHunk, expected, direction);
      assert.equal(updated.hunkCount, 3);
    }

    panel.setActiveForTest(true);
    await ctx.host.commands.invoke('gentleLive.next');
    assert.equal(lastReview(ctx, panel).activeHunk, 1);
    await ctx.host.commands.invoke('gentleLive.previous');
    assert.equal(lastReview(ctx, panel).activeHunk, 0);
    await ctx.host.commands.invoke('gentleLive.previous');
    assert.equal(lastReview(ctx, panel).activeHunk, 2, 'command wraps around too');

    const editor = ctx.mock.editors.at(-1);
    const document = ctx.mock.workspaceState.textDocuments.at(-1);
    const revealCalls = editor.revealCalls.length;
    const selectionAssignments = editor.selectionAssignments.length;
    const openCalls = ctx.mock.workspaceState.openCalls.length;
    const showCalls = ctx.mock.workspaceState.showCalls.length;
    const applyCalls = ctx.mock.workspaceState.applyEditCalls.length;
    const postedCount = ctx.mock.postedReviews(panel).length;

    const invalidMessages = [
      null,
      'navigate',
      {},
      { type: 'navigate' },
      { type: 'navigate', direction: 'next', extra: true },
      { type: 'navigate', direction: 'sideways' },
      { type: 'command', command: 'workbench.action.files.save' },
      { type: 'open', path: canonical(file) },
      [{ type: 'navigate', direction: 'next' }],
    ];
    for (const message of invalidMessages) ctx.mock.fireWebviewMessage(panel, message);
    assert.equal(ctx.mock.postedReviews(panel).length, postedCount, 'invalid webview messages are ignored');
    assert.equal(lastReview(ctx, panel).activeHunk, 2);
    assert.equal(editor.revealCalls.length, revealCalls);
    assert.equal(editor.selectionAssignments.length, selectionAssignments);
    assert.equal(ctx.mock.workspaceState.openCalls.length, openCalls);
    assert.equal(ctx.mock.workspaceState.showCalls.length, showCalls);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, applyCalls);
    assert.equal(document.saveCalls, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), after);
  } finally {
    await ctx.cleanup();
  }
});

test('preserves exact rows for pure delete, pure add, replacements, and blank lines without false marks', async () => {
  const ctx = await setup({ tag: 'rows' });
  try {
    await ctx.receiver.activate();
    const cases = [
      {
        name: 'replace.txt',
        before: 'keep0\nkeep1\nold1\nold2\nkeep2\nkeep3\n',
        after: 'keep0\nkeep1\nnew1\nkeep2\nkeep3\n',
        expected: [
          { kind: 'context', text: 'keep0', hunk: 0 },
          { kind: 'context', text: 'keep1', hunk: 0 },
          { kind: 'removed', text: 'old1', hunk: 0 },
          { kind: 'removed', text: 'old2', hunk: 0 },
          { kind: 'added', text: 'new1', hunk: 0 },
          { kind: 'context', text: 'keep2', hunk: 0 },
          { kind: 'context', text: 'keep3', hunk: 0 },
        ],
      },
      {
        name: 'delete-blank.txt',
        before: 'a\n\nb\n',
        after: 'a\nb\n',
        expected: [
          { kind: 'context', text: 'a', hunk: 0 },
          { kind: 'removed', text: '', hunk: 0 },
          { kind: 'context', text: 'b', hunk: 0 },
        ],
      },
      {
        name: 'add-blank.txt',
        before: 'x\ny\n',
        after: 'x\n\ny\n',
        expected: [
          { kind: 'context', text: 'x', hunk: 0 },
          { kind: 'added', text: '', hunk: 0 },
          { kind: 'context', text: 'y', hunk: 0 },
        ],
      },
      {
        name: 'delete-only.txt',
        before: 'p\nDROP\nq\n',
        after: 'p\nq\n',
        expected: [
          { kind: 'context', text: 'p', hunk: 0 },
          { kind: 'removed', text: 'DROP', hunk: 0 },
          { kind: 'context', text: 'q', hunk: 0 },
        ],
      },
      {
        name: 'add-only.txt',
        before: 'p\nq\n',
        after: 'p\nADD\nq\n',
        expected: [
          { kind: 'context', text: 'p', hunk: 0 },
          { kind: 'added', text: 'ADD', hunk: 0 },
          { kind: 'context', text: 'q', hunk: 0 },
        ],
      },
    ];

    for (const entry of cases) {
      const file = path.join(ctx.scratch.workspace, entry.name);
      await sendFixture(ctx, file, entry.before, entry.after);
      const panel = ctx.mock.webviewPanels.at(-1);
      const review = lastReview(ctx, panel);
      assert.deepEqual(reviewRows(review), entry.expected, entry.name);
      assert.equal(review.hunkCount, 1, entry.name);
    }
    assert.equal(ctx.mock.decorationTypes.length, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('newline-only add and remove show a clear EOF review row and navigable hunk', async () => {
  const ctx = await setup({ tag: 'eof-newline' });
  try {
    await ctx.receiver.activate();
    const cases = [
      ['eof-added.txt', 'alpha\nbeta', 'alpha\nbeta\n', 'added'],
      ['eof-removed.txt', 'gamma\ndelta\n', 'gamma\ndelta', 'removed'],
      ['eof-crlf.txt', 'one\r\ntwo', 'one\ntwo\n', 'added'],
    ];
    for (const [name, before, after, kind] of cases) {
      const file = path.join(ctx.scratch.workspace, name);
      await sendFixture(ctx, file, before, after);
      const panel = ctx.mock.webviewPanels.at(-1);
      const review = lastReview(ctx, panel);
      assert.equal(review.hunkCount, 1, name);
      assert.equal(review.activeHunk, 0, name);
      assert.equal(review.truncated, false, name);
      assert.equal(review.rows.length, 1, name);
      assert.equal(review.rows[0].kind, kind, name);
      assert.equal(review.rows[0].hunk, 0, name);
      assert.match(review.rows[0].text, new RegExp(`EOF.*newline.*${kind}`, 'i'), name);
      if (name === 'eof-added.txt') {
        panel.setActiveForTest(true);
        await ctx.host.commands.invoke('gentleLive.next');
        assert.equal(lastReview(ctx, panel).hunkCount, 1);
        assert.equal(lastReview(ctx, panel).activeHunk, 0);
      }
    }
    const normalizedFile = path.join(ctx.scratch.workspace, 'normalized.txt');
    await sendFixture(ctx, normalizedFile, 'same\r\nlines\r\n', 'same\nlines\n');
    const normalizedReview = lastReview(ctx, ctx.mock.webviewPanels.at(-1));
    assert.equal(normalizedReview.hunkCount, 0);
    assert.deepEqual(normalizedReview.rows, []);
  } finally {
    await ctx.cleanup();
  }
});

test('isolates changes per file, updates hasChanges for the active file, and never actuates dirty buffers', async () => {
  const ctx = await setup({ tag: 'isolation' });
  try {
    await ctx.receiver.activate();
    const fileA = path.join(ctx.scratch.workspace, 'a.txt');
    const fileB = path.join(ctx.scratch.workspace, 'b.txt');
    const a0 = 'a0\na1\na2\n';
    const a1 = 'a0\nA1\na2\n';
    const b0 = 'b0\nb1\nb2\nb3\n';
    const b1 = 'b0\nb1\nB2\nb3\n';

    await sendFixture(ctx, fileA, a0, a1);
    const panelA = ctx.mock.webviewPanels[0];
    const panelAReview = lastReview(ctx, panelA);
    assert.deepEqual(reviewRows(panelAReview), [
      { kind: 'context', text: 'a0', hunk: 0 },
      { kind: 'removed', text: 'a1', hunk: 0 },
      { kind: 'added', text: 'A1', hunk: 0 },
      { kind: 'context', text: 'a2', hunk: 0 },
    ]);
    const docA = ctx.mock.workspaceState.textDocuments.find((doc) => sameDocumentPath(ctx, doc, fileA));
    const editorA = ctx.mock.editors[0];

    await sendFixture(ctx, fileB, b0, b1);
    const panelB = ctx.mock.webviewPanels[1];
    const panelBReview = lastReview(ctx, panelB);
    assert.deepEqual(reviewRows(panelBReview), [
      { kind: 'context', text: 'b0', hunk: 0 },
      { kind: 'context', text: 'b1', hunk: 0 },
      { kind: 'removed', text: 'b2', hunk: 0 },
      { kind: 'added', text: 'B2', hunk: 0 },
      { kind: 'context', text: 'b3', hunk: 0 },
    ]);
    assert.equal(ctx.mock.webviewPanels.length, 2);
    assert.deepEqual(reviewRows(lastReview(ctx, panelA)), reviewRows(panelAReview), 'file A review is isolated');
    const docB = ctx.mock.workspaceState.textDocuments.find((doc) => sameDocumentPath(ctx, doc, fileB));
    const editorB = ctx.mock.editors[1];

    ctx.mock.fireActiveEditor(editorA);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
    ctx.mock.fireActiveEditor(editorB);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);

    let cleanSelection = new ctx.host.Selection(0, 0, 0, 0);
    const cleanSelectionAssignments = [];
    const cleanEditor = {
      document: makeMockDocument(path.join(ctx.scratch.workspace, 'clean.txt'), 'clean\n'),
      revealCalls: [],
      revealRange(range) {
        this.revealCalls.push(range);
      },
    };
    Object.defineProperty(cleanEditor, 'selection', {
      enumerable: true,
      get() {
        return cleanSelection;
      },
      set(value) {
        cleanSelection = value;
        cleanSelectionAssignments.push(value);
      },
    });
    ctx.mock.fireActiveEditor(cleanEditor);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);

    ctx.mock.fireActiveEditor(editorA);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
    panelA.setActiveForTest(true);
    docA.setTextForTest('unsaved user edit\n');
    docA.isDirty = true;
    ctx.mock.fireDocumentChange(docA);
    assert.equal(panelA.disposed, true, 'dirty document suppresses and disposes its review');
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);

    const panelCount = ctx.mock.webviewPanels.length;
    const openCalls = ctx.mock.workspaceState.openCalls.length;
    const showCalls = ctx.mock.workspaceState.showCalls.length;
    const applyCalls = ctx.mock.workspaceState.applyEditCalls.length;
    await ctx.host.commands.invoke('gentleLive.next');
    await ctx.host.commands.invoke('gentleLive.previous');
    assert.equal(ctx.mock.webviewPanels.length, panelCount);
    assert.equal(editorA.selectionAssignments.length, 0);
    assert.equal(editorB.selectionAssignments.length, 0);
    assert.equal(docA.getText(), 'unsaved user edit\n');
    assert.equal(docA.isDirty, true);
    assert.equal(docA.saveCalls, 0);

    fs.writeFileSync(fileA, 'agent new disk\n', 'utf8');
    await sendChange(ctx.endpoint, makeFrame(ctx, fileA, a1, 'agent new disk\n'));
    await waitFor(() => ctx.receiver.getStatus().ignored >= 1);
    assert.equal(ctx.mock.webviewPanels.length, panelCount);
    assert.equal(ctx.mock.workspaceState.openCalls.length, openCalls);
    assert.equal(ctx.mock.workspaceState.showCalls.length, showCalls);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, applyCalls);
    assert.equal(docA.getText(), 'unsaved user edit\n');
    assert.equal(docA.isDirty, true);
    assert.equal(docA.saveCalls, 0);
    assert.equal(docB.isDirty, false);
  } finally {
    await ctx.cleanup();
  }
});

test('clears stale review on unrelated clean changes and recovers with only the new event baseline', async () => {
  const ctx = await setup({ tag: 'invalidate' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'recover.txt');
    const initial = 'one\ntwo\nthree\nfour\n';
    const after1 = 'one\nTWO\nthree\nfour\n';
    await sendFixture(ctx, file, initial, after1);

    const panel = ctx.mock.webviewPanels[0];
    assert.deepEqual(reviewRows(lastReview(ctx, panel)), [
      { kind: 'context', text: 'one', hunk: 0 },
      { kind: 'removed', text: 'two', hunk: 0 },
      { kind: 'added', text: 'TWO', hunk: 0 },
      { kind: 'context', text: 'three', hunk: 0 },
      { kind: 'context', text: 'four', hunk: 0 },
    ]);
    const document = ctx.mock.workspaceState.textDocuments.at(-1);
    const editor = ctx.mock.editors.at(-1);

    document.setTextForTest('one\nTWO\nthree\nEXTERNAL\n');
    ctx.mock.fireDocumentChange(document);
    assert.equal(panel.disposed, true, 'stale review panel is disposed');

    ctx.mock.fireActiveEditor(editor);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);
    const selectionAssignments = editor.selectionAssignments.length;
    const revealCalls = editor.revealCalls.length;
    const panelCount = ctx.mock.webviewPanels.length;
    await ctx.host.commands.invoke('gentleLive.next');
    await ctx.host.commands.invoke('gentleLive.previous');
    assert.equal(editor.selectionAssignments.length, selectionAssignments);
    assert.equal(editor.revealCalls.length, revealCalls);
    assert.equal(ctx.mock.webviewPanels.length, panelCount);

    const after2 = 'one\nTWO\nthree\nFIVE\n';
    fs.writeFileSync(file, after2, 'utf8');
    document.setTextForTest(after2);
    await sendChange(ctx.endpoint, makeFrame(ctx, file, 'one\nTWO\nthree\nEXTERNAL\n', after2));
    await waitFor(() => ctx.receiver.getStatus().accepted === 2);

    assert.equal(ctx.mock.webviewPanels.length, panelCount + 1, 'new baseline opens a fresh review');
    const recovered = lastReview(ctx, ctx.mock.webviewPanels.at(-1));
    assert.deepEqual(reviewRows(recovered), [
      { kind: 'context', text: 'TWO', hunk: 0 },
      { kind: 'context', text: 'three', hunk: 0 },
      { kind: 'removed', text: 'EXTERNAL', hunk: 0 },
      { kind: 'added', text: 'FIVE', hunk: 0 },
    ]);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
  } finally {
    await ctx.cleanup();
  }
});

test('waits boundedly for a clean open document to refresh before accumulating a fast next event', async () => {
  const ctx = await setup({ tag: 'refresh' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'refresh.txt');
    const initial = 'one\ntwo\nthree\n';
    const after1 = 'one\nTWO\nthree\n';
    const after2 = 'one\nTWO\nthree\nFOUR\n';
    await sendFixture(ctx, file, initial, after1);
    const panel = ctx.mock.webviewPanels[0];
    assert.deepEqual(reviewRows(lastReview(ctx, panel)), [
      { kind: 'context', text: 'one', hunk: 0 },
      { kind: 'removed', text: 'two', hunk: 0 },
      { kind: 'added', text: 'TWO', hunk: 0 },
      { kind: 'context', text: 'three', hunk: 0 },
    ]);

    const document = ctx.mock.workspaceState.textDocuments.at(-1);
    fs.writeFileSync(file, after2, 'utf8');
    await sendChange(ctx.endpoint, makeFrame(ctx, file, after1, after2));
    setTimeout(() => {
      document.setTextForTest(after2);
      ctx.mock.fireDocumentChange(document);
    }, 20);

    await waitFor(() => ctx.receiver.getStatus().accepted === 2);
    assert.equal(ctx.mock.webviewPanels.length, 1, 'accumulated update reuses review panel');
    assert.deepEqual(reviewRows(lastReview(ctx, panel)), [
      { kind: 'context', text: 'one', hunk: 0 },
      { kind: 'removed', text: 'two', hunk: 0 },
      { kind: 'added', text: 'TWO', hunk: 0 },
      { kind: 'context', text: 'three', hunk: 0 },
      { kind: 'added', text: 'FOUR', hunk: 0 },
    ]);
    assert.equal(document.getText(), after2);
    assert.equal(document.isDirty, false);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(document.saveCalls, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('stop clears session changes, context, and event subscriptions; restart starts a fresh session', async () => {
  const ctx = await setup({ tag: 'lifecycle' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'lifecycle.txt');
    const initial = 'zero\none\ntwo\n';
    const after1 = 'zero\nONE\ntwo\n';
    await sendFixture(ctx, file, initial, after1);

    const panel = ctx.mock.webviewPanels[0];
    assert.deepEqual(reviewRows(lastReview(ctx, panel)), [
      { kind: 'context', text: 'zero', hunk: 0 },
      { kind: 'removed', text: 'one', hunk: 0 },
      { kind: 'added', text: 'ONE', hunk: 0 },
      { kind: 'context', text: 'two', hunk: 0 },
    ]);
    const editor = ctx.mock.editors.at(-1);
    const document = ctx.mock.workspaceState.textDocuments.at(-1);
    ctx.mock.fireActiveEditor(editor);
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), true);
    const listeners = ctx.mock.listenerCounts();
    assert.ok(listeners.active >= 1 && listeners.visible >= 1 && listeners.document >= 1);

    await ctx.receiver.stop();
    assert.equal(panel.disposed, true, 'stop disposes review panel and memory');
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);
    assert.deepEqual(ctx.mock.listenerCounts(), { active: 0, visible: 0, document: 0 });

    const panelCountAfterStop = ctx.mock.webviewPanels.length;
    const selectionAssignments = editor.selectionAssignments.length;
    const revealCalls = editor.revealCalls.length;
    await ctx.host.commands.invoke('gentleLive.next');
    assert.equal(editor.selectionAssignments.length, selectionAssignments);
    assert.equal(editor.revealCalls.length, revealCalls);
    assert.equal(ctx.mock.webviewPanels.length, panelCountAfterStop);

    await ctx.receiver.start();
    assert.equal(ctx.receiver.getStatus().state, 'listening');
    const restarted = ctx.mock.listenerCounts();
    assert.ok(restarted.active >= 1 && restarted.visible >= 1 && restarted.document >= 1);

    const after2 = 'zero\nONE\ntwo\nTHREE\n';
    fs.writeFileSync(file, after2, 'utf8');
    document.setTextForTest(after2);
    await sendChange(ctx.endpoint, makeFrame(ctx, file, after1, after2));
    await waitFor(() => ctx.receiver.getStatus().accepted === 2);
    assert.equal(ctx.mock.webviewPanels.length, panelCountAfterStop + 1, 'restart starts a fresh baseline/panel');
    assert.deepEqual(reviewRows(lastReview(ctx)), [
      { kind: 'context', text: 'ONE', hunk: 0 },
      { kind: 'context', text: 'two', hunk: 0 },
      { kind: 'added', text: 'THREE', hunk: 0 },
    ]);
  } finally {
    await ctx.cleanup();
  }
});

test('accepts canonical project and file paths with Windows case, separator, trailing separator, and extended aliases', async () => {
  const ctx = await setup({ tag: 'alias' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'aliases.txt');
    const after = 'alias line\n';
    fs.writeFileSync(file, after, 'utf8');

    const rootCanonical = canonical(ctx.scratch.workspace);
    const fileCanonical = canonical(file);
    const isWindows = process.platform === 'win32';
    let project = `${rootCanonical}${isWindows ? '\\' : '/'}`;
    let target = fileCanonical;
    if (isWindows) {
      project = `\\\\?\\${rootCanonical.toLowerCase()}`;
      target = fileCanonical.replace(/\\/g, '/').toLowerCase();
    }

    await sendChange(ctx.endpoint, makeFrame(ctx, file, '', after, { project, path: target }));
    await waitFor(() => ctx.receiver.getStatus().accepted === 1);
    assert.equal(ctx.mock.workspaceState.openCalls.length, 1);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 1);
  } finally {
    await ctx.cleanup();
  }
});

test('bounds tracked documents and review rows, clears session state on dispose, and releases listener and commands', async () => {
  const ctx = await setup({
    receiverOptions: {
      maxHighlightLines: 3,
      maxDecoratedDocuments: 2,
    },
    tag: 'bounds',
  });
  try {
    await ctx.receiver.activate();

    const lines = Array.from({ length: 10 }, (_, index) => `line-${index}`).join('\n') + '\n';
    for (let index = 0; index < 3; index += 1) {
      const file = path.join(ctx.scratch.workspace, `bounded-${index}.txt`);
      fs.writeFileSync(file, lines, 'utf8');
      await sendChange(ctx.endpoint, makeFrame(ctx, file, '', lines));
      await waitFor(() => ctx.receiver.getStatus().accepted === index + 1);
      const panel = ctx.mock.webviewPanels[index];
      const review = lastReview(ctx, panel);
      assert.equal(review.rows.length, 3);
      assert.equal(review.truncated, true);
      assert.equal(review.hunkCount, 1);
      assert.deepEqual(review.rows.map((row) => row.text), ['line-0', 'line-1', 'line-2']);
    }

    assert.equal(ctx.mock.webviewPanels.length, 3);
    assert.equal(ctx.mock.webviewPanels[0].disposed, true, 'oldest review panel is evicted');
    assert.equal(ctx.mock.webviewPanels[1].disposed, false);
    assert.equal(ctx.mock.webviewPanels[2].disposed, false);
    assert.equal(ctx.mock.statusItems[0].disposed, false);
    assert.ok(ctx.mock.listenerCounts().active >= 1);

    const panelB = ctx.mock.webviewPanels[1];
    const panelC = ctx.mock.webviewPanels[2];
    const postedC = ctx.mock.postedReviews(panelC).length;
    await ctx.receiver.dispose();

    assert.equal(panelB.disposed, true);
    assert.equal(panelC.disposed, true);
    assert.equal(ctx.mock.statusItems[0].disposed, true);
    assert.equal(ctx.mock.decorationTypes.length, 0);
    assert.equal(ctx.host.commands.has('gentleLive.start'), false);
    assert.equal(ctx.host.commands.has('gentleLive.stop'), false);
    assert.equal(ctx.host.commands.has('gentleLive.status'), false);
    assert.equal(ctx.host.commands.has('gentleLive.previous'), false);
    assert.equal(ctx.host.commands.has('gentleLive.next'), false);
    assert.deepEqual(ctx.mock.listenerCounts(), { active: 0, visible: 0, document: 0 });
    assert.equal(ctx.mock.getContext('gentleLive.hasChanges'), false);

    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(ctx.mock.postedReviews(panelC).length, postedC, 'no timer redraws or clears review state');

    const attempt = await connectAndSend(ctx.endpoint, 'noop', { timeoutMs: 300 });
    assert.ok(attempt.error || attempt.timeout);
  } finally {
    await ctx.cleanup();
  }
});

test('rejects malformed, oversized, incomplete, and wrong-kind frames without opening or logging payload', async () => {
  const ctx = await setup({ receiverOptions: { maxFrameBytes: 512 }, tag: 'malformed' });
  const logged = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  const marker = 'SENSITIVE_PAYLOAD_MARKER';
  console.log = (...args) => logged.push(args.join(' '));
  console.warn = (...args) => logged.push(args.join(' '));
  console.error = (...args) => logged.push(args.join(' '));
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'malformed-target.txt');
    const after = `${marker}\n`;
    fs.writeFileSync(file, after, 'utf8');
    const valid = makeFrame(ctx, file, '', after);

    await sendRaw(ctx.endpoint, 'not-json\n');
    await sendRaw(ctx.endpoint, `${JSON.stringify({ ...valid, kind: 'other' })}\n`);
    await sendRaw(ctx.endpoint, `${JSON.stringify({ kind: 'change', project: valid.project })}\n`);
    await sendRaw(ctx.endpoint, `${JSON.stringify({ ...valid, after: 42 })}\n`);
    await sendRaw(ctx.endpoint, `${JSON.stringify([valid])}\n`);
    await sendRaw(ctx.endpoint, Buffer.from([0xff, 0xfe, 0x0a]));
    await sendRaw(ctx.endpoint, JSON.stringify(valid));
    await sendRaw(ctx.endpoint, `${'x'.repeat(600)}\n`);

    await waitFor(() => ctx.receiver.getStatus().ignored >= 8);
    assert.equal(ctx.mock.workspaceState.openCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), after);
    assert.ok(logged.every((line) => !line.includes(marker)));
    assert.ok(logged.every((line) => !line.includes(ctx.scratch.workspace)));
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
    await ctx.cleanup();
  }
});

test('rejects outside, sibling-prefix, traversal, non-exact project, directory, and junction-escape paths without opening', async () => {
  const ctx = await setup({ tag: 'outside' });
  try {
    await ctx.receiver.activate();
    const root = canonical(ctx.scratch.workspace);
    const outsideDir = path.join(ctx.scratch.base, 'outside');
    fs.mkdirSync(outsideDir);
    const outsideFile = path.join(outsideDir, 'outside.txt');
    const outsideContent = 'outside\n';
    fs.writeFileSync(outsideFile, outsideContent, 'utf8');

    const siblingDir = `${root}-sibling`;
    fs.mkdirSync(siblingDir);
    const siblingFile = path.join(siblingDir, 'sibling.txt');
    fs.writeFileSync(siblingFile, outsideContent, 'utf8');

    const nestedDir = path.join(ctx.scratch.workspace, 'nested');
    fs.mkdirSync(nestedDir);
    const nestedFile = path.join(nestedDir, 'nested.txt');
    fs.writeFileSync(nestedFile, outsideContent, 'utf8');

    const traversalAttempt = path.join(root, '..', 'outside', 'outside.txt');
    const frames = [
      makeFrame(ctx, outsideFile, '', outsideContent),
      makeFrame(ctx, siblingFile, '', outsideContent),
      makeFrame(ctx, nestedFile, '', outsideContent, { project: canonical(nestedDir) }),
      makeFrame(ctx, nestedFile, '', outsideContent, { path: traversalAttempt }),
      makeFrame(ctx, nestedFile, '', outsideContent, { path: root }),
    ];

    let junctionMade = false;
    const linkPath = path.join(ctx.scratch.workspace, 'linked-outside');
    try {
      fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      junctionMade = true;
      frames.push(
        makeFrame(ctx, path.join(linkPath, 'outside.txt'), '', outsideContent, {
          path: path.join(linkPath, 'outside.txt'),
          project: root,
        })
      );
    } catch {
      // Symlink creation can be unavailable on locked-down Windows machines.
    }

    for (const frame of frames) {
      await sendChange(ctx.endpoint, frame);
    }
    await waitFor(() => ctx.receiver.getStatus().ignored >= frames.length);

    assert.equal(ctx.mock.workspaceState.openCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), outsideContent);
    if (junctionMade) {
      try {
        fs.unlinkSync(linkPath);
      } catch {
        // Temporary base cleanup removes it.
      }
    }
  } finally {
    await ctx.cleanup();
  }
});

test('rejects stale disk content and missing files without opening or mutating', async () => {
  const ctx = await setup({ tag: 'stale' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, 'stale.txt');
    fs.writeFileSync(file, 'newer disk content\n', 'utf8');
    const missing = path.join(ctx.scratch.workspace, 'missing.txt');

    const staleFrame = makeFrame(ctx, file, 'old content\n', 'expected content\n');
    const missingFrame = {
      kind: 'change',
      project: canonical(ctx.scratch.workspace),
      path: missing,
      before: '',
      after: 'created later\n',
    };
    await sendChange(ctx.endpoint, staleFrame);
    await sendChange(ctx.endpoint, missingFrame);
    await waitFor(() => ctx.receiver.getStatus().ignored >= 2);

    assert.equal(ctx.mock.workspaceState.openCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), 'newer disk content\n');
    assert.equal(fs.existsSync(missing), false);
  } finally {
    await ctx.cleanup();
  }
});

test('rejects dirty buffers and stale clean documents without opening, saving, or modifying them', async () => {
  const ctx = await setup({ tag: 'dirty' });
  try {
    await ctx.receiver.activate();
    const dirtyFile = path.join(ctx.scratch.workspace, 'dirty.txt');
    const dirtyAfter = 'agent disk version\n';
    fs.writeFileSync(dirtyFile, dirtyAfter, 'utf8');
    const dirtyDoc = makeMockDocument(dirtyFile, 'unsaved user buffer\n', { isDirty: true });
    ctx.mock.workspaceState.textDocuments.push(dirtyDoc);

    const cleanStaleFile = path.join(ctx.scratch.workspace, 'clean-stale.txt');
    const cleanAfter = 'agent cleaned version\n';
    fs.writeFileSync(cleanStaleFile, cleanAfter, 'utf8');
    const cleanStaleDoc = makeMockDocument(cleanStaleFile, 'old clean view\n', { isDirty: false });
    ctx.mock.workspaceState.textDocuments.push(cleanStaleDoc);

    await sendChange(ctx.endpoint, makeFrame(ctx, dirtyFile, 'old\n', dirtyAfter));
    await sendChange(ctx.endpoint, makeFrame(ctx, cleanStaleFile, 'old\n', cleanAfter));
    await waitFor(() => ctx.receiver.getStatus().ignored >= 2);

    assert.equal(ctx.mock.workspaceState.openCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(dirtyDoc.getText(), 'unsaved user buffer\n');
    assert.equal(dirtyDoc.isDirty, true);
    assert.equal(dirtyDoc.saveCalls, 0);
    assert.equal(cleanStaleDoc.getText(), 'old clean view\n');
    assert.equal(cleanStaleDoc.saveCalls, 0);
    assert.equal(fs.readFileSync(dirtyFile, 'utf8'), dirtyAfter);
    assert.equal(fs.readFileSync(cleanStaleFile, 'utf8'), cleanAfter);
  } finally {
    await ctx.cleanup();
  }
});

test('rejects private credential paths, binary files, and oversized files without opening', async () => {
  const ctx = await setup({ receiverOptions: { maxContentBytes: 32 }, tag: 'private' });
  try {
    await ctx.receiver.activate();
    const candidates = [
      '.env',
      '.envproduction',
      '.envbackup',
      'nested/.ENVPRODUCTION',
      '.ssh/id_rsa',
      'nested/server.pem',
      'secrets/token.json',
      '.git/config',
      'credentials.json',
      'nested/key.p12',
      'nested/id_ed25519',
      '.npmrc',
    ];
    const frames = [];
    for (const relative of candidates) {
      const absolute = path.join(ctx.scratch.workspace, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, 'sensitive\n', 'utf8');
      frames.push(makeFrame(ctx, absolute, '', 'sensitive\n'));
    }

    const binary = path.join(ctx.scratch.workspace, 'binary.dat');
    fs.writeFileSync(binary, Buffer.from([0x00, 0x01, 0x02]));
    frames.push({
      kind: 'change',
      project: canonical(ctx.scratch.workspace),
      path: canonical(binary),
      before: '',
      after: '\u0000\u0001\u0002',
    });

    const large = path.join(ctx.scratch.workspace, 'large.txt');
    fs.writeFileSync(large, 'x'.repeat(64), 'utf8');
    frames.push({
      kind: 'change',
      project: canonical(ctx.scratch.workspace),
      path: canonical(large),
      before: '',
      after: 'x'.repeat(16),
    });

    for (const frame of frames) {
      await sendChange(ctx.endpoint, frame);
    }
    await waitFor(() => ctx.receiver.getStatus().ignored >= frames.length);

    assert.equal(ctx.mock.workspaceState.openCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.showCalls.length, 0);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
    assert.equal(ctx.mock.webviewPanels.length, 0, 'private paths are never placed in a review panel');
    for (const relative of candidates) {
      const absolute = path.join(ctx.scratch.workspace, relative);
      assert.equal(fs.readFileSync(absolute, 'utf8'), 'sensitive\n');
    }
  } finally {
    await ctx.cleanup();
  }
});

test('review HTML escapes event content and paths via textContent, CSP, and no command or resource URIs', async () => {
  const ctx = await setup({ tag: 'injection' });
  try {
    await ctx.receiver.activate();
    const file = path.join(ctx.scratch.workspace, "a&b'c#d.txt");
    const payload =
      '</script><script>window.PWNED=1</script><img src=x onerror=alert(1)><a href="command:workbench.action.files.save">x</a>&"\'';
    const after = `${payload}\n`;
    await sendFixture(ctx, file, '', after);

    const panel = ctx.mock.webviewPanels[0];
    const html = panel.webview.html;
    assert.ok(!html.includes('PWNED'), 'event content is not embedded in HTML');
    assert.ok(!html.includes('onerror='), 'no inline event handler in HTML');
    assert.ok(!html.includes('command:'), 'no command URI in HTML');
    assert.ok(!html.includes(canonical(file)) && !html.includes("a&b'c#d.txt"), 'path is not embedded in HTML');
    assert.ok(!/https?:\/\//.test(html));
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|eval\(|new Function/.test(html));
    assert.match(html, /textContent/);
    assert.match(html, /script-src 'nonce-[A-Za-z0-9]+'/);
    assert.match(html, /style-src 'nonce-[A-Za-z0-9]+'/);
    assert.equal(panel.options.enableCommandUris, false);
    assert.deepEqual(panel.options.localResourceRoots, []);
    assert.equal(panel.asWebviewUriCalls.length, 0);

    const review = lastReview(ctx, panel);
    assert.equal(review.filePath, canonical(file));
    assert.deepEqual(reviewRows(review), [{ kind: 'added', text: payload, hunk: 0 }]);
    assert.equal(ctx.mock.workspaceState.applyEditCalls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('endpoint resolution and validation match the Pi sender and reject TCP or remote addresses', () => {
  assert.equal(resolveEndpoint('win32', {}), '\\\\.\\pipe\\gentle-live');
  assert.equal(resolveEndpoint('win32', { GENTLE_LIVE_SOCKET: '\\\\.\\pipe\\custom-live' }), '\\\\.\\pipe\\custom-live');
  assert.equal(resolveEndpoint('linux', { GENTLE_LIVE_SOCKET: '/tmp/gentle-live.sock' }), '/tmp/gentle-live.sock');
  assert.equal(resolveEndpoint('linux', { XDG_CACHE_HOME: '/cache' }), '/cache/nvim/gentle-live.sock');

  for (const address of ['\\\\.\\pipe\\gentle-live', '\\\\.\\pipe\\custom-live']) {
    assert.equal(validateEndpoint('win32', address).ok, true, address);
  }
  for (const address of [
    '',
    '\\\\.\\pipe\\',
    '\\\\.\\pipe\\foo/bar',
    '\\\\server\\pipe\\gentle-live',
    '\\\\.\\pipe\\a\\..\\b',
    'tcp://127.0.0.1:4100',
    '127.0.0.1:4100',
    'http://localhost:4100',
    'C:\\temp\\gentle-live.sock',
    '/tmp/gentle-live.sock',
  ]) {
    assert.equal(validateEndpoint('win32', address).ok, false, address);
  }

  assert.equal(validateEndpoint('linux', '/tmp/gentle-live.sock').ok, true);
  for (const address of [
    '',
    'relative.sock',
    '\\\\.\\pipe\\gentle-live',
    '//server/share/gentle-live.sock',
    'tcp://127.0.0.1:4100',
    '127.0.0.1:4100',
    '/tmp/bad\u0000.sock',
  ]) {
    assert.equal(validateEndpoint('linux', address).ok, false, address);
  }
});

test('activation does not listen in untrusted, remote, or folderless workspaces and Start explains why once', async () => {
  const cases = [
    { name: 'untrusted', hostOptions: { isTrusted: false } },
    { name: 'remote', hostOptions: { remoteName: 'ssh-remote' } },
    { name: 'folderless', hostOptions: {}, noWorkspace: true },
  ];

  for (const entry of cases) {
    const ctx = await setup({ hostOptions: entry.hostOptions, tag: entry.name });
    if (entry.noWorkspace) {
      ctx.host.workspace.workspaceFolders = undefined;
    }
    try {
      await ctx.receiver.activate();
      assert.equal(ctx.receiver.getStatus().state, 'inactive', entry.name);
      assert.equal(ctx.receiver.getStatus().listening, false, entry.name);
      assert.match(ctx.mock.statusItems[0].text, /untrusted|no local workspace/i, entry.name);

      await ctx.host.commands.invoke('gentleLive.start');
      await ctx.host.commands.invoke('gentleLive.start');
      const warnings = ctx.mock.messages.filter((message) => message.level === 'warning');
      assert.equal(warnings.length, 1, entry.name);
      assert.match(warnings[0].message, /trusted local/i, entry.name);
      assert.ok(!warnings[0].message.includes(ctx.scratch.workspace), entry.name);

      const attempt = await connectAndSend(ctx.endpoint, 'noop', { timeoutMs: 250 });
      assert.ok(attempt.error || attempt.timeout, entry.name);
    } finally {
      await ctx.cleanup();
    }
  }
});

test('invalid endpoint override refuses to listen and shows one actionable message', async () => {
  const ctx = await setup({
    env: { GENTLE_LIVE_SOCKET: 'tcp://127.0.0.1:4100' },
    tag: 'invalid-endpoint',
  });
  try {
    await ctx.receiver.activate();
    assert.equal(ctx.receiver.getStatus().state, 'invalid-endpoint');
    assert.equal(ctx.receiver.getStatus().listening, false);
    await ctx.host.commands.invoke('gentleLive.start');

    const messages = ctx.mock.messages.filter((message) => /GENTLE_LIVE_SOCKET/i.test(message.message));
    assert.equal(messages.length, 1);
    assert.match(messages[0].message, /local named pipe|local Unix socket/i);
    assert.ok(!messages[0].message.includes('tcp://127.0.0.1:4100'));
    assert.equal(ctx.mock.workspaceState.openCalls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('busy address is not reclaimed, warns once, and explicit Stop/Start manage the single listener', async () => {
  const scratch = createScratchWorkspace();
  const endpoint = uniqueEndpoint(scratch.base, 'busy');
  const competitor = await listenRaw(endpoint);
  const ctx = await setup({
    endpoint,
    hostOptions: {},
    tag: 'busy-receiver',
  });
  // Use the same scratch workspace as the competitor? Own workspace is fine.
  try {
    await ctx.receiver.activate();
    assert.equal(ctx.receiver.getStatus().state, 'busy');
    assert.equal(ctx.receiver.getStatus().listening, false);
    assert.match(ctx.mock.statusItems[0].text, /busy/i);

    const busyWarnings = ctx.mock.messages.filter(
      (message) => message.level === 'warning' && /already in use/i.test(message.message)
    );
    assert.equal(busyWarnings.length, 1);
    assert.match(busyWarnings[0].message, /Start/i);

    await ctx.host.commands.invoke('gentleLive.start');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(
      ctx.mock.messages.filter((message) => message.level === 'warning' && /already in use/i.test(message.message)).length,
      1
    );
    assert.equal(ctx.receiver.getStatus().state, 'busy');

    await connectAndSend(endpoint, 'probe\n', { timeoutMs: 500 });
    await waitFor(() => competitor.connectionCount >= 1);

    await closeRaw(competitor, endpoint);
    await ctx.host.commands.invoke('gentleLive.start');
    assert.equal(ctx.receiver.getStatus().state, 'listening');
    assert.equal(ctx.receiver.getStatus().listening, true);
    assert.match(ctx.mock.statusItems[0].text, /listening/i);
    assert.ok(
      ctx.mock.messages.some((message) => message.level === 'info' && /listening/i.test(message.message))
    );

    await ctx.host.commands.invoke('gentleLive.stop');
    assert.equal(ctx.receiver.getStatus().state, 'stopped');
    assert.equal(ctx.receiver.getStatus().listening, false);
    assert.match(ctx.mock.statusItems[0].text, /stopped/i);
    const stoppedAttempt = await connectAndSend(endpoint, 'probe\n', { timeoutMs: 250 });
    assert.ok(stoppedAttempt.error || stoppedAttempt.timeout);

    await ctx.host.commands.invoke('gentleLive.start');
    assert.equal(ctx.receiver.getStatus().state, 'listening');
  } finally {
    await ctx.cleanup();
    try {
      await closeRaw(competitor, endpoint);
    } catch {
      // Already closed.
    }
    scratch.cleanup();
  }
});
