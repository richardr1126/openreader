import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { publicApiSpec } from '@/lib/server/api/openapi';
import { GET } from '@/app/api/v1/openapi.json/route';
import { schemaProblems } from './support/openapi-schema';

test('the published specification covers every implemented v1 method and no deleted routes', async () => {
  const root = path.resolve(import.meta.dirname, '../../src/app/api/v1');
  const actual: string[] = [];
  function visit(directory: string) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(filename);
      else if (entry.name === 'route.ts') {
        const route = '/' + path.relative(root, directory).replaceAll(path.sep, '/').replace(/\[([^\]]+)\]/g, '{$1}');
        for (const match of readFileSync(filename, 'utf8').matchAll(/export (?:async )?function (GET|POST|PUT|PATCH|DELETE)\(/g)) actual.push(`${match[1]} ${route}`);
      }
    }
  }
  visit(root);
  const documented = Object.entries(publicApiSpec.paths).flatMap(([route, operations]) => Object.keys(operations)
    .filter(method => ['get', 'post', 'put', 'patch', 'delete'].includes(method)).map(method => `${method.toUpperCase()} ${route}`));
  expect(documented.sort()).toEqual(actual.sort());
  const response = await GET();
  expect(response.status).toBe(200); expect(await response.json()).toEqual(publicApiSpec);
});

test('all schema references resolve and operation IDs are unique', () => {
  const names = Object.keys(publicApiSpec.components.schemas);
  const ids: string[] = [];
  function visit(value: unknown) {
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (typeof record.$ref === 'string') expect(names).toContain(record.$ref.replace('#/components/schemas/', ''));
    if (typeof record.operationId === 'string') ids.push(record.operationId);
    Object.values(record).forEach(visit);
  }
  visit(publicApiSpec);
  expect(new Set(ids).size).toBe(ids.length);
  expect(publicApiSpec.components.securitySchemes.oauth.flows.authorizationCode.scopes).toHaveProperty('documents:read');
});

test('the response checker notices a response that breaks the specification', () => {
  expect(schemaProblems(publicApiSpec.components.schemas.Error, { error: { code: 'X' } })).toEqual(['$.error.message: missing']);
  expect(schemaProblems(publicApiSpec.components.schemas.Document, { status: 'done' })).toContain('$.status: "done" is not in the enum');
  expect(schemaProblems({ anyOf: [{ type: 'null' }, { type: 'number' }] }, 'x')).toEqual(['$: matches no anyOf branch']);
});

test('the sentence bookmark request rejects highlight-only fields, even when null', () => {
  const { requestBody } = publicApiSpec.paths['/documents/{id}/bookmarks'].post as unknown as {
    requestBody: { content: { 'application/json': { schema: Record<string, unknown> } } };
  };
  const { schema } = requestBody.content['application/json'];
  const bookmark = { segmentKey: 'key', segmentOrdinal: 0, snippet: 'A sentence.' };
  expect(schemaProblems(schema, bookmark)).toEqual([]);
  for (const field of ['endSegmentKey', 'endSegmentOrdinal', 'startOffset', 'endOffset', 'sourceTexts']) {
    expect(schemaProblems(schema, { ...bookmark, [field]: null })).not.toEqual([]);
  }
});

test('document statuses and upload fields match what the server sends and accepts', () => {
  const { requestBody } = publicApiSpec.paths['/uploads'].post as unknown as { requestBody: { content: { 'application/json': { schema: { properties: Record<string, { minimum?: number }> } } } } };
  const uploads = requestBody.content['application/json'].schema;
  expect(uploads.properties.size.minimum).toBe(1);
  expect(uploads.properties).not.toHaveProperty('contentType');
  expect(JSON.stringify(publicApiSpec.components.schemas.Document)).toContain('not_started');
});

test('every operation has a description and a declared tag, and request examples match their schemas', () => {
  const declared = publicApiSpec.tags.map(({ name }) => name as string);
  type Operation = { operationId?: string; tags?: string[]; description?: string; requestBody?: { content: Record<string, { schema: Record<string, unknown>; examples?: Record<string, { value: unknown }> }> } };
  for (const item of Object.values(publicApiSpec.paths)) {
    for (const operation of Object.values(item) as Operation[]) {
      if (!operation.operationId) continue;
      expect(operation.description, operation.operationId).toBeTruthy();
      expect(declared, operation.operationId).toContain(operation.tags?.[0]);
      for (const { schema, examples } of Object.values(operation.requestBody?.content ?? {})) {
        for (const [name, { value }] of Object.entries(examples ?? {})) expect(schemaProblems(schema, value), `${operation.operationId} ${name}`).toEqual([]);
      }
    }
  }
});

// The docs site builds from this file. To rewrite it:
// pnpm vitest run tests/unit/public-api-openapi.vitest.spec.ts -u
test('the specification the docs site builds from is current', async () => {
  await expect(`${JSON.stringify(publicApiSpec, null, 2)}\n`).toMatchFileSnapshot('../../docs-site/generated/openapi.json');
});
