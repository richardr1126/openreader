import { llms, loader } from 'fumadocs-core/source';
import { lucideIconsPlugin } from 'fumadocs-core/source/lucide-icons';
import { metaSchema, pageSchema } from 'fumadocs-core/source/schema';
import { defineDocs } from 'fumadocs-mdx/macro';
import { openapi, openapiSource } from './openapi';

const docs = defineDocs({
  dir: 'content/docs',
  docs: {
    schema: pageSchema,
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
  meta: {
    schema: metaSchema,
  },
});

export const source = loader(
  { docs: docs.toFumadocsSource(), openapi: openapiSource },
  {
    baseUrl: '/',
    plugins: [lucideIconsPlugin(), openapi.loaderPlugin()],
  },
);

export const docsLlms = llms(source, {
  renderPage: async (page) => {
    const heading = `# ${page.data.title} (${page.url})`;
    if (page.type === 'docs') return `${heading}\n\n${await page.data.getText('processed')}`;

    const { document: _, operations } = page.data.getOpenAPIPageProps();
    const { paths, components } = page.data.getSchema().bundled;
    const spec = operations?.map(({ path, method }) => ({
      method: method.toUpperCase(),
      path: `/api/v1${path}`,
      ...paths?.[path]?.[method],
    }));
    const json = (value: unknown) => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
    const referenced = referencedComponents(spec, components);
    return [heading, json(spec), ...(referenced ? ['## Components', json(referenced)] : [])].join('\n\n');
  },
});

/** The components an operation refers to, directly or through other components. */
function referencedComponents(root: unknown, components: object | undefined) {
  if (!components) return null;
  const found = new Map<string, unknown>();
  const visit = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string' && value.startsWith('#/components/') && !found.has(value)) {
        const target = value.slice(2).split('/').slice(1).reduce<unknown>(
          (at, part) => (at as Record<string, unknown> | undefined)?.[part.replaceAll('~1', '/').replaceAll('~0', '~')],
          components,
        );
        found.set(value, target);
        visit(target);
      } else visit(value);
    }
  };
  visit(root);
  if (found.size === 0) return null;
  return Object.fromEntries([...found].sort(([a], [b]) => a.localeCompare(b)));
}
