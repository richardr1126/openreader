'use client';

import { createOpenAPIPage } from 'fumadocs-openapi/ui';

// Each instance has its own address and the API allows no general cross-origin
// access, so requests cannot be sent from the docs.
export const OpenAPIPage = createOpenAPIPage({ playground: { enabled: false } });
