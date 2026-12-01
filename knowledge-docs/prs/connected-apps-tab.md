# Connected apps tab and a stable desktop address

Planned for after #257 merges, on a branch named `connected-apps-tab`. Two
changes, one PR: a settings tab where every user can connect an assistant, and a
desktop app address that survives restarts, so the address the tab shows
keeps working.

## Why

- Nothing in the app shows the MCP address. Users must know to add `/api/mcp`
  to their instance's address, which only the Connected apps guide and the MCP
  reference explain.
- The Connected apps list and the reader sharing default sit inside Account
  (Profile on desktop), away from anything about connecting.
- The desktop shell picks a free app port at every launch
  (`desktop/src/runtime.mjs`, `freePort()` feeding `BASE_URL`). OAuth compares
  the issuer and token audience exactly with `BASE_URL`, so each restart
  disconnects every app until it rediscovers the instance and is approved
  again. `PUBLIC_API.md` lists the desktop app as an API target out of scope
  for this reason.

## 1. Stable desktop app port

- Keep the app port across launches. Reuse the last port unless it is taken,
  and fall back to a free one, as bootstrap already does for `weed mini`'s
  internal ports (`packages/bootstrap/src/embedded-seaweedfs.mjs`). Store it
  in userData beside the shell's other state. The worker, NATS and S3 ports
  can stay random; only `BASE_URL` matters to clients.
- No new environment variable or auth boundary: the shell already sets `PORT`
  and `BASE_URL`.
- Also check whether the changing origin resets browser storage each launch,
  since `localStorage` is per origin, port included. If it does, this change
  fixes that as well; note it in `DESKTOP_SHELL.md`.
- When the fallback has to change the port, apps reconnect as they do today.
  The tab simply shows the new address.
- Afterwards, remove "the desktop app as an API target" from the out-of-scope
  list in `PUBLIC_API.md`, and update the desktop sentence in
  `docs-site/docs/reference/oauth.md`.

## 2. Connected apps settings tab

A new general section, `connected-apps`, in
`src/components/settings/settings-sections.ts`, shown on server and desktop.
It replaces `ConnectedAppsPanel` inside Account/Profile instead of
duplicating it. In order:

1. **Address.** `BASE_URL/api/mcp` with a Copy button. It comes from the
   server's `BASE_URL`, never `window.location`: OAuth compares the issuer
   exactly, so a page reached through another hostname or proxy would show an
   address that fails.
2. **Quick setup.** Ready-to-copy setup for common clients, taken from
   `docs-site/docs/reference/mcp.md` (Claude Code's
   `claude mcp add --transport http openreader <url>`, the JSON `mcpServers`
   entry, and claude.ai or desktop connectors), with a link to that page
   rather than a copy of it.
3. **Connected apps.** The existing list with Disconnect.
4. **Reader sharing.** The existing Ask, Share and Private default.

- On desktop, the address is `http://127.0.0.1:<port>/api/mcp`, which only
  agents on the same machine can reach. Hosted connectors connect from their
  own servers, so say so in one line where the desktop address is shown.
  A public address through a tunnel is out of scope.
- Guests cannot approve apps. Show the address with a one-line note that a
  registered account is needed, or hide the tab for guests; decide while
  building it.
- No narration copy: the address, commands and list carry the page. Keep only
  lines about a requirement or consequence.
- `installProfile` stays presentation-only; the tab must not take part in
  authorization.

## Done when

- Desktop keeps its address across restarts, and an app connected once still
  works after relaunching.
- Every signed-in user can open Connected apps, copy the address and set up a
  client without reading the docs.
- Account/Profile no longer holds the Connected apps panel, and the
  Connected apps guide points to the new tab.
- A Playwright journey covers opening the tab and copying the address.
  The full Vitest suite and Playwright matrix pass.
- Before merging, fold what stays true into `DESKTOP_SHELL.md`,
  `PUBLIC_API.md` and `READER_AGENT_CONTEXT.md`, and delete this file.
