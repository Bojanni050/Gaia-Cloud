'use strict';

/**
 * An OpenAI-compatible `content` field is usually a string, but a reasoning model may send a list
 * of blocks instead (Mistral: `thinking` while it thinks, both kinds at the switch to the answer,
 * then plain strings again). Concatenated as-is that list reads "[object Object]" — on screen and
 * in the saved transcript. This splits it into what was said and what was thought.
 *
 * @param {unknown} value
 * @returns {{ content: string, reasoning: string }}
 */
function splitContent(value) {
  if (typeof value === 'string') return { content: value, reasoning: '' };
  let content = '';
  let reasoning = '';
  for (const block of Array.isArray(value) ? value : []) {
    if (block?.type === 'text' && typeof block.text === 'string') content += block.text;
    else if (block?.type === 'thinking') {
      const thought = splitContent(block.thinking);
      reasoning += thought.content;
    }
  }
  return { content, reasoning };
}

module.exports = { splitContent };
