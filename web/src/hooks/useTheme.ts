import { useCallback, useEffect, useState } from 'react';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const STORAGE_KEY = 'pegas_color_scheme';

function getSystemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || !window.matchMedia) return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function readStoredPreference(): ThemePreference {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === 'light' || raw === 'dark') return raw;
  } catch {
    // Fallback to system preference when storage is blocked.
  }
  return 'system';
}

function applyThemeToDom(pref: ThemePreference, systemTheme: ResolvedTheme): ResolvedTheme {
  const resolved: ResolvedTheme = pref === 'system' ? systemTheme : pref;
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = resolved;
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.setAttribute('content', pref === 'system' ? 'light dark' : pref);
    }
  }
  return resolved;
}

export function useTheme() {
  const [preference, setPreferenceState] = useState<ThemePreference>(readStoredPreference);
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(getSystemTheme);

  const resolvedTheme: ResolvedTheme = preference === 'system' ? systemTheme : preference;

  useEffect(() => {
    applyThemeToDom(preference, systemTheme);
  }, [preference, systemTheme]);

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onMediaChange = (ev: MediaQueryListEvent) => {
      // Never retroactively clear a user's stored override when OS changes to match it.
      setSystemTheme(ev.matches ? 'dark' : 'light');
    };
    media.addEventListener('change', onMediaChange);

    const onStorage = (ev: StorageEvent) => {
      if (ev.key === STORAGE_KEY) {
        setPreferenceState(readStoredPreference());
      }
    };
    window.addEventListener('storage', onStorage);

    return () => {
      media.removeEventListener('change', onMediaChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const setPreference = useCallback((next: ThemePreference) => {
    setPreferenceState(next);
    try {
      if (next === 'system') localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Still apply theme in memory if storage is blocked.
    }
  }, []);

  // Quick two-state comfort toggle: switch opposite of rendered scheme, reverting to system when matching OS.
  const toggleQuick = useCallback(() => {
    const target: ResolvedTheme = resolvedTheme === 'dark' ? 'light' : 'dark';
    if (target === systemTheme) {
      setPreference('system');
    } else {
      setPreference(target);
    }
  }, [resolvedTheme, systemTheme, setPreference]);

  return {
    preference,
    systemTheme,
    resolvedTheme,
    setPreference,
    toggleQuick,
  };
}
