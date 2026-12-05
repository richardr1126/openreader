import { getReleaseFeed } from '../../release-feed';

export const revalidate = 3600;

export async function GET() {
  const { browserExtensions } = await getReleaseFeed();
  return Response.json({ browsers: browserExtensions.map(({ browser }) => browser) }, {
    headers: { 'Cache-Control': 'public, max-age=300, s-maxage=3600, stale-while-revalidate=300' },
  });
}
