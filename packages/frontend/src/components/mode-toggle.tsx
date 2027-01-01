import { Check, Moon, Sun } from 'lucide-react';

import { Button } from '@/components/ui/Button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/DropdownMenu';
import { useTheme } from '@/components/providers/theme/theme-provider';
import { COLORWAYS } from '@/lib/colorways';
import { useTranslation } from 'react-i18next';

export function ModeToggle() {
  const { setTheme, colorway, setColorway } = useTheme();
  const { t } = useTranslation();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" title={t('THEME_TOGGLE_SR')}>
          <Sun
            aria-hidden
            className="size-4 rotate-0 scale-100 transition-[color,background-color,border-color,box-shadow,opacity,transform] dark:-rotate-90 dark:scale-0"
          />
          <Moon
            aria-hidden
            className="absolute size-4 rotate-90 scale-0 transition-[color,background-color,border-color,box-shadow,opacity,transform] dark:rotate-0 dark:scale-100"
          />
          <span className="sr-only">{t('THEME_TOGGLE_SR')}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => setTheme('light')}>{t('THEME_LIGHT')}</DropdownMenuItem>
        <DropdownMenuItem onClick={() => setTheme('dark')}>{t('THEME_DARK')}</DropdownMenuItem>
        <DropdownMenuItem onClick={() => setTheme('system')}>{t('COMMON_SYSTEM')}</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{t('THEME_COLORWAY', { defaultValue: 'Colorway' })}</DropdownMenuLabel>
        {COLORWAYS.map((entry) => (
          <DropdownMenuItem key={entry.id} onClick={() => setColorway(entry.id)} aria-current={entry.id === colorway}>
            <span className="flex-1">{entry.label}</span>
            {entry.id === colorway ? <Check className="size-4" aria-hidden /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
