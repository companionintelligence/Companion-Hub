import { pullAppStoresMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import { invalidateStoreCatalogQueries } from '@/lib/invalidate-store-catalog-queries';
import type { TranslatableError } from '@/types/error.types';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

export const UpdateRepoModal = () => {
  const UpdateRepoModalDisclosure = useDisclosure();
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const updateRepo = useMutation({
    ...pullAppStoresMutation(),
    onSuccess: async (data) => {
      // The pull rewrote the catalogs, so the App Store page must not keep showing the old one.
      await invalidateStoreCatalogQueries(queryClient);
      // A store the Hub couldn't pull (Portal down, say) is a 201 with `success: false`, not an error status.
      if (data?.success === false) {
        toast.error(t(data.message || 'APP_STORES_UPDATE_ERROR'));
        return;
      }
      toast.success(t('SETTINGS_ACTIONS_UPDATE_REPO_SUCCESS'));
      UpdateRepoModalDisclosure.close();
    },
    onError: (e: TranslatableError) => {
      toast.error(t(e.message, e.intlParams ?? {}));
    },
  });

  return (
    <div>
      {/* Outline, as every card action on the System tab is; the dialog it opens holds the filled Update. */}
      <Button variant="outline" onClick={() => UpdateRepoModalDisclosure.open()}>
        {t('COMMON_UPDATE')}
      </Button>
      <Dialog open={UpdateRepoModalDisclosure.isOpen} onOpenChange={UpdateRepoModalDisclosure.toggle}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('SETTINGS_ACTIONS_UPDATE_REPO_TITLE')}</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            <span className="text-muted-foreground">{t('SETTINGS_ACTIONS_UPDATE_APP_STORES_MODAL_SUBTITLE')}</span>
          </DialogDescription>
          <DialogFooter>
            <Button loading={updateRepo.isPending} onClick={() => updateRepo.mutate({})}>
              {t('COMMON_UPDATE')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
