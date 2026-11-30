"use client";

import { useEffect, useRef, useState } from "react";
import LoginMap from "./LoginMap";
import styles from "./onboarding.module.css";

/**
 * Sign-in layout: the live-map backdrop fills the screen (under the status
 * bar, like the Track screen) and the sign-in card sits at the bottom. The
 * card's height is measured so the demo route stays framed above it.
 */
export default function LoginShell({ children }: { children: React.ReactNode }) {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const [inset, setInset] = useState(360);

  useEffect(() => {
    const el = sheetRef.current;
    if (!el) return;
    const measure = () => setInset(Math.round(el.getBoundingClientRect().height));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  return (
    <main className={styles.screen}>
      <LoginMap insetBottom={inset} />

      <div className={styles.brandPill}>
        <svg width="22" height="16" viewBox="0 0 32 24" aria-hidden="true">
          <rect x="0" y="0" width="32" height="19" rx="4" fill="#F4B01A" />
          <rect x="4" y="4" width="8" height="7" rx="1.5" fill="#1A1712" />
          <rect x="15" y="4" width="8" height="7" rx="1.5" fill="#1A1712" />
          <rect x="25" y="4" width="4" height="7" rx="1" fill="#1A1712" />
          <circle cx="9" cy="20" r="3.4" fill="#1A1712" stroke="#F4B01A" strokeWidth="1.2" />
          <circle cx="23" cy="20" r="3.4" fill="#1A1712" stroke="#F4B01A" strokeWidth="1.2" />
        </svg>
        BUSBUZZ
      </div>

      <div className={styles.sheet} ref={sheetRef}>
        {children}
      </div>
    </main>
  );
}
