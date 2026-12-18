import { syncTauriWindowBackground } from '@/lib/tauri-window-theme';
import { applyColorway, type Colorway, COLORWAY_STORAGE_KEY, parseColorway } from '@/lib/colorways';
import { createContext, useContext, useEffect, useLayoutEffect, useState } from 'react';

export type Theme = 'dark' | 'light' | 'system';

type ThemeProviderProps = {
  children: React.ReactNode;
  defaultTheme?: Theme;
  storageKey?: string;
};

type ThemeProviderState = {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  colorway: Colorway;
  setColorway: (colorway: Colorway) => void;
};

const initialState: ThemeProviderState = {
  theme: 'system',
  setTheme: () => null,
  colorway: 'phthalo',
  setColorway: () => null,
};

const ThemeProviderContext = createContext<ThemeProviderState>(initialState);

function readStoredColorway(): Colorway {
  if (typeof window === 'undefined') return parseColorway(null);

  try {
    return parseColorway(localStorage.getItem(COLORWAY_STORAGE_KEY));
  } catch {
    return parseColorway(null);
  }
}

function readStoredColorway(): Colorway {
  if (typeof window === 'undefined') return parseColorway(null);

  try {
    return parseColorway(localStorage.getItem(COLORWAY_STORAGE_KEY));
  } catch {
    return parseColorway(null);
  }
}

function readStoredTheme(storageKey: string, defaultTheme: Theme): Theme {
  if (typeof window === 'undefined') return defaultTheme;

  try {
    const stored = localStorage.getItem(storageKey) as Theme | null;
    return stored ?? defaultTheme;
  } catch {
    return defaultTheme;
  }
}

export function ThemeProvider({ children, defaultTheme = 'system', storageKey = 'vite-ui-theme' }: ThemeProviderProps) {
  const [theme, setTheme] = useState<Theme>(() => readStoredTheme(storageKey, defaultTheme));
  const [colorway, setColorway] = useState<Colorway>(readStoredColorway);

  // Before paint, so a chosen scheme does not flash Phthalo first.
  useLayoutEffect(() => {
    applyColorway(window.document.documentElement, colorway);
    void syncTauriWindowBackground();
  }, [colorway]);

  useEffect(() => {
    const root = window.document.documentElement;

    const applyTheme = (resolvedTheme: 'dark' | 'light') => {
      root.classList.remove('light', 'dark');
      root.classList.add(resolvedTheme);
      void syncTauriWindowBackground();
    };

    if (theme !== 'system') {
      applyTheme(theme);
      return;
    }

    // A theme picked by hand doesn't get this listener, so it stays put when the computer changes.
    const systemDark = window.matchMedia('(prefers-color-scheme: dark)');
    const applySystemTheme = () => applyTheme(systemDark.matches ? 'dark' : 'light');

    applySystemTheme();
    systemDark.addEventListener('change', applySystemTheme);

    return () => systemDark.removeEventListener('change', applySystemTheme);
  }, [theme]);

  const value = {
    theme,
    setTheme: (nextTheme: Theme) => {
      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem(storageKey, nextTheme);
        } catch {
          // Ignore storage write failures so theme changes still apply in memory.
        }
      }
      setTheme(nextTheme);
    },
    colorway,
    setColorway: (next: Colorway) => {
      try {
        localStorage.setItem(COLORWAY_STORAGE_KEY, next);
      } catch {
        // Ignore storage write failures so the choice still applies in memory.
      }
      setColorway(next);
    },
  };

  return <ThemeProviderContext.Provider value={value}>{children}</ThemeProviderContext.Provider>;
}

export const useTheme = () => {
  const context = useContext(ThemeProviderContext);

  if (context === undefined) throw new Error('useTheme must be used within a ThemeProvider');

  return context;
};
