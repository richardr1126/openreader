---
title: Compute Worker
description: Run the compute worker as its own service, for Vercel or a dedicated compute host.
---

The compute worker does OpenReader's heavy work: speech generation, word timing, PDF layout analysis, previews, DOCX conversion, audiobook and account exports, and account email. It also serves playback audio directly to browsers.

Docker, `pnpm dev`/`pnpm start` and the desktop app run the worker inside OpenReader, so you only need this page to run it separately: on [Vercel](./vercel-deployment), where it cannot run inside the app, or on a dedicated compute host.

Image: `ghcr.io/richardr1126/openreader-compute-worker:latest`. Deploy the same version as the app.

## What it needs

- **NATS JetStream** for its job queue, with both file and memory storage available. Only the worker connects to it, so it can stay on a private network.
- **The same object storage as the app.** The embedded SeaweedFS cannot be shared, so use an S3-compatible bucket.
- **A route to the app** to fetch provider keys, and a **public address** browsers can load audio from.
- **Network access to your TTS providers.** The worker makes the speech requests, so a self-hosted provider must be reachable from the worker's host (see [provider addresses](../configure/tts-providers#self-hosted-provider-addresses)).

The worker never connects to the database and never receives `AUTH_SECRET`.

## Shared values

Generate each once (for example with `openssl rand -base64 32`) and set the same value on both the app and the worker:

| Variable | Used for |
| --- | --- |
| `COMPUTE_WORKER_TOKEN` | The app's requests to the worker. |
| `COMPUTE_CREDENTIAL_BROKER_TOKEN` | The worker's requests to the app for provider keys. |
| `TTS_PLAYBACK_TOKEN_SECRET` | Signing the short-lived audio links browsers use. |

None of them is ever sent to browsers.

## Worker settings

```env
COMPUTE_WORKER_TOKEN=<shared>
COMPUTE_CREDENTIAL_BROKER_URL=https://reader.example.com/api/internal/compute/tts-credentials
COMPUTE_CREDENTIAL_BROKER_TOKEN=<shared>
TTS_PLAYBACK_TOKEN_SECRET=<shared>

NATS_URL=nats://nats.example.com:4222
# NATS_CREDS=<contents of a .creds file>, or NATS_CREDS_FILE=/path/to/user.creds

S3_BUCKET=<same as the app>
S3_REGION=<same as the app>
S3_ACCESS_KEY_ID=<same as the app>
S3_SECRET_ACCESS_KEY=<same as the app>
S3_INTERNAL_ENDPOINT=<the same storage, at an address the worker can reach>
# S3_FORCE_PATH_STYLE and S3_PREFIX: same as the app

LOG_FORMAT=json
COMPUTE_LOG_LEVEL=info
```

The worker listens on `PORT` (default `8081`); most platforms set it for you. Timeouts, queue sizes, model download mirrors and model prewarming have defaults that rarely need changing; see [Environment Variables](../reference/environment-variables#compute-worker-and-model-configuration).

## App settings

```env
COMPUTE_WORKER_URL=https://worker.example.com
COMPUTE_WORKER_TOKEN=<shared>
COMPUTE_CREDENTIAL_BROKER_TOKEN=<shared>
TTS_PLAYBACK_TOKEN_SECRET=<shared>
# Only if browsers reach the worker at a different address:
# COMPUTE_WORKER_PUBLIC_URL=https://worker-public.example.com
```

Once `COMPUTE_WORKER_URL` is set, the app no longer starts an embedded worker. If the worker is down, playback and document processing fail until it is back.

If the app is served over HTTPS, the worker's public address must be HTTPS too, or browsers block the audio.

## Railway

1. Create a NATS service from the official `nats:alpine` image, with a volume mounted at `/data` and public networking off. In its configuration, enable JetStream with `store_dir: "/data"` so queued work stays on the volume, and set `listen: "[::]:4222"` so it accepts connections on Railway's IPv6 private network. To supply the configuration, store it base64-encoded in a service variable named `NATS_CONFIG_B64` and set this start command:

   ```sh
   /bin/sh -c "echo $NATS_CONFIG_B64 | base64 -d > /tmp/nats.conf && exec nats-server -c /tmp/nats.conf"
   ```

2. Create a service from the worker image in the same project and environment, and turn on public networking.
3. Set the [worker settings](#worker-settings) above, with `NATS_URL` at the NATS service's private address, such as `nats://nats.railway.internal:4222`. If your server uses JWT authentication, put the contents of a user `.creds` file in `NATS_CREDS`, or mount the file and set `NATS_CREDS_FILE` to its path.
4. Set `COMPUTE_WORKER_URL=https://<railway-worker-domain>` on the app.

For a NATS cluster, run at least three servers, each as its own service with its own empty volume. Give each a unique `server_name`, and give all of them the same `cluster` block: one cluster name, `listen: "[::]:6222"`, and `routes` to every server's private address. Then list their client addresses in `NATS_URL` separated by commas, and set `COMPUTE_NATS_REPLICAS=3` so queued work survives losing a server.

Adding a `cluster` block to a standalone server does not migrate its existing streams. To move them, stop the worker, back up every stream except `KV_OPENREADER_READER_PRESENCE` (short-lived reader state kept only in memory, which the worker recreates), restore each into the new cluster with three replicas (`nats stream restore --replicas 3`), and check the replica counts. Keep the worker stopped until it points at the new cluster.

Workers stay connected to NATS so they can pick up work queued by another replica. To let a worker on Railway sleep, set `COMPUTE_NATS_DISCONNECT_WHEN_IDLE=true`. It disconnects after two idle minutes and reconnects on the next incoming request. Keep at least one worker connected if jobs must recover without an incoming request.

## Health checks

- `GET /health/live` returns `{ "ok": true }` while the process is running.
- `GET /health/ready` also reports `natsConnected`.

After deploying, open **Settings → Admin → Maintenance** in the app. The system check confirms the app can reach the worker and that your browser can load its audio.
