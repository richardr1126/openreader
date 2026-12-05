import {
  DocsBody,
  DocsDescription,
  DocsPage,
  DocsTitle,
  MarkdownCopyButton,
  ViewOptionsPopover,
} from 'fumadocs-ui/layouts/notebook/page';
import { SquarePen } from 'lucide-react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getMDXComponents } from '@/components/mdx';
import { OpenAPIPage } from '@/components/openapi-page';
import { getMarkdownUrl, getPageImageUrl, repoUrl, siteUrl } from '@/lib/shared';
import { source } from '@/lib/source';

type Props = PageProps<'/[[...slug]]'>;

/** Separates the previous and next links from the page content. */
const pageFooterClass = 'mt-6 border-t pt-8';

async function getPage(props: Props) {
  const page = source.getPage((await props.params).slug);
  if (!page) notFound();
  return page;
}

export default async function Page(props: Props) {
  const page = await getPage(props);
  const markdownUrl = getMarkdownUrl(page);

  if (page.type === 'openapi') {
    return (
      <DocsPage full footer={{ className: pageFooterClass }}>
        <DocsTitle>{page.data.title}</DocsTitle>
        <DocsBody>
          <OpenAPIPage {...page.data.getOpenAPIPageProps()} />
        </DocsBody>
      </DocsPage>
    );
  }

  const MDX = page.data.body;
  const sourceUrl = `${repoUrl}/blob/main/docs-site/content/docs/${encodeURI(page.path)}`;
  const editLink = (
    <a
      href={sourceUrl.replace('/blob/', '/edit/')}
      target="_blank"
      rel="noreferrer noopener"
      className="mt-4 mb-3 flex items-center gap-1.5 border-t pt-4 text-sm text-fd-muted-foreground transition-colors hover:text-fd-accent-foreground"
    >
      <SquarePen className="size-3.5" />
      Edit this page
    </a>
  );

  return (
    <DocsPage
      toc={page.data.toc}
      full={page.data.full}
      tableOfContent={{ footer: editLink }}
      tableOfContentPopover={{ footer: editLink }}
      footer={{ className: pageFooterClass }}
    >
      <DocsTitle>{page.data.title}</DocsTitle>
      <DocsDescription className="mb-0">{page.data.description}</DocsDescription>
      <div className="flex flex-row items-center gap-2 border-b pb-6">
        <MarkdownCopyButton markdownUrl={markdownUrl} />
        <ViewOptionsPopover markdownUrl={markdownUrl} githubUrl={sourceUrl} />
      </div>
      <DocsBody>
        <MDX components={getMDXComponents()} />
      </DocsBody>
    </DocsPage>
  );
}

export function generateStaticParams() {
  return source.generateParams();
}

export const dynamicParams = false;

export async function generateMetadata(props: Props): Promise<Metadata> {
  const page = await getPage(props);
  const { title, description } = page.data;
  return {
    title: page.url === '/' ? { absolute: 'OpenReader Docs' } : title,
    description,
    alternates: {
      canonical: new URL(page.url, siteUrl),
      types: { 'text/markdown': getMarkdownUrl(page) },
    },
    openGraph: { title, description, images: getPageImageUrl(page).url },
  };
}
