# Reader Bootstrap and Readiness

How a PDF, EPUB or HTML reader opens. Every reader type uses one server
bootstrap operation, one client hook (`src/hooks/useReaderBootstrap.ts`), one
shell (`src/components/reader/ReaderShell.tsx`) and one loader
(`ReaderLoader`). Renderer details stay private to each renderer.

## Decision

There is no reader state machine, global reader store or XState/Zustand. The
pieces are:

- one server-owned bootstrap operation;
- TanStack Query for the latest snapshot and explicit retry;
- one ticketed direct worker SSE subscription for pending updates;
- a small amount of local React state for the mounted renderer;
- one renderer callback when the initial surface is usable.

```text
bootstrap pending -> renderer mounting -> ready
                 \-> error
```

Canvas rendering, PDF text layers, EPUB relocation, HTML layout and initial
highlighting are not application states. Each renderer finishes them before it
calls `onReady`.

The following stay out of the reader: parallel readiness paths, compatibility
or fallback readers, reader-specific loader orchestration, extra readiness
contexts, client coordination of parsing and plan preparation, and timers that
combine readiness flags.

## Bootstrap contract

The server returns one discriminated result for every reader type:

```ts
type ReaderBootstrapResult =
  | { status: 'pending'; progress?: PdfParseProgress; operationId?: string }
  | { status: 'ready'; payload: ReaderPayload }
  | { status: 'error'; message: string; retryable: boolean; notFound?: boolean; code?: string };

type PdfParseProgress = {
  kind: 'pdf-parse';
  phase: 'queued' | 'downloading-model' | 'parsing' | 'merging';
  pagesParsed: number;
  totalPages: number;
  downloadedBytes?: number;
  totalBytes?: number;
};
```

Only a pending PDF bootstrap carries progress. A ready payload holds everything
needed to mount the reader and start playback: document id, reader type,
settings, the playback plan, the effective playback request with its initial
cached or estimated timeline (`seekLayout`), and the initial position. Each
reader type adds only its source and immutable renderer data; the PDF payload
includes its parsed document.

This is the private web reader's composition contract. The public
`POST /api/v1/documents/{id}/playback/prepare` shares the owned preparation
pipeline without mounting a reader or recording an open. It returns only the
saved-document playback plan and position (or the pending operation ticket);
outside clients then start a v1 playback session. See
[Public API](PUBLIC_API.md).

TTS adopts the plan, request, timeline and position together and starts no
other preparation. Bootstrap resolves the provider's default voice before
reading the matching cache scope. A cache read failure reaches the shared Retry,
absent audio gives estimated durations, and readiness never generates audio.
Static voice catalogues need no credentials, and with no provider configured
reading still prepares an estimated timeline: a provider is needed to generate
audio, not to show the document.

## Ownership

| Concern | Owner |
| --- | --- |
| Metadata, settings, progress | Existing server services |
| PDF parse job and artifact, playback plan | Compute/server pipeline |
| Bootstrap aggregation | The server bootstrap operation |
| Pending, ready and error snapshot | One TanStack Query |
| Pending updates | Direct worker operation SSE |
| Loading presentation | `ReaderLoader` |
| Initial mount, retry, progress-persistence gate | `ReaderShell` |
| Canvas, text layer, relocation, layout, initial highlight | Each renderer |
| Playback of the supplied plan | Shared playback layer |

No concern has two owners.

## Server operation

Bootstrap is a server coordinator, not a worker job. It composes the existing
durable PDF parse and playback-plan operations, reusing their idempotency keys,
and resolves metadata, settings, source, parsed artifact, plan and position.

`POST /api/documents/[id]/reader-bootstrap` ensures the required work and
returns the current snapshot. When it is pending, the observer repeats that short
request with `watch=true` to receive a signed worker ticket. The client
subscribes directly for status and PDF progress, and reads bootstrap state again
only on a terminal event or to renew a disconnected stream. This preserves the
server's PDF-then-plan sequencing and never runs an open connection through Next.js.

The stream observes work and never owns it: closing it cancels nothing.

