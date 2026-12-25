import { updateAppStoreMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { Input } from '@/components/ui/Input';
import { Switch } from '@/components/ui/Switch';
import { useDisclosure } from '@/lib/hooks/use-disclosure';
import { invalidateStoreCatalogQueries } from '@/lib/invalidate-store-catalog-queries';
import type { AppStore } from '@/types/app.types';
import type { TranslatableError } from '@/types/error.types';
import { APP_STORE_NAME_MAX_LENGTH, appStoreNameSchema } from '@ci-hub/common/validation';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';

type Props = {
  appStore: AppStore;
};

export const EditAppStoreDialog = ({ appStore }: Props) => {
  const editAppStoreDisclosure = useDisclosure();
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const schema = z.object({
    name: appStoreNameSchema,
    enabled: z.boolean(),
  });

  type FormValues = z.infer<typeof schema>;

  const editAppStore = useMutation({
    ...updateAppStoreMutation(),
    onError: (e: TranslatableError) => {
      toast.error(t(e.message, e.intlParams ?? {}));
    },
    onSuccess: async () => {
      await invalidateStoreCatalogQueries(queryClient);
      editAppStoreDisclosure.close();
      toast.success(t('APP_STORE_EDIT_DIALOG_SUCCESS'));
    },
  });

  const { register, control, handleSubmit, formState, reset } = useForm({
    resolver: zodResolver(schema),
    values: appStore,
  });

  const validate = (values: FormValues) => {
    editAppStore.mutate({ path: { id: appStore.slug }, body: values });
  };

  const formId = useId();

  const onOpenChange = (open: boolean) => {
    // The form outlives the dialog, so what was typed and not saved is cleared here.
    if (!open) reset();
    editAppStoreDisclosure.toggle(open);
  };

  return (
    <div>
      <Button loading={editAppStore.isPending} size="sm" variant="ghost" onClick={() => editAppStoreDisclosure.open()} className="mr-2">
        {t('COMMON_EDIT')}
      </Button>
      <Dialog open={editAppStoreDisclosure.isOpen} onOpenChange={onOpenChange}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('APP_STORE_EDIT_DIALOG_TITLE')}</DialogTitle>
          </DialogHeader>
          <DialogDescription className="flex flex-col">
            <form onSubmit={handleSubmit(validate)} id={formId}>
              <Input
                label={t('COMMON_NAME')}
                className="mb-3"
                error={formState.errors.name && t('APP_STORE_NAME_ERROR_LENGTH', { max: APP_STORE_NAME_MAX_LENGTH })}
                disabled={editAppStore.isPending}
                type="text"
                placeholder={appStore.name}
                {...register('name')}
              />
              <Controller
                control={control}
                name="enabled"
                defaultValue={appStore.enabled}
                render={({ field: { onChange, value, ref, ...rest } }) => (
                  <Switch
                    className="mb-3"
                    ref={ref}
                    checked={Boolean(value)}
                    onCheckedChange={onChange}
                    {...rest}
                    disabled={editAppStore.isPending}
                    label={t('APP_STORE_EDIT_DIALOG_ENABLED')}
                  />
                )}
              />
            </form>
          </DialogDescription>
          <DialogFooter>
            <Button loading={editAppStore.isPending} type="submit" form={formId}>
              {t('COMMON_SAVE')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
};
