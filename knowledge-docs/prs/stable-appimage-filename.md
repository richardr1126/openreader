# Stable filenames for AppImage updates (#344)

- Reproduce the installer rename using the pinned electron-updater. Use an architecture-specific unversioned filename for AppImage only; `.deb`, Windows and macOS remain versioned.
- Keep historical versioned assets and exclude old cutover assets. Recognize stable AppImages in docs and web release discovery using tag-scoped URLs.
- Verify the real Linux packaging outputs and update file, exercise the updater's path replacement, and document the one-time transition for already-installed versioned AppImages.
