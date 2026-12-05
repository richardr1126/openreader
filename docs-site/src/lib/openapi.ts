import { readFile } from 'node:fs/promises';
import { createOpenAPI } from 'fumadocs-openapi/server';

// Written by the app's Vitest suite from `src/lib/server/api/openapi.ts`.
async function loadSpec() {
  const spec = JSON.parse(await readFile('./generated/openapi.json', 'utf8'));
  // An instance serves its spec with a relative server; examples need an address.
  spec.servers = [{ url: 'https://reader.example/api/v1' }];
  // Third-party clients use OAuth, so show it before the web app's cookies.
  for (const item of Object.values<Record<string, { security?: Record<string, unknown>[] }>>(spec.paths)) {
    for (const operation of Object.values(item)) {
      operation.security?.sort((a, b) => Number('oauth' in b) - Number('oauth' in a));
    }
  }
  return spec;
}

export const openapi = createOpenAPI({ input: { openreader: loadSpec } });

const kebab = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

export const openapiSource = await openapi.staticSource({
  baseDir: '(api)/reference/api',
  per: 'operation',
  groupBy: 'tag',
  name(output) {
    if (output.type !== 'operation') return kebab(output.item.name);
    const operation = this.document.paths?.[output.item.path]?.[output.item.method];
    return kebab(operation?.operationId ?? `${output.item.method}-${output.item.path}`);
  },
});
