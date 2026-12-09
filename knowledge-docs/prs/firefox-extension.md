# Add a Firefox build of the browser extension

- Build the same popup, capture, sign-in, and playback code with a Firefox
  manifest and add-on ID, without changing Chrome or Safari packaging.
- Produce an unsigned, temporary-install ZIP in CI. Keep it out of release
  assets and download discovery.
- Verify temporary installation and popup/background startup in Firefox.
- Use the existing release workflow to sign and attach the XPI only after
  the owner verifies signed installs in Firefox and Zen and enables it.
- Signed connect, capture, save, and playback verification and public
  download discovery are rollout gates, not part of the unsigned build.
