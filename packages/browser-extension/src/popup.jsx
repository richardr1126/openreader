import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DEFAULT_ORIGIN, readerControls } from './api.js';
import { createImport } from './capture-model.js';
import { activeCapture, connect, isPreview, openExistingReader, openInstance, preferredFolder, preferredScreen, rpc, savedUrl, uploadPdf } from './browser.js';
import { ChevronUpDownIcon, PlayIcon, PauseIcon } from '../../../src/components/icons/Icons';
import './popup.css';

const labels = { article: 'Article', selection: 'Selection', link: 'Link', pdf: 'PDF' };
const errorText = error => ({
  READER_NOT_SHARED: 'Reader sharing is off. You can turn it on in OpenReader.',
  READER_NEEDS_APPROVAL: 'Open the reader and approve sharing, then refresh.',
  READER_EMPTY: 'Open something in OpenReader to get started.',
  DOCUMENT_NOT_SHARED: 'This document is private to the reader.',
}[error.code] ?? error.message);

function Icon({ name }) {
  const paths = {
    pause: <><path d="M9 5v14M15 5v14" strokeWidth="3" strokeLinecap="round" /></>,
    launch: <path d="M13 5h6v6m0-6-8 8m5 0v6H5V8h6" strokeLinecap="round" strokeLinejoin="round" />,
    back: <path d="m14 6-6 6 6 6" strokeLinecap="round" strokeLinejoin="round" />,
  };
  return <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{paths[name]}</svg>;
}

