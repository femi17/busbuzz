import type { Metadata } from 'next';
import { DemoExperience } from '@/components/demo/DemoExperience';

export const metadata: Metadata = {
  title: 'Live demo — BusBuzz',
  description:
    'Enter your school’s address and watch a BusBuzz morning run on your own streets: live bus, parent alerts, driver attendance, school office view.',
  openGraph: {
    title: 'Watch a BusBuzz morning run on your school’s own streets',
    description: 'A three-minute live demo of school bus tracking for Nigerian private schools.',
    url: 'https://busbuzz.com.ng/demo',
    siteName: 'BusBuzz',
  },
};

/**
 * Self-serve demo. Deep links (from outreach) can prefill everything:
 *   /demo?school=Greenfield%20Academy&lat=6.4433&lng=3.4721   → straight to the pin check
 *   /demo?school=Greenfield%20Academy&address=Admiralty%20Way%20Lekki
 */
export default async function DemoPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const q = await searchParams;
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? '';
  const school = one(q.school).slice(0, 80);
  const address = one(q.address).slice(0, 160);
  const lat = Number(one(q.lat));
  const lng = Number(one(q.lng));
  // Nigeria's bounding box — ignore anything else.
  const pos: [number, number] | null =
    Number.isFinite(lat) && Number.isFinite(lng) && lat > 4 && lat < 14 && lng > 2.6 && lng < 14.7 && one(q.lat) !== ''
      ? [lng, lat]
      : null;

  return <DemoExperience initialSchool={school} initialAddress={address} initialPos={pos} />;
}
