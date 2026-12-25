import { GETTING_HELP_URL } from '@/lib/docs-links';
import { cn } from '@/lib/utils';
import { useTranslation } from 'react-i18next';

/** Muted, underlined and without a box, but with a full-size hit area. For the small actions beside a screen's buttons. */
export const QUIET_ACTION_CLASS =
  'inline-flex min-h-[44px] cursor-pointer items-center rounded-sm px-2.5 text-[13.5px] text-muted-foreground underline decoration-muted-foreground/45 underline-offset-[3px] transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';

/** The menu's Help, for the screens that say the Hub or its setup failed: none of them has the menu. */
export function GetHelpLink({ className }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <a href={GETTING_HELP_URL} target="_blank" rel="noopener noreferrer" className={cn(QUIET_ACTION_CLASS, className)}>
      {t('COMMON_GET_HELP')}
    </a>
  );
}
