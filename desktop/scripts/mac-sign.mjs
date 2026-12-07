import { createRequire } from 'node:module';
import path from 'node:path';

// Existing Desktop versions use this identifier in their designated signing
// requirement. Keep it for the outer app only so already-installed versions
// can still validate an update after the macOS bundle identifier changes.
export const MAC_UPDATE_SIGNING_ID = 'dev.richardr.openreader';
export const MAC_DESKTOP_BUNDLE_ID = 'dev.richardr.openreader.desktop';

export function desktopSigningOptions(options) {
  return {
    ...options,
    optionsForFile(file) {
      const original = options.optionsForFile?.(file) ?? {};
      return path.resolve(file) === path.resolve(options.app)
        ? { ...original, additionalArguments: [...(original.additionalArguments ?? []), '--identifier', MAC_UPDATE_SIGNING_ID] }
        : original;
    },
  };
}

const signingByApp = new Map();

export function desktopSigningIdentity(app) {
  return signingByApp.get(path.resolve(app));
}

export async function signDesktopMac(options) {
  // Use electron-builder's pinned signer and its normal retry, verification,
  // entitlements, certificate and keychain; only customize the outer ID.
  const require = createRequire(import.meta.url);
  const builderRequire = createRequire(require.resolve('electron-builder'));
  const { sign } = builderRequire('app-builder-lib/out/codeSign/macCodeSign');
  await sign(desktopSigningOptions(options));
  signingByApp.set(path.resolve(options.app), { identity: options.identity, keychain: options.keychain });
}
