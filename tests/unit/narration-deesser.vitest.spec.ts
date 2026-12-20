import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

const sampleRate = 48_000;
const Processor = runInNewContext(
  readFileSync(new URL('../../public/audio/narration-deesser.js', import.meta.url), 'utf8') + '\nNarrationDeesser;',
  { sampleRate, AudioWorkletProcessor: class { port = { onmessage: null } }, registerProcessor() {} },
) as new () => {
  port: { onmessage: (event: { data: string }) => void };
  process(inputs: Float32Array[][], outputs: Float32Array[][], params: { amount: Float32Array }): boolean;
};

function sine(frequency: number, level: number) {
  return Float32Array.from({ length: 16_384 }, (_, i) => level * Math.sin(i * frequency * 2 * Math.PI / sampleRate));
}

function run(input: Float32Array, amount: number) {
  const processor = new Processor();
  const result = new Float32Array(input.length);
  for (let start = 0; start < input.length; start += 128) {
    processor.process([[input.subarray(start, start + 128)]], [[result.subarray(start, start + 128)]], {
      amount: Float32Array.of(amount),
    });
  }
  return result;
}

const rms = (values: Float32Array) => Math.sqrt(values.reduce((sum, value) => sum + value ** 2, 0) / values.length);

it('stays alive through input gaps but stops when the route retires', () => {
  const processor = new Processor();
  const params = { amount: Float32Array.of(1) };
  expect(processor.process([], [], params)).toBe(true);
  processor.port.onmessage({ data: 'dispose' });
  expect(processor.process([], [], params)).toBe(false);
});

it('bypasses without changing samples', () => {
  const input = sine(9500, 0.3);
  expect(run(input, 0)).toEqual(input);
});

it('reduces loud high-frequency bursts but does not reduce a quiet high tone', () => {
  const loud = sine(9500, 0.3);
  const quiet = sine(9500, 0.003);
  expect(rms(run(loud, 1)) / rms(loud)).toBeLessThan(0.8);
  expect(run(quiet, 1)).toEqual(quiet);
});

it('does not attenuate a normal-pitch sustained voice tone', () => {
  const input = sine(220, 0.25);
  expect(run(input, 1)).toEqual(input);
});
