import { getManifest, getRelease } from '@/lib/releases';

export const revalidate = 600;

// Nothing is built ahead, so a build needs no GitHub access. Each file is then
// cached, and a failed refresh keeps serving the last good copy.
export function generateStaticParams() {
  return [];
}

export async function GET(_req: Request, { params }: RouteContext<'/changelog/[...path]'>) {
  const { path } = await params;
  const file = path.join('/');
  const body = file === 'manifest.json' ? await getManifest() : await getRelease(`changelog/${file}`);
  // Instances on other origins fetch these files from the browser.
  const headers = { 'Access-Control-Allow-Origin': '*' };
  return body ? Response.json(body, { headers }) : new Response(null, { status: 404, headers });
}
