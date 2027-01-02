import { BRACKETED_TEXT_MODES } from '@openreader/tts/speech-text';
import { PARSED_PDF_BLOCK_KINDS } from '@/types/parsed-pdf';
import { API_SCOPE_LABELS } from '@/lib/shared/api-scopes';
import { API_SPEECH_MAX_TEXT_CHARS } from '@/lib/shared/tts-voice-preview';
import { DOCUMENT_SORT_FIELDS } from '@/types/document-list-api';

type Schema = Record<string, unknown>;
const string = { type: 'string' };
const number = { type: 'number' };
const integer = { type: 'integer' };
const boolean = { type: 'boolean' };
const nullableString = { type: ['string', 'null'] };
const nullableNumber = { type: ['number', 'null'] };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const array = (items: Schema) => ({ type: 'array', items });
const object = (properties: Record<string, Schema>, required: string[] = Object.keys(properties)): Schema => ({ type: 'object', properties, required });
const enumeration = (...values: string[]) => ({ type: 'string', enum: values });
const json = (schema: Schema) => ({ 'application/json': { schema } });
const response = (description: string, schema: Schema) => ({ description, content: json(schema) });
const body = (schema: Schema, examples?: Record<string, { summary: string; value: unknown }>) =>
  ({ required: true, content: { 'application/json': { schema, ...(examples ? { examples } : {}) } } });
const parameter = (name: string, location: 'path' | 'query', schema: Schema = string, required = location === 'path', description?: string) =>
  ({ name, in: location, required, schema, ...(description ? { description } : {}) });
const EXAMPLE_DOCUMENT_ID = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
const EXAMPLE_UPLOAD_ID = '0b9c6a1e-5d0f-4e7b-9a53-2f4c8f1f7d10';
const docId = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const folderId = { type: 'string', pattern: '^[a-zA-Z0-9-]{1,100}$' };
const ids = { ...array(docId), minItems: 1, maxItems: 200 };
const paging = [parameter('limit', 'query', { type: 'integer', minimum: 1, maximum: 200, default: 100 }), parameter('cursor', 'query')];
const issue = object({ code: nullableString, message: nullableString });
const generationStates = ['idle', 'preparing', 'queued', 'generating', 'complete', 'stopped', 'usage_limited', 'interrupted', 'failed'];
const artifactStates = ['none', 'building', 'waiting', 'ready', 'stale', 'failed'];
const chapterProgress = object({ index: integer, title: string, spineHref: nullableString, page: { type: ['integer', 'null'] },
  plannedSegments: integer, completedSegments: integer, skippedSegments: integer, generatingSegments: integer, durationMs: number });
const segmentProgress = object({ plannedSegments: integer, completedSegments: integer, skippedSegments: integer,
  lastSkipIssue: { anyOf: [issue, { type: 'null' }] }, chapters: array(chapterProgress) });
const noContent = { description: 'Completed; no response body.' };
const errorResponse = response('Request failed. Inspect error.code and error.message.', ref('Error'));
const limitedResponse = { ...errorResponse, description: 'Compute admission or usage is limited.',
  headers: { 'Retry-After': { description: 'Seconds until retry.', schema: { type: 'integer', minimum: 1 } } } };
/** Operation groups, in the order the API reference lists them. */
const TAGS = {
  Discovery: 'Find out who the caller is and what the instance offers.',
  Documents: 'Add, find, organize and delete documents.',
  Uploads: 'Send files, including DOCX files that are converted to PDF.',
  Folders: 'Organize documents. Deleting a folder keeps its documents.',
  Speech: 'Choose providers and voices, and speak short text.',
  Audiobooks: 'Generate, follow, stop, download and delete audiobooks.',
  Reader: 'See and move the reader the user has open.',
} as const;
type Tag = keyof typeof TAGS;

/** What each operation does. One with a longer contract of its own describes itself in `extra` instead. */
const DESCRIPTIONS: Record<string, string> = {
  listDocumentBookmarks: 'Returns the caller’s bookmarks for this document, newest first. Does not include highlight ranges.',
  createDocumentBookmark: 'Saves a sentence position and optional label. Supply an ID to retry safely.',
  deleteDocumentBookmark: 'Removes an owned sentence bookmark without touching reader highlights.',
  getDocumentProgress: 'Reads the caller’s last saved resume position without opening the reader.',
  getDocumentPlaybackVoice: 'Resolves the saved document choice or the current account defaults without writing preferences.',
  getOpenApi: 'Returns this document. It needs no authentication, so a client can read it before connecting.',
  getMe: 'Returns the caller, the scopes this request carries, and the speech usage and storage limits that apply to new generation.',
  listDocuments: 'Returns one page of documents ordered by ID. Request `nextCursor` until it is null. Preparation status is not included; read it from the document itself.',
  createDocument: 'Adds a document from inline text, a public link or a finished upload. The document ID is the SHA-256 of the canonical file, so adding the same bytes again returns the same document. A DOCX returns `202` with an upload resource while it is converted.',
  moveDocuments: 'Moves documents into a folder, or out of their folder when `folderId` is null. Moving keeps generated audio.',
  deleteDocuments: 'Deletes the named documents with their generated audio and audiobooks. This cannot be undone.',
  getDocument: 'Returns metadata and whether the document is ready to read. This read starts no work and does not change recent activity.',
  updateDocument: 'Renames a document, moves it, or both. Neither invalidates its generated audio.',
  deleteDocument: 'Deletes the document with its generated audio and audiobooks. This cannot be undone.',
  getDocumentFile: 'Downloads the file OpenReader reads from. In presigned mode the response redirects to a short-lived storage URL.',
  prepareUpload: 'Reserves an upload and returns where to send the bytes. Pending uploads expire after 24 hours.',
  getUpload: 'Returns the state of an upload. For a converted DOCX, this read registers the resulting PDF and returns it as `document`.',
  getUploadEvents: 'Streams progress for an upload as server-sent events. Pass the `operationId` of the upload as `opId`.',
  listFolders: 'Returns folders ordered by position, creation time and ID.',
  createFolder: 'Creates a folder. Omit `id` to have one generated; pass `documentIds` to move documents into it in the same step.',
  deleteAllFolders: 'Deletes every folder the caller has. Documents move to the top of the library.',
  updateFolder: 'Changes the name, the position, or both.',
  deleteFolder: 'Deletes one folder. Its documents move to the top of the library.',
  listProviders: 'Returns speech providers including retired selections that can still identify cached audio. Provider keys and addresses are never included.',
  listVoices: 'Returns the voices of one provider and model. Without parameters, it follows the saved speech settings of the caller. A voice ID is only meaningful within its provider and model.',
  listCachedVoices: 'Returns voices whose generated audio this document can reuse. Request an audiobook with the same provider, model, voice and `modelSpeed` to reuse it.',
  listAudiobooks: 'Returns the audiobooks requested for a document. Listing never starts or resumes one.',
  getAudiobookEvents: 'Streams progress for an audiobook as server-sent events. Pass its generation or artifact `operationId` as `opId`.',
  getAudiobookFile: 'Downloads a finished audiobook. Use the `downloadUrl` of the audiobook instead of building this address.',
};

