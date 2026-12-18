import type { ServerResponse } from 'node:http';
import type { ComputeWorkerRouteContext } from './route-context';
import { createPlaybackSessionController } from './playback/session-controller';
import { createPlaybackSessionReadModel } from './playback/session-read-model';
import {
  registerAccountExportRoutes,
} from './routes/account-exports';
import { registerCleanupRoutes } from './routes/cleanup';
import {
  registerDocumentJobRoutes,
  registerDocumentResolutionRoutes,
} from './routes/document-jobs';
import { registerHealthRoutes } from './routes/health';
import { registerOperationRoutes } from './routes/operations';
import { registerEmailDeliveryRoutes } from './routes/email-deliveries';
import { registerModelRoutes } from './routes/models';
import { registerMaintenanceRoutes } from './routes/maintenance';
import { registerPlaybackAudioRoutes } from './routes/playback/audio';
import { registerPlaybackCapabilitiesRoute } from './routes/playback/capabilities';
import {
  registerPlaybackExportJobRoutes,
  registerPlaybackExportRoutes,
  registerPlaybackExportSessionRoutes,
} from './routes/playback/exports';
import {
  registerPlaybackJobRoutes,
  registerPlaybackSessionRoutes,
} from './routes/playback/sessions';
import { registerVoicePreviewRoutes } from './routes/playback/voice-preview';
import { registerReaderPresenceRoutes } from './routes/reader-presence';
import { registerWorkerSettingsRoute } from './routes/worker-settings';

export type { ComputeWorkerRouteDeps } from './route-context';

/** Composition root for the compute worker's domain-owned route registrars. */
export function registerComputeWorkerRoutes(context: ComputeWorkerRouteContext) {
  const playbackReadModel = createPlaybackSessionReadModel({
    storage: context.storage,
    playbackStorage: context.playbackStorage,
    logger: context.app.log,
  });
  const playbackController = createPlaybackSessionController(context, playbackReadModel);

  registerHealthRoutes(context);
  registerWorkerSettingsRoute(context);
  registerPlaybackExportRoutes(context);
  registerPlaybackSessionRoutes(context, playbackReadModel, playbackController);
  registerPlaybackExportSessionRoutes(context, playbackReadModel);
  const cleanup = registerCleanupRoutes(context, playbackReadModel);
  registerPlaybackAudioRoutes(context, playbackReadModel, playbackController);
  registerPlaybackCapabilitiesRoute(context);
  registerDocumentJobRoutes(context);
  registerPlaybackJobRoutes(context, playbackController);
  registerVoicePreviewRoutes(context);
  registerAccountExportRoutes(context);
  registerEmailDeliveryRoutes(context);
  registerModelRoutes(context);
  registerMaintenanceRoutes(context);
  registerPlaybackExportJobRoutes(context);
  registerDocumentResolutionRoutes(context);
  // Fastify waits for active HTTP responses, but these hijacked connections
  // can stay open indefinitely. Disconnect only worker-owned event streams
  // before server.close waits; normal requests still get to finish.
  const eventStreams = new Set<() => void>();
  let closingEventStreams = false;
  const trackEventStream = (stream: ServerResponse, close: () => void): boolean => {
    const disconnect = () => {
      stream.destroy();
      close();
    };
    if (closingEventStreams) {
      disconnect();
      return false;
    }
    eventStreams.add(disconnect);
    stream.once('close', () => eventStreams.delete(disconnect));
    return true;
  };
  context.app.addHook('preClose', async () => {
    closingEventStreams = true;
    for (const disconnect of eventStreams) disconnect();
    eventStreams.clear();
  });
  registerOperationRoutes(context, trackEventStream);
  if (context.readerPresence) registerReaderPresenceRoutes(context, context.readerPresence, trackEventStream);
  return cleanup;
}
