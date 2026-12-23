'use strict';

/**
 * Saves Gaia's voice exactly as Mistral sends it, before the server touches it
 * (no float->PCM16 conversion, trimming, level matching, fades or pauses).
 *
 *   MISTRAL_API_KEY=... node scripts/dump-mistral-tts.js "tekst" [map]
 *
 * Optional: GAIA_TTS_VOICE_ID, GAIA_TTS_MODEL, GAIA_TTS_BASE_URL. Text is split
 * into the same segments the server uses, one request each. Per segment:
 *   N.f32le  the audio bytes, decoded from base64 and concatenated, nothing else
 *   N.wav    the same bytes behind a 32-bit float WAV header, to play them
 *   N.json   every event in order, with the base64 replaced by its byte count
 */

const fs = require('fs');
const path = require('path');
const { splitForSynthesis, STREAM_SAMPLE_RATE, STREAM_CHANNELS } = require('../src/speech/mistralTts');
const { sseData, parseStreamPayload } = require('../src/speech/sse');

function floatWav(data) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20); // IEEE float
  header.writeUInt16LE(STREAM_CHANNELS, 22);
  header.writeUInt32LE(STREAM_SAMPLE_RATE, 24);
  header.writeUInt32LE(STREAM_SAMPLE_RATE * STREAM_CHANNELS * 4, 28);
  header.writeUInt16LE(STREAM_CHANNELS * 4, 32);
  header.writeUInt16LE(32, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

async function main() {
  const [text, dir = 'mistral-tts-dump'] = process.argv.slice(2);
  const key = process.env.MISTRAL_API_KEY;
  if (!text || !key) throw new Error('gebruik: MISTRAL_API_KEY=... node scripts/dump-mistral-tts.js "tekst" [map]');
  const base = (process.env.GAIA_TTS_BASE_URL || 'https://api.mistral.ai/v1').replace(/\/+$/, '');
  fs.mkdirSync(dir, { recursive: true });

  for (const [index, input] of splitForSynthesis(text).entries()) {
    const body = {
      model: process.env.GAIA_TTS_MODEL || 'voxtral-mini-tts-2603',
      input,
      response_format: 'pcm',
      stream: true,
    };
    if (process.env.GAIA_TTS_VOICE_ID) body.voice_id = process.env.GAIA_TTS_VOICE_ID;
    const response = await fetch(`${base}/audio/speech`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Mistral antwoordde ${response.status}: ${(await response.text()).slice(0, 300)}`);

    const audio = [];
    const events = [];
    for await (const payload of sseData(response.body)) {
      const event = parseStreamPayload(payload);
      if (!event) continue;
      const encoded = event.audio_data ?? event.data?.audio_data;
      if (typeof encoded === 'string') {
        const bytes = Buffer.from(encoded, 'base64');
        audio.push(bytes);
        const copy = structuredClone(event);
        if (copy.audio_data !== undefined) copy.audio_data = `<${bytes.length} bytes>`;
        else copy.data.audio_data = `<${bytes.length} bytes>`;
        events.push(copy);
      } else {
        events.push(event);
      }
    }
    const data = Buffer.concat(audio);
    const stem = path.join(dir, String(index + 1));
    fs.writeFileSync(`${stem}.f32le`, data);
    fs.writeFileSync(`${stem}.wav`, floatWav(data));
    fs.writeFileSync(`${stem}.json`, JSON.stringify({ input, contentType: response.headers.get('content-type'), events }, null, 2));
    console.log(`${stem}.wav: ${audio.length} stukjes, ${data.length} bytes, ${(data.length / 4 / STREAM_SAMPLE_RATE).toFixed(2)} s`);
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
