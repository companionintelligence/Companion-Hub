import { setDataInUseMutation } from '@/api-client/@tanstack/react-query.gen';
import type { GetAppDto } from '@/api-client/types.gen';
import { Alert, AlertDescription, AlertHeading, AlertIcon } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { invalidateAppQueries } from '@/modules/app/helpers/app-sse-cache';
import { useAppStatus } from '@/modules/app/helpers/use-app-status';
import type { AppDetails, AppInfo } from '@/types/app.types';
import type { TranslatableError } from '@/types/error.types';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FolderOpen } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';

interface Props {
  info: Pick<AppInfo, 'urn' | 'name'>;
  app?: Pick<AppDetails, 'status'> | null;
  dataInTwoPlaces?: GetAppDto['dataInTwoPlaces'] | null;
  /** The app's data folder on the computer the Hub runs on. */
  appDataHostPath?: string | null;
  /** Whether this person may switch. Without it the notice still says where the other data is. */
  maySwitch: boolean;
}

/** An app that is being worked on takes no other command, so the button waits. */
const TAKES_COMMANDS = ['running', 'stopped', 'missing', 'install_failed'];

/**
 * An app whose data was found in two places: an older Hub updated it without moving its data, and it
 * started again as if it were new (#2597). Says which data the app uses and where the other is, and
 * switches between them. The Hub keeps both whichever is in use.
 */
export const AppDataTwoPlacesNotice = ({ app, dataInTwoPlaces, ...rest }: Props) =>
  app && dataInTwoPlaces ? <Notice app={app} dataInTwoPlaces={dataInTwoPlaces} {...rest} /> : null;

type NoticeProps = Omit<Props, 'app' | 'dataInTwoPlaces'> & { [Key in 'app' | 'dataInTwoPlaces']: NonNullable<Props[Key]> };

const Notice = ({ info, app, dataInTwoPlaces, appDataHostPath, maySwitch }: NoticeProps) => {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { setOptimisticStatus } = useAppStatus();
  const { inUse, otherPath, changesAtNextStart, canChange } = dataInTwoPlaces;
  const running = app.status === 'running';

  const switchData = useMutation({
    ...setDataInUseMutation(),
    onMutate: () => {
      if (running && !changesAtNextStart) {
        setOptimisticStatus('restarting', info.urn);
      }
    },
    onError: (error: TranslatableError) => {
      toast.error(t(error.message, error.intlParams ?? {}));
    },
    onSettled: () => invalidateAppQueries(queryClient, info.urn),
  });

  const other = inUse === 'older' ? 'newer' : 'older';
  const message = {
    older: { uses: 'APP_DATA_TWO_PLACES_USES_OLDER', switches: 'APP_DATA_TWO_PLACES_SWITCHES_TO_OLDER' },
    newer: { uses: 'APP_DATA_TWO_PLACES_USES_NEWER', switches: 'APP_DATA_TWO_PLACES_SWITCHES_TO_NEWER' },
  };
  const button = {
    older: { use: 'APP_DATA_TWO_PLACES_USE_OLDER', keep: 'APP_DATA_TWO_PLACES_KEEP_OLDER' },
    newer: { use: 'APP_DATA_TWO_PLACES_USE_NEWER', keep: 'APP_DATA_TWO_PLACES_KEEP_NEWER' },
  };
  const folder = [appDataHostPath, otherPath === '.' ? null : otherPath].filter(Boolean).join('/');
  const hint = running ? 'APP_DATA_TWO_PLACES_HINT_RESTARTS' : 'APP_DATA_TWO_PLACES_HINT_NEXT_START';

  return (
    <Alert variant="info" role="status" data-testid="app-data-two-places-notice">
      <AlertIcon>
        <FolderOpen strokeWidth={2} />
      </AlertIcon>
      <div className="flex min-w-0 flex-1 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <AlertHeading>{t('APP_DATA_TWO_PLACES_TITLE')}</AlertHeading>
          <AlertDescription className="space-y-1">
            <p>{t(changesAtNextStart ? message[other].switches : message[inUse].uses, { name: info.name })}</p>
            {folder ? <code className="block break-all font-mono text-xs">{folder}</code> : null}
            {canChange ? null : <p>{t('APP_DATA_TWO_PLACES_HINT_NOT_SETTLED')}</p>}
            {canChange && maySwitch && !changesAtNextStart ? <p>{t(hint)}</p> : null}
          </AlertDescription>
        </div>
        {canChange && maySwitch ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={switchData.isPending || !TAKES_COMMANDS.includes(app.status)}
            onClick={() => switchData.mutate({ path: { urn: info.urn }, body: { data: changesAtNextStart ? inUse : other } })}
          >
            {t(changesAtNextStart ? button[inUse].keep : button[other].use)}
          </Button>
        ) : null}
      </div>
    </Alert>
  );
};
