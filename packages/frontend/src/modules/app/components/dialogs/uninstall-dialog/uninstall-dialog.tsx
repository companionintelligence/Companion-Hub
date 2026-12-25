import { uninstallAppMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { Switch } from '@/components/ui/Switch';
import { invalidateAppQueries } from '@/modules/app/helpers/app-sse-cache';
import { useAppStatus } from '@/modules/app/helpers/use-app-status';
import { useMemoryProviderForceGate } from '@/modules/app/helpers/use-memory-connection';
import { MemoryProviderForceWarning } from '../memory-provider-force-warning';
import type { AppInfo } from '@/types/app.types';
import type { TranslatableError } from '@/types/error.types';
import { AlertTriangle } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

interface IProps {
  info: AppInfo;
  isOpen: boolean;
  onClose: () => void;
  /** The page offers Reset app for this app, so the dialog may point at it. Port-expose apps, failed installs and a caller without the reset grant have none. */
  canReset?: boolean;
  /**
   * Set for a port expose, the port it publishes. Removing one stops the Hub publishing that port and
   * deletes no app data, so the dialog says that instead of offering to delete data and backups it has none of.
   */
  portExposePort?: number | null;
}

export const UninstallDialog = ({ info, isOpen, onClose, canReset = false, portExposePort }: IProps) => {
  const isPortExpose = portExposePort !== undefined;
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { setOptimisticStatus } = useAppStatus();

  // Delete all data starts off each time the dialog opens: a person who only wants the app gone keeps its data,
  // backups and user config unless they turn it on. Always mounted, so a choice from an earlier opening is reset too.
  const [shouldDeleteAllData, setShouldDeleteAllData] = useState(false);
  const { requiresForce, consumers, unableToVerify, forceConfirmed, setForceConfirmed, submitDisabled } = useMemoryProviderForceGate(
    info.urn,
    isOpen,
  );

  useEffect(() => {
    if (isOpen) {
      setShouldDeleteAllData(false);
    }
  }, [isOpen]);

  const uninstallMutation = useMutation({
    ...uninstallAppMutation(),
    onError: (error: TranslatableError) => {
      toast.error(t(error.message, error.intlParams ?? {}));
      // A pre-flight rejection (e.g. the memory-provider guard's 409) fails
      // synchronously and emits no lifecycle SSE event, and nothing polls the app
      // detail — so without this the optimistic 'uninstalling' status would spin
      // forever. Re-sync from the server to clear it.
      invalidateAppQueries(queryClient, info.urn);
    },
    onMutate: () => {
      setOptimisticStatus('uninstalling', info.urn);
      onClose();
    },
  });

  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent type="danger" size="sm">
        <DialogHeader>
          {/* Nothing was installed for a port expose, so its page and this dialog say Remove. Apps say Uninstall throughout. */}
          <DialogTitle>{t(isPortExpose ? 'PORT_EXPOSE_REMOVE_TITLE' : 'APP_UNINSTALL_FORM_TITLE', { name: info.name })}</DialogTitle>
        </DialogHeader>
        <DialogDescription className="text-center py-4">
          <AlertTriangle className="mb-2 text-destructive size-12 mx-auto" />
          {isPortExpose ? (
            <span className="text-muted-foreground" data-testid="port-expose-remove-description">
              {t('PORT_EXPOSE_REMOVE_DESCRIPTION', { port: portExposePort ?? '' })}
            </span>
          ) : (
            <>
              <h3>{t('COMMON_ACTION_CANNOT_BE_UNDONE')}</h3>
              {/* Delete all data takes the app's backups and user config along with its data folder and volumes. With it off, they all stay. */}
              <span className="text-muted-foreground">
                {t(shouldDeleteAllData ? 'APP_UNINSTALL_FORM_DATA_AND_BACKUPS_LOST' : 'APP_UNINSTALL_FORM_DATA_KEPT')}
              </span>
              {shouldDeleteAllData && canReset && <p className="mt-2 text-muted-foreground">{t('APP_UNINSTALL_FORM_RESET_KEEPS_BACKUPS')}</p>}
              {requiresForce && (
                <MemoryProviderForceWarning
                  consumers={consumers}
                  unableToVerify={unableToVerify}
                  forceConfirmed={forceConfirmed}
                  onForceConfirmedChange={setForceConfirmed}
                  switchName="uninstall-force-confirm"
                />
              )}
              <div className="flex justify-center pt-3">
                <Switch
                  name="uninstall-delete-all-data"
                  className="text-start"
                  checked={shouldDeleteAllData}
                  onCheckedChange={setShouldDeleteAllData}
                  label={t('APP_UNINSTALL_FORM_DELETE_ALL_DATA')}
                />
              </div>
            </>
          )}
        </DialogDescription>
        <DialogFooter>
          <Button
            onClick={() =>
              uninstallMutation.mutate({
                path: { urn: info.urn },
                // A port expose has no data to keep and no switch, so its removal still clears everything, as before.
                body: { deleteAllData: isPortExpose || shouldDeleteAllData, force: requiresForce && forceConfirmed },
              })
            }
            disabled={submitDisabled}
            intent="danger"
          >
            {t(isPortExpose ? 'COMMON_REMOVE' : 'APP_UNINSTALL_FORM_SUBMIT')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
