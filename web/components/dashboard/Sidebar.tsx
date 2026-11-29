'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  BarChart3,
  LayoutDashboard,
  MapPin,
  Bus,
  Route as RouteIcon,
  GraduationCap,
  Users,
  FileText,
  Settings,
  School,
  ChevronRight,
  UserCheck,
  Menu,
  X,
  type LucideIcon,
} from 'lucide-react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { LiveStatusWidget } from './LiveStatusWidget';
import { createClient } from '@/lib/supabase';
import { isMapHome, OPEN_NAV_EVENT } from './DashboardShell';

type NavItem = {
  label: string;
  href: string | null;
  icon: LucideIcon;
};

export function Sidebar({
  schoolName,
  schoolLogoUrl,
  adminName,
  userRole,
}: {
  schoolName: string;
  schoolLogoUrl?: string | null;
  adminName: string;
  userRole: string;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  // Full-screen map home: no rail/top bar; the drawer opens from the map's menu button.
  const mapHome = isMapHome(pathname, userRole);
  const drawerOnly = mapHome ? '' : 'lg:hidden ';

  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_NAV_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_NAV_EVENT, onOpen);
  }, []);

  // Close the mobile drawer whenever the route changes (covers taps on nav
  // items, the Settings link, and sign-out all in one place).
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  // Dismiss the open drawer on Escape.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  // The super admin's world is cross-school: overview, the schools registry,
  // and settings. Everything else (drivers, buses, routes, students, live map,
  // users, reports) is a single school's operational view — school admin only.
  const navItems: NavItem[] =
    userRole === 'SUPER_ADMIN'
      ? [
          { label: 'Dashboard', href: '/dashboard', icon: LayoutDashboard },
          { label: 'Schools', href: '/dashboard/schools', icon: School },
          { label: 'Analytics', href: '/dashboard/analytics', icon: BarChart3 },
          { label: 'Settings', href: '/dashboard/settings', icon: Settings },
        ]
      : [
          { label: 'Dashboard', href: '/dashboard', icon: LayoutDashboard },
          { label: 'Drivers', href: '/dashboard/drivers', icon: UserCheck },
          { label: 'Buses', href: '/dashboard/buses', icon: Bus },
          { label: 'Routes', href: '/dashboard/routes', icon: RouteIcon },
          { label: 'Students', href: '/dashboard/students', icon: GraduationCap },
          { label: 'Live Map', href: '/dashboard/live', icon: MapPin },
          { label: 'Users', href: '/dashboard/users', icon: Users },
          { label: 'Reports', href: '/dashboard/reports', icon: FileText },
          { label: 'Settings', href: '/dashboard/settings', icon: Settings },
        ];

  async function handleSignOut() {
    const supabase = createClient();
    await supabase.auth.signOut();
    router.push('/login');
    router.refresh();
  }

  const initials = adminName
    .split(' ')
    .map((n) => n[0]?.toUpperCase() ?? '')
    .slice(0, 2)
    .join('');

  // The rail's inner content, shared verbatim between the fixed desktop rail
  // and the mobile slide-in drawer so both stay in lockstep.
  const railBody = (
    <>
      {/* danfo livery rail */}
      <div className="h-1 hazard-stripe shrink-0" />

      {/* Logo area */}
      <div className="px-4 pt-5 pb-5 border-b border-white/[0.07]">
        <div className="flex items-center gap-2.5">
          <span className="flex items-center justify-center w-7 h-7 rounded-full bg-amber text-night shrink-0 shadow-[0_0_0_1px_rgba(255,201,0,0.35)]">
            <Bus size={15} strokeWidth={2.4} />
          </span>
          <span className="font-mono font-semibold tracking-tight text-[17px] text-white">
            Bus<span className="text-amber">Buzz</span>
          </span>
        </div>
        <div className="flex items-center gap-2 mt-2.5">
          {schoolLogoUrl && (
            /* eslint-disable-next-line @next/next/no-img-element -- external, school-supplied URL */
            <img
              src={schoolLogoUrl}
              alt=""
              className="h-5 w-5 shrink-0 rounded-[4px] object-cover border border-white/10"
            />
          )}
          <p className="font-mono text-[10px] font-semibold text-white/35 uppercase tracking-[0.16em] truncate">
            {schoolName}
          </p>
        </div>
      </div>

      {/* Nav items */}
      <nav className="flex-1 overflow-y-auto py-3">
        {navItems.map((item) => {
          const Icon = item.icon;
          const isActive =
            item.href !== null &&
            (pathname === item.href ||
              (item.href !== '/dashboard' && pathname.startsWith(item.href)));

          if (item.href === null) {
            return (
              <div
                key={item.label}
                className="flex items-center gap-3 px-3 py-2.5 rounded-[var(--radius-btn)] mx-2 opacity-30 cursor-not-allowed"
                title={`${item.label} (coming soon)`}
              >
                <Icon size={17} strokeWidth={1.75} className="text-white/60" />
                <span className="text-[13px] font-medium text-white/60 truncate">
                  {item.label}
                </span>
              </div>
            );
          }

          return (
            <Link
              key={item.label}
              href={item.href}
              className={`group relative flex items-center gap-3 px-3 py-2.5 rounded-[var(--radius-btn)] mx-2 mb-0.5 transition-colors duration-150 ${
                isActive
                  ? 'bg-white/[0.07] text-white'
                  : 'text-white/50 hover:text-white/85 hover:bg-white/[0.04]'
              }`}
            >
              {/* route-stop marker for the active screen */}
              <span
                className={`absolute left-0 top-1/2 -translate-y-1/2 h-5 w-[3px] rounded-r-full transition-opacity duration-150 ${
                  isActive ? 'bg-amber opacity-100' : 'opacity-0'
                }`}
                aria-hidden
              />
              <Icon
                size={17}
                strokeWidth={1.75}
                className={isActive ? 'text-amber' : 'text-white/45 group-hover:text-white/70'}
              />
              <span className="text-[13px] font-medium truncate">{item.label}</span>
            </Link>
          );
        })}
      </nav>

      {/* Live status widget */}
      <div className="mx-3 mb-3">
        <LiveStatusWidget />
      </div>

      {/* User section */}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className="px-4 py-4 border-t border-white/[0.07] flex items-center gap-3 w-full text-left hover:bg-white/[0.04] transition-colors duration-150 focus:outline-none focus-visible:bg-white/[0.06]"
          >
            <div className="w-8 h-8 rounded-full bg-amber flex items-center justify-center shrink-0">
              <span className="text-[12px] font-bold text-night leading-none">
                {initials || 'A'}
              </span>
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-[13px] font-medium text-white truncate">{adminName}</p>
              <p className="font-mono text-[10px] text-white/35 uppercase tracking-[0.12em] mt-0.5">
                {userRole === 'SUPER_ADMIN' ? 'Super admin' : 'Admin'}
              </p>
            </div>
            <ChevronRight size={14} className="text-white/35 shrink-0" />
          </button>
        </DropdownMenu.Trigger>

        <DropdownMenu.Portal>
          <DropdownMenu.Content
            side="top"
            align="start"
            sideOffset={4}
            className="z-[60] min-w-[180px] bg-night-2 rounded-[var(--radius-btn)] shadow-[0_16px_40px_-12px_rgba(0,0,0,0.7)] border border-white/10 py-1 outline-none"
          >
            <DropdownMenu.Item asChild>
              <Link
                href="/dashboard/settings"
                className="flex items-center px-3 py-2 text-[13px] font-medium text-white/80 hover:bg-white/[0.06] hover:text-white cursor-pointer outline-none rounded-sm mx-1"
              >
                Settings
              </Link>
            </DropdownMenu.Item>
            <DropdownMenu.Separator className="h-px bg-white/10 my-1" />
            <DropdownMenu.Item asChild>
              <button
                type="button"
                onClick={handleSignOut}
                className="w-full flex items-center px-3 py-2 text-[13px] font-medium text-[#F87171] hover:bg-white/[0.06] cursor-pointer outline-none rounded-sm mx-1"
              >
                Sign out
              </button>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </>
  );

  return (
    <>
      {/* Desktop rail — fixed, always visible from lg up (not on the map home) */}
      {!mapHome && (
      <aside className="hidden lg:flex fixed left-0 top-0 h-screen w-[220px] flex-col bg-night border-r border-white/[0.06] z-40">
        {railBody}
      </aside>
      )}

      {/* Mobile top bar — holds the brand and the hamburger */}
      {!mapHome && (
      <header className="lg:hidden fixed top-0 left-0 right-0 h-14 z-30 flex items-center justify-between bg-night border-b border-white/[0.07] pl-4 pr-2">
        <div className="flex items-center gap-2.5">
          <span className="flex items-center justify-center w-7 h-7 rounded-full bg-amber text-night shrink-0 shadow-[0_0_0_1px_rgba(255,201,0,0.35)]">
            <Bus size={15} strokeWidth={2.4} />
          </span>
          <span className="font-mono font-semibold tracking-tight text-[17px] text-white">
            Bus<span className="text-amber">Buzz</span>
          </span>
        </div>
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Open navigation menu"
          aria-expanded={open}
          aria-controls="mobile-nav"
          className="flex items-center justify-center w-11 h-11 rounded-[var(--radius-btn)] text-white/70 hover:text-white hover:bg-white/[0.06] transition-colors duration-150 focus:outline-none focus-visible:bg-white/[0.08]"
        >
          <Menu size={22} strokeWidth={2} />
        </button>
      </header>
      )}

      {/* Mobile drawer backdrop */}
      <div
        className={`${drawerOnly}fixed inset-0 z-40 bg-black/60 transition-opacity duration-200 motion-reduce:transition-none ${
          open ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        onClick={() => setOpen(false)}
        aria-hidden
      />

      {/* Mobile drawer panel */}
      <aside
        id="mobile-nav"
        role="dialog"
        aria-modal="true"
        aria-label="Navigation menu"
        className={`${drawerOnly}fixed left-0 top-0 h-screen w-[264px] max-w-[82%] flex flex-col bg-night border-r border-white/[0.06] z-50 transition-transform duration-200 ease-out motion-reduce:transition-none ${
          open ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <button
          type="button"
          onClick={() => setOpen(false)}
          aria-label="Close navigation menu"
          className="absolute top-3 right-3 z-10 flex items-center justify-center w-9 h-9 rounded-[var(--radius-btn)] text-white/60 hover:text-white hover:bg-white/[0.08] transition-colors duration-150 focus:outline-none focus-visible:bg-white/[0.1]"
        >
          <X size={18} strokeWidth={2} />
        </button>
        {railBody}
      </aside>
    </>
  );
}
