import { cn } from '@/lib/utils';
import type { LucideIcon } from 'lucide-react';

interface CompactSystemStatProps {
  title: string;
  metric: string;
  subtitle?: string;
  secondarySubtitle?: string;
  hint?: string;
  icon: LucideIcon;
  progress: number | null;
  isLoading?: boolean;
  resource?: 'cpu' | 'storage' | 'memory';
}

// CPU and storage share Portal's thresholds. System RAM keeps Hub's existing levels.
function readingColor(resource: CompactSystemStatProps['resource'], value: number) {
  if (resource === 'memory') return value > 90 ? 'text-destructive' : value > 70 ? 'text-warning' : 'text-primary';
  if (value >= 95) return 'text-destructive';
  return value >= (resource === 'cpu' ? 80 : 75) ? 'text-warning' : 'text-primary';
}

export const CompactSystemStat = ({
  title,
  metric,
  subtitle,
  secondarySubtitle,
  hint,
  icon: Icon,
  progress,
  isLoading,
  resource = 'storage',
}: CompactSystemStatProps) => {
  const measured = !isLoading && progress !== null && Number.isFinite(progress);
  const value = measured ? Math.min(100, Math.max(0, progress)) : 0;
  const tone = measured ? readingColor(resource, value) : 'text-muted-foreground';

  return (
    <div className="flex min-w-0 flex-col items-center gap-2 px-1 text-center sm:px-3 md:flex-row md:gap-4 md:text-left lg:px-ci-panel-padding">
      <div className="relative grid size-9 shrink-0 place-items-center md:size-12">
        {measured && <progress className="sr-only" value={value} max={100} aria-label={`${title} ${progress}%`} />}
        <svg
          viewBox="0 0 44 44"
          className={cn('absolute inset-0 size-full -rotate-90', tone)}
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="4"
        >
          <circle cx="22" cy="22" r="19" className="text-foreground/15" />
          {value > 0 && <circle cx="22" cy="22" r="19" pathLength="100" strokeDasharray={`${value} 100`} strokeLinecap="round" />}
        </svg>
        <Icon className="size-ci-icon-size text-muted-foreground md:size-ci-icon-size-lg" aria-hidden />
      </div>
      <div className="flex min-w-0 flex-col gap-1 [overflow-wrap:anywhere]">
        <div className="flex flex-col items-center gap-1 md:flex-row md:flex-wrap md:items-baseline md:gap-x-2">
          <span className={cn('text-lg font-semibold leading-tight tracking-tight tabular-nums lg:text-2xl', tone !== 'text-primary' && tone)}>
            {isLoading ? '…' : measured ? metric : '—'}
          </span>
          <span className="text-xs text-foreground sm:text-sm">{title}</span>
        </div>
        {!isLoading && !measured && <span className="text-xs text-muted-foreground">{metric}</span>}
        {subtitle && <p className="text-[11px] leading-snug text-muted-foreground tabular-nums sm:text-xs">{isLoading ? '…' : subtitle}</p>}
        {secondarySubtitle && <p className="text-xs leading-snug text-muted-foreground">{isLoading ? '…' : secondarySubtitle}</p>}
        {hint && <p className="text-xs leading-snug text-muted-foreground">{isLoading ? '…' : hint}</p>}
      </div>
    </div>
  );
};