function operation(operationId: string, tag: Tag, summary: string, scope: string | string[] | null, responses: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const description = DESCRIPTIONS[operationId];
  const scopes = Array.isArray(scope) ? scope : scope ? [scope] : [];
  return { operationId, tags: [tag], summary, ...(description ? { description } : {}), ...(scope ? { 'x-required-scope': scopes[0] } : {}),
    security: scope ? [{ sessionCookie: [] }, { secureSessionCookie: [] }, { oauth: scopes }] : [],
    responses: { ...responses, ...(scope ? { default: errorResponse, '429': limitedResponse } : {}) }, ...extra };
}
const fileResponse = { description: 'File bytes in proxy mode, always sent as an attachment.', content: { '*/*': { schema: { type: 'string', format: 'binary' } } } };
const redirectResponse = { description: 'Follow the short-lived signed storage URL; never persist it.', headers: { Location: { schema: { type: 'string', format: 'uri' } } } };
const eventTicketResponse = response('Use url to open the worker SSE stream directly without forwarding credentials. On reconnect, get a fresh ticket and append sinceEventId from the last snapshot of this operation.', ref('OperationEventTicket'));
const audiobookBody = object({ provider: { ...string, maxLength: 200, description: 'Shared provider slug. Omit to use the saved provider.' },
  model: { ...string, maxLength: 512, description: 'Model ID. Omit to use the saved model, or the default model of the named provider.' },
  voice: { ...string, description: 'Voice ID within that provider and model. Omit to use the saved voice, or the first voice of the named provider. A named voice must be one the provider lists.' },
  modelSpeed: { type: 'number', minimum: 0.5, maximum: 3, description: 'Speaking rate the model generates at, for models that support one. Omit to use the saved voice speed. Unlike speed, it changes the generated audio.' },
  format: { ...enumeration('mp3', 'm4b'), default: 'mp3' }, speed: { type: 'number', minimum: 0.5, maximum: 3, default: 1 },
  chapter: { type: ['integer', 'null'], minimum: 0, description: 'Zero-based index. A chapter builds already-settled audio; it does not start generation.' },
  retrySkipped: { ...boolean, description: 'Retry skipped segments of a whole book.' }, includeProgress: { ...boolean, default: true },
  settings: { ...ref('PlaybackSettings'), description: 'Advanced explicit settings used by the web app. Omit to use saved preferences.' },
  planning: object({ maxBlockLength: integer, language: string, skipBlockKinds: array(enumeration(...PARSED_PDF_BLOCK_KINDS)) }, []), planObjectKey: string,
}, []);

