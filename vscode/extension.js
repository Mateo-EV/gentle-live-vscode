'use strict';

const vscode = require('vscode');
const { createReceiver } = require('./receiver');

let receiver = null;

function activate(context) {
  const created = createReceiver(vscode, {
    platform: process.platform,
    env: process.env,
  });
  receiver = created;
  if (context && Array.isArray(context.subscriptions)) {
    context.subscriptions.push({
      dispose() {
        if (receiver === created) receiver = null;
        void created.dispose();
      },
    });
  }
  return created.activate();
}

function deactivate() {
  if (!receiver) return undefined;
  const current = receiver;
  receiver = null;
  return current.dispose();
}

module.exports = { activate, deactivate };
