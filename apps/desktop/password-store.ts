/**
 * Which keyring Electron's `safeStorage` uses on Linux, chosen before the app is ready.
 *
 * Chromium picks the store from the desktop environment. On a desktop it doesn't recognise (Hyprland, Sway, i3 and other window
 * managers) it picks `basic_text`, which protects nothing, even while GNOME Keyring or another Secret Service is running. Kiln then
 * refuses to read or keep this machine's Kiln Cloud keys (packages/cloud/vault.ts), and the machine drops out of sync. A launcher can
 * pass `--password-store=gnome-libsecret`, but an update restarts the AppImage without its launcher's arguments, so Kiln asks for the
 * Secret Service itself on those desktops, as T3 Code does (apps/desktop/src/linuxSecretStorage.ts there).
 *
 * In order: `--password-store` on the command line (the desktop tests pass `basic`); `linuxPasswordStore` in
 * `<private root>/desktop-settings.json`, which outlasts updates (a KWallet user on Hyprland, say); otherwise automatic. Automatic
 * leaves the desktops Chromium recognises with its choice, KWallet on KDE included, so keys saved there stay readable. Where no
 * Secret Service answers, encryption stays unavailable and Kiln still refuses to keep keys.
 */
import fs from 'node:fs';
import path from 'node:path';

type Env = Record<string, string | undefined>;
export const PASSWORD_STORES = ['gnome-libsecret', 'kwallet', 'kwallet5', 'kwallet6'] as const;
export type PasswordStore = typeof PASSWORD_STORES[number];
export type PasswordStorePreference = 'auto' | PasswordStore;
/** `append`: the switch Kiln adds, if any. `store`: what the store comes from, for the log. */
export type PasswordStoreChoice = { source: 'command-line' | 'setting' | 'automatic'; store: string; append: PasswordStore | null };

export const desktopSettingsFile = (privateRoot: string) => path.join(privateRoot, 'desktop-settings.json');

/** The store Chromium chooses by itself: `GetDesktopEnvironment` (base/nix/xdg_util.cc), then the store for that desktop, as
 * Electron 44 reports it (Hyprland and LXQt `basic_text`, GNOME and COSMIC `gnome_libsecret`, KDE `kwallet`). `basic`: no keyring. */
export function chromiumDefaultStore(env: Env): 'libsecret' | 'kwallet' | 'basic' {
  for (const value of (env.XDG_CURRENT_DESKTOP ?? '').split(':').map(v => v.trim()).filter(Boolean)) {
    if (['Unity', 'Deepin', 'GNOME', 'X-Cinnamon', 'Pantheon', 'XFCE', 'UKUI', 'COSMIC'].includes(value)) return 'libsecret';
    if (value === 'KDE') return 'kwallet';
    if (value === 'LXQt') return 'basic';
  }
  const session = env.DESKTOP_SESSION;
  if (session) {
    if (['deepin', 'gnome', 'mate', 'ukui', 'xubuntu'].includes(session) || session.includes('xfce')) return 'libsecret';
    if (['kde4', 'kde-plasma', 'kde'].includes(session)) return 'kwallet';
  }
  if (env.GNOME_DESKTOP_SESSION_ID !== undefined) return 'libsecret';
  if (env.KDE_FULL_SESSION !== undefined) return 'kwallet';
  return 'basic';
}

/** The saved preference. A missing, unreadable or unknown value means automatic: a typo never leaves Kiln without a keyring. */
export function readPasswordStorePreference(file: string): PasswordStorePreference {
  try {
    if ((fs.statSync(file).size) > 4096) return 'auto';
    const value = (JSON.parse(fs.readFileSync(file, 'utf8')) as { linuxPasswordStore?: unknown } | null)?.linuxPasswordStore;
    return (PASSWORD_STORES as readonly unknown[]).includes(value) ? value as PasswordStore : 'auto';
  } catch { return 'auto'; }
}

/** `commandLine`: the `--password-store` value given at launch, or null without one. */
export function linuxPasswordStore(env: Env, commandLine: string | null, preference: PasswordStorePreference): PasswordStoreChoice {
  if (commandLine !== null) return { source: 'command-line', store: commandLine, append: null };
  if (preference !== 'auto') return { source: 'setting', store: preference, append: preference };
  const append = chromiumDefaultStore(env) === 'basic' ? 'gnome-libsecret' : null;
  return { source: 'automatic', store: append ?? 'electron-default', append };
}