/** The implemented v1 library and audiobook contract. */
export const publicApiSpec = {
  openapi: '3.1.0',
  info: { title: 'OpenReader public API', version: '1.0.0', description:
    'Library and audiobook control API authenticated by browser cookies or scoped OAuth access tokens. OAuth requires a non-guest account. Use resource={instance origin}/api/v1 during authorization. Resources belong to the caller. Heavy work returns status immediately. Relative resource URLs resolve against the instance origin.' },
  servers: [{ url: '/api/v1' }],
  tags: Object.entries(TAGS).map(([name, description]) => ({ name, description })),
  security: [{ sessionCookie: [] }, { secureSessionCookie: [] }, { oauth: [] }],
  paths: {
    '/openapi.json': { get: operation('getOpenApi', 'Discovery', 'Get the specification', null, { '200': response('OpenAPI 3.1 document.', { type: 'object' }) }) },
    '/me': { get: operation('getMe', 'Discovery', 'Get the caller', 'documents:read', { '200': response('Current caller.', ref('Me')) }) },
    '/reader': { get: operation('getReader', 'Reader', 'Get the open reader', 'reader:read', { '200': response('The open reader view that is sharing (source live), else the last document opened and its saved position (source saved).', ref('ReaderContext')),
      '403': { ...errorResponse, description: 'READER_NOT_SHARED: the user keeps their books from connected apps.' },
      '404': { ...errorResponse, description: 'READER_EMPTY: the user has not opened a document yet.' }, '409': { ...errorResponse, description: 'READER_NEEDS_APPROVAL: the user has not chosen whether to share their reader with connected apps. The call asked them in any open OpenReader page and waited up to a minute; ask them to answer there, then try again.' } },
      {
        parameters: [parameter('mode', 'query', enumeration('shared-live', 'shared'), false, 'Neither mode prompts. shared-live returns already shared live playback only. shared also falls back to the most recently opened shared document.')],
        description: 'A reader view shares its live state only while an app the user approved holds a reader scope. A book is shared when its own setting says so, else by the user\'s default; until the user has chosen that default, the first call can ask them. The shared and shared-live modes never ask. A document the user keeps from connected apps never appears, live or saved. Live state is kept briefly while OpenReader stays open and is never stored in the database.',
      }) },
    '/reader/event-ticket': { get: operation('getReaderEventTicket', 'Reader', 'Authorize live reader updates', 'reader:read', {
      '200': response('Connect to the returned worker URL. The changed event contains no document data; re-read the authorized shared reader snapshot.', object({ url: string }, ['url'])),
    }, { description: 'Opens a direct worker subscription for coarse reader-state changes. It does not deliver commands or contain reader content.' }) },
    '/reader/commands': { post: operation('commandReader', 'Reader', 'Command the reader', 'reader:control', { '200': response('What the open reader view did with the command.', ref('ReaderCommandResult')),
      '403': { ...errorResponse, description: 'DOCUMENT_NOT_SHARED: the user keeps the goto document from connected apps. INSUFFICIENT_SCOPE: play without audio:generate.' },
      '404': { ...errorResponse, description: 'DOCUMENT_NOT_FOUND: goto named a document the user does not have.' }, '409': { ...errorResponse, description: 'READER_NEEDS_APPROVAL: the user has not chosen whether to share their reader with connected apps. The call asked them in any open OpenReader page and waited up to a minute; ask them to answer there, then try again.' } },
      { requestBody: body(ref('ReaderCommand'), { goto: { summary: 'Go to a page', value: { type: 'goto', documentId: EXAMPLE_DOCUMENT_ID, page: 12 } }, pause: { summary: 'Pause', value: { type: 'pause' } } }), description: 'Sends the command to the open OpenReader tab. goto also works from the library, opening the book there. play also needs audio:generate, since playing can generate speech. A browser starts audio only after the user has interacted with the page, so play can report needs_user_gesture. With no view open, the outcome is not_open; for goto, webUrl still opens the reader there.' }) },
    '/documents': {
      get: operation('listDocuments', 'Documents', 'List documents', 'documents:read', { '200': response('One page of metadata; status is available from the item route.', ref('DocumentList')) },
        { parameters: [...paging, parameter('q', 'query', { ...string, maxLength: 512 }, false, 'Literal filename substring by default; use search=library for word matching.'),
          parameter('folderId', 'query', string, false, 'Empty selects unfiled documents; omitted selects all.'), parameter('ids', 'query', string, false, 'Comma-separated canonical IDs, at most 200.'),
          parameter('sort', 'query', enumeration(...DOCUMENT_SORT_FIELDS), false, 'Defaults to id. Added sorts by library insertion time, not the source file modification date.'),
          parameter('direction', 'query', enumeration('asc', 'desc'), false, 'Defaults to desc for added and opened; asc otherwise.'),
          parameter('search', 'query', enumeration('filename', 'library'), false, 'Library search requires every word to match the filename or author, ignoring case and accents.'),
          parameter('type', 'query', string, false, 'Comma-separated document types.'),
          parameter('status', 'query', enumeration('any', 'unread', 'reading'), false, 'Reading means the caller has saved progress.'),
          parameter('openedOnly', 'query', boolean, false, 'Restrict to documents that have been opened.'),
          parameter('summary', 'query', boolean, false, 'Include matching count and bytes plus whole-library type and folder counts; request on the first page only.')] }),
      post: operation('createDocument', 'Documents', 'Create a document', 'documents:write', {
        '201': { ...response('Canonical document registered. A PDF may still be processing.', ref('Document')), headers: { Location: { schema: string } } },
        '202': { ...response('DOCX conversion pending. Observe events, then GET statusUrl to register the resulting PDF.', ref('Upload')), headers: { Location: { schema: string } } },
      }, { requestBody: body(ref('CreateDocument'), {
        text: { summary: 'From text', value: { name: 'notes.md', source: { type: 'text', text: '# Notes\n\nA document to read.' } } },
        url: { summary: 'From a link', value: { source: { type: 'url', url: 'https://example.com/article' } } },
        upload: { summary: 'From an upload', value: { source: { type: 'upload', uploadId: EXAMPLE_UPLOAD_ID } } },
      }) }),
      patch: operation('moveDocuments', 'Documents', 'Move documents', 'documents:write', { '200': response('Updated document metadata.', object({ data: array(ref('DocumentMetadata')) })) },
        { requestBody: body(object({ ids, folderId: nullableString }), { move: { summary: 'Move into a folder', value: { ids: [EXAMPLE_DOCUMENT_ID], folderId: 'research' } } }) }),
      delete: operation('deleteDocuments', 'Documents', 'Delete documents', 'documents:write', { '200': response('Number of owned documents deleted; unknown IDs are ignored.', object({ deleted: integer })) },
        { parameters: [parameter('ids', 'query', string, true, 'Required comma-separated canonical IDs, at most 200.')] }),
    },
    '/documents/{id}': {
      parameters: [parameter('id', 'path', docId)],
      get: operation('getDocument', 'Documents', 'Get a document', 'documents:read', { '200': response('Document; this read does not open the reader or create playback plans.', ref('Document')) }),
      patch: operation('updateDocument', 'Documents', 'Rename or move a document', 'documents:write', { '200': response('Updated document.', ref('Document')) },
        { requestBody: body(object({ name: { ...string, minLength: 1 }, folderId: nullableString }, []), { rename: { summary: 'Rename', value: { name: 'paper.pdf' } }, unfile: { summary: 'Take out of its folder', value: { folderId: null } } }) }),
      delete: operation('deleteDocument', 'Documents', 'Delete a document', 'documents:write', { '204': noContent }),
    },
    '/documents/{id}/bookmarks': { parameters: [parameter('id', 'path', docId)],
      get: operation('listDocumentBookmarks', 'Documents', 'List sentence bookmarks', 'documents:read', {
        '200': response('Bookmarks, newest first. Reader highlights are not included.', object({ data: array(ref('DocumentBookmark')), nextCursor: { type: 'null' } })),
      }),
      post: operation('createDocumentBookmark', 'Documents', 'Bookmark a sentence', 'documents:write', {
        '201': response('Bookmark created.', object({ bookmark: ref('DocumentBookmark') })),
        '200': response('The supplied bookmark ID already exists on this document.', object({ bookmark: ref('DocumentBookmark') })),
      }, { requestBody: body({
        ...object({ id: { ...string, format: 'uuid' }, segmentKey: { ...string, minLength: 1, maxLength: 512 },
          segmentOrdinal: { ...integer, minimum: 0, maximum: 2_147_483_647 }, label: nullableString, snippet: string,
        }, ['segmentKey', 'segmentOrdinal', 'snippet']),
        not: { anyOf: ['endSegmentKey', 'endSegmentOrdinal', 'startOffset', 'endOffset', 'sourceTexts'].map(key => ({ required: [key] })) },
      }) }),
    },
    '/documents/{id}/bookmarks/{bookmarkId}': { parameters: [parameter('id', 'path', docId), parameter('bookmarkId', 'path', { ...string, format: 'uuid' })],
      patch: operation('renameDocumentBookmark', 'Documents', 'Rename a bookmark', 'documents:write', {
        '200': response('Renamed bookmark.', object({ bookmark: ref('DocumentBookmark') })),
      }, { requestBody: body(object({ label: nullableString })), description: 'Send null or a blank label to clear it.' }),
      delete: operation('deleteDocumentBookmark', 'Documents', 'Delete a bookmark', 'documents:write', {
        '200': response('Deleted is false if the bookmark is already gone.', object({ deleted: boolean })),
      }),
    },
    '/documents/{id}/progress': { parameters: [parameter('id', 'path', docId)],
      get: operation('getDocumentProgress', 'Documents', 'Read a saved position', 'documents:read', {
        '200': response('The document’s saved position, or null when unread.', object({ progress: { anyOf: [ref('DocumentProgress'), { type: 'null' }] } })),
      }),
      put: operation('putDocumentProgress', 'Documents', 'Save a reading position', 'documents:write', {
        '200': response('Current position. Applied is false when a newer save already won.', object({ progress: ref('DocumentProgress'), applied: boolean })),
      }, { requestBody: body(object({
        segmentKey: { ...string, minLength: 1, maxLength: 512 },
        segmentOrdinal: { ...integer, minimum: 0, maximum: 2_147_483_647 },
        progress: { ...nullableNumber, description: 'Optional document fraction; finite values are clamped to 0–1.' },
        clientUpdatedAtMs: { ...integer, minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: 'Optional client Unix time in milliseconds, at most five minutes ahead of server time. Older positions cannot replace newer ones.' },
      }, ['segmentKey', 'segmentOrdinal'])), description: 'Updates the saved resume point. It does not seek or control a live reader.' }),
    },
    '/documents/{id}/file': { parameters: [parameter('id', 'path', docId)],
      get: operation('getDocumentFile', 'Documents', 'Get the file', 'documents:read', { '200': fileResponse, '307': redirectResponse }) },
    '/uploads': { post: operation('prepareUpload', 'Uploads', 'Prepare an upload', 'documents:write', { '201': response('Transfer descriptor. PUT bytes to url using every returned header, then POST /documents.', ref('PreparedUpload')) },
      { requestBody: body(object({ name: { ...string, minLength: 1 }, size: { type: 'integer', minimum: 1 },
        lastModified: { type: 'integer', minimum: 1 }, author: string, language: string }, ['name', 'size']),
        { file: { summary: 'Send a PDF', value: { name: 'paper.pdf', size: 482133 } } }) }) },
    '/uploads/{uploadId}': { parameters: [parameter('uploadId', 'path', { type: 'string', format: 'uuid' })],
      get: operation('getUpload', 'Uploads', 'Get an upload', 'documents:write', { '200': response('Upload resource. A successful conversion needs this read to register its document.', ref('Upload')) }) },
    '/uploads/{uploadId}/file': { parameters: [parameter('uploadId', 'path', { type: 'string', format: 'uuid' })],
      put: operation('putUploadFile', 'Uploads', 'Send the file', 'documents:write', { '204': noContent, '409': { ...errorResponse, description: 'UPLOAD_IN_PROGRESS: another transfer or submit for this upload is running. UPLOAD_ALREADY_RECEIVED: the file arrived through its signed link and cannot be replaced. UPLOAD_ALREADY_SUBMITTED, PROXY_UPLOAD_DISABLED.' } },
        { requestBody: { required: true, content: { '*/*': { schema: { type: 'string', format: 'binary' } } } }, description: 'Use the prepared descriptor instead of constructing this URL. The body must match its declared byte length. Presigned mode rejects proxy transfers. A URL prepared by the MCP docs upload command carries owner, expires and signature query parameters in place of a token, valid for that upload only.' }) },
    '/uploads/{uploadId}/event-ticket': { parameters: [parameter('uploadId', 'path', { type: 'string', format: 'uuid' }), parameter('opId', 'query', string, true)],
      get: operation('getUploadEventTicket', 'Uploads', 'Authorize upload progress', 'documents:read', { '200': eventTicketResponse },
        { description: 'Use eventTicketUrl from a processing upload. The app validates the upload and its linked conversion operation.' }) },
    '/folders': {
      get: operation('listFolders', 'Folders', 'List folders', 'documents:read', { '200': response('A page ordered by position, creation time and ID.', object({ data: array(ref('Folder')), nextCursor: nullableString })) }, { parameters: paging }),
      post: operation('createFolder', 'Folders', 'Create a folder', 'documents:write', { '201': { ...response('Created folder.', ref('Folder')), headers: { Location: { schema: string } } } },
        { requestBody: body(object({ id: folderId, name: { ...string, minLength: 1 }, documentIds: { ...array(docId), maxItems: 200 } }, ['name']),
          { folder: { summary: 'New folder', value: { name: 'Research', documentIds: [EXAMPLE_DOCUMENT_ID] } } }) }),
      delete: operation('deleteAllFolders', 'Folders', 'Delete all folders', 'documents:write', { '204': noContent }),
    },
    '/folders/{id}': { parameters: [parameter('id', 'path', folderId)],
      patch: operation('updateFolder', 'Folders', 'Rename or reorder a folder', 'documents:write', { '200': response('Updated folder.', ref('Folder')) },
        { requestBody: body(object({ name: { ...string, minLength: 1 }, position: integer }, []), { rename: { summary: 'Rename', value: { name: 'Research' } } }) }),
      delete: operation('deleteFolder', 'Folders', 'Delete a folder', 'documents:write', { '204': noContent }),
    },
    '/providers': { get: operation('listProviders', 'Speech', 'List providers', 'documents:read', { '200': response('Every enabled provider; nextCursor is null. Keys and base URLs are never included.', ref('ProviderList')) }) },
    '/voices': { get: operation('listVoices', 'Speech', 'List voices', 'documents:read', { '200': response('Entire provider/model catalogue with display names, then the caller\'s cloned voices for that provider and model; nextCursor is null. IDs remain provider-native strings.', ref('VoiceList')) },
      { parameters: [parameter('provider', 'query', { ...string, maxLength: 200 }, false, 'Shared provider slug; omitted follows the caller\'s saved speech provider, then the instance default.'), parameter('model', 'query', { ...string, maxLength: 512 }, false, 'Omitted follows saved model selection when provider is omitted, otherwise the configured provider model policy.')] }) },
    '/speech': { post: operation('createSpeech', 'Speech', 'Speak text', 'audio:generate', {
      '200': { description: 'MP3 audio of the text, made once and stored nowhere.', content: { 'audio/mpeg': { schema: { type: 'string', format: 'binary' } } } },
      '503': { ...errorResponse, description: 'COMPUTE_WORKER_REQUIRED or PROVIDER_UNAVAILABLE: speech can\'t be made right now.' },
    }, { requestBody: body(ref('SpeechRequest'), { speak: { summary: 'Speak with saved settings', value: { text: 'Hello there.' } } }), description: 'For apps that read short text aloud, such as a chat reply or a podcast line. Uses the saved provider, model, voice and speed unless the request names them. The characters count against compute limits like any synthesis. Nothing is added to the library; split longer text into several requests.' }) },
    '/documents/{id}/audiobooks': { parameters: [parameter('id', 'path', docId)],
      get: operation('listAudiobooks', 'Audiobooks', 'List audiobooks', 'documents:read', { '200': response('A page of audiobooks; listing never starts or resumes one.', object({ data: array(ref('Audiobook')), nextCursor: nullableString })) },
        { parameters: [parameter('limit', 'query', { type: 'integer', minimum: 1, maximum: 50, default: 20 }), parameter('cursor', 'query')] }),
      post: operation('createAudiobook', 'Audiobooks', 'Create an audiobook', 'audio:generate', {
        '200': response('The matching file is ready.', ref('Audiobook')), '202': response('Preparation, generation or assembly is pending.', ref('Audiobook')),
        '409': { ...errorResponse, description: 'DOCUMENT_PREPARING: retry after the indicated delay while PDF parsing completes.' },
      }, { requestBody: body(ref('AudiobookRequest'), { saved: { summary: 'Saved voice as MP3', value: { format: 'mp3', speed: 1 } } }), description: 'Uses saved settings unless explicit settings are provided. Signed-in whole-book requests advance after the tab closes. Guests advance on their own requests. Repeated matching requests reuse the same identity; retrySkipped is for whole books only.' }) },
    '/documents/{id}/audiobooks/lookup': { parameters: [parameter('id', 'path', docId)],
      post: operation('lookupAudiobook', 'Audiobooks', 'Look up an audiobook', 'documents:read', { '200': response('Current state; no audiobook request is created.', ref('Audiobook')),
        '409': { ...errorResponse, description: 'DOCUMENT_PREPARING: the PDF has not been parsed yet.' } },
        { requestBody: body(ref('AudiobookRequest'), { saved: { summary: 'Saved voice as MP3', value: { format: 'mp3', speed: 1 } } }), description: 'Never starts or adopts work. A PDF that has not been parsed returns DOCUMENT_PREPARING when saved settings need its parsed language.' }) },
    '/documents/{id}/audiobooks/{audiobookId}': { parameters: [parameter('id', 'path', docId), parameter('audiobookId', 'path')],
      get: operation('getAudiobook', 'Audiobooks', 'Get an audiobook', 'documents:read', { '200': response('Current audiobook state.', ref('Audiobook')),
        '404': { ...errorResponse, description: 'The request is unknown, settled more than 7 days ago, or names a chapter the document no longer has.' } },
        { description: 'Only a caller with the audio:generate scope also advances the request, for example starting a limited compile that reported waiting. A documents:read caller only observes.' }),
      delete: operation('deleteAudiobook', 'Audiobooks', 'Delete an audiobook', 'documents:write', { '204': noContent,
        '409': { ...errorResponse, description: 'AUDIOBOOK_BUILDING: its file is still being built; delete it once it is ready.' } },
        { description: 'Removes the request and its built file. The document\'s generated audio stays cached, so requesting the same audiobook again reuses it and generates only what was missing. A run no other format shares is stopped first.' }),
    },
    '/documents/{id}/audiobooks/{audiobookId}/cancel': { parameters: [parameter('id', 'path', docId), parameter('audiobookId', 'path')],
      post: operation('cancelAudiobook', 'Audiobooks', 'Cancel an audiobook', 'audio:generate', { '200': response('Cancelled state, which later reads also report. Chapter cancel is rejected.', ref('Audiobook')) },
        { description: 'Formats and speeds of the same settings share one generation run, so stopping it also cancels the other whole-book requests that share it. POST to the collection with the same settings resumes from the cached audio.' }),
    },
    '/documents/{id}/playback/voice': { parameters: [parameter('id', 'path', docId)],
      get: operation('getDocumentPlaybackVoice', 'Speech', 'Read the document’s effective voice', 'documents:read', {
        '200': response('The effective provider, model and voice, whether it is editable, and whether an override is stored.', ref('DocumentPlaybackVoice')),
      }),
      put: operation('putDocumentPlaybackVoice', 'Speech', 'Change the voice for one document', ['documents:write', 'documents:read'], {
        '200': response('The resulting document voice and provider settings.', ref('DocumentPlaybackVoice')),
        '403': { ...errorResponse, description: 'Required scope or admin permission to change the voice or provider is missing.' },
        '409': { ...errorResponse, description: 'VOICE_OVERRIDE_CHANGED: reload the document voice before making another edit.' },
      }, {
        requestBody: body(object({
          selection: { anyOf: [object({ provider: string, model: string, voice: nullableString }), { type: 'null' }],
            description: 'A null selection clears the pinned provider and voice. On a selected model, null voice follows its default.' },
          modelSpeed: { ...nullableNumber, minimum: 0.5, maximum: 3, description: 'Native synthesis speed. Omission preserves a compatible override. Null clears it. Supported limits depend on the model.' },
          expectedOverride: { anyOf: [ref('DocumentVoiceOverride'), { type: 'null' }], description: 'Optional previously read override for rejecting a stale edit.' },
          pinProvider: { ...boolean, description: 'False keeps following the account provider and model, which must match selection.' },
        }, ['selection'])),
        description: 'Updates this document only; never changes account defaults or starts narration. To clear both voice and speed, send selection and modelSpeed as null.',
      }),
    },
    '/documents/{id}/playback/prepare': { parameters: [parameter('id', 'path', docId)],
      post: operation('prepareDocumentPlayback', 'Speech', 'Prepare the document reading plan', ['audio:generate', 'documents:read'], {
        '200': response('Canonical reading plan for this document version.', object({
          status: enumeration('ready'), documentId: docId, documentVersion: integer,
          readerType: enumeration('html', 'epub', 'pdf'), planId: string, planSignature: string, segments: array(object({
            ordinal: integer, segmentKey: nullableString, text: string, locator: { type: ['object', 'null'] },
          })), initialPosition: { type: ['object', 'null'] },
        })),
        '202': response('Plan is preparing. Wait for the direct worker event, then repeat preparation.', object({
          status: enumeration('pending'), operationId: string, eventTicket: ref('OperationEventTicket'),
        })),
      }, {
        parameters: [parameter('retry', 'query', { ...boolean, description: 'Retry an earlier failed PDF parse. Omit for normal preparation.' })],
        description: 'Also requires documents:read. Uses the ordinary reader plan and saved voice and document settings. Does not start narration.',
      }),
    },
    '/documents/{id}/playback/sessions': { parameters: [parameter('id', 'path', docId)],
      post: operation('prepareDocumentPlaybackSession', 'Speech', 'Prepare a document playback session', ['audio:generate', 'documents:read'], {
        '202': response('The canonical session and its direct worker audio URL.', object({
          sessionId: string, sessionInstanceId: string, expiresAt: integer,
          audioUrl: string, timelineUrl: string, eventTicketUrl: string, cursorUrl: string,
          nativeAudioFormat: enumeration('wav', 'opus'),
        }, ['sessionId', 'sessionInstanceId', 'expiresAt', 'audioUrl', 'timelineUrl', 'eventTicketUrl', 'cursorUrl'])),
        '409': { ...errorResponse, description: 'PLAYBACK_PLAN_CHANGED: re-prepare the current document plan.' },
      }, {
        requestBody: body(object({ planId: string, planSignature: string, ordinal: { ...integer, minimum: 0 } })),
        description: 'Also requires documents:read. Uses a prepared plan for this owned document. Activate playback with the cursor URL and play audio directly from the worker.',
      }),
    },
    '/documents/{id}/playback/sessions/{sessionId}/cursor': {
      parameters: [parameter('id', 'path', docId), parameter('sessionId', 'path', string)],
      post: operation('updateDocumentPlaybackCursor', 'Speech', 'Update the document playback cursor', ['audio:generate', 'documents:read'], {
        '200': response('Current generation operation. A new ID means the event subscription has moved.', object({
          sessionId: string, workerOpId: nullableString, cursorOrdinal: integer, playbackActive: boolean, expiresAt: integer, audioUrl: string,
        }, ['sessionId', 'workerOpId', 'cursorOrdinal', 'playbackActive', 'expiresAt'])),
      }, {
        requestBody: body(object({ ordinal: { ...integer, minimum: 0 }, sessionInstanceId: string, playbackActive: boolean, renewAudio: { ...boolean, description: 'Return a fresh direct audio URL for the same session.' } }, ['ordinal', 'sessionInstanceId'])),
        description: 'Also requires documents:read. Set playbackActive to start or pause the canonical session; subsequent writes keep the worker cursor current. An old session instance cannot control a newer one.',
      }),
    },
    '/documents/{id}/playback/sessions/{sessionId}/timeline': {
      parameters: [parameter('id', 'path', docId), parameter('sessionId', 'path', string)],
      get: operation('readDocumentPlaybackTimeline', 'Speech', 'Read the document playback timeline', ['audio:generate', 'documents:read'], {
        '200': response('Canonical audio states, timings and alignments.', object({
          sessionId: string, documentId: docId, status: string, sessionUpdatedAt: integer,
          startOrdinal: integer, generationStartOrdinal: integer, durationMs: number, segments: array({ type: 'object' }),
          stopReason: { type: 'string', enum: ['provider_retired'], description: 'Existing cached audio is available; new speech cannot be generated.' },
          readWindow: { type: 'object' },
        }, ['sessionId', 'documentId', 'status', 'sessionUpdatedAt', 'startOrdinal', 'generationStartOrdinal', 'durationMs', 'segments'])),
      }, {
        parameters: [parameter('minOrdinal', 'query', integer), parameter('limit', 'query', { ...integer, minimum: 1, maximum: 256 }),
          parameter('rows', 'query', enumeration('window'))],
        description: 'Also requires documents:read. Read once on activation and refresh on direct worker events. With minOrdinal, limit and rows=window, merge the bounded rows into the current session grid.',
      }),
    },
    '/documents/{id}/playback/sessions/{sessionId}/event-ticket': {
      parameters: [parameter('id', 'path', docId), parameter('sessionId', 'path', string)],
      get: operation('getDocumentPlaybackEventTicket', 'Speech', 'Authorize direct playback events', ['audio:generate', 'documents:read'], {
        '200': response('Direct worker ticket for the current generation operation.', ref('OperationEventTicket')),
        '409': { ...errorResponse, description: 'PLAYBACK_OPERATION_CHANGED: there is no matching current operation.' },
      }, {
        parameters: [parameter('operationId', 'query', string)],
        description: 'Also requires documents:read. Follow the current cursor operation on the worker directly; never replay an earlier operation’s event cursor.',
      }),
    },
    '/documents/{id}/cached-voices': { parameters: [parameter('id', 'path', docId)],
      get: operation('listCachedVoices', 'Speech', 'List cached voices', 'documents:read', { '200': response('Voices whose cached audio this document can reuse with its current reading settings, newest first. Requesting one of them, with its modelSpeed, reuses that audio.', ref('CachedVoiceList')) }) },
    '/documents/{id}/chapters': { parameters: [parameter('id', 'path', docId)],
      get: operation('listDocumentChapters', 'Documents', 'List chapters', 'documents:read', {
        '200': response('Chapters in reading order, with a segment key for reader goto.', ref('DocumentChapterList')),
        '409': { ...errorResponse, description: 'DOCUMENT_PREPARING: retry after retryAfterMs.' },
      }, { description: 'Uses the reader reading plan and saved settings. Preparing a new plan uses compute limits and returns immediately while work is pending. Audiobook chapter boundaries are unchanged and can differ from these contents.' }) },
    '/documents/{id}/search': { parameters: [parameter('id', 'path', docId),
      parameter('q', 'query', { type: 'string', minLength: 1, maxLength: 200 }, true, 'Text to find. Matching ignores case, accents and runs of whitespace, and may span sentences.'),
      parameter('limit', 'query', { type: 'integer', minimum: 1, maximum: 200, default: 20 })],
      get: operation('searchDocument', 'Documents', 'Search a document', 'documents:read', { '200': response('Matches in reading order. truncated is true when more matches exist than limit.', ref('DocumentSearchResult')),
        '409': { ...errorResponse, description: 'DOCUMENT_PREPARING: the document is still being prepared for reading. Search again after retryAfterMs.' } },
        { description: 'Searches the same reading plan the reader uses, so each match is a sentence the reader can open at. A document never opened before is prepared first, as opening it would; that work is admitted against the user\'s compute limits, and this request does not wait for it.' }) },
    '/documents/{id}/audiobooks/event-ticket': { parameters: [parameter('id', 'path', docId), parameter('opId', 'query', string, true)],
      get: operation('getAudiobookEventTicket', 'Audiobooks', 'Authorize audiobook progress', 'documents:read', { '200': eventTicketResponse },
        { description: 'Use the active generation or artifact operation ID from this audiobook. The app validates ownership and the operation admission.' }) },
    '/documents/{id}/audiobooks/files/{artifactId}': { parameters: [parameter('id', 'path', docId), parameter('artifactId', 'path', { type: 'string', pattern: '^[a-fA-F0-9]{8,128}$' })],
      get: operation('getAudiobookFile', 'Audiobooks', 'Download an audiobook', 'documents:read', { '200': fileResponse, '303': redirectResponse }) },
  },
  components: {
    securitySchemes: { sessionCookie: { type: 'apiKey', in: 'cookie', name: 'better-auth.session_token', description: 'Existing Better Auth session on HTTP deployments.' },
      secureSessionCookie: { type: 'apiKey', in: 'cookie', name: '__Secure-better-auth.session_token', description: 'Existing Better Auth session on HTTPS deployments. Browsers send cookies automatically.' },
      oauth: { type: 'oauth2', description: 'Authorization code with S256 PKCE. Discover issuer metadata at /.well-known/oauth-authorization-server/api/auth and resource metadata at /.well-known/oauth-protected-resource/api/v1. Request the /api/v1 resource explicitly. The same token endpoint also supports the advertised OAuth device grant.', flows: {
        authorizationCode: { authorizationUrl: '/api/auth/oauth2/authorize', tokenUrl: '/api/auth/oauth2/token', refreshUrl: '/api/auth/oauth2/token', scopes: API_SCOPE_LABELS },
      } },
    },
    schemas: {
      DocumentChapterList: object({ data: array(object({ title: string, startOrdinal: integer, endOrdinal: integer, depth: integer,
        segmentKey: nullableString, page: { type: ['integer', 'null'] }, webUrl: string })) }),
      DocumentSearchResult: object({ truncated: boolean, data: array(object({ ordinal: integer,
        segmentKey: { ...nullableString, description: 'Content identity of the sentence the match starts in. Pass it as at= on a reader URL to open there.' },
        snippet: string, matchStart: { ...integer, description: 'Start of the match inside snippet.' }, matchEnd: { ...integer, description: 'End of the match inside snippet, exclusive.' },
        page: { type: ['integer', 'null'], description: 'The PDF page the match is on; null for other formats.' },
        webUrl: { ...string, format: 'uri', description: 'Opens the reader at this match.' } })) }),
      ReaderCommand: { oneOf: [
        object({ type: { const: 'goto' }, documentId: { ...docId, description: 'The document to open.' },
          at: { ...string, maxLength: 512, description: 'A sentence key from search or the reader.' },
          page: { type: 'integer', minimum: 1, maximum: 999999, description: 'A PDF page, used when at is absent or not in the plan.' } }, ['type', 'documentId']),
        object({ type: enumeration('play', 'pause'), documentId: { ...docId, description: 'If supplied, the command applies only while this document is open.' } }, ['type']),
      ] },
      ReaderCommandResult: object({ outcome: enumeration('done', 'sent', 'needs_user_gesture', 'not_found', 'failed', 'not_open'),
        webUrl: { ...nullableString, description: 'goto: opens the reader at the target.' } }),
      ReaderContext: object({ source: enumeration('live', 'saved'),
        open: { type: ['string', 'null'], enum: ['reader', 'library', null], description: 'What an open OpenReader tab shows: a shared book (reader), the library or another page (library), or nothing an app may see (null).' },
        document: object({ id: docId, name: string, type: enumeration('pdf', 'epub', 'docx', 'html') }),
        segmentKey: { ...nullableString, description: 'The sentence the reader is at. Pass it as at= on a reader URL to open there.' },
        segmentOrdinal: { type: ['integer', 'null'] }, page: { type: ['integer', 'null'], description: 'The PDF page shown; null for other formats and saved state.' },
        sentence: { ...nullableString, description: 'Text of the sentence the reader is at; live state only.' },
        selection: { ...nullableString, maxLength: 2000, description: 'Text the user has selected; live state only.' },
        playback: { type: ['string', 'null'], enum: ['playing', 'paused', 'preparing', null], description: 'Live state only.' },
        progress: { ...nullableNumber, description: 'Saved reading progress from 0 to 1; saved state only.' },
        updatedAt: nullableNumber, webUrl: { ...string, format: 'uri', description: 'Opens the reader at this position.' } }),
      Error: object({ error: object({ code: string, message: string, retryAfterMs: { type: 'number', minimum: 0 } }, ['code', 'message']) }),
      DocumentMetadata: object({ id: docId, name: string, size: integer, lastModified: number, type: enumeration('pdf', 'epub', 'docx', 'html'),
        scope: enumeration('user'), folderId: string, recentlyOpenedAt: number, contentVersion: string, author: string, language: string,
        readingProgress: object({ fraction: nullableNumber, updatedAtMs: number }),
      }, ['id', 'name', 'size', 'lastModified', 'type']),
      Document: { allOf: [ref('DocumentMetadata'), object({ status: { ...enumeration('not_started', 'processing', 'ready', 'failed', 'unknown'), description: 'not_started: a PDF has not been parsed yet and reading or generating will start it. unknown: the compute worker could not be reached; retry.' }, operationId: nullableString, error: nullableString,
        webUrl: { type: 'string', format: 'uri' }, fileUrl: string })] },
      DocumentList: object({
        data: array(ref('DocumentMetadata')), nextCursor: nullableString,
        sort: { ...enumeration(...DOCUMENT_SORT_FIELDS), description: 'Confirmed order for non-ID sorts.' },
        summary: object({ total: integer, bytes: integer,
          byType: { type: 'object', additionalProperties: integer },
          byFolder: { type: 'object', additionalProperties: integer } }),
      }, ['data', 'nextCursor']),
      CreateDocument: object({ source: { oneOf: [object({ type: { const: 'text' }, text: { ...string, minLength: 1 } }),
        object({ type: { const: 'url' }, url: { type: 'string', format: 'uri', description: 'A public link. A PDF, EPUB, DOCX, Markdown or text file is kept as that file, up to the upload limit; a web page becomes Markdown.' } }), object({ type: { const: 'upload' }, uploadId: { type: 'string', format: 'uuid' } })] },
        name: string, folderId: nullableString, author: string, language: string,
      }, ['source']),
      PreparedUpload: object({ id: { type: 'string', format: 'uuid' }, url: string, headers: { type: 'object', additionalProperties: string }, expiresAt: number }),
      OperationEventTicket: object({ url: { ...string, format: 'uri', description: 'Short-lived worker SSE URL. Treat it as a secret.' },
        expiresAt: { type: 'integer', description: 'Unix milliseconds; the deadline to open the stream.' }, operationId: string }),
      Upload: object({ id: { type: 'string', format: 'uuid' }, status: enumeration('pending', 'processing', 'ready', 'failed'),
        document: { anyOf: [ref('Document'), { type: 'null' }] }, operationId: nullableString, error: nullableString, statusUrl: string, eventTicketUrl: nullableString }),
      Folder: object({ id: folderId, name: string, position: integer, createdAt: number, updatedAt: number }),
      ProviderList: object({ data: array(object({ id: string, name: string, type: string, defaultModel: string, selected: boolean, selectedModel: { type: ['string', 'null'] }, models: array(object({ id: string, name: string })), acceptsCustomModel: boolean, retired: { ...boolean, description: 'When true, new speech is unavailable; existing narration retains its provider identity.' } }, ['id', 'name', 'type', 'defaultModel', 'selected', 'selectedModel', 'models', 'acceptsCustomModel'])), nextCursor: { type: 'null' } }),
      VoiceList: object({ data: array(object({ id: string, name: string })), nextCursor: { type: 'null' }, provider: string, model: string,
        status: { ...enumeration('listed', 'defaults', 'unreachable'), description: 'listed: the provider named these voices. defaults: it has no voice list, so these are its standard voices. unreachable: it did not answer, so they are unconfirmed.' } }),
      DocumentBookmark: object({
        id: { ...string, format: 'uuid' }, documentId: docId, segmentKey: string, segmentOrdinal: integer,
        label: nullableString, snippet: string, createdAtMs: integer, updatedAtMs: integer,
      }),
      DocumentProgress: object({ documentId: docId, segmentKey: nullableString, segmentOrdinal: integer,
        progress: nullableNumber, clientUpdatedAtMs: integer, updatedAtMs: integer }),
      DocumentVoiceOverride: object({
        scope: enumeration('document'), providerRef: string, ttsModel: string, voice: string, voiceSpeed: number,
      }, ['providerRef', 'ttsModel']),
      DocumentPlaybackVoice: object({ title: string, provider: string, model: string, voice: string, voiceName: string, editable: boolean, overridden: boolean,
        modelSpeed: number, defaultModelSpeed: { ...number, description: 'Account default before applying the selected model’s speed limit.' }, maxModelSpeed: nullableNumber, override: { anyOf: [ref('DocumentVoiceOverride'), { type: 'null' }] },
      }),
      CachedVoiceList: object({ data: array(object({ provider: string, model: string, voice: string, name: string,
        modelSpeed: { type: 'number', description: 'Speaking rate the cached audio was generated at.' },
        segments: integer, durationMs: { ...integer, description: 'Cached narration at 1x.' }, updatedAt: number })), nextCursor: { type: 'null' } }),
      Me: object({ id: string, isAnonymous: boolean, scopes: array(enumeration('documents:read', 'documents:write', 'audio:generate', 'reader:read', 'reader:control')),
        computeLimits: object({ enabled: boolean, allowed: boolean, currentCount: number, limit: nullableNumber, remainingChars: nullableNumber,
          resetTimeMs: number, userType: enumeration('anonymous', 'authenticated'), storageLimit: string },
          ['enabled', 'allowed', 'currentCount', 'limit', 'remainingChars', 'resetTimeMs', 'userType']) }),
      PlaybackSettings: object({ providerRef: string, providerType: string, ttsModel: string, voice: string, nativeSpeed: number,
        ttsInstructions: string, ttsModelOptions: { ...string, maxLength: 16384 }, language: string,
        speechText: object({ citations: boolean, brackets: enumeration(...BRACKETED_TEXT_MODES) }),
        voiceCustomization: object({ pieceCharacterLimit: { type: ['integer', 'null'], minimum: 50, maximum: 450 },
          piecePauseMilliseconds: { type: ['integer', 'null'], minimum: 0, maximum: 2000 }, blockPauseMilliseconds: { type: ['integer', 'null'], minimum: 0, maximum: 2000 } }, []),
      }, ['providerRef', 'providerType', 'ttsModel', 'voice', 'nativeSpeed']),
      SpeechRequest: { ...object({ text: { ...string, minLength: 1, description: `The text to speak. Surrounding whitespace is trimmed first, and the trimmed text must be 1 to ${API_SPEECH_MAX_TEXT_CHARS} UTF-16 code units (characters outside the Basic Multilingual Plane, such as emoji, count as 2).` },
        provider: { ...string, maxLength: 200, description: 'Shared provider slug. Omit to use the saved provider.' },
        model: { ...string, maxLength: 256, description: 'Model ID, at most 256 UTF-16 code units (emoji count as 2). Omit to use the saved model, or the default model of the named provider.' },
        voice: { ...string, maxLength: 512, description: 'Voice ID within that provider and model, at most 512 UTF-16 code units. Omit to use the saved voice, or the first voice of the named provider. A named voice must be one the provider lists.' },
        modelSpeed: { type: 'number', minimum: 0.5, maximum: 3, description: 'Speaking rate the model generates at, for models that support one. Omit to use the saved voice speed.' },
      }, ['text']), additionalProperties: false },
      AudiobookRequest: audiobookBody,
      Audiobook: object({ id: string, documentId: docId, status: { ...enumeration(...generationStates, 'building', 'waiting', 'ready', 'cancelled'), description: 'cancelled: someone stopped the request. A POST with the same settings resumes it from the cached audio.' },
        progress: { type: ['number', 'null'], minimum: 0, maximum: 1 },
        provider: { ...string, description: 'Speech provider, as a request names it.' }, model: string, voice: string,
        modelSpeed: { ...number, description: 'The rate the model speaks at; speed is the finished file\'s playback speed.' },
        requestedAt: { type: ['string', 'null'], format: 'date-time', description: 'When it was last requested or cancelled; null when nobody has asked for it.' },
        format: enumeration('mp3', 'm4b'), speed: number,
        chapter: { type: ['integer', 'null'] }, downloadUrl: nullableString, filename: nullableString, webUrl: { type: 'string', format: 'uri' }, webDownloadUrl: { type: ['string', 'null'], format: 'uri' }, retryAfterMs: nullableNumber,
        generation: object({ state: enumeration(...generationStates), operationId: nullableString, issue: { anyOf: [issue, { type: 'null' }] } }),
        segments: { anyOf: [segmentProgress, { type: 'null' }] }, artifact: object({ state: enumeration(...artifactStates), operationId: nullableString, issue: { anyOf: [issue, { type: 'null' }] } }),
      }),
    },
  },
};
