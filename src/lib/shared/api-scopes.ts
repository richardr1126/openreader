export const API_SCOPES = ['documents:read', 'documents:write', 'audio:generate', 'reader:read', 'reader:control'] as const;
export type ApiScope = (typeof API_SCOPES)[number];
export const OAUTH_SCOPES = [...API_SCOPES, 'offline_access'] as const;
export const API_SCOPE_LABELS: Record<string, string> = {
  'documents:read': 'Read your documents, folders, bookmarks, saved progress, voices and audiobooks',
  'documents:write': 'Add, change or delete documents, folders and bookmarks; update saved progress and document voice',
  'audio:generate': 'Generate speech and audiobooks using your speech providers and compute limits',
  'reader:read': 'See which document you have open, where you are, and text you select',
  'reader:control': 'Move your open reader and play or pause it',
  offline_access: 'Keep access when you are away, until you disconnect this app',
};
