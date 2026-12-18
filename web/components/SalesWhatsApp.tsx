'use client';

import type { ReactNode } from 'react';
import { track } from '@vercel/analytics';

/** Sales line (Femi). Separate from the dashboard's support number. */
export const SALES_WHATSAPP = process.env.NEXT_PUBLIC_SALES_WHATSAPP || '2348160599149';

export function salesWhatsAppHref(text: string): string {
  return `https://wa.me/${SALES_WHATSAPP}?text=${encodeURIComponent(text)}`;
}

export function WhatsAppIcon({ size = 20 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.226 1.36.194 1.872.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z" />
      <path d="M12.004 2.003c-5.514 0-9.997 4.483-9.997 9.997 0 1.762.462 3.484 1.34 5.001L2 22l5.116-1.341a9.958 9.958 0 0 0 4.888 1.28h.004c5.513 0 9.996-4.483 9.996-9.997 0-2.67-1.04-5.18-2.929-7.069a9.933 9.933 0 0 0-7.07-2.87zm0 18.164a8.15 8.15 0 0 1-4.153-1.137l-.298-.177-3.037.796.81-2.96-.194-.304a8.145 8.145 0 0 1-1.255-4.352c0-4.507 3.667-8.174 8.176-8.174 2.183 0 4.236.85 5.78 2.395a8.12 8.12 0 0 1 2.394 5.784c0 4.508-3.667 8.129-8.223 8.129z" />
    </svg>
  );
}

/** A WhatsApp link to sales that records where it was clicked from. */
export function SalesWhatsAppLink({
  from,
  text = "Hi BusBuzz, I'd like to know more about BusBuzz for our school.",
  className,
  children,
  ariaLabel,
}: {
  from: string;
  text?: string;
  className?: string;
  children: ReactNode;
  ariaLabel?: string;
}) {
  return (
    <a
      href={salesWhatsAppHref(text)}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={ariaLabel}
      onClick={() => track('sales_whatsapp', { from })}
      className={className}
    >
      {children}
    </a>
  );
}
