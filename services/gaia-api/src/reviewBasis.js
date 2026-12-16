'use strict';

/**
 * What a derived statement was formed from, for the review surface.
 *
 * A question like "Whose line is it?" cannot be answered without the sentence
 * that prompted it. Logos forms questions and hypotheses right after a turn, so
 * the person's last message before `created_at` is that sentence. A record that
 * names its conversation (`sources: ['conversation:<id>']`) is looked up there
 * and marked `exact`; an older record is matched on time alone, within a short
 * window, and marked as not exact so the client can say "probably".
 *
 * Read-only, computed per list, never persisted. Relationships are skipped:
 * they are formed from other records, not from something that was said.
 */

const WINDOW_MS = 10 * 60 * 1000;
const MAX_MESSAGES = 3;
const MAX_CHARS = 400;
const SOURCE_PREFIX = 'conversation:';
const KINDS = new Set(['open_question', 'hypothesis', 'mental_model']);

function clip(text) {
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > MAX_CHARS ? `${flat.slice(0, MAX_CHARS)}…` : flat;
}

function createReviewBasis({ store } = {}) {
  if (!store) throw new Error('reviewBasis requires a conversation store');

  // conversation id -> messages; dropped whenever the store writes anything.
  let cache = null;
  store.events?.on('changed', () => { cache = null; });

  function conversations() {
    if (cache) return cache;
    cache = new Map();
    for (const meta of store.listConversations()) {
      try {
        const messages = (store.getConversation(meta.id).messages || [])
          .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && m.content)
          .map((m) => ({ role: m.role, content: m.content, t: Date.parse(m.createdAt) }))
          .filter((m) => Number.isFinite(m.t));
        cache.set(String(meta.id), messages);
      } catch (_) { /* an unreadable transcript explains nothing */ }
    }
    return cache;
  }

  function lastUserIndex(messages, at) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'user' && messages[i].t <= at) return i;
    }
    return -1;
  }

  function basisFor(record, all) {
    const at = Date.parse(record.created_at);
    if (!Number.isFinite(at)) return null;
    const named = (Array.isArray(record.sources) ? record.sources : [])
      .filter((s) => typeof s === 'string' && s.startsWith(SOURCE_PREFIX))
      .map((s) => s.slice(SOURCE_PREFIX.length));

    let best = null;
    for (const [id, messages] of all) {
      if (named.length > 0 && !named.includes(id)) continue;
      const index = lastUserIndex(messages, at);
      if (index < 0) continue;
      const { t } = messages[index];
      if (named.length === 0 && at - t > WINDOW_MS) continue;
      if (!best || t > best.messages[best.index].t) best = { messages, index };
    }
    if (!best) return null;

    const shown = best.messages.slice(Math.max(0, best.index - MAX_MESSAGES + 1), best.index + 1);
    return {
      exact: named.length > 0,
      at: new Date(best.messages[best.index].t).toISOString(),
      messages: shown.map((m) => ({ role: m.role, text: clip(m.content) })),
    };
  }

  /** The same records, each with a `basis` where one could be found. */
  function annotate(records) {
    if (!Array.isArray(records) || records.length === 0) return records;
    let all;
    try { all = conversations(); } catch (_) { return records; }
    return records.map((record) => {
      if (!record || !KINDS.has(record.kind || 'hypothesis')) return record;
      const basis = basisFor(record, all);
      return basis ? { ...record, basis } : record;
    });
  }

  return { annotate };
}

module.exports = { createReviewBasis };
