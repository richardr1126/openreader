#!/usr/bin/env node
// Windows runner only: exercise the actual packaged window, not a renderer
// mouse event, which bypasses Electron's native draggable-region hit test.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { access, mkdtemp } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';

assert.equal(process.platform, 'win32');
const desktopDir = fileURLToPath(new URL('..', import.meta.url));
const exe = resolve(desktopDir, 'dist/win-unpacked/OpenReader Desktop.exe');
await access(exe);
const profile = await mkdtemp(join(tmpdir(), 'openreader-window-smoke-'));
const port = 9338;
const app = spawn(exe, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`,
  '--remote-debugging-address=127.0.0.1', '--force-device-scale-factor=1'], { stdio: 'ignore' });

function nativeInput(args) {
  console.log(execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-File', join(desktopDir, 'scripts/native-window-input.ps1'), '-ProcessId', String(app.pid), ...args],
  { encoding: 'utf8', timeout: 20_000 }).trim());
}

let browser, page;
try {
  await once(app, 'spawn');
  // The bundled runtime starts before the app window loads its local page.
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (app.exitCode !== null) throw new Error(`Desktop exited: ${app.exitCode}`);
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) }).then(r => r.json()).catch(() => []);
    if (targets.some(t => t.type === 'page' && /^http:\/\/127\.0\.0\.1:/.test(t.url))) break;
    await delay(500);
  }
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 10_000 });
  page = browser.contexts()[0].pages().find(p => /^http:\/\/127\.0\.0\.1:/.test(p.url()));
  assert.ok(page, 'Desktop window did not load its local app');
  await page.waitForURL(/\/app(?:\/|$|\?)/, { timeout: 60_000 });
  const screen = await page.evaluate(() => ({ width: screen.availWidth, height: screen.availHeight }));
  const positionWindow = () => nativeInput(['-Width', String(Math.min(1000, screen.width - 100)),
    '-Height', String(Math.min(700, screen.height - 100))]);
  positionWindow();

  // Use the service setup path to avoid downloading voices in a click test.
  await page.getByRole('button', { name: 'Set up a service', exact: true }).click({ timeout: 60_000 });
  await page.waitForURL(/\/app\/settings(?:\?|$)/);
  const changelog = page.getByRole('button', { name: 'Close changelog', exact: true });
  // The welcome changelog can appear after the voices step finishes.
  if (await changelog.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true, () => false)) {
    await changelog.click();
    await changelog.waitFor({ state: 'hidden' });
  }

  const customize = page.getByRole('button', { name: 'Customize', exact: true });
  const close = page.getByRole('link', { name: 'Close settings', exact: true });
  const bar = page.locator('[data-app-header] > .titlebar');
  const section = page.getByRole('region', { name: 'Customize', exact: true });
  const scale = await page.evaluate(() => devicePixelRatio);
  const input = async (locator, drag = false) => {
    await expect(locator).toBeVisible();
    const box = await locator.boundingBox();
    assert.ok(box);
    nativeInput(['-X', String(Math.round((box.x + box.width / 2) * scale)),
      '-Y', String(Math.round((box.y + box.height / 2) * scale)), ...(drag ? ['-Drag'] : [])]);
  };

  await customize.click();
  await page.getByRole('button', { name: 'Sand', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  for (const mode of ['Floating', 'Docked']) {
    const choice = page.getByRole('radiogroup', { name: 'Top bar', exact: true })
      .getByRole('radio', { name: mode, exact: true });
    if (!await choice.isChecked()) {
      await choice.click();
      await page.getByRole('button', { name: 'Save', exact: true }).click();
    }
    await expect(choice).toBeChecked();
    for (const scrolled of [false, true]) {
      positionWindow(); // leave room for every real drag, even on a small VM display
      await section.evaluate((el, bottom) => el.scrollTo(0, bottom ? el.scrollHeight : 0), scrolled);
      await expect.poll(() => bar.evaluate(el => getComputedStyle(el).backdropFilter !== 'none')).toBe(scrolled);
      console.log(`Checking ${mode}, ${scrolled ? 'glass' : 'solid'} top bar`);
      await input(bar, true); // blank middle must remain a native caption
      await input(close); // the in-app X must receive a real OS click
      await page.waitForURL(/\/app$/);
      if (!scrolled) {
        const sidebar = page.getByRole('button', { name: 'Toggle sidebar', exact: true });
        const initial = await sidebar.getAttribute('aria-pressed');
        assert.ok(initial === 'true' || initial === 'false');
        await input(sidebar);
        await expect(sidebar).toHaveAttribute('aria-pressed', initial === 'true' ? 'false' : 'true');
        await input(sidebar);
        await expect(sidebar).toHaveAttribute('aria-pressed', initial);
      }
      await input(page.getByRole('link', { name: 'Settings', exact: true }));
      await page.waitForURL(/\/app\/settings(?:\?|$)/);
      await customize.click();
      await expect(choice).toBeChecked();
    }
  }
  console.log('Native Windows window dragging and Settings close passed.');
  // Diagnostic: inject OS-level touch, not renderer mouse/click.
  await page.evaluate(() => {
    window.__touchEvents = [];
    for (const type of ['pointerdown','pointerup','click','touchstart','touchend','mousedown','mouseup']) {
      document.addEventListener(type, event => window.__touchEvents.push({
        type, pointerType: event.pointerType, label: event.target.closest('button,[role]')?.getAttribute('aria-label')
      }), true);
    }
  });
  async function touch(locator) {
    await locator.scrollIntoViewIfNeeded();
    await expect(locator).toBeVisible();
    const box = await locator.boundingBox();
    await page.evaluate(() => window.__touchEvents = []);
    nativeInput(['-X', String(Math.round((box.x+box.width/2)*scale)), '-Y', String(Math.round((box.y+box.height/2)*scale)), '-Touch']);
    await expect.poll(() => page.evaluate(() => window.__touchEvents.some(e => e.pointerType === 'touch' && e.type === 'pointerdown'))).toBe(true);
    console.log('Native touch events',JSON.stringify(await page.evaluate(() => window.__touchEvents)));
  }
  await touch(page.getByRole('button', {name:'Model & Voice', exact:true}));
  await expect(page.getByRole('region', {name:'Model & Voice'})).toBeVisible();
  for(const name of ['Provider','Model','Skip bracketed text']) {
    const control=page.getByRole('combobox',{name,exact:true});
    if(!(await control.count())) {console.log('Unavailable control',name);continue;}
    await touch(control);
    await expect(control).toHaveAttribute('aria-expanded','true');
    const id=await control.getAttribute('aria-controls');
    const option=page.locator(`[id="${id}"]`).getByRole('option').first();
    await touch(option);
    await expect(control).toHaveAttribute('aria-expanded','false');
    console.log('Verified Windows native touch open/select',name);
  }
} catch (error) {
  if (page) {
    await page.screenshot({ path: join(desktopDir, 'window-smoke-failure.png') }).catch(() => {});
  }
  throw error;
} finally {
  await browser?.close().catch(() => {});
  // A disposable CI runner/profile: only terminate the process tree we launched.
  if (app.pid && app.exitCode === null) {
    try { execFileSync('taskkill.exe', ['/PID', String(app.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  }
}
