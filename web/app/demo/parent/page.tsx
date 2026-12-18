import type { Metadata, Viewport } from 'next';
import { ParentLive } from '@/components/demo/ParentLive';

export const metadata: Metadata = {
  title: 'Be the parent — BusBuzz demo',
  description: 'Your phone becomes a parent’s phone for a live BusBuzz demo run.',
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  themeColor: '#0A0E19',
};

/** Opened by scanning the QR code on /demo: /demo/parent?c=<pair code>. */
export default async function DemoParentPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const q = await searchParams;
  const raw = Array.isArray(q.c) ? q.c[0] : q.c;
  const code = (raw ?? '').replace(/[^a-z0-9]/gi, '').slice(0, 16);
  return <ParentLive code={code} />;
}
