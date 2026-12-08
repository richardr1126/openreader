# Windows ARM64 Desktop startup

- Issue: [#290](https://github.com/richardr1126/openreader/issues/290).
- Branch: `windows-arm64-startup`. The shell's timeout cleanup fix is separate from the unverified launch slowdown on the affected machine.

## What we know

- On Windows ARM64 with Desktop 5.6.0, one launch stopped after the embedded compute worker missed its 90-second readiness deadline.
- On the next launch, the worker was listening after about 28 seconds, but the window did not appear until roughly 119–132 seconds after process start. Worker readiness alone does not explain that second delay.
- The reporter later saw the app open in about 28 seconds, with the worker ready in about 11 seconds. A clean 5.7.0 ARM64 CI startup also passed, but neither result reproduces the original slow launch or proves it is fixed on the reporter's machine.

## Plan

1. Reproduce with the public 5.7.0 build on Windows ARM64, using disposable clean and existing-library profiles. Compare cold launch, a second launch after quitting, and a retry after a failed startup. Keep the current Windows x64 path as a control.
2. Measure each interval separately: process start, embedded worker listening and ready, local web server ready, owner sign-in, initial renderer navigation, and window visible. Collect the runtime logs for both a fast and a slow run. Do not infer a slow worker from a late window.
3. Check whether the Windows timeout path leaves worker or service children running after the parent exits. Treat that as a separate candidate defect until a trace connects it to the reported launch. Fix the measured bottleneck or cleanup failure; don't raise the timeout merely to hide it. Consider visible startup feedback if a measured step can legitimately take time.
4. Verify on a packaged Windows ARM64 build with an existing library, and confirm a normal launch and retry on Windows x64. If the affected machine is unavailable, document what was and wasn't reproduced. Fold the durable findings into the Desktop knowledge docs before merging and remove this plan.

## Scope of the cleanup change

The shell's outer 120-second readiness timeout killed the bootstrap process without waiting, unlike normal quit. On Windows, killing the process bypasses the supervisor's cleanup. Both paths now disconnect the supervisor's IPC channel and wait for it to stop services, with the existing forced-stop fallback. The 90-second worker readiness deadline and the 120-second shell readiness deadline are unchanged. A disposable parent/child test reproduces the cleanup defect and tests a retry using the same port; the existing Desktop CI smoke step runs it on Windows ARM64 and x64. This does not establish the cause of the reported 90-second worker timeout or the later slow launch.
