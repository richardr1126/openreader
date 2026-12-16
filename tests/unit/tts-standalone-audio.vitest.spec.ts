import { expect, test } from 'vitest';
import { readOggOpusSpeechAudio, readWaveSpeechAudio } from '@openreader/tts/audio-format';
import { pcmToWav } from '@openreader/tts/openrouter';

function oggPage(seq: number, flags: number, packet: Buffer, granule = 0) {
  const page = Buffer.alloc(28 + packet.length);
  page.write('OggS', 0);
  page[5] = flags;
  page.writeBigUInt64LE(BigInt(granule), 6);
  page.writeUInt32LE(42, 14);
  page.writeUInt32LE(seq, 18);
  page[26] = 1;
  page[27] = packet.length;
  packet.copy(page, 28);
  return page;
}

test('WAV samples come from the data size, even with odd-sized metadata', () => {
  const source = Buffer.from(pcmToWav(new Uint8Array(9600), 24000));
  const junk = Buffer.alloc(10);
  junk.write('JUNK', 0);
  junk.writeUInt32LE(1, 4);
  const wav = Buffer.concat([source.subarray(0, 36), junk, source.subarray(36)]);
  wav.writeUInt32LE(wav.length - 8, 4);
  expect(readWaveSpeechAudio(wav)).toEqual({ sampleRateHz: 24000, samples: 4800 });
  expect(readWaveSpeechAudio(wav.subarray(0, -1))).toBeNull();
  wav.writeUInt16LE(5, 20);
  expect(readWaveSpeechAudio(wav)).toBeNull();
});

test('Opus sample count honors the EOS granule minus pre-skip', () => {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0);
  head[8] = 1;
  head[9] = 1;
  head.writeUInt16LE(312, 10);
  const header = oggPage(0, 2, head);
  const tags = oggPage(1, 0, Buffer.from('OpusTags'));
  const end = oggPage(2, 4, Buffer.of(0xf8, 0xff, 0xfe), 9912);
  const opus = Buffer.concat([header, tags, end]);
  expect(readOggOpusSpeechAudio(opus)).toEqual({ sampleRateHz: 48000, samples: 9600 });
  expect(readOggOpusSpeechAudio(opus.subarray(0, -1))).toBeNull();
  expect(readOggOpusSpeechAudio(Buffer.concat([opus, opus]))).toBeNull();
  header.write('vorbis', 29);
  expect(readOggOpusSpeechAudio(Buffer.concat([header, tags, end]))).toBeNull();
});
