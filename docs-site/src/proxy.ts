import { isMarkdownPreferred } from 'fumadocs-core/negotiation';
import { type NextRequest, NextResponse } from 'next/server';

/** Docs pages answer with Markdown when the client prefers it. */
export default function proxy(request: NextRequest) {
  if (!isMarkdownPreferred(request)) return NextResponse.next();

  const { pathname } = request.nextUrl;
  const path = pathname === '/' ? '/index' : pathname.replace(/\/$/, '');
  return NextResponse.rewrite(new URL(`${path}.md`, request.nextUrl), {
    // this URL has two representations, selected by `Accept`
    headers: { Vary: 'Accept' },
  });
}

// Pages only: no framework assets, route handlers or files.
export const config = {
  matcher: ['/((?!_next/|api/|og/|llms\\.mdx/|changelog/|.*\\.[a-z0-9]+$).*)'],
};
