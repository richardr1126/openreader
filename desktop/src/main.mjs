// The OpenReader desktop shell. It starts the bundled runtime, signs the single
// owner in through the launch-token exchange (knowledge-docs/DESKTOP_SINGLE_OWNER.md), and
// shows the app in one window. Pages the app does not serve open in the system
// browser. The preload bridge (preload.cjs) is the page's only way into the
// shell, and every bridge call must come from the app's own origin.

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, session, shell } from 'electron';
import { handoffLinksInArgv, handoffPath, PROTOCOL } from './handoff.mjs';
import { buildMenu } from './menu.mjs';
import { DOCUMENT_EXTENSIONS, DocumentInbox, documentPathsInArgv } from './open-documents.mjs';
import { exchangeLaunchToken, startRuntime } from './runtime.mjs';
import { createUpdates } from './updates.mjs';
import { acknowledgeMacMigration } from './migration-ready.mjs';

const srcDir = path.dirname(fileURLToPath(import.meta.url));

// Keep existing libraries, secrets and browser sessions when the product name
// changes. Electron otherwise derives userData from the new product name.
// Honor Chromium's explicit isolated profile for a test launch; normal
// launches and protocol links keep the existing owner data directory.
const explicitProfile = app.commandLine.getSwitchValue('user-data-dir');
const dataDir = path.isAbsolute(explicitProfile) ? explicitProfile : path.join(app.getPath('appData'), 'OpenReader');
mkdirSync(dataDir, { recursive: true });
app.setPath('userData', dataDir);

let runtime = null;
let mainWindow = null;
let quitting = false;

/** Stops the runtime once; later quits and runtime exits pass straight through. */
function stopRuntime() {
  quitting = true;
  return runtime?.stop() ?? Promise.resolve();
}

// The window's pages and the menu follow the update state.
const updates = createUpdates({
  beforeInstall: () => {
    mainWindow?.hide();
    return stopRuntime();
  },
  onChange: (state) => {
    mainWindow?.webContents.send('updates:state', state);
    setMenu();
  },
});

/** The menu's Check for Updates… answers in a message box: the page is not involved. */
async function checkForUpdatesFromMenu() {
  if (updates.state.status === 'ready') {
    await updates.install();
    return;
  }
  const result = await updates.check();
  const options = {
    latest: { type: 'info', message: 'OpenReader Desktop is up to date', detail: `Version ${app.getVersion()}` },
    available: { type: 'info', message: `Downloading OpenReader Desktop ${result.version}`, detail: 'Restart to update appears in the library when it is ready.' },
    ready: { type: 'info', message: `OpenReader Desktop ${result.version} is ready to install` },
    error: { type: 'error', message: 'OpenReader Desktop could not check for updates', detail: result.message },
  }[result.status];
  if (mainWindow) await dialog.showMessageBox(mainWindow, options);
  else await dialog.showMessageBox(options);
}

function setMenu() {
  Menu.setApplicationMenu(buildMenu({
    isMac: process.platform === 'darwin',
    isPackaged: app.isPackaged,
    updates: updates.supported
      ? { status: updates.state.status, onClick: () => void checkForUpdatesFromMenu() }
      : null,
    onOpen: () => void chooseDocuments(),
    onSettings: () => showAppPage('/app/settings'),
    onOpenLogs: () => void shell.openPath(app.getPath('logs')),
    openExternal: openExternally,
  }));
}

function isAppUrl(url) {
  try {
    return runtime !== null && new URL(url).origin === new URL(runtime.baseUrl).origin;
  } catch {
    return false;
  }
}

function isSignInUrl(url) {
  return isAppUrl(url) && new URL(url).pathname.startsWith('/signin');
}

