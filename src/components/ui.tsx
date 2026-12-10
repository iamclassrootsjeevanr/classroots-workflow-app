import { ArrowUpRight } from 'lucide-react';
import Link from 'next/link';
import { NavGlyph, type NavIcon } from '@/components/icons';
import type { LoadLevel } from '@/lib/analytics-core';

export function PageHeader({ title, subtitle, actions, eyebrow }: { title: string; subtitle?: React.ReactNode; actions?: React.ReactNode; eyebrow?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
      <div className="min-w-0">
        {eyebrow && <div className="mb-1 text-2xs font-semibold tracking-wide text-muted uppercase">{eyebrow}</div>}
        <h1 className="text-xl font-semibold tracking-tight text-ink sm:text-2xl">{title}</h1>
        {subtitle && <p className="mt-1 max-w-3xl text-sm text-muted">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Card({
  title,
  description,
  actions,
  children,
  className = '',
  flush,
}: {
  title?: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  /** No inner padding – for tables that run edge to edge. */
  flush?: boolean;
}) {
  return (
    <section className={`card ${flush ? 'card-flush' : ''} ${className}`}>
      {(title || actions) && (
        <div className={`flex flex-wrap items-start justify-between gap-2 ${flush ? 'border-b border-line px-4 py-3 sm:px-5' : 'mb-4'}`}>
          <div className="min-w-0">
            {title && <h2 className="text-md font-semibold text-ink">{title}</h2>}
            {description && <p className="mt-0.5 text-xs text-muted">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

const TONE_TEXT = { ok: 'text-ok', warn: 'text-warn', bad: 'text-bad', brand: 'text-brand' } as const;
const ACCENT = { brand: 'var(--color-brand)', ok: 'var(--color-ok)', warn: 'var(--color-warn)', bad: 'var(--color-bad)', info: 'var(--color-info)', muted: 'var(--color-muted)' } as const;

/** Metric tile. With `href` the whole tile opens the matching list; `icon` and `accent` give it a tinted icon chip and a top edge. */
export function Kpi({ label, value, hint, tone, icon, accent, color: own, href }: { label: string; value: React.ReactNode; hint?: string; tone?: keyof typeof TONE_TEXT; icon?: NavIcon; accent?: keyof typeof ACCENT; /** A colour of its own (a stage's), in place of `accent`. */ color?: string; href?: string }) {
  const color = own ?? (accent ? ACCENT[accent] : undefined);
  const body = (
    <>
      {color && <span aria-hidden="true" className="absolute inset-x-0 top-0 h-[3px]" style={{ background: color }} />}
      <div className="flex items-center gap-2">
        {icon && color && (
          <span className="grid size-7 shrink-0 place-items-center rounded-lg" style={{ background: `color-mix(in oklab, ${color} 15%, transparent)`, color }}>
            <NavGlyph name={icon} size={15} />
          </span>
        )}
        <span className="line-clamp-2 min-w-0 flex-1 text-xs leading-4 font-medium text-muted">{label}</span>
        {href && <ArrowUpRight size={14} aria-hidden="true" className="shrink-0 text-muted opacity-0 transition-opacity group-hover/kpi:opacity-100 group-focus-visible/kpi:opacity-100" />}
      </div>
      <div className={`mt-2 text-xl font-semibold tracking-tight tabular-nums sm:text-[1.75rem] sm:leading-8 ${tone ? TONE_TEXT[tone] : 'text-ink'}`}>{value}</div>
      {hint && <div className="mt-1 truncate text-2xs text-muted sm:text-xs">{hint}</div>}
    </>
  );
  const cls = 'group/kpi relative block min-w-0 overflow-hidden rounded-xl border border-line bg-surface px-3.5 pt-3.5 pb-3 shadow-[var(--shadow-card)] sm:px-4 sm:pt-4 sm:pb-3.5';
  return href ? (
    <Link href={href} className={`${cls} transition hover:-translate-y-px hover:border-brand/40 hover:shadow-[var(--shadow-pop)] focus-visible:ring-2 focus-visible:ring-brand/40 focus-visible:outline-none`}>
      {body}
    </Link>
  ) : (
    <div className={cls}>{body}</div>
  );
}

/** `wide`: the number of tiles in one row on a wide screen (6 to 8); the default is 7. */
export function KpiGrid({ children, wide = 7, className = 'mb-6' }: { children: React.ReactNode; wide?: number; className?: string }) {
  return <div className={`${className} grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3 md:grid-cols-4 ${wide >= 8 ? '2xl:grid-cols-8' : wide === 6 ? '2xl:grid-cols-6' : '2xl:grid-cols-7'}`}>{children}</div>;
}

/** Coloured status pill; the colour comes from the work type's status definition. */
export function StatusBadge({ label, color }: { label: string; color: string }) {
  return (
    <span className="chip status-chip" style={{ '--status': color } as React.CSSProperties}>
      <i aria-hidden="true" />
      {label}
    </span>
  );
}

/** Soft tone pill (ok / warn / bad / info / muted) with a leading dot. */
export function ToneChip({ tone, children, className = '' }: { tone: 'ok' | 'warn' | 'bad' | 'info' | 'muted'; children: React.ReactNode; className?: string }) {
  const cls = { ok: 'bg-ok-soft text-ok', warn: 'bg-warn-soft text-warn', bad: 'bg-bad-soft text-bad', info: 'bg-info-soft text-info', muted: 'bg-neutral-soft text-muted' }[tone];
  return (
    <span className={`chip ${cls} ${className}`}>
      <i className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
      {children}
    </span>
  );
}

const LOAD: Record<LoadLevel, { label: string; tone: 'ok' | 'warn' | 'bad' | 'info' | 'muted' }> = {
  idle: { label: 'Idle', tone: 'muted' },
  low: { label: 'Low load', tone: 'ok' },
  normal: { label: 'Normal', tone: 'info' },
  high: { label: 'High load', tone: 'warn' },
  overloaded: { label: 'Overloaded', tone: 'bad' },
};

export function LoadBadge({ level }: { level: LoadLevel }) {
  const l = LOAD[level];
  return <ToneChip tone={l.tone}>{l.label}</ToneChip>;
}

export const loadLabel = (level: LoadLevel) => LOAD[level].label;

export function Empty({ children, icon, action }: { children: React.ReactNode; icon?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-line bg-surface-2/40 px-4 py-9 text-center text-sm text-muted">
      {icon && <div className="text-muted/70">{icon}</div>}
      <div>{children}</div>
      {action}
    </div>
  );
}

export function Tabs({ items, active }: { items: { href: string; label: string }[]; active: string }) {
  return (
    <nav className="-mx-4 mb-5 flex gap-1 overflow-x-auto overflow-y-hidden border-b border-line px-4 sm:mx-0 sm:px-0" aria-label="Sections">
      {items.map(t => {
        const on = t.href === active;
        return (
          <Link
            key={t.href}
            href={t.href}
            aria-current={on ? 'page' : undefined}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium whitespace-nowrap transition-colors ${on ? 'border-brand text-ink' : 'border-transparent text-muted hover:bg-surface-2/60 hover:text-ink'}`}
          >
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}

/** Days late (positive) or left; `finished` items that met their date read "On time". */
export function Delay({ days, finished }: { days: number | null; finished?: boolean }) {
  if (days == null) return <span className="text-muted">—</span>;
  if (days <= 0) return <span className="text-ok tabular-nums">{finished ? 'On time' : days === 0 ? 'Due today' : `${-days}d left`}</span>;
  return <span className="font-medium text-bad tabular-nums">{days}d late</span>;
}

export const pct = (x: number | null | undefined) => (x == null ? '—' : `${Math.round(x * 100)}%`);
