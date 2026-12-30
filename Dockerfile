# Stage 1: extract seaweedfs weed binary (for optional embedded weed mini)
# Keep in step with desktop/runtime-binaries.json. Bootstrap keeps an upgraded data
# directory on the encryption key it already had (see embedded-seaweedfs.mjs).
FROM chrislusf/seaweedfs:4.59 AS seaweedfs-builder
RUN cp "$(command -v weed)" /tmp/weed && \
    wget -qO /tmp/SeaweedFS-LICENSE.txt "https://raw.githubusercontent.com/seaweedfs/seaweedfs/4.59/LICENSE"

# Stage 1b: extract nats-server binary for embedded single-container worker mode.
FROM nats:2.11-alpine AS nats-builder
RUN cp "$(command -v nats-server)" /tmp/nats-server

# Stage 1c: fetch the pinned LGPL ffmpeg, verify its SHA-256, and smoke-test it.
FROM node:26.15.1-slim AS ffmpeg-fetch
COPY packaging /packaging
RUN node /packaging/ffmpeg/fetch.mjs --out /opt/ffmpeg

# Stage 2: build the Next.js app
FROM node:26.15.1-slim AS app-builder

# Install pnpm globally
RUN npm install -g pnpm@12.18.0

# Create app directory
WORKDIR /app

# Copy workspace manifests needed for dependency installation
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
COPY packages/bootstrap/package.json ./packages/bootstrap/package.json
COPY packages/compute-worker/package.json ./packages/compute-worker/package.json
COPY packages/database/package.json ./packages/database/package.json
COPY packages/runtime-config/package.json ./packages/runtime-config/package.json
COPY packages/tts/package.json ./packages/tts/package.json
COPY packages/ui/package.json ./packages/ui/package.json

# Reuse the verified LGPL binary during dependency installation too. The
# development-only ffmpeg-static installer accepts FFMPEG_BIN and otherwise
# downloads a second, unused binary from a separate release host.
COPY --from=ffmpeg-fetch /opt/ffmpeg /opt/ffmpeg
ENV FFMPEG_BIN=/opt/ffmpeg/ffmpeg

# Install dependencies
RUN pnpm install --frozen-lockfile

# Copy project files
COPY . .

# Build the Next.js application
RUN pnpm exec next telemetry disable
RUN AUTH_SECRET=build-placeholder-secret-value-32chars!! BASE_URL=http://localhost:3003 pnpm build
# One layer: pnpm's rebuild relinks the deployed packages, and overlayfs cannot
# rename across the layer that `deploy` wrote.
RUN pnpm --config.inject-workspace-packages=true --filter @openreader/bootstrap deploy /opt/openreader/bootstrap && \
    pnpm --dir /opt/openreader/bootstrap rebuild better-sqlite3
# `pnpm build` above also built the worker to plain JavaScript (dist/); the
# production deploy ships that output without TypeScript tooling.
RUN pnpm --config.inject-workspace-packages=true --filter @openreader/compute-worker deploy --prod /opt/openreader/embedded-compute-worker
# Generate third-party dependency license report plus copied license files.
RUN mkdir -p /app/THIRD_PARTY_LICENSES && \
    pnpm dlx license-checker-rseidelsohn@4.3.0 \
      --production \
      --json \
      --relativeLicensePath \
      --out /app/THIRD_PARTY_LICENSES/licenses.json \
      --files /app/THIRD_PARTY_LICENSES/files


# Stage 3: minimal runtime image
FROM node:26.15.1-slim AS runner

# Add runtime OS dependencies:
# - libreoffice-writer-nogui: required for headless DOCX → PDF conversion
# ffmpeg is the pinned LGPL build from the ffmpeg-fetch stage.
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates libreoffice-writer-nogui && \
    rm -rf /var/lib/apt/lists/*

# App runtime directory
WORKDIR /app

# Copy only the standalone Next runtime and assets.
COPY --from=app-builder /app/.next/standalone ./
COPY --from=app-builder /app/.next/static ./.next/static
COPY --from=app-builder /app/public ./public

# Ship startup orchestration and the embedded worker as independent deployed bundles.
COPY --from=app-builder /opt/openreader/bootstrap /opt/openreader/bootstrap
COPY --from=app-builder /opt/openreader/embedded-compute-worker /opt/openreader/embedded-compute-worker
# Include third-party license report and copied license texts at a stable path in the image.
COPY --from=app-builder /app/THIRD_PARTY_LICENSES /licenses
# Preserve the OpenReader project license and the complete versioned
# application/worker attribution manifest alongside the installed files.
COPY LICENSE /licenses/OpenReader-LICENSE.txt
COPY public/acknowledgements.json /licenses/acknowledgements.json
# Include SeaweedFS license text for the copied weed binary.
COPY --from=seaweedfs-builder /tmp/SeaweedFS-LICENSE.txt /licenses/SeaweedFS-LICENSE.txt
# Include static model notices for runtime-downloaded assets.
COPY --from=app-builder /app/packages/compute-worker/src/inference/pdf/assets/LICENSE.txt /licenses/pp-doclayoutv3-LICENSE.txt

# Copy seaweedfs weed binary for optional embedded local S3.
COPY --from=seaweedfs-builder /tmp/weed /usr/local/bin/weed
RUN chmod +x /usr/local/bin/weed
# LGPL ffmpeg with its LICENSE.txt and SOURCE.txt (provenance and corresponding source).
COPY --from=ffmpeg-fetch /opt/ffmpeg /opt/ffmpeg
ENV FFMPEG_BIN=/opt/ffmpeg/ffmpeg
# Copy nats-server binary for embedded local JetStream.
COPY --from=nats-builder /tmp/nats-server /usr/local/bin/nats-server
RUN chmod +x /usr/local/bin/nats-server

# Include OpenAI Whisper license text for runtime-downloaded ONNX artifacts.
COPY --from=app-builder /app/packages/compute-worker/src/inference/whisper/assets/LICENSE.txt /licenses/openai-whisper-LICENSE.txt
# Kokoro-82M, Misaki and letter-to-sound notices for the local Kokoro provider's runtime downloads.
COPY --from=app-builder /app/packages/compute-worker/src/inference/kokoro/assets/LICENSE.txt /licenses/kokoro-82m-misaki-LICENSE.txt

# Match the app's historical container port now that standalone server.js
# is started directly instead of `next start -p 3003`.
ENV PORT=3003
# Docker supplies its container ID through HOSTNAME. Next standalone otherwise
# binds only to that interface, so the embedded worker cannot reach the app's
# loopback credential broker. Bind the app on every container interface while
# BASE_URL continues to define its public authentication origin.
ENV HOSTNAME=0.0.0.0
# The embedded worker serves playback audio straight to browsers. Its default
# loopback bind is unreachable through a published container port, so listen on
# every container interface. Nothing is exposed unless the operator publishes
# 8081, and playback URLs stay HMAC-signed.
ENV COMPUTE_WORKER_HOST=0.0.0.0

# Expose the app port and the embedded worker's playback port
EXPOSE 3003 8081

# Start the application
ENTRYPOINT ["node", "/opt/openreader/bootstrap/src/cli.mjs", "--"]
CMD ["node", "server.js"]
