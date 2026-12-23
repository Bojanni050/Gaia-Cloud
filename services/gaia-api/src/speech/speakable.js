'use strict';

/**
 * A reply as it should be read aloud: the words without the Markdown around them. A voice given
 * "**160 hypotheses**" may stumble over the asterisks. Line and paragraph breaks stay, because the
 * reply is split into segments on them.
 *
 * @param {string} text
 * @returns {string} the original when nothing but markup would be left
 */
function speakable(text) {
  const plain = String(text)
    .replace(/^[ \t]*(```|~~~).*$/gm, '') // code fence lines, not what is between them
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1') // links and images: the label
    .replace(/^[ \t]{0,3}(#{1,6}[ \t]+|>[ \t]?)/gm, '')
    .replace(/^[ \t]*([-*_][ \t]*){3,}$/gm, '') // rules
    .replace(/^[ \t]*\|?[ \t]*:?-{3,}[-:| \t]*$/gm, '') // table separator rows
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, row) => `${row.split('|').map((cell) => cell.trim()).join(', ')}.`)
    .replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(?<![\w*])\*(?=\S)([^*\n]*?\S)\*(?![\w*])/g, '$1')
    .replace(/(?<![\w_])_(?=\S)([^_\n]*?\S)_(?![\w_])/g, '$1')
    .replace(/`+/g, '')
    // List items: a voice gets their lines as one sentence, so each is closed with a period, and
    // "2." becomes "2," — a number with a period reads as an ordinal or as the end of a sentence.
    .replace(/^[ \t]*(?:[-*+]|(\d{1,3})[.)])[ \t]+(.*?)[ \t]*\r?$/gm, (_, number, item) =>
      `${number ? `${number}, ` : ''}${item}${/[.!?:;,…]$/.test(item) ? '' : '.'}`);
  return plain.trim() ? plain : String(text);
}

module.exports = { speakable };
