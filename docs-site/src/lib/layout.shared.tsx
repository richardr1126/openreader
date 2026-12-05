import type { BaseLayoutProps } from 'fumadocs-ui/layouts/shared';
import Image from 'next/image';
import icon from '@/app/icon.svg';
import { appName, repoUrl } from './shared';

export function baseOptions(): BaseLayoutProps {
  return {
    nav: {
      title: (
        <>
          <Image src={icon} alt="" width={24} height={24} className="rounded-md" unoptimized />
          <span className="font-semibold">{appName}</span>
          <span className="text-fd-muted-foreground">Docs</span>
        </>
      ),
    },
    githubUrl: repoUrl,
    links: [
      { text: 'App', url: 'https://openreader.richardr.dev', external: true },
      { text: 'Releases', url: `${repoUrl}/releases`, external: true },
    ],
  };
}
