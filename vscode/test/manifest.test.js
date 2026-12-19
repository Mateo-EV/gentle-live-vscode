'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');

const root = path.join(__dirname, '..');

test('package manifest is installable as a local VS Code extension with inline highlight controls', () => {
  const manifestPath = path.join(root, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  assert.equal(manifest.name, 'gentle-live-vscode');
  assert.equal(manifest.version, '0.4.3');
  assert.equal(manifest.publisher, 'Mateo-EV');
  assert.equal(manifest.license, 'Apache-2.0');
  assert.equal(manifest.engines.vscode, '^1.90.0');
  assert.equal(manifest.main, './extension.js');
  assert.equal(manifest.dependencies, undefined);
  assert.equal(manifest.repository.url, 'https://github.com/Mateo-EV/gentle-live-vscode.git');
  assert.equal(manifest.repository.directory, 'vscode');
  assert.equal(manifest.homepage, 'https://github.com/Mateo-EV/gentle-live-vscode/tree/main/vscode#readme');
  assert.equal(manifest.bugs.url, 'https://github.com/Mateo-EV/gentle-live-vscode/issues');
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.includes('gentle-live'));

  assert.ok(manifest.contributes && Array.isArray(manifest.contributes.commands));
  assert.deepEqual(
    manifest.contributes.commands.map((command) => command.command).sort(),
    [
      'gentleLive.clear',
      'gentleLive.clearAll',
      'gentleLive.next',
      'gentleLive.previous',
      'gentleLive.start',
      'gentleLive.status',
      'gentleLive.stop',
    ]
  );

  const clearCommand = manifest.contributes.commands.find((command) => command.command === 'gentleLive.clear');
  assert.equal(clearCommand.title, 'Clear File Highlights');
  assert.equal(clearCommand.category, 'Gentle Live');
  assert.match(clearCommand.icon || '', /^\$\(/);
  const clearAllCommand = manifest.contributes.commands.find((command) => command.command === 'gentleLive.clearAll');
  assert.equal(clearAllCommand.title, 'Clear All Highlights');
  assert.equal(clearAllCommand.category, 'Gentle Live');

  for (const command of ['gentleLive.previous', 'gentleLive.next']) {
    const entry = manifest.contributes.commands.find((candidate) => candidate.command === command);
    assert.ok(entry, `${command} command should be contributed`);
    assert.match(entry.icon || '', /^\$\(arrow-(up|down)\)$/, `${command} needs an arrow button icon`);
  }

  const colorIds = (manifest.contributes.colors || []).map((color) => color.id).sort();
  assert.deepEqual(colorIds, [
    'gentleLive.addedLineBackground',
    'gentleLive.removedAccent',
    'gentleLive.removedLineBackground',
  ]);
  for (const color of manifest.contributes.colors) {
    for (const theme of ['dark', 'light', 'highContrast']) {
      assert.match(color.defaults[theme], /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/);
    }
  }

  const titleMenus = manifest.contributes.menus && manifest.contributes.menus['editor/title'];
  assert.ok(Array.isArray(titleMenus), 'editor/title buttons should be contributed');
  assert.deepEqual(
    titleMenus.map((entry) => entry.command).sort(),
    ['gentleLive.clear', 'gentleLive.next', 'gentleLive.previous']
  );
  for (const entry of titleMenus) {
    assert.match(entry.when, /gentleLive\.hasChanges/);
    assert.doesNotMatch(entry.when, /webview/i);
    assert.match(entry.group || '', /^gentleLive@\d+$/);
  }

  const keybindings = manifest.contributes.keybindings;
  assert.ok(Array.isArray(keybindings), 'navigation and clear chords should be contributed');
  const expectedScope = 'editorTextFocus && neovim.mode == normal && gentleLive.hasChanges';
  const expectedAnyScope = 'editorTextFocus && neovim.mode == normal && gentleLive.hasAnyChanges';
  const expectedBindings = [
    ['gentleLive.previous', '[ h', expectedScope],
    ['gentleLive.next', '] h', expectedScope],
    ['gentleLive.clear', 'space v', expectedScope],
    ['gentleLive.clearAll', 'space shift+v', expectedAnyScope],
  ];
  assert.equal(keybindings.length, expectedBindings.length);
  for (const [command, key, scope] of expectedBindings) {
    const binding = keybindings.find((entry) => entry.command === command);
    assert.ok(binding, `${command} should have a keybinding`);
    assert.equal(binding.key, key);
    assert.equal(binding.when, scope);
    assert.doesNotMatch(binding.when, /webview/i);
  }

  for (const file of [
    'extension.js',
    'receiver.js',
    'diff.js',
    'README.md',
    'LICENSE',
    '.vscodeignore',
  ]) {
    assert.ok(fs.existsSync(path.join(root, file)), `${file} should exist`);
  }
  assert.equal(
    fs.existsSync(path.join(root, 'inline-review.js')),
    false,
    'the old read-only review webview source is removed'
  );

  const receiverSource = fs.readFileSync(path.join(root, 'receiver.js'), 'utf8');
  assert.doesNotMatch(receiverSource, /inline-review|createWebviewPanel|WebviewPanel|gentleLive\.review/);

  const ignore = fs.readFileSync(path.join(root, '.vscodeignore'), 'utf8');
  assert.match(ignore, /(^|\n)\s*test\//);
  assert.match(ignore, /(^|\n)\s*inline-review\.js/);
});
