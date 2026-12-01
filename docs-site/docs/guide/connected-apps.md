---
title: Connected Apps
description: Connect AI assistants and other apps to your library, and disconnect them.
---

Connected apps can work with your library on your behalf. An AI assistant can add an article you mention and turn it into an audiobook, for example. You approve each app, and you can disconnect it at any time.

You need a registered account. Guests cannot approve apps.

## Connect an assistant

1. Open **Settings → Connected apps** and copy the MCP address, or the ready-made setup for Claude Code or a JSON config file.
2. In the assistant, add a remote MCP server with that address. Your browser opens; sign in if you are asked to.
3. Check the app's name, whether it is verified, and what it asks to do. Then choose **Allow access**.

Setup differs between assistants; see [MCP](../reference/mcp#connect-a-client). Other apps start the same approval from their own sign-in button.

In the desktop app, the browser shows **Open OpenReader Desktop** instead of a sign-in form. Choose it, then allow the app in the OpenReader window. The same applies to device codes.

In the desktop app the address starts with `http://127.0.0.1`, so only assistants on the same computer can use it. Hosted connectors, such as claude.ai's, connect from their own servers and need a public HTTPS address. The address stays the same across restarts unless its port is taken by another program when the app starts. Then copy the new address from **Connected apps** into each app's settings and connect again.

Some apps show you a code instead of opening a browser. Enter it on your instance's device page, or follow the link the app gives you, and make sure the code matches. Only allow a code shown by a device you are using, never one someone sent you.

## Before you allow access

- **Verified as** names the domain that controls the app's identity, with the full address of its client ID underneath. If that domain hosts files for many people, such as a code-sharing site, the verified domain alone doesn't tell you who made the app, so check the address. **Unverified app** means OpenReader can't confirm who made it, because apps choose their own names. Allow it only if you just started connecting it.
- A logo appears only beside **Verified as**. Every other app shows the first letter of its name, even if it declares a logo.
- **Returns to** is where your browser goes next.
- **Signed in as** is the account the app will use. Choose **Switch account** if it is the wrong one. The desktop app has one owner, so it skips this.

An app can ask to:

- read your documents, folders, voices and audiobooks,
- add, rename, move and delete your documents and folders,
- generate audiobooks using your speech providers and compute limits,
- see which document you have open, where you are, and text you select,
- move your open reader and play or pause it,
- keep access when you are away, until you disconnect it.

Untick anything you don't want the app to do before you choose **Allow access**. An app that needs it later has to ask again. When you approve a code from another device, you approve everything that device asked for.

Apps can't see provider keys or administer the instance. Audio an app generates counts toward your limits and storage.

## Sharing your reader

When an app can see your reader, an eye button appears in the reader's header. It lists the apps that can see or move the reader. Turn off **Share this document** to keep a document from them on every device: apps can't see it while it's open, it's skipped when they ask what you last read, and they can't open it in your reader. It stays off until you turn it back on.

## Disconnect an app

Go to **Settings → Connected apps** and choose **Disconnect**. It takes effect immediately, and your reader stops sharing with that app.
