import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { packageLicenseTexts, renderPackageNotices, splitCopyright } from '../../scripts/collect-acknowledgements.mjs';
import { filterAcknowledgements, type AcknowledgementsData } from '@/lib/shared/acknowledgements';

const root = process.cwd();
const readJson = <T>(relativePath: string): T => JSON.parse(readFileSync(resolve(root, relativePath), 'utf8')) as T;

const MIT_BODY = `MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software.`;

describe('acknowledgements collection', () => {
  test('shares one licence text between projects and keeps each copyright line', () => {
    const a = splitCopyright(MIT_BODY.replace('MIT License\n', 'MIT License\n\nCopyright (c) 2022 OpenAI\n'));
    const b = splitCopyright(MIT_BODY.replace('MIT License\n', 'MIT License\n\nCopyright (c) Meta Platforms, Inc.\n'));
    expect(a.body).toBe(b.body);
    expect(a.copyright).toEqual(['Copyright (c) 2022 OpenAI']);
    expect(b.copyright).toEqual(['Copyright (c) Meta Platforms, Inc.']);
  });

  test('leaves licence prose and the licence\'s own notices in the text', () => {
    const gpl = splitCopyright([
      ' Copyright (C) 2007 Free Software Foundation, Inc. <https://fsf.org/>',
      'copyright notice that is included in or attached to the work',
      '(c) You must retain, in the Source form of any Derivative Works',
      '    Copyright (C) <year>  <name of author>',
    ].join('\n'));
    expect(gpl.copyright).toEqual([]);

    const apache = splitCopyright('APPENDIX: How to apply the Apache License to your work.\n\n   Copyright 2019 Amazon.com, Inc.');
    expect(apache.copyright).toEqual(['Copyright 2019 Amazon.com, Inc.']);
    expect(apache.body).toContain('Copyright [yyyy] [name of copyright owner]');
  });

  test('preserves separate third-party notices and rejects unknown or empty licence texts', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'openreader-license-'));
    try {
      const pkg = { name: 'license-fixture', version: '1.0.0', license: 'MIT' };
      writeFileSync(join(fixture, 'package.json'), JSON.stringify(pkg));
      expect(() => packageLicenseTexts(fixture, pkg)).toThrow(/Missing license text/);
      writeFileSync(join(fixture, 'LICENSE'), MIT_BODY);
      writeFileSync(join(fixture, 'ThirdPartyNotices.txt'), 'Copyright Other Project\nIts terms.');
      const notice = renderPackageNotices([fixture]);
      expect(notice).toContain('license-fixture@1.0.0');
      expect(notice).toContain('Copyright Other Project\nIts terms.');
      expect(() => packageLicenseTexts(fixture, { ...pkg, license: undefined })).toThrow(/Missing license text/);
      writeFileSync(join(fixture, 'LICENSE'), '\n');
      expect(() => packageLicenseTexts(fixture, pkg)).toThrow(/Missing license text/);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test('a fallback is version- and license-bound, not a generic permission guess', () => {
    const fixture = mkdtempSync(join(tmpdir(), 'openreader-license-'));
    try {
      const pkg = { name: 'isarray', version: '1.0.0', license: 'MIT' };
      const { documents, notice } = packageLicenseTexts(fixture, pkg);
      expect(documents.some(({ text }) => text.includes('Copyright (c) 2013 Julian Gruber'))).toBe(true);
      expect(notice).toContain('https://registry.npmjs.org/isarray/1.0.0');
      expect(() => packageLicenseTexts(fixture, { ...pkg, version: '1.0.1' })).toThrow(/Missing license text/);
      expect(() => packageLicenseTexts(fixture, { ...pkg, license: 'ISC' })).toThrow(/License changed/);
      for (const platform of ['darwin-arm64', 'linux-x64', 'win32-arm64']) {
        const sharp = { name: `@img/sharp-libvips-${platform}`, version: '1.3.5', license: 'LGPL-3.0-or-later' };
        expect(packageLicenseTexts(fixture, sharp).documents).toHaveLength(4);
        expect(() => packageLicenseTexts(fixture, { ...sharp, version: '1.3.6' })).toThrow(/Missing license text/);
      }
      for (const platform of ['darwin-arm64', 'linux-x64-gnu', 'win32-x64-msvc']) {
        const canvas = { name: `@napi-rs/canvas-${platform}`, version: '1.0.13', license: 'MIT' };
        expect(packageLicenseTexts(fixture, canvas).documents).toHaveLength(3);
        expect(() => packageLicenseTexts(fixture, { ...canvas, license: 'ISC' })).toThrow(/License changed/);
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

describe('generated acknowledgements', () => {
  const data = readJson<AcknowledgementsData>('public/acknowledgements.json');
  const manifest = readJson<{ components: { name: string; license: string }[] }>('scripts/acknowledgements/manifest.json');

  test('credits every manifest component and resolves every licence text', () => {
    for (const entry of manifest.components) {
      expect(data.components.find((component) => component.name === entry.name)?.license, entry.name).toBe(entry.license);
    }
    const referenced = new Set(data.components.flatMap((component) => component.textIds));
    expect([...referenced].filter((id) => !(id in data.texts))).toEqual([]);
    expect(Object.keys(data.texts).filter((id) => !referenced.has(id))).toEqual([]);
    for (const [id, body] of Object.entries(data.texts)) {
      expect(createHash('sha256').update(body).digest('hex').slice(0, 12)).toBe(id);
    }
  });

  test('credits the Electron version the desktop app pins', () => {
    const desktop = readJson<{ devDependencies: Record<string, string> }>('desktop/package.json');
    expect(data.components.find((component) => component.name === 'Electron')?.versions).toEqual([desktop.devDependencies.electron]);
  });

  test('credits shipped dependencies, not workspace packages or test tooling', () => {
    const names = new Set(data.components.map((component) => component.name));
    expect(names.has('next')).toBe(true);
    expect(names.has('fastify')).toBe(true);
    expect(names.has('pg')).toBe(true);
    // ffmpeg ships as the pinned LGPL binary (a manifest entry), never ffmpeg-static.
    expect(names.has('ffmpeg-static')).toBe(false);
    expect(data.components.find((component) => component.name === 'FFmpeg')?.license).toBe('LGPL-3.0-or-later');
    for (const name of ['vitest', 'vite', '@playwright/test', 'typescript']) expect(names.has(name), name).toBe(false);
    expect([...names].filter((name) => name.startsWith('@openreader/'))).toEqual([]);
    // Native builds are folded so the output does not depend on the generating machine.
    expect([...names].filter((name) => /-(darwin|linux|win32)-/.test(name))).toEqual([]);
  });

  test('credits Unix and Windows native sharp with their different license grants', () => {
    const sharp = data.components.filter((component) => component.name === '@img/sharp-<platform>');
    expect(sharp.map((component) => component.license)).toEqual(expect.arrayContaining([
      'Apache-2.0', 'Apache-2.0 AND LGPL-3.0-or-later',
    ]));
    const windows = sharp.find((component) => component.license.includes('LGPL'))!;
    expect(windows.versions).toEqual(['0.35.6']);
    const fixture = join(root, 'scripts/acknowledgements/platform-packages/sharp-win32-x64');
    const packageInfo = readJson<{ name: string; version: string; license: string }>('scripts/acknowledgements/platform-packages/sharp-win32-x64/package.json');
    const notice = renderPackageNotices([fixture]);
    expect(packageLicenseTexts(fixture, packageInfo).documents).toHaveLength(5);
    expect(notice).toContain('GNU LESSER GENERAL PUBLIC LICENSE');
    expect(notice).toContain('GNU GENERAL PUBLIC LICENSE');
    expect(notice).toContain('libvips');
    expect(notice).toContain('libnsgif bundled in libvips 8.18.8');
    expect(notice).toMatch(/MOZILLA PUBLIC LICENSE\s+Version 1\.1/i);
  });

  test('every npm dependency includes actual licence text and FFmpeg credits libopus', () => {
    expect(data.components.filter((c) => c.kind === 'npm' && !c.textIds.length)).toEqual([]);
    expect(data.components.find((c) => c.name === 'libopus')?.license).toBe('BSD-3-Clause');
    const canvasNative = data.components.find((c) => c.name === '@napi-rs/canvas-<platform>');
    expect(canvasNative?.textIds.map((id) => data.texts[id]).some((t) =>
      t.includes('Skia — BSD-3-Clause') && t.includes('libjpeg-turbo: LICENSE.md') && t.includes('freetype: docs/FTL.TXT'))).toBe(true);
    expect(canvasNative?.textIds.map((id) => data.texts[id]).some((t) =>
      t.includes('selectors 0.41.0 — MPL-2.0') && t.includes('https://crates.io/api/v1/crates/selectors/0.41.0/download') && t.includes('Mozilla Public License Version 2.0'))).toBe(true);
    const onnx = data.components.find((c) => c.name === 'onnxruntime-node');
    expect(onnx?.textIds.map((id) => data.texts[id]).some((text) =>
      text.includes('THIRD PARTY SOFTWARE NOTICES AND INFORMATION'))).toBe(true);
  });

  test('filters by name or licence', () => {
    expect(filterAcknowledgements(data.components, 'gpl').map((component) => component.license))
      .toEqual(expect.arrayContaining(['LGPL-3.0-or-later', 'LGPL-2.0-or-later']));
    expect(filterAcknowledgements(data.components, '  ')).toHaveLength(data.components.length);
  });
});
