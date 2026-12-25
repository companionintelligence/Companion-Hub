import { telemetryOptions, updateUserSettingsMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { useAppContext } from '@/context/app-context';
import { useHubAccess } from '@/lib/hooks/use-hub-access';
import { refreshTelemetryConsent, resetTelemetryConsent } from '@/lib/telemetry-consent';
import { cn } from '@/lib/utils';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Check } from 'lucide-react';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

/**
 * Whether to ask at all: no choice is saved, the person may change the Hub's settings, and neither demo
 * mode nor the Hub's environment makes an answer pointless. Anything not known yet, or not readable,
 * means not asking.
 */
function useShouldAsk(): boolean {
  const { userSettings } = useAppContext();
  // The Hub leaves the choice out until one is saved. It always sends `demoMode`, so comparing with `false`
  // also keeps the empty default, which stands in until the Hub answers, from reading as "no choice saved".
  const noChoiceSaved = userSettings.demoMode === false && userSettings.allowErrorMonitoring === undefined;
  const { manageHub } = useHubAccess({ enabled: noChoiceSaved });
  const { data: reason } = useQuery({
    ...telemetryOptions(),
    select: (answer) => (answer as { reason?: unknown }).reason,
    enabled: noChoiceSaved,
  });

  // Every other reason is one a saved choice cannot change, such as `CI_TELEMETRY=off`.
  return noChoiceSaved && manageHub && reason === 'user-disabled';
}

/**
 * Setup's one question about crash reports, asked while the chosen apps install.
 *
 * It decides for itself whether to appear and reports nothing back to the wizard, so it cannot hold up the
 * end of setup. Without a click nothing is saved, which means off. A click saves the same choice as the
 * switch in Settings.
 */
export function CrashReportsQuestion() {
  const { t } = useTranslation();
  const headingId = useId();
  const { refreshAppContext } = useAppContext();
  const shouldAsk = useShouldAsk();
  const [saved, setSaved] = useState<boolean>();
  const save = useMutation({
    ...updateUserSettingsMutation(),
    // One save after the other, so the last click is the one the Hub keeps.
    scope: { id: 'crash-reports-answer' },
    onSuccess: (_data, { body }) => {
      setSaved(body.allowErrorMonitoring);
      // Reset first: a check already on its way would bring the old answer back.
      resetTelemetryConsent();
      void refreshTelemetryConsent();
      void refreshAppContext();
    },
  });

  // An answer ends the reason to ask, but it stays in view and can still be changed.
  if (!shouldAsk && save.isIdle) {
    return null;
  }

  const chosen = save.isPending ? save.variables.body.allowErrorMonitoring : saved;

  return (
    <section aria-labelledby={headingId} className="mt-6 border-t border-border pt-5" data-testid="crash-reports-question">
      <h3 id={headingId} className="text-base font-medium">
        {t('ONBOARDING_CRASH_REPORTS_TITLE')}
      </h3>
      <div className="mt-1 space-y-2 text-sm text-muted-foreground">
        <p>{t('ONBOARDING_CRASH_REPORTS_WHY')}</p>
        <ul className="grid list-disc gap-x-10 gap-y-1 pl-5 md:grid-cols-2">
          <li>{t('ONBOARDING_CRASH_REPORTS_SENT')}</li>
          <li>{t('ONBOARDING_CRASH_REPORTS_NOT_SENT')}</li>
        </ul>
        <p>{t('ONBOARDING_CRASH_REPORTS_LATER')}</p>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="grid w-full grid-cols-2 gap-3 sm:w-72">
          {[true, false].map((allow) => (
            <Button
              key={String(allow)}
              type="button"
              variant="outline"
              aria-pressed={chosen === allow}
              className={cn('h-11', chosen === allow && 'border-primary bg-primary/[0.06]')}
              onClick={() => save.mutate({ body: { allowErrorMonitoring: allow } })}
            >
              {chosen === allow && <Check className="mr-2 size-4 text-primary" aria-hidden="true" />}
              {t(allow ? 'ONBOARDING_CRASH_REPORTS_YES' : 'ONBOARDING_CRASH_REPORTS_NO')}
            </Button>
          ))}
        </div>
        <p role="status" className="min-w-[14rem] flex-1 text-sm text-muted-foreground">
          {save.isError && t('ONBOARDING_CRASH_REPORTS_SAVE_FAILED')}
          {save.isSuccess && t(saved ? 'ONBOARDING_CRASH_REPORTS_SAVED_YES' : 'ONBOARDING_CRASH_REPORTS_SAVED_NO')}
        </p>
      </div>
    </section>
  );
}
