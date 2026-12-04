import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

it('loads the same-origin theme bootstrap before the app and without deferral', () => {
  const html = readFileSync('web/index.html', 'utf8');
  expect(html).toMatch(/<meta name="color-scheme" content="light dark"\s*\/?>\s*<script src="\/theme-init\.js"><\/script>/);
});

it.each([
  { stored: 'dark', systemDark: false, theme: 'dark', colorScheme: 'dark' },
  { stored: 'light', systemDark: true, theme: 'light', colorScheme: 'light' },
  { stored: null, systemDark: true, theme: 'dark', colorScheme: 'light dark' },
  { stored: 'invalid', systemDark: false, theme: 'light', colorScheme: 'light dark' },
  { stored: 'blocked', systemDark: true, theme: 'dark', colorScheme: 'light dark' },
])('applies $theme before React with $stored as the stored preference', ({ stored, systemDark, theme, colorScheme }) => {
  const script = readFileSync('web/public/theme-init.js', 'utf8');
  const meta = { content: 'light dark' };
  const dataset: { theme?: string } = {};
  runInNewContext(script, {
    localStorage: {
      getItem(key: string) {
        expect(key).toBe('pegas_color_scheme');
        if (stored === 'blocked') throw new Error('Storage blocked');
        return stored;
      },
    },
    document: {
      documentElement: { dataset },
      querySelector(selector: string) {
        return selector === 'meta[name="color-scheme"]' ? meta : null;
      },
    },
    window: { matchMedia: () => ({ matches: systemDark }) },
  });
  expect(dataset.theme).toBe(theme);
  expect(meta.content).toBe(colorScheme);
});