PDF layout continues under the same operation ID after JetStream redelivers an
interrupted job, reusing saved page batches for the same source bytes and
parser version, or a completed artifact the operation already published.

Try again explicitly replaces a failed, retryable PDF operation; normal opens
and reconnects keep observing the current one. Invalid, password-protected and
textless PDFs tell the reader what kind of replacement file is needed.

## Client hook

```ts
const bootstrap = useReaderBootstrap(documentId);
```

The hook exposes the server result directly. It makes one initial query and,
only while pending, one EventSource subscription that writes full snapshots
into the same cache entry. It mirrors nothing into local state and coordinates
no other readiness hooks. Retry calls the same operation again; there is no
`refetchInterval`, parse or plan polling, readiness timer or second cache entry.
The bootstrap POST ignores observer-lifetime cancellation, so ensuring durable
work completes through Strict Mode subscription churn.

### Surface identity

Each ready payload has one surface key built only from server identities:

```text
readerType + documentId + contentVersion
```

React object and callback identities, playback state and container size are not
part of it. A renderer retry adds an explicit attempt number.

A plan-affecting settings change (language, voice, speed or segmentation, PDF
block kinds, audio cache) produces a new plan but keeps the surface. While the
server re-plans, the hook keeps serving the last ready result as `replanning`,
the shell shows a non-blocking status, and each later ready result for that
surface is adopted in place through `adoptReplannedPlaybackPlan`, keyed by the
query's `dataUpdatedAt` so a return to an earlier plan is adopted too. Playback
stays disabled until the new plan is adopted. Neither playback nor export can
create or poll a plan operation.

### Source acquisition

After the bootstrap is ready, the hook owns a private query for the immutable
document source, keyed by session, document ID and content version, which calls
`ensureCachedDocument` once per key:

- TanStack Query shares the in-flight promise across Strict Mode churn and all
  consumers, and the query ignores the observer abort signal, so a development
  cleanup cannot cancel same-key work;
- a new content version is a new key, so a stale completion cannot overwrite the
  active source;
- automatic retries are off, and a failure stays in the shared error UI until
  the user retries.

This is client source acquisition, not a second preparation lifecycle. Routes
never fetch, cache or adopt a document themselves.

## Reader shell

All reader routes render `ReaderShell`, which mounts the route's renderer
through a render prop. It keys readiness to the surface, supports renderer
retry and gates progress persistence. It must not grow into a general readiness
framework.

The shell owns one persistent `ReaderHeader` through loading, ready and error.
A pointer press on Back stays on the same link until release, even if startup
completes in between. Renderers put their controls into the header through
`ReaderHeaderActions`, and readiness overlays cover only the content below it.

### Playback adoption

The shell adopts the bootstrap payload into the route-local `TTSProvider` once
per surface-attempt key, with one synchronous, idempotent command that:

1. pauses any earlier playback intent;
2. installs the plan;
3. sets the document language and reader type;
4. restores the PDF or HTML location and segment ordinal, or leaves EPUB
   placement to its stable locator;
5. clears stale anchors without triggering user navigation.

Adoption writes the initial cursor directly and checks the saved ordinal
against the plan; it never goes through interactive navigation, which has
pause, resume and plan-selection side effects. Later renderer anchor commits
keep that ordinal when it belongs to the committed PDF page or HTML location.
The shell records the key before adopting, so rerenders caused by adoption, and
Strict Mode's extra setup, cannot repeat it.

### Gating and retry

`ReaderLoader` shows until all three hold, and only then does the renderer
mount:

```text
bootstrap ready + document source ready + playback adopted for this attempt
```

Bootstrap, source, adoption and pre-ready renderer failures all reach the same
`ReaderError`. Retrying a source failure refetches the same key; retrying
adoption or the renderer increments the attempt. Nothing retries because a
provider rerendered.

An absent immutable plan accompanied by surviving ordinal-addressed narration
returns `PLAN_CACHE_MISSING` instead of silently rebuilding it. The shared
reader error exposes the existing document Storage action to clear that
document's cache deliberately; existing narration is never automatically
deleted just because the segmenter changed. The plan may be rebuilt after
the explicit clear, or adopted if a concurrent operation has already supplied
the original plan.