function Popup() {
  const [session, setSession] = useState(null);
  const [origin, setOrigin] = useState(DEFAULT_ORIGIN);
  const [screen, go] = useState(null);
  const [capture, setCapture] = useState(null);
  const [mode, setMode] = useState('article');
  const [title, setTitle] = useState('');
  const [url, setUrl] = useState('');
  const [draft, setDraft] = useState('');
  const [folder, setFolder] = useState('');
  const [folders, setFolders] = useState([]);
  const [folderError, setFolderError] = useState('');
  const [preview, setPreview] = useState(false);
  const [pdfFile, setPdfFile] = useState(null);
  const [pdfPermission, setPdfPermission] = useState(null);
  const [saved, setSaved] = useState(null);
  const [recentlyAdded, setRecentlyAdded] = useState(null);
  const [readerResult, setReader] = useState(null);
  const readerRequest = useRef(0);
  const captureEdits = useRef({});
  const captureRequest = useRef(null);
  const [busy, setBusy] = useState('');
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');

  const switchScreen = name => {
    go(name); setProblem(''); setNotice(''); setPdfPermission(null);
    if (name === 'save' || name === 'reader') void preferredScreen(name).catch(() => {});
  };
  const run = async (label, fn) => {
    setBusy(label); setProblem(''); setNotice('');
    try { await fn(); } catch (error) { setProblem(errorText(error)); }
    finally { setBusy(''); }
  };
  useEffect(() => {
    let alive = true;
    Promise.all([rpc('status'), preferredScreen().catch(() => 'save')]).then(([value, initialScreen]) => {
      if (alive) { setSession(value); setOrigin(value.origin); go(initialScreen); }
    }).catch(error => { if (alive) setProblem(errorText(error)); });
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    if (screen !== 'save' || !session?.connected || capture) return;
    let alive = true;
    // Keep the one-shot selection read across screen switches in this popup.
    captureRequest.current ??= activeCapture();
    captureRequest.current.then(value => {
      if (!alive) return;
      setCapture(value);
      const edited = captureEdits.current;
      const initial = edited.mode || value.initialMode || (value.article ? 'article' : value.selection ? 'selection' : 'link');
      if (!edited.mode) setMode(initial);
      if (!edited.title) setTitle(value.title || '');
      if (!edited.url) setUrl(value.url || '');
      if (!edited.draft) setDraft(initial === 'selection' ? value.selection || '' : value.article || '');
    }).catch(error => { if (alive) { setCapture({}); setProblem(errorText(error)); } });
    return () => { alive = false; };
  }, [screen, session?.connected, capture]);
  useEffect(() => {
    if (!session?.connected) { setFolders([]); return; }
    let alive = true;
    setFolderError('');
    setFolders([]); setFolder('');
    Promise.all([rpc('folders', { origin: session.origin, accountId: session.accountId, connectionId: session.connectionId }), preferredFolder(session).catch(() => '')]).then(([items, previous]) => {
      if (alive) { setFolders(items); setFolder(items.some(item => item.id === previous) ? previous : ''); }
    }).catch(error => {
      if (alive) { setFolders([]); setFolderError(errorText(error)); }
    });
    return () => { alive = false; };
  }, [session?.connected, session?.origin, session?.accountId, session?.connectionId]);
  useEffect(() => {
    if (!session?.pending) return;
    let alive = true;
    let running = false;
    async function poll() {
      if (running) return;
      running = true;
      try { const next = await rpc('poll'); if (alive) setSession(next); }
      catch (error) {
        if (alive) {
          setProblem(errorText(error));
          const next = await rpc('status').catch(() => null);
          if (alive && next) setSession(next);
        }
      } finally { running = false; }
    }
    poll();
    const timer = setInterval(poll, 5000);
    return () => { alive = false; clearInterval(timer); };
  }, [Boolean(session?.pending), session?.origin]);

  const instance = session?.origin || DEFAULT_ORIGIN;
  const accountId = session?.accountId ?? null;
  const connectionId = session?.connectionId ?? null;
  const readerKey = JSON.stringify([instance, accountId, connectionId]);
  const reader = readerResult?.key === readerKey ? readerResult.value : null;
  async function loadReader() {
    const id = ++readerRequest.current;
    setReader(null);
    try {
      const value = await rpc('reader', { origin: instance, accountId, connectionId });
      if (id === readerRequest.current) setReader({ key: readerKey, value });
    } catch (error) {
      if (id === readerRequest.current) throw error;
    }
  }
  useEffect(() => {
    if (screen !== 'reader' || !session?.readerEnabled || session.pending) return;
    let active = true;
    loadReader().catch(error => { if (active) setProblem(errorText(error)); });
    return () => { active = false; readerRequest.current++; };
  }, [screen, session?.readerEnabled, Boolean(session?.pending), readerKey]);

  const canListRecent = session?.connected && !session.pending && screen === 'save' && !!accountId;
  useEffect(() => {
    if (!canListRecent) return;
    let active = true;
    const show = documents => { if (active) setRecentlyAdded({ key: readerKey, documents }); };
    rpc('recentlyAdded', { origin: instance, accountId, connectionId }).then(documents => show(documents ?? [])).catch(() => show([]));
    return () => { active = false; };
  }, [accountId, canListRecent, connectionId, instance, readerKey, saved]);
  const recentDocuments = canListRecent && recentlyAdded?.key === readerKey
    ? recentlyAdded.documents : [];

  function changeMode(choice) {
    captureEdits.current.mode = choice;
    setMode(choice); setDraft(choice === 'selection' ? capture?.selection || '' : capture?.article || '');
    if (choice !== 'pdf') setPdfFile(null);
    setProblem(''); setNotice(''); setSaved(null);
  }
  const link = target => run('open', () => openInstance(instance, target));
  const start = (address, readerMode) => run('connect', async () => {
    const result = await connect(address, readerMode);
    setSession(result);
    setFolder('');
    setSaved(null);
  });
  const commit = (listen, transfer) => run('save', async () => {
    setPdfPermission(null);
    let uploadId = null;
    if (mode === 'pdf' && pdfFile) {
      try {
        uploadId = transfer ? await transfer() : await uploadPdf(session, pdfFile, title);
      } catch (error) {
        if (!error.authorizeUpload) throw error;
        setPdfPermission({ error, file: pdfFile, title, connectionId, listen });
        return;
      }
    }
    const document = createImport({ mode: uploadId ? 'file' : mode, name: title, text: draft, url, folderId: folder, uploadId });
    const result = await rpc('save', { document, origin: instance, accountId, connectionId });
    setSaved(result);
    void preferredFolder(session, folder).catch(() => {});
    if (listen) {
      setNotice('Saved. Press Play in the reader to listen.');
      await openInstance(instance, savedUrl(result));
    } else setNotice('Saved to your library.');
  });
  const control = () => run('reader', async () => {
    const command = reader?.playback === 'playing' ? 'pause' : 'play';
    const { outcome } = await rpc('command', { command, documentId: reader.document.id, origin: instance, accountId, connectionId });
    if (outcome === 'needs_user_gesture') {
      setNotice('Your browser needs a click in the OpenReader tab. Press Play there.');
      await openInstance(instance, reader.webUrl, true);
    } else if (outcome === 'done') {
      await loadReader();
    } else if (outcome === 'sent') {
      setNotice('Command sent. Refresh to check playback.');
    } else if (outcome === 'not_open') {
      setReader(null); setNotice('No shared reader is open.');
    } else {
      setNotice('The reader couldn’t complete that command.');
    }
  });

  const connecting = session?.pending;
  const canRead = readerControls(reader, session?.readerEnabled);
  const pdfPermissionRequest = mode === 'pdf' && pdfPermission && pdfPermission.file === pdfFile
    && pdfPermission.title === title && pdfPermission.connectionId === connectionId ? pdfPermission : null;
  function allowPdfUpload() {
    // Invoke the browser permission API in the click handler before awaiting anything.
    const permission = pdfPermissionRequest.error.authorizeUpload();
    void commit(pdfPermissionRequest.listen, async () => {
      if (!await permission) throw new Error('Storage access was not granted. You can upload the PDF from the OpenReader library.');
      return pdfPermissionRequest.error.resumeUpload();
    });
  }
  const hasText = mode === 'article' || mode === 'selection';
  const canSave = (isPreview || session?.saveEnabled) &&
    (hasText ? Boolean(draft.trim()) : Boolean(url.trim() || mode === 'pdf' && pdfFile));
  return <main className="shell">
    <header className="top">
      <div className="brand">
        {isPreview ? <span className="mark" aria-hidden="true">O</span> : <img className="brand-icon" src="./icons/128.png" alt="" />}
        <strong>OpenReader</strong>
        {session?.connected && !connecting && <button className="quiet library-shortcut" aria-label="Open library" onClick={() => link('/app')}>Library <Icon name="launch" /></button>}
        {isPreview && <span className="badge">Preview</span>}
      </div>
      <button className="quiet" onClick={() => switchScreen(screen === 'settings' ? 'save' : 'settings')}>{screen === 'settings' ? <><Icon name="back" /> Back</> : 'Settings'}</button>
    </header>
    {session?.connected && screen !== 'settings' && <nav className="tabs" aria-label="Extension sections">
      <button aria-current={screen === 'save' ? 'page' : undefined} onClick={() => switchScreen('save')}>Save</button>
      <button aria-current={screen === 'reader' ? 'page' : undefined} onClick={() => switchScreen('reader')}>Now Reading</button>
    </nav>}
    {(problem || session?.connectionProblem) && <div className="feedback error" role="alert">{problem || session.connectionProblem}</div>}
    {notice && <div className="feedback" role="status">{notice}</div>}
    {!session && !problem && <p className="muted" role="status">Opening OpenReader…</p>}

    {session && connecting && <section className="card stack">
      <h1>Approve this connection</h1>
      <p className="muted">{connecting.kind === 'browser' ? 'Sign in and choose what to share with the extension. Then reopen this popup.'
        : 'Open your instance, sign in and check that it shows this code.'}</p>
      {connecting.code && <output className="code">{connecting.code}</output>}
      <button className="primary" onClick={() => run('connect', () => rpc('openApproval'))}>Open approval page <Icon name="launch" /></button>
      <div className="row"><button onClick={() => run('connect', async () => setSession(await rpc('poll')))}>Check connection</button>
        <button className="quiet" onClick={() => run('connect', async () => setSession(await rpc('cancel')))}>Cancel</button></div>
    </section>}

    {session && !connecting && (!session.connected || screen === 'settings') && <section className="card stack">
      <h1>{session.connected ? 'Connected instance' : 'Connect to OpenReader'}</h1>
      <p className="muted">Use OpenReader on the web or enter your own server address.</p>
      <form className="stack" onSubmit={event => { event.preventDefault(); start(origin, false); }}>
        <label>Instance URL<input autoComplete="url" type="url" required value={origin} onChange={event => setOrigin(event.target.value)} /></label>
        <button className="primary" disabled={Boolean(busy)}>{busy === 'connect' ? 'Connecting…' : session.connected ? 'Change connection' : 'Connect'}</button>
      </form>
      {session.connected && <div className="row">
        <button className="quiet" onClick={() => link('/app/settings?section=connected-apps')}>Connected apps <Icon name="launch" /></button>
        <button onClick={() => run('disconnect', async () => { setSession(await rpc('disconnect')); setReader(null); setSaved(null); switchScreen('save'); })}>Sign out here</button>
      </div>}
    </section>}

    {session?.connected && !connecting && screen === 'save' && <section className="card stack">
        <h1>Save to OpenReader</h1>
        {!isPreview && !session.saveEnabled && <p className="feedback">Saving needs document access. Use Settings to reconnect and allow reading and writing documents.</p>}
        <div className="segments" role="group" aria-label="What to save">
          {Object.entries(labels).map(([choice, label]) => <button key={choice} aria-pressed={mode === choice} onClick={() => changeMode(choice)}>{label}</button>)}
        </div>
        {!capture && <p className="muted" role="status">Checking this tab…</p>}
        {capture?.notice && <p className="muted">{capture.notice}</p>}
        {hasText && capture && !draft && <p className="muted">No {mode === 'selection' ? 'selection' : 'article text'} found. You can paste text in Preview or switch to Link.</p>}
        {(mode === 'link' || mode === 'pdf' && !pdfFile) && <label>{mode === 'pdf' ? 'Public PDF URL' : 'Web URL'}<input type="url" value={url} placeholder="https://…" onChange={event => { captureEdits.current.url = true; setUrl(event.target.value); }} /></label>}
        {mode === 'pdf' && <label>Or choose a PDF file<input type="file" accept=".pdf,application/pdf" onChange={event => {
          const file = event.target.files?.[0] ?? null;
          setPdfFile(file);
          if (file) { captureEdits.current.title = true; setTitle(file.name.replace(/\.pdf$/i, '')); }
        }} /></label>}
        <label>Title<input value={title} maxLength={180} placeholder="Document title" onChange={event => { captureEdits.current.title = true; setTitle(event.target.value); }} /></label>
        <label>Folder
          <span className="folder-picker">
            <select value={folder} onChange={event => setFolder(event.target.value)}>
              <option value="">Library</option>
              {folders.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
            <ChevronUpDownIcon aria-hidden="true" />
          </span>
        </label>
        {folderError && <p className="muted">Couldn’t load folders: {folderError}</p>}
        {hasText && <button className="quiet preview" aria-expanded={preview} onClick={() => setPreview(!preview)}>{preview ? 'Hide' : 'Preview and edit'}{!preview && draft ? ' · ' + draft.length.toLocaleString() + ' characters' : ''}</button>}
        {hasText && preview && <>
          <label>Text to save<textarea rows="6" value={draft} onChange={event => { captureEdits.current.draft = true; setDraft(event.target.value); }}
            aria-describedby={mode === 'article' && draft.includes('![') ? 'image-preview-note' : undefined} /></label>
          {mode === 'article' && draft.includes('![') && <p id="image-preview-note" className="muted">Images are shown as links here. OpenReader can display them in the saved article.</p>}
        </>}
        {hasText && url && <p className="source muted" title={url}>Source: {url}</p>}
        {pdfPermissionRequest && <div className="stack">
          <p className="muted" role="status">Allow access to {pdfPermissionRequest.error.uploadHost} to transfer this PDF.</p>
          <button className="primary" disabled={Boolean(busy)} onClick={allowPdfUpload}>Allow storage access and save</button>
        </div>}
        {!pdfPermissionRequest && <div className="cta">
          <button disabled={Boolean(busy) || !canSave} onClick={() => commit(false)}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
          <button className="primary" disabled={Boolean(busy) || !canSave} onClick={() => commit(true)}><PlayIcon aria-hidden="true" />Save &amp; Listen</button>
        </div>}
        {saved && <button className="quiet saved-shortcut" onClick={() => link(savedUrl(saved))}>Open saved document <Icon name="launch" /></button>}
    </section>}

    {recentDocuments.length > 0 && <section className="card stack recent-library">
      <h2>Recently added</h2>
      <ul>{recentDocuments.map(document => <li key={document.id}>
        <button className="quiet" title={document.name} onClick={() => link(savedUrl(document))}>
          <span>{document.name}</span><Icon name="launch" />
        </button>
      </li>)}</ul>
    </section>}

    {session?.connected && !connecting && screen === 'reader' && <section className="card stack">
      <h1>Now Reading</h1>
      {!session.readerEnabled ? <>
        <p className="muted">Connect reader controls to play or pause from here. This is optional and doesn’t affect saving.</p>
        <button className="primary" disabled={Boolean(busy)} onClick={() => start(instance, true)}>Enable reader controls</button>
      </> : <>
        <div className="player">
          {canRead && <button className="transport" disabled={Boolean(busy)} aria-label={reader.playback === 'playing' ? 'Pause' : 'Play'} onClick={control}>
            {reader.playback === 'playing' ? <PauseIcon aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
          </button>}
          <div><strong>{reader?.document?.name ?? 'No reader selected'}</strong>
            <p className="muted">{({ playing: 'Playing', paused: 'Paused', preparing: 'Preparing…' })[reader?.playback] ?? (reader?.source === 'saved' ? 'Last opened · not playing here' : 'Open a shared reader tab to control playback.')}</p></div>
        </div>
        {reader?.sentence && <blockquote className="reading-line">{reader.sentence}</blockquote>}
        <div className="row">
          <button className="primary" disabled={Boolean(busy)} onClick={() => run('open', () => reader?.webUrl
            ? openInstance(instance, reader.webUrl, true) : openExistingReader(instance))}>{reader?.webUrl ? 'Jump to Reader' : 'Open OpenReader'} <Icon name="launch" /></button>
          <button disabled={Boolean(busy)} onClick={() => run('reader', loadReader)}>Refresh</button>
        </div>
      </>}
    </section>}
  </main>;
}

class PopupBoundary extends React.Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="shell"><h1>OpenReader</h1>
      <p role="alert">The extension couldn’t open. Reload it and try again.</p>
      <button onClick={() => location.reload()}>Reload extension</button>
    </main>;
  }
}

createRoot(document.getElementById('root')).render(<PopupBoundary><Popup /></PopupBoundary>);