/** Loads an app page in the window once the runtime is up. */
function showAppPage(pathname) {
  if (!runtime || !mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
  const url = `${runtime.baseUrl}${pathname}`;
  // A menu or inbox page replaces an approval the owner had not finished.
  if (!isApprovalUrl(url)) {
    activeApproval = null;
    pendingHandoff = null;
  }
  void mainWindow.loadURL(url);
}

// A connected app's approval handed over from the system browser (handoff.mjs).
// It waits for the runtime when it arrives during launch.
let pendingHandoff = null;
// The approval the owner is deciding. Signing in again resumes it, and once the
// decision sends the browser on to the app the window returns to Connected apps.
let activeApproval = null;
// The owner session exists once launch has signed in.
let signedIn = false;

function openHandoff(link) {
  const pathname = handoffPath(link);
  if (!pathname) return;
  activeApproval = pathname.startsWith('/oauth/') || pathname.startsWith('/api/auth/oauth2/') ? pathname : null;
  if (runtime && mainWindow && signedIn && !reauthenticating) showAppPage(pathname);
  else pendingHandoff = pathname;
}

/** Whether a window URL is still part of an approval: authorize, consent or device. */
function isApprovalUrl(url) {
  const { pathname } = new URL(url);
  return pathname.startsWith('/oauth/') || pathname.startsWith('/api/auth/oauth2/');
}

/** The page to open after signing in: the approval being decided, or the library. */
function takeStartPath() {
  const pathname = pendingHandoff ?? activeApproval ?? '/app';
  pendingHandoff = null;
  return pathname;
}

const inbox = new DocumentInbox({
  openLibrary: () => {
    // The library page is loading or hydrating when it is already the URL; its
    // listener collects the documents once it registers.
    if (mainWindow && isAppUrl(mainWindow.webContents.getURL())
      && new URL(mainWindow.webContents.getURL()).pathname === '/app') return;
    showAppPage('/app');
  },
});

async function chooseDocuments() {
  if (!mainWindow) return;
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Documents', extensions: DOCUMENT_EXTENSIONS }],
  });
  if (!canceled) openDocuments(filePaths);
}

function openDocuments(paths) {
  inbox.open(paths).catch((error) => {
    dialog.showErrorBox('OpenReader Desktop could not open the document.', error instanceof Error ? error.message : String(error));
  });
}

/** Bridge calls are honoured only from the app's own pages. */
function fromApp(event) {
  return isAppUrl(event.senderFrame?.url ?? '');
}

function registerBridge() {
  ipcMain.on('open-files:listen', (event) => {
    if (fromApp(event)) inbox.listen(event.sender);
  });
  ipcMain.on('open-files:unlisten', (event) => inbox.unlisten(event.sender));
  ipcMain.on('title-bar-colors', (event, colors) => {
    if (!fromApp(event) || process.platform === 'darwin') return;
    const window = BrowserWindow.fromWebContents(event.sender);
    const { background, foreground } = colors ?? {};
    if (!window || !HEX_COLOR.test(background) || !HEX_COLOR.test(foreground)) return;
    window.setTitleBarOverlay(titleBarOverlay(background, foreground));
  });
  ipcMain.handle('reveal-data-folder', async (event) => {
    if (fromApp(event)) await shell.openPath(app.getPath('userData'));
  });
  ipcMain.handle('open-logs-folder', async (event) => {
    if (fromApp(event)) await shell.openPath(app.getPath('logs'));
  });
  // Null where the app cannot update itself, so the page offers nothing.
  ipcMain.handle('updates:get', (event) => (
    fromApp(event) && updates.supported ? { state: updates.state, automatic: updates.automatic } : null
  ));
  ipcMain.handle('updates:check', (event) => (fromApp(event) ? updates.check() : null));
  ipcMain.handle('updates:install', async (event) => {
    if (fromApp(event)) await updates.install();
  });
  ipcMain.handle('updates:set-automatic', (event, automatic) => {
    if (fromApp(event) && typeof automatic === 'boolean') updates.setAutomatic(automatic);
  });
}

// Schemes an approval's redirect never opens, even though apps may register
// their own (myapp://callback).
const UNSAFE_REDIRECT_SCHEMES = new Set(['file:', 'javascript:', 'data:', 'blob:', 'about:', 'vbscript:', 'openreader:', `${PROTOCOL}:`]);

