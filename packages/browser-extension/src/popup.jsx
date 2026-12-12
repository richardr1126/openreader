import { ArticleVoiceSettings } from './ArticleVoiceSettings.jsx';
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DEFAULT_ORIGIN, desktopOpenUrl, readerControls } from './api.js';
import { createImport } from './capture-model.js';
import { finishImport } from './import-progress.js';
import { subscribeOperationEvents } from '../../../src/lib/client/api/operation-events';
import { activeCapture, activePlaybackArticle, connect, isPreview, isPrivateWindow, openExistingReader, openInstance, preferredFolder, preferredScreen, rpc, savedUrl, startPagePlayback, uploadPdf, watchConnection } from './browser.js';
import { watchReaderState } from './reader-state-stream.js';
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

function FolderPicker({ value, onChange, folders }) {
  return <label>Folder
    <span className="folder-picker">
      <select value={value} onChange={event => onChange(event.target.value)}>
        <option value="">Library</option>
        {folders.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
      <ChevronUpDownIcon aria-hidden="true" />
    </span>
  </label>;
}

function Popup() {
  const [session, setSession] = useState(null);
  const [origin, setOrigin] = useState(DEFAULT_ORIGIN);
  const [desktopEntry, setDesktopEntry] = useState(false);
  const [desktopAddress, setDesktopAddress] = useState('');
  const [screen, go] = useState(null);
  const [capture, setCapture] = useState(null);
  const [article, setArticle] = useState(null);
  const [activeArticle, setActiveArticle] = useState(null);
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
  const [pendingImport, setPendingImport] = useState(null);
  const importWatch = useRef(null);
  const savingImport = useRef(false);
  useEffect(() => () => importWatch.current?.abort(), []);
  const [recentlyAdded, setRecentlyAdded] = useState(null);
  const [readerResult, setReader] = useState(null);
  const readerRequest = useRef(0);
  const listenOnPageButton = useRef(null);
  const captureEdits = useRef({});
  const captureRequest = useRef(null);
  const [busy, setBusy] = useState('');
  const [problem, setProblem] = useState('');
  const [notice, setNotice] = useState('');

  const switchScreen = name => {
    go(name); setProblem(''); setNotice(''); setPdfPermission(null);
  };
  const run = async (label, fn) => {
    setBusy(label); setProblem(''); setNotice('');
    try { await fn(); } catch (error) { setProblem(errorText(error)); }
    finally { setBusy(''); }
  };
  useEffect(() => {
    let alive = true;
    let hasStorageUpdate = false;
    let awaitingStatus = true;
    const unwatch = watchConnection(value => {
      if (!alive) return;
      // Seed the address from storage if it beats the initial RPC. Later updates
      // must not overwrite an address the user is typing in Settings.
      if (!hasStorageUpdate && awaitingStatus) setOrigin(value.origin);
      hasStorageUpdate = true;
      setSession(value);
    });
    rpc('status').then(value => {
      if (alive && !hasStorageUpdate) { setSession(value); setOrigin(value.origin); }
    }).catch(error => {
      if (alive && !hasStorageUpdate) setProblem(errorText(error));
    }).finally(() => { awaitingStatus = false; });
    preferredScreen().catch(() => 'save').then(initialScreen => {
      if (alive) go(current => current ?? initialScreen);
    });
    return () => { alive = false; unwatch(); };
  }, []);
  const desktopRetryAt = session?.pending?.kind === 'desktop' ? session.pending.retryAt : null;
  const desktopExpires = session?.pending?.kind === 'desktop' ? session.pending.expires : null;
  useEffect(() => {
    if (!desktopRetryAt || !desktopExpires) return;
    // Only while the popup is open; the background owns RFC device timing.
    const timer = setTimeout(() => void rpc('checkApproval').catch(() => {}), Math.max(250, Math.min(desktopRetryAt, desktopExpires) - Date.now()));
    return () => clearTimeout(timer);
  }, [desktopRetryAt, desktopExpires]);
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

  const instance = session?.origin || DEFAULT_ORIGIN;
  const accountId = session?.accountId ?? null;
  const connectionId = session?.connectionId ?? null;
  const readerKey = JSON.stringify([instance, accountId, connectionId]);
  useEffect(() => {
    if (screen !== 'listen' || !session?.connected || session.pending) return;
    let current = true;
    setArticle(null); setActiveArticle(null);
    activePlaybackArticle(instance).then(value => { if (current) setArticle(value); })
      .catch(() => { if (current) setArticle({}); });
    rpc('articlePlaybackStatus').then(value => { if (current) setActiveArticle(value); }).catch(() => {});
    return () => { current = false; };
  }, [screen, session?.connected, Boolean(session?.pending), instance, connectionId]);
  const reader = readerResult?.key === readerKey ? readerResult.value : null;
  async function loadReader(sharedOnly = false) {
    const id = ++readerRequest.current;
    try {
      const value = await rpc('reader', { origin: instance, accountId, connectionId, sharedOnly });
      if (id === readerRequest.current) setReader({ key: readerKey, value });
    } catch (error) {
      if (id !== readerRequest.current) return;
      // Invalidation cannot turn into an automatic sharing prompt or leave
      // a just-unshared book displayed. The manual/initial path can still ask.
      if ([403, 404].includes(error.status)) {
        setReader(null);
        if (sharedOnly) return;
      }
      throw error;
    }
  }
  useEffect(() => {
    if (screen !== 'reader' || !session?.readerEnabled || session.pending) return;
    let active = true;
    let running = false;
    let pending = false;
    async function refreshLive() {
      if (!active) return;
      if (running) { pending = true; return; }
      running = true;
      try { await loadReader(true); } catch { /* manual refresh can report errors */ }
      finally {
        running = false;
        if (pending) { pending = false; void refreshLive(); }
      }
    }
    const stop = watchReaderState(() => rpc('readerEventTicket', { origin: instance, accountId, connectionId }), refreshLive);
    // Initial discovery can be waiting for a sharing choice; never block a
    // newer push-triggered read behind that potentially long request.
    loadReader().catch(error => { if (active) setProblem(errorText(error)); });
    return () => { active = false; stop(); readerRequest.current++; };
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
  const desktopHref = target => session.desktop && desktopOpenUrl(target, instance);
  const openLink = (target, className, children, attributes = {}) => {
    const href = desktopHref(target);
    return href ? <a className={className + ' desktop-link'} href={href} {...attributes}>{children}</a>
      : <button className={className} onClick={() => link(target)} {...attributes}>{children}</button>;
  };
  const importInProgress = () => Boolean(savingImport.current || importWatch.current || pendingImport);
  const start = (address, readerMode, desktop = session?.desktop === true) => {
    if (importInProgress()) return;
    return run('connect', async () => {
      const result = await connect(address, readerMode, desktop);
      setSession(result);
      setFolder('');
      setSaved(null);
    });
  };
  const disconnect = () => {
    if (importInProgress()) return;
    return run('disconnect', async () => {
      setSession(await rpc('disconnect'));
      setReader(null);
      setSaved(null);
      switchScreen('save');
    });
  };
  const importConnection = { origin: instance, accountId, connectionId };
  async function followImport(receipt, checkFirst = false) {
    const controller = new AbortController();
    importWatch.current?.abort();
    importWatch.current = controller;
    setPendingImport(receipt.status === 'ready' || receipt.status === 'failed' ? null : receipt);
    setNotice('Preparing your document…');
    const readStatus = async id => {
      const result = await rpc('importStatus', { ...importConnection, id }).catch(error => {
        if (!controller.signal.aborted && [404, 410].includes(error.status)) setPendingImport(null);
        throw error;
      });
      if (!controller.signal.aborted)
        setPendingImport(result.status === 'ready' || result.status === 'failed' ? null : result);
      return result;
    };
    try {
      const current = checkFirst ? await readStatus(receipt.id) : receipt;
      return await finishImport(current, {
        readStatus,
        readTicket: (id, operationId) => rpc('importTicket', { ...importConnection, id, operationId }),
        subscribe: subscribeOperationEvents,
        signal: controller.signal,
      });
    } finally {
      if (importWatch.current === controller) importWatch.current = null;
      if (!controller.signal.aborted) setNotice('');
    }
  }
  function resumeImport(receipt) {
    return run('save', async () => {
      const document = await followImport(receipt, true);
      setSaved(document);
      setNotice('Saved to your library.');
    });
  }
  useEffect(() => {
    let current = true;
    setPendingImport(null);
    if (session?.connected && !session.pending) {
      void rpc('pendingImport', { origin: instance, accountId, connectionId }).then(receipt => {
        if (current && receipt && !savingImport.current && !importWatch.current) {
          go('save');
          void resumeImport(receipt);
        }
      }).catch(() => {});
    }
    return () => {
      current = false;
      importWatch.current?.abort();
    };
  }, [instance, accountId, connectionId, session?.connected, Boolean(session?.pending)]);
  const commit = (listen, transfer) => {
    if (savingImport.current || importWatch.current) return;
    savingImport.current = true;
    return run('save', async () => {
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
      const submitted = await rpc('save', { document, origin: instance, accountId, connectionId });
      const result = submitted.receipt ? await followImport(submitted.receipt, submitted.resumed) : submitted;
      setSaved(result);
      if (submitted.resumed) {
        setNotice('Finished your earlier import. The new document was not submitted.');
        return;
      }
      void preferredFolder(session, folder).catch(() => {});
      if (listen) {
        await rpc('stopArticlePlayback');
        if (session.desktop) setNotice('Saved. Choose Open in Desktop, then press Play there.');
        else {
          setNotice('Saved. Press Play in the reader to listen.');
          await openInstance(instance, savedUrl(result));
        }
      } else setNotice('Saved to your library.');
    }).finally(() => { savingImport.current = false; });
  };
  const control = () => run('reader', async () => {
    const command = reader?.playback === 'playing' ? 'pause' : 'play';
    const { outcome } = await rpc('command', { command, documentId: reader.document.id, origin: instance, accountId, connectionId });
    if (outcome === 'needs_user_gesture') {
      if (session.desktop) setNotice('Open the Desktop reader and press Play there.');
      else {
        setNotice('Your browser needs a click in the OpenReader tab. Press Play there.');
        await openInstance(instance, reader.webUrl, true);
      }
    } else if (outcome === 'done') {
      await loadReader();
    } else if (outcome === 'sent') {
      setNotice('Command sent. Waiting for the reader to update.');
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
        {session?.connected && !connecting && openLink('/app', 'quiet library-shortcut', <>Library <Icon name="launch" /></>, { 'aria-label': 'Open library' })}
        {isPreview && <span className="badge">Preview</span>}
      </div>
      <button className="quiet" onClick={() => switchScreen(screen === 'settings' ? 'listen' : 'settings')}>{screen === 'settings' ? <><Icon name="back" /> Back</> : 'Settings'}</button>
    </header>
    {session?.connected && screen !== 'settings' && <nav className="tabs" aria-label="Extension sections">
      <button aria-current={screen === 'listen' ? 'page' : undefined} onClick={() => switchScreen('listen')}>Listen</button>
      <button aria-current={screen === 'save' ? 'page' : undefined} onClick={() => switchScreen('save')}>Save</button>
      <button aria-current={screen === 'reader' ? 'page' : undefined} onClick={() => switchScreen('reader')}>{session.desktop ? 'Desktop reader' : 'OpenReader tab'}</button>
    </nav>}
    {(problem || session?.connectionProblem) && <div className="feedback error" role="alert">{problem || session.connectionProblem}</div>}
    {notice && <div className="feedback" role="status">{notice}</div>}
    {!session && !problem && <p className="muted" role="status">Opening OpenReader…</p>}

    {session && connecting && <section className="card stack">
      <h1>Approve this connection</h1>
      <p className="muted">{session.pending?.kind === 'desktop'
        ? 'On the approval page, choose Open OpenReader Desktop. Approve in the app, then reopen this popup.'
        : 'Finish signing in on the approval tab, then reopen this popup.'}</p>
      <button className="primary" onClick={() => run('connect', () => rpc('openApproval'))}>Open approval page <Icon name="launch" /></button>
      <div className="row"><button onClick={() => run('connect', async () => setSession(await rpc('checkApproval')))}>Check connection</button>
        <button className="quiet" onClick={() => run('connect', async () => setSession(await rpc('cancel')))}>Cancel</button></div>
    </section>}

    {session && !connecting && (!session.connected || screen === 'settings') && <section className="card stack">
      <h1>{session.connected ? 'Connected instance' : 'Connect to OpenReader'}</h1>
      <p className="muted">Use OpenReader on the web or enter your own server address.</p>
      {desktopEntry ? <form className="stack" onSubmit={event => { event.preventDefault(); start(desktopAddress, false, true); }}>
        <p className="muted">In OpenReader Desktop, go to Settings → Connected apps. Copy the Desktop address under Browser extension and paste it here.</p>
        <label>Desktop address<input autoComplete="url" type="url" required placeholder="http://127.0.0.1:…"
          value={desktopAddress} onChange={event => setDesktopAddress(event.target.value)} /></label>
        <button className="primary" disabled={Boolean(busy) || importInProgress()}>{busy === 'connect' ? 'Connecting…' : 'Connect to Desktop'}</button>
        <button className="quiet" type="button" onClick={() => setDesktopEntry(false)}>Use a web instance</button>
      </form> : <form className="stack" onSubmit={event => { event.preventDefault(); start(origin, false, false); }}>
        <label>Instance URL<input autoComplete="url" type="url" required value={origin} onChange={event => setOrigin(event.target.value)} /></label>
        <button className="primary" disabled={Boolean(busy) || importInProgress()}>{busy === 'connect' ? 'Connecting…' : session.connected ? 'Change connection' : 'Connect'}</button>
        <button className="quiet" type="button" onClick={() => { setDesktopAddress(session.desktop ? instance : ''); setDesktopEntry(true); }}>Use OpenReader Desktop</button>
      </form>}
      {session.connected && <div className="row">
        {openLink('/app/settings?section=connected-apps', 'quiet', <>Connected apps <Icon name="launch" /></>)}
        <button disabled={Boolean(busy) || importInProgress()} onClick={disconnect}>Sign out here</button>
      </div>}
    </section>}

    {session?.connected && !connecting && screen === 'listen' && <section className="card stack" onKeyDownCapture={event => {
      if (event.key !== 'Enter' || !event.altKey || event.metaKey || event.ctrlKey || event.shiftKey
        || event.repeat || !listenOnPageButton.current || listenOnPageButton.current.disabled) return;
      event.preventDefault();
      listenOnPageButton.current.click();
    }}>
      <h1>Listen on this page</h1>
      {activeArticle?.title && activeArticle.tabId !== article?.tabId && <div className="row">
        <p className="muted">On-page player: {activeArticle.title}</p>
        <button type="button" onClick={() => run('open', () => rpc('focusArticlePlayback'))}>Go to article tab</button>
      </div>}
      {!article ? <p className="muted" role="status">Checking this tab…</p> : article.readerTab ? <>
        <p className="muted">You’re already in OpenReader. Use the OpenReader tab controls to play or pause there.</p>
        <button type="button" onClick={() => switchScreen('reader')}>Control OpenReader tab</button>
      </> : !article.article ? <>
        <p className="muted">This page doesn’t have article text the extension can reliably highlight.</p>
        <button type="button" onClick={() => switchScreen('save')}>Save and open in OpenReader</button>
      </> : activeArticle?.tabId === article.tabId ? <p className="muted">Use the player on this page to play, pause, or follow narration.</p>
      : !session.articleEnabled || !session.saveEnabled ? <>
        <p className="muted">Allow saving and audio generation to listen here. Reader control isn’t required.</p>
        <button className="primary" type="button" disabled={Boolean(busy)} onClick={() => start(instance, 'article')}>Enable on-page playback</button>
      </> : <>
        <p className="muted">{article.title} · Uses a real library document and highlights words on the original page.</p>
        <FolderPicker value={folder} onChange={setFolder} folders={folders} />
        <button ref={listenOnPageButton} aria-keyshortcuts="Alt+Enter" className="primary" type="button" disabled={Boolean(busy)} onClick={() => run('article', async () => {
          const result = await startPagePlayback(article, session, folder || null);
          if (!result?.supported) throw new Error('Could not open the player here. You can listen in OpenReader.');
          setActiveArticle({ tabId: article.tabId, title: article.title, playerId: result.playerId });
          void preferredFolder(session, folder).catch(() => {});
          setNotice('Saved to OpenReader. The player is on the article page.');
        })}><PlayIcon aria-hidden="true" />{busy === 'article' ? 'Saving…' : 'Save & play on this page'}</button>
      </>}
      {activeArticle?.playerId && activeArticle.tabId === article?.tabId && <ArticleVoiceSettings key={readerKey + activeArticle.playerId}
        playerId={activeArticle.playerId} instance={instance} accountId={accountId} connectionId={connectionId} title={activeArticle.title} />}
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
        {pendingImport && <div className="cta">
          <button disabled={Boolean(busy)} onClick={() => resumeImport(pendingImport)}>Check import status</button>
        </div>}
        {!pdfPermissionRequest && !pendingImport && <div className="cta">
          <button disabled={Boolean(busy) || !canSave} onClick={() => commit(false)}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
          <button className="primary" disabled={Boolean(busy) || !canSave} onClick={() => commit(true)}><PlayIcon aria-hidden="true" />{session.desktop ? 'Save for Desktop' : 'Save & Listen'}</button>
        </div>}
        {saved && openLink(savedUrl(saved), 'quiet saved-shortcut', <>{session.desktop ? 'Open in Desktop' : 'Open saved document'} <Icon name="launch" /></>)}
    </section>}

    {recentDocuments.length > 0 && <section className="card stack recent-library">
      <h2>Recently added</h2>
      <ul>{recentDocuments.map(document => <li key={document.id}>
        {openLink(savedUrl(document), 'quiet', <><span>{document.name}</span><Icon name="launch" /></>, { title: document.name })}
      </li>)}</ul>
    </section>}

    {session?.connected && !connecting && screen === 'reader' && <section className="card stack">
      <h1>{session.desktop ? 'Control OpenReader Desktop' : 'Control OpenReader tab'}</h1>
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
          {session.desktop ? openLink(reader?.webUrl || '/app', 'primary', <>Open Desktop reader <Icon name="launch" /></>)
            : <button className="primary" disabled={Boolean(busy)} onClick={() => run('open', () => reader?.webUrl
              ? openInstance(instance, reader.webUrl, true) : openExistingReader(instance))}>{reader?.webUrl ? 'Jump to Reader' : 'Open OpenReader'} <Icon name="launch" /></button>}
          <button disabled={Boolean(busy)} onClick={() => run('reader', () => loadReader())}>Refresh</button>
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

function PopupEntry() {
  const [status, setStatus] = useState(isPreview ? 'regular' : 'checking');
  useEffect(() => {
    if (isPreview) return;
    let alive = true;
    isPrivateWindow().then(
      value => { if (alive) setStatus(value ? 'private' : 'regular'); },
      () => { if (alive) setStatus('unavailable'); },
    );
    return () => { alive = false; };
  }, []);
  if (status === 'regular') return <Popup />;
  if (status === 'checking') return null;
  return <main className="shell"><h1>OpenReader</h1>
    <p>{status === 'private' ? 'OpenReader is unavailable in private windows.' : 'Open the extension again from a regular browser window.'}</p>
  </main>;
}

createRoot(document.getElementById('root')).render(<PopupBoundary><PopupEntry /></PopupBoundary>);