A PDF layout redo is an explicit restart, not a query refresh. It is the
optional part of Clear document cache (`POST /api/tts/segments/clear` with
`layout: 'redo'`), which returns one restart command with the replacement
operation ID and its initial progress. The reader's layout update
(`layout: 'update'`, from its "Improved page layout available" notice) only
moves the reader's pin and returns the same restart with no operation: the
next watched bootstrap request then resolves the pinned layout like a first open, admitting its parse
when it is missing. The hook replaces the ready entry with that
pending snapshot at once, and the bootstrap request resolves the current
operation against the document and namespace before issuing the direct worker
ticket and following it through parsing and plan readiness.
That operation stays authoritative over the still-readable previous artifact,
so page progress shows on the shared loader. `ReaderShell.restartBootstrap`
closes the ready gate and advances the attempt without a second POST, so the
regenerated PDF passes adoption and renderer readiness again even when it
produces the same plan.

## Loader

`ReaderLoader` takes optional `PdfParseProgress`. Without it, it shows the
standard loading presentation; with it, the parse phase and page count. There
are no reader-specific loaders.

## Renderer contract

```ts
type ReaderRendererProps<T extends ReaderType> = {
  payload: Extract<ReaderPayload, { readerType: T }>;
  document: Extract<ReaderDocument, { type: T }>;
  bootstrap: ReturnType<typeof useReaderBootstrap>;
  rendererReady: boolean;
  headerActions: HTMLElement | null;
  onReady: () => void;
  onError: (error: Error) => void;
};
```

Each renderer initializes from `document` and calls `onReady` once its initial
surface is usable. Before that, any terminal failure goes to `onError`.

- **PDF** commits one surface identity covering document, page, layout and
  selected segment, and is ready when the active canvas, text layer and
  configured highlight are all committed. An empty plan or disabled
  highlighting counts as no highlight work. The token match runs against the
  committed text layer, with no timer or asynchronous highlight worker.
  Document adoption is idempotent under development remounts and returns
  `loaded`, `superseded` or `failed`.
- **EPUB** finishes its initial rendition and relocation. Placement and initial
  highlight failures reach the shell.
- **HTML** finishes its initial layout and highlight.

After the first commit, page turns, resize, zoom, word highlighting,
relocation and follow-narration navigation are ordinary renderer behavior: they
never restart bootstrap, reopen the loader or revoke readiness.

The route-local `TTSProvider` is the state lifetime boundary. Renderer
libraries keep only imperative teardown (abort or destroy work, unsubscribe,
invalidate ownership refs); cleanup never calls React setters or restarts
initialization.

## Effect policy

Effects only synchronize React with an external system: browser or renderer
events, audio, progress persistence, and cancelling external work on unmount.
These patterns are not allowed:

- **Mirrored derived state**, such as
  `useEffect(() => setReady(a && b), [a, b])`: derive during render instead.
- **Effect-driven orchestration**, such as preparing a plan when an artifact
  becomes ready: preparation belongs to the server operation.
- **Timer-based readiness**: renderers use their real completion callback, and
  pending work is observed through the direct worker SSE ticket.
- **State copied between contexts**: query results, plans, positions and
  readiness are passed as data.

## Regression coverage

Lifecycle behavior is covered by behavioral tests, not source-text assertions
(which may only enforce deletion boundaries):

- one source request and one adoption for PDF, EPUB and HTML, including through
  Strict Mode setup, cleanup and setup, and 50 unrelated provider rerenders
  with unstable command identities;
- a deferred same-key source request is shared, not aborted and restarted;
- a rejected source request stays failed until an explicit retry;
- a content change initializes exactly one new surface, while a plan-only
  change swaps the plan into the mounted surface;
- a layout redo prefers its replacement operation over the previous artifact and
  advances readiness even when the regenerated surface identity is equal;
- saved PDF and HTML ordinals survive the renderer's first anchor commit;
- browser journeys for retryable failure, saved-position resume, empty plans,
  and PDF page turns, zoom and EPUB relocation without reopening the loader.