/**
 * Opens a page outside the app origin in the system: web and mail links, plus
 * the app's own callback scheme when an approval redirects to it.
 */
function openExternally(url, { approvalRedirect = false } = {}) {
  try {
    const { protocol } = new URL(url);
    if (['https:', 'http:', 'mailto:'].includes(protocol)
      || (approvalRedirect && !UNSAFE_REDIRECT_SCHEMES.has(protocol))) void shell.openExternal(url);
  } catch {
    // Not a URL.
  }
}

/** Converts one Set-Cookie header into the shape `session.cookies.set` takes. */
function parseSetCookie(header, url) {
  const [pair, ...attributes] = header.split(';').map((part) => part.trim());
  const separator = pair.indexOf('=');
  const cookie = { url, name: pair.slice(0, separator), value: pair.slice(separator + 1) };
  for (const attribute of attributes) {
    const [rawKey, ...rest] = attribute.split('=');
    const key = rawKey.toLowerCase();
    const value = rest.join('=');
    if (key === 'path') cookie.path = value;
    else if (key === 'httponly') cookie.httpOnly = true;
    else if (key === 'secure') cookie.secure = true;
    else if (key === 'samesite') cookie.sameSite = value.toLowerCase() === 'none' ? 'no_restriction' : value.toLowerCase();
    else if (key === 'max-age') cookie.expirationDate = Date.now() / 1000 + Number(value);
    else if (key === 'expires' && cookie.expirationDate === undefined) cookie.expirationDate = Date.parse(value) / 1000;
  }
  return cookie;
}

/** Exchanges the launch token for an owner session in the window's cookie store. */
async function signInOwner() {
  for (const header of await exchangeLaunchToken(runtime)) {
    await session.defaultSession.cookies.set(parseSetCookie(header, runtime.baseUrl));
  }
}

let reauthenticating = null;
/** An expired or revoked session lands on /signin: sign in again and reopen the app. */
function reauthenticate() {
  reauthenticating ??= signInOwner()
    .then(() => mainWindow?.loadURL(`${runtime.baseUrl}${takeStartPath()}`))
    .catch((error) => fail('OpenReader Desktop could not sign in.', error))
    .finally(() => {
      reauthenticating = null;
      // An approval that arrived while signing in again.
      if (pendingHandoff) showAppPage(takeStartPath());
    });
}

function guardNavigation(contents) {
  // Leaving the approval inside the app abandons it, so a later external link
  // from the window does not jump to Connected apps.
  const leaveAbandonedApproval = (url) => {
    if (activeApproval && contents === mainWindow?.webContents && isAppUrl(url) && !isApprovalUrl(url) && !isSignInUrl(url)) {
      activeApproval = null;
    }
  };
  const onNavigate = (event, url) => {
    leaveAbandonedApproval(url);
    if (isSignInUrl(url)) {
      event.preventDefault();
      reauthenticate();
    } else if (!isAppUrl(url) && !url.startsWith('file:')) {
      event.preventDefault();
      const deciding = activeApproval !== null && contents === mainWindow?.webContents;
      openExternally(url, { approvalRedirect: deciding });
      if (deciding) {
        activeApproval = null;
        showAppPage('/app/settings?section=connected-apps');
      }
    }
  };
  contents.on('will-navigate', (event) => onNavigate(event, event.url));
  contents.on('will-redirect', (event) => onNavigate(event, event.url));
  // Client-side router navigations change the URL without a page load.
  contents.on('did-navigate-in-page', (_event, url) => {
    leaveAbandonedApproval(url);
    if (isSignInUrl(url)) reauthenticate();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url) && !isSignInUrl(url)) return { action: 'allow' };
    openExternally(url);
    return { action: 'deny' };
  });
}

