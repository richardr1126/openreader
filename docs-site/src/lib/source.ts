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
    const { paths } = page.data.getSchema().bundled;
    const spec = operations?.map(({ path, method }) => ({
      method: method.toUpperCase(),
      path: `/api/v1${path}`,
      ...paths?.[path]?.[method],
    }));
    return `${heading}\n\n\`\`\`json\n${JSON.stringify(spec, null, 2)}\n\`\`\``;
  },
});
