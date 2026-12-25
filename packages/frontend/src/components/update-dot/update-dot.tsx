import { cn } from '@/lib/utils';
import { useTranslation } from 'react-i18next';

/** The dot on Settings while an update waits (`useWaitingUpdate`). Placed in a corner of a `relative` parent. */
export const UpdateDot = ({ version, className }: { version: string; className?: string }) => {
  const { t } = useTranslation();

  return (
    <span data-testid="update-dot" className={cn('absolute size-[8px] rounded-full bg-primary', className)}>
      <span className="sr-only">{t('SETTINGS_ACTIONS_UPDATE_AVAILABLE', { version })}</span>
    </span>
  );
};
