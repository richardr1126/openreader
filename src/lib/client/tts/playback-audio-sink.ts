// A MediaElementAudioSource can move its playhead without audible output.
const routed = new WeakMap<HTMLMediaElement, AudioContext>();
const pendingResume = new WeakMap<AudioContext, Promise<boolean>>();

function isRunning(context: AudioContext): boolean {
  return context.state === 'running';
}

export function trackNarrationAudioContext(audio: HTMLMediaElement, context: AudioContext): () => void {
  routed.set(audio, context);
  return () => { routed.delete(audio); };
}

// Called synchronously within the Play gesture so autoplay authorization is
// available. Keep a timeout at the caller, not on the browser's resume promise.
export function unlockNarrationAudioContext(context: AudioContext): Promise<boolean> {
  if (isRunning(context)) return Promise.resolve(true);
  let pending: Promise<boolean>;
  try {
    pending = context.resume().then(() => isRunning(context), () => false);
  } catch {
    return Promise.resolve(false);
  }
  pendingResume.set(context, pending);
  void pending.then(() => {
    if (pendingResume.get(context) === pending) pendingResume.delete(context);
  });
  return pending;
}

export async function playNarrationAudio(
  audio: HTMLMediaElement,
  isCurrent: () => boolean,
  waitMs = 1500,
): Promise<void> {
  if (!isCurrent()) return;
  const context = routed.get(audio);
  if (context && !isRunning(context)) {
    // A retained session may have been suspended before event listeners were
    // installed. Do not allow its media clock to run until the output resumes.
    const pending = pendingResume.get(context);
    if (pending) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([pending, new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (!isCurrent() || routed.get(audio) !== context) return;
    if (!isRunning(context)) throw new DOMException('Narration audio output is paused', 'NotAllowedError');
  }
  await audio.play();
}