// The app's top bar is the window's title bar on every platform: the native
// controls (traffic lights, or minimise/maximise/close) sit inside it through
// the Window Controls Overlay, and the page reserves their space with the
// titlebar-area CSS environment variables (src/app/globals.css). The height
// matches the app's 40px top bars.
const TITLE_BAR_HEIGHT = 40;
const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;

/** Windows and Linux draw the controls themselves, in the page's colours. */
function titleBarOverlay(color, symbolColor) {
  if (process.platform === 'darwin') return true;
  return { color, symbolColor, height: TITLE_BAR_HEIGHT };
}

// The window stays hidden while the runtime starts and appears with the app's
// first paint, so it never shows anything but the app.
function createWindow() {
  // Until the page reports its theme, follow the system's.
  const dark = nativeTheme.shouldUseDarkColors;
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 480,
    minHeight: 480,
    show: false,
    title: app.getName(),
    backgroundColor: dark ? '#141413' : '#f8f8f6',
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarOverlay(dark ? '#141413' : '#f8f8f6', dark ? '#ececea' : '#1c1c1a'),
    // Centres the traffic lights in the top bar.
    trafficLightPosition: { x: 14, y: 13 },
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: path.join(srcDir, 'preload.cjs'),
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function fail(message, error) {
  if (quitting) return;
  const logFile = error?.logFile ?? runtime?.logFile;
  const detail = [error instanceof Error ? error.message : String(error ?? ''), logFile ? `Log: ${logFile}` : '']
    .filter(Boolean)
    .join('\n\n');
  dialog.showErrorBox(message, detail);
  app.quit();
}

async function launch() {
  createWindow();
  try {
    runtime = await startRuntime({
      root: app.isPackaged
        ? path.join(process.resourcesPath, 'runtime')
        : path.resolve(srcDir, '..', 'stage', 'runtime'),
      dataDir: app.getPath('userData'),
      logDir: app.getPath('logs'),
      onExit: ({ code, signal, logFile }) => {
        fail('OpenReader Desktop stopped unexpectedly.', Object.assign(new Error(`Exit code ${code ?? signal}.`), { logFile }));
      },
    });
    await signInOwner();
    signedIn = true;
  } catch (error) {
    fail('OpenReader Desktop could not start.', error);
    return;
  }
  if (mainWindow) {
    await mainWindow.loadURL(`${runtime.baseUrl}${takeStartPath()}`);
    if (process.platform === 'darwin' && app.isPackaged) {
      // Electron's executable is <bundle>/Contents/MacOS/<binary>.
      acknowledgeMacMigration(path.resolve(app.getPath('exe'), '../../..'));
    }
  }
  updates.start();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // macOS delivers opened files as events, possibly before the app is ready;
  // Windows and Linux pass them on the command line.
  app.on('open-file', (event, file) => {
    event.preventDefault();
    openDocuments([file]);
  });
  openDocuments(documentPathsInArgv(process.argv.slice(1)));

  // Approval links: macOS sends an event, Windows and Linux a command line.
  app.on('open-url', (event, url) => {
    event.preventDefault();
    openHandoff(url);
  });
  handoffLinksInArgv(process.argv.slice(1)).forEach(openHandoff);
  // A development run would take the links from the installed app.
  if (app.isPackaged) app.setAsDefaultProtocolClient(PROTOCOL);

  app.on('second-instance', (_event, argv) => {
    openDocuments(documentPathsInArgv(argv.slice(1)));
    handoffLinksInArgv(argv.slice(1)).forEach(openHandoff);
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on('web-contents-created', (_event, contents) => guardNavigation(contents));

  app.on('window-all-closed', () => {
    app.quit();
  });

  // The second quit, after the runtime stops, runs the normal quit path, where
  // electron-updater installs a downloaded update.
  app.on('before-quit', (event) => {
    if (!runtime || quitting) return;
    event.preventDefault();
    void stopRuntime().finally(() => app.quit());
  });

  void app.whenReady().then(() => {
    registerBridge();
    setMenu();
    return launch();
  });
}
