# Add a Firefox build of the browser extension

- Build the same popup, capture, sign-in, and playback code with a Firefox
  manifest and add-on ID, without changing Chrome or Safari packaging.
- Produce an unsigned, temporary-install ZIP in CI. Keep it out of release
  assets and download discovery.
- Verify temporary installation and popup/background startup in Firefox.
- The manually signed 0.1.0 passed a normal install, connect, capture, save,
  and reader playback in desktop Firefox. A separate Zen run is not a gate.
- Include reproducible reviewer source in automated signing. Keep release
  attachment independent from Chrome and Safari, and discover signed,
  version-matched XPIs in the public download feed.
- Verify the release-tag signing and attachment on the next normal release.
