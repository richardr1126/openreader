/* Playback-only de-esser. Add a gain-controlled high band back to the dry
 * sample so low frequencies and quiet consonants keep their original sound.
 * The two stereo channels share one envelope to preserve the stereo image. */
class NarrationDeesser extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [{ name: 'amount', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' }];
  }

  constructor() {
    super();
    const frequency = Math.min(8000, sampleRate * 0.42);
    const w = 2 * Math.PI * frequency / sampleRate;
    const c = Math.cos(w);
    const alpha = Math.sin(w) / Math.SQRT2;
    this.b0 = (1 + c) / (2 * (1 + alpha));
    this.b1 = -2 * this.b0;
    this.a1 = -2 * c / (1 + alpha);
    this.a2 = (1 - alpha) / (1 + alpha);
    // Use a first-order correction filter: a sharper detector reacts only
    // to highs, but subtracting its phase-shifted output is not a treble cut.
    this.correction = 1 / (1 + Math.tan(w / 2));
    this.attack = 1 - Math.exp(-1 / (sampleRate * 0.003));
    this.release = 1 - Math.exp(-1 / (sampleRate * 0.055));
    this.states = [];
    this.level = 0;
    this.gain = 1;
    this.retired = false;
    this.port.onmessage = ({ data }) => {
      if (data === 'dispose') this.retired = true;
    };
  }

  process(inputs, outputs, parameters) {
    if (this.retired) return false;
    const input = inputs[0];
    const output = outputs[0];
    const amount = parameters.amount[0];
    if (!input?.length || !output?.length) return true;

    while (this.states.length < output.length) this.states.push({ z1: 0, z2: 0, correction: 0, previous: 0 });
    for (let frame = 0; frame < output[0].length; frame++) {
      let peak = 0;
      for (let channel = 0; channel < output.length; channel++) {
        const x = input[channel]?.[frame] ?? 0;
        const state = this.states[channel];
        const high = this.b0 * x + state.z1;
        state.z1 = this.b1 * x - this.a1 * high + state.z2;
        state.z2 = this.b0 * x - this.a2 * high;
        state.correction = this.correction * (x - state.previous)
          + (2 * this.correction - 1) * state.correction;
        state.previous = x;
        peak = Math.max(peak, Math.abs(high));
        output[channel][frame] = x;
      }

      const tracking = peak > this.level ? this.attack : this.release;
      this.level += tracking * (peak - this.level);
      // Soft 2:1 compression above 0.003 full-scale, capped at 6 dB.
      const target = this.level <= 0.003 ? 1 : Math.max(0.5, Math.sqrt(0.003 / this.level));
      this.gain += (target < this.gain ? this.attack : this.release) * (target - this.gain);
      const delta = amount * (this.gain - 1);
      if (delta === 0) continue;
      for (let channel = 0; channel < output.length; channel++) {
        output[channel][frame] += delta * this.states[channel].correction;
      }
    }
    return true;
  }
}

registerProcessor('openreader-narration-deesser', NarrationDeesser);
