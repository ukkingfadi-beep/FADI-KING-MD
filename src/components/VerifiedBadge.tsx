import { useEffect, useId, useRef, useState } from 'react';

interface VerifiedBadgeProps {
  size?: 'sm' | 'lg';
  tooltipPlacement?: 'top' | 'bottom';
}

export function VerifiedBadge({
  size = 'sm',
  tooltipPlacement = 'top',
}: VerifiedBadgeProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const autoHideRef = useRef<number | null>(null);
  const uid = useId();

  useEffect(() => {
    if (!open) return;

    const handleOutside = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };

    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  useEffect(() => {
    return () => {
      if (autoHideRef.current !== null) {
        window.clearTimeout(autoHideRef.current);
      }
    };
  }, []);

  function scheduleAutoHide() {
    if (autoHideRef.current !== null) {
      window.clearTimeout(autoHideRef.current);
    }
    autoHideRef.current = window.setTimeout(() => {
      setOpen(false);
    }, 2400);
  }

  const iconSizeClass =
    size === 'lg' ? 'w-6 h-6 sm:w-7 sm:h-7 lg:w-8 lg:h-8' : 'w-[18px] h-[18px] sm:w-5 sm:h-5';

  const tooltipPositionClass =
    tooltipPlacement === 'bottom'
      ? 'top-full mt-2 left-1/2 -translate-x-1/2'
      : 'bottom-full mb-2 left-1/2 -translate-x-1/2';

  const gradientId = `fkmd-verified-grad-${uid.replace(/:/g, '')}`;

  return (
    <span
      ref={containerRef}
      className="relative inline-flex items-center justify-center align-middle shrink-0"
      onMouseEnter={() => {
        if (autoHideRef.current !== null) window.clearTimeout(autoHideRef.current);
        setOpen(true);
      }}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-label="Verified Bot"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((prev) => {
            const next = !prev;
            if (next) scheduleAutoHide();
            return next;
          });
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="inline-flex items-center justify-center rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-sky-400/75 cursor-pointer transition-transform duration-150 hover:scale-105 active:scale-95"
      >
        <svg
          viewBox="0 0 24 24"
          className={`${iconSizeClass} drop-shadow-[0_0_8px_rgba(29,155,240,0.62)]`}
          fill="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id={gradientId} x1="4" y1="2" x2="20" y2="22" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#38BDF8" />
              <stop offset="55%" stopColor="#1D9BF0" />
              <stop offset="100%" stopColor="#0284C7" />
            </linearGradient>
          </defs>
          <path
            d="M22.25 12c0-1.43-.88-2.67-2.19-3.34.46-1.39.2-2.9-.81-3.91s-2.52-1.27-3.91-.81c-.66-1.31-1.91-2.19-3.34-2.19s-2.67.88-3.33 2.19c-1.4-.46-2.91-.2-3.92.81s-1.26 2.52-.8 3.91c-1.31.67-2.2 1.91-2.2 3.34s.89 2.67 2.2 3.34c-.46 1.39-.21 2.9.8 3.91s2.52 1.26 3.91.81c.67 1.31 1.91 2.19 3.34 2.19s2.68-.88 3.34-2.19c1.39.45 2.9.2 3.91-.81s1.27-2.52.81-3.91c1.31-.67 2.19-1.91 2.19-3.34z"
            fill={`url(#${gradientId})`}
          />
          <path
            d="M10.48 15.65a.9.9 0 0 1-.64-.26l-2.5-2.5a.9.9 0 1 1 1.27-1.28l1.87 1.87 4.91-4.91a.9.9 0 0 1 1.27 1.28l-5.54 5.54a.9.9 0 0 1-.64.26z"
            fill="#FFFFFF"
          />
        </svg>
      </button>

      {open && (
        <span
          role="tooltip"
          className={`absolute ${tooltipPositionClass} z-50 px-2.5 py-1 rounded-md bg-[#0B0818]/95 border border-sky-400/35 text-[11px] font-medium tracking-normal leading-tight text-sky-100 shadow-[0_8px_22px_rgba(0,0,0,0.72),0_0_12px_rgba(56,189,248,0.22)] whitespace-nowrap pointer-events-none select-none`}
        >
          Verified Bot
        </span>
      )}
    </span>
  );
}
