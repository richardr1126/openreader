import { REQUIRED_WORKER_READBACK_KEYS, WORKER_SETTING_KEYS } from '@openreader/runtime-config/compute-limit-broker';
import type { ComputeWorkerRouteContext } from '../route-context';

const settingsFields = Object.fromEntries(WORKER_SETTING_KEYS.map(key => [key, { type: 'integer', minimum: 1 }]));

export function registerWorkerSettingsRoute({ app, getWorkerSettings }: ComputeWorkerRouteContext): void {
  app.get('/v1/worker-settings', {
    schema: {
      security: [{ bearerAuth: [] }],
      response: {
        200: {
          type: 'object',
          required: ['values', 'overrides'],
          properties: {
            values: { type: 'object', required: REQUIRED_WORKER_READBACK_KEYS, properties: settingsFields },
            overrides: { type: 'object', properties: settingsFields },
          },
        },
      },
    },
  }, async (_, reply) => reply.header('Cache-Control', 'no-store').send(getWorkerSettings()));
}
