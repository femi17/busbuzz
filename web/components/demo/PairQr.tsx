'use client';

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

/** QR code for /demo/parent?c=<code>, drawn client-side. */
export function PairQr({ code, size = 112 }: { code: string; size?: number }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const url = `${window.location.origin}/demo/parent?c=${code}`;
    QRCode.toDataURL(url, { margin: 1, width: size * 2, color: { dark: '#0A0E19', light: '#FFFFFF' } }).then(
      (d) => live && setSrc(d),
      () => {},
    );
    return () => {
      live = false;
    };
  }, [code, size]);

  return (
    <div className="shrink-0 rounded-xl bg-white p-1.5" style={{ width: size + 12, height: size + 12 }}>
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element -- a data: URL, nothing to optimise
        <img src={src} width={size} height={size} alt="QR code: scan with your phone to be the parent" />
      ) : (
        <div className="h-full w-full animate-pulse rounded-lg bg-black/10" />
      )}
    </div>
  );
}
