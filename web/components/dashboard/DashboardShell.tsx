'use client';

import { usePathname } from 'next/navigation';
import { WhatsAppButton } from './WhatsAppButton';

/**
 * The school admin's home is a full-screen map (like Loota's play page): no
 * rail, no top bar, no page padding. Everything else floats on the map, and
 * the navigation opens as a drawer from the map's menu button.
 */
export const OPEN_NAV_EVENT = 'bb:open-nav';

export function isMapHome(pathname: string | null, role: string): boolean {
  return role !== 'SUPER_ADMIN' && pathname === '/dashboard';
}

export function openNav() {
  window.dispatchEvent(new Event(OPEN_NAV_EVENT));
}

export function DashboardShell({ userRole, children }: { userRole: string; children: React.ReactNode }) {
  const mapHome = isMapHome(usePathname(), userRole);
  return (
    <>
      <main
        className={
          mapHome
            ? 'flex-1 h-dvh overflow-hidden bg-canvas'
            : 'ml-0 lg:ml-[220px] flex-1 overflow-y-auto min-h-screen bg-canvas p-4 pt-[70px] lg:p-6 lg:pt-6'
        }
      >
        {children}
      </main>
      {!mapHome && <WhatsAppButton />}
    </>
  );
}
