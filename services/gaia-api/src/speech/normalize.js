'use strict';

/**
 * Keeps a segment of the voice at the level the reply opened on. Voxtral loses volume as a request
 * goes on (measured: -20 to -34 dB within one 40 s segment), which level matching between segments
 * cannot mend: it applies one gain to a whole segment.
 *
 * Works on the stream as it arrives, without looking ahead: 100 ms frames of PCM16LE 24 kHz mono, a
 * slowly following loudness estimate, and a gain ramped across each frame. Pauses neither move the
 * estimate nor change the gain.
 */

const FRAME_BYTES = 4800;
const FOLLOW = 0.15; // per voiced frame: about 0.6 s, so stress within a sentence survives
const SILENT_RMS = 330; // -40 dBFS
const MIN_GAIN = 0.7;
const MAX_GAIN = 5; // +14 dB, the deepest drop measured
const CEILING = 32000;
const REFERENCE_FRAMES = 30; // the first 3 s of speech set the level

/** One per reply; `segment()` one per provider request, which starts at full level again. */
function createNormalizer() {
  let target = null;
  let voiced = 0;
  let sum = 0;

  return {
    segment() {
      let pending = Buffer.alloc(0);
      let power = null;
      let gain = 1;

      function level(frame) {
        const samples = frame.length / 2;
        let squares = 0;
        let peak = 0;
        for (let i = 0; i < samples; i += 1) {
          const value = frame.readInt16LE(i * 2);
          squares += value * value;
          peak = Math.max(peak, Math.abs(value));
        }
        const meanSquare = squares / samples;
        const speech = meanSquare >= SILENT_RMS * SILENT_RMS;
        let next = gain;
        if (speech && voiced < REFERENCE_FRAMES) {
          voiced += 1;
          sum += meanSquare;
          target = Math.sqrt(sum / voiced);
        } else if (speech && target !== null) {
          // A new segment is assumed to start on the level of the reply until it shows otherwise.
          if (power === null) power = target * target;
          power += FOLLOW * (meanSquare - power);
          next = Math.min(MAX_GAIN, Math.max(MIN_GAIN, target / Math.sqrt(power)));
        }
        // The ceiling holds back a boost only: audio that is not being raised is left as it came.
        const limit = peak > 0 ? Math.max(1, CEILING / peak) : MAX_GAIN;
        const from = Math.min(gain, limit);
        const to = Math.min(next, limit);
        const out = Buffer.allocUnsafe(samples * 2);
        for (let i = 0; i < samples; i += 1) {
          const value = Math.round(frame.readInt16LE(i * 2) * (from + ((to - from) * (i + 1)) / samples));
          out.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i * 2);
        }
        gain = next;
        return out;
      }

      return {
        push(chunk) {
          pending = Buffer.concat([pending, chunk]);
          const out = [];
          while (pending.length >= FRAME_BYTES) {
            out.push(level(pending.subarray(0, FRAME_BYTES)));
            pending = pending.subarray(FRAME_BYTES);
          }
          return Buffer.concat(out);
        },
        flush() {
          const rest = pending.subarray(0, pending.length - (pending.length % 2));
          pending = Buffer.alloc(0);
          return rest.length > 0 ? level(rest) : Buffer.alloc(0);
        },
      };
    },
  };
}

/** `chunks` of one segment, levelled. */
async function* normalized(chunks, normalizer) {
  const leveller = normalizer.segment();
  for await (const chunk of chunks) {
    const out = leveller.push(chunk);
    if (out.length > 0) yield out;
  }
  const rest = leveller.flush();
  if (rest.length > 0) yield rest;
}

module.exports = { createNormalizer, normalized };
