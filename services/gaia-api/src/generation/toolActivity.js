'use strict';

/**
 * What Gaia is doing while a tool call runs, for the client's waiting line.
 *
 * The streamed turn wraps its generation in `withToolActivity`; the generator
 * wraps each tool call in `duringToolCall`. The announcement is a kind of
 * activity from the closed list below, never a tool name, a server name, an
 * argument or a result, so nothing about the machinery behind it can reach a
 * client. Scoped per turn, so two turns at once never hear each other.
 */

const { AsyncLocalStorage } = require('node:async_hooks');

const turnActivity = new AsyncLocalStorage();

const BY_TOOL = Object.freeze({
  web_search: 'web',
  search_memory: 'recall',
  remember: 'remember',
  keep: 'remember',
  retract_memory: 'forget',
  forget_memory: 'forget',
  read_back: 'conversation',
});

/** @returns {string} one of: web, recall, remember, forget, conversation, page, computer, tool */
function activityFor(name, args) {
  if (name === 'desktop') return args && args.skill === 'open-url' ? 'page' : 'computer';
  if (Object.prototype.hasOwnProperty.call(BY_TOOL, name)) return BY_TOOL[name];
  return 'tool';
}

/**
 * @param {(payload: { type: 'activity', activity: string, status: 'start'|'done' }) => void} onActivity
 * @param {() => Promise<any>} fn
 */
function withToolActivity(onActivity, fn) {
  return turnActivity.run({ onActivity }, fn);
}

function announce(activity, status) {
  const store = turnActivity.getStore();
  if (!store || typeof store.onActivity !== 'function') return;
  try {
    store.onActivity({ type: 'activity', activity, status });
  } catch (_) {
    /* announcing never touches the turn */
  }
}

async function duringToolCall(name, args, run) {
  const activity = activityFor(name, args);
  announce(activity, 'start');
  try {
    return await run();
  } finally {
    announce(activity, 'done');
  }
}

module.exports = { activityFor, withToolActivity, duringToolCall };
