import { useLayoutEffect, useState } from 'react';
import type { Settings } from '../../../packages/protocol/schema';

/** The active library's snapshot is authoritative in both the main window and quick search. */
export function useLibraryTheme(setting: Settings['theme'] = 'dark') {
  const [system, setSystem] = useState<'light' | 'dark'>('dark');
  useLayoutEffect(() => {
    if (setting !== 'system') return;
    const media = matchMedia('(prefers-color-scheme: dark)');
    const update = () => setSystem(media.matches ? 'dark' : 'light');
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [setting]);
  const theme = setting === 'system' ? system : setting;
  useLayoutEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  return theme;
}
