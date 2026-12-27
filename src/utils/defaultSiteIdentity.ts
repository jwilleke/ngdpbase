/**
 * Which of a site's name, favicon and address still hold the value ngdpbase ships with (#1878).
 *
 * Each instance should have its own: the name is typed to confirm a restore and shown by password
 * managers, the favicon tells browser tabs apart, and the address builds links in email and is the
 * passkey host. Used to warn on the admin dashboard and the restore cards. It warns only: a site on
 * the defaults still runs.
 */

import fs from 'node:fs';
import path from 'node:path';

/** The values in config/app-default-config.json. A test keeps these equal to the file. */
export const DEFAULT_SITE_IDENTITY = {
  name: 'ngdp-instance',
  favicon: '/favicon.svg',
  baseUrl: 'http://localhost:3000'
} as const;

/** The part of ConfigurationManager this reads. */
export interface IdentityConfig {
  getProperty(key: string, fallback?: unknown): unknown;
  getCustomProperty(key: string): unknown;
  /** Absent on a stand-in: then only the value is compared. */
  isBaseUrlExplicit?(): boolean;
}

export type SiteIdentityKey = 'name' | 'favicon' | 'address';

export interface SiteIdentityGap {
  key: SiteIdentityKey;
  /** What an administrator calls it. */
  label: string;
  /** Why it matters, in a sentence. */
  text: string;
  /** Its row in Admin > Configuration. */
  href: string;
}

const row = (key: string): string => `/admin/configuration#config-${key}`;

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

const trimSlash = (s: string): string => s.trim().replace(/\/+$/, '');

/** What the page shows besides the site's own settings. */
export interface IdentityContext {
  /**
   * The active theme's icon when it is not the shipped one (see `ownThemeFavicon`), else null or absent.
   * The page shows it when the site's own settings name no icon, so the check has to look at it too (#3152).
   */
  themeFavicon?: string | null;
}

/**
 * The active theme's icon as a URL path, when it is a file that differs from the shipped icon in `publicDir`.
 * Null for the shipped `/favicon.svg`, a missing file, a path outside the themes folder, and a theme that
 * carries a byte-for-byte copy of the shipped icon (the `default` and `flatly` themes do).
 * `faviconPath` is what `ThemeManager` resolved, such as `/themes/volcano/assets/favicon.svg`.
 */
export function ownThemeFavicon(faviconPath: string, themesDir: string, publicDir: string): string | null {
  const m = /^\/themes\/([^/]+)\/assets\/(favicon\.(?:svg|png))$/.exec(faviconPath);
  if (!m || m[1] === '..' || m[1] === '.') return null;
  try {
    const theirs = fs.readFileSync(path.join(themesDir, m[1], 'assets', m[2]));
    const shipped = fs.readFileSync(path.join(publicDir, m[2]));
    return theirs.equals(shipped) ? null : faviconPath;
  } catch {
    return null;
  }
}

/**
 * The ones still on the shipped value, in the order name, favicon, address.
 * The favicon is the shipped one when the site's own settings name none (or the shipped path) and the
 * active theme shows none of its own: the default `/favicon.svg` never wins over the theme's, so a value
 * the site set, or an icon its theme brings, is its own.
 */
export function defaultSiteIdentity(config: IdentityConfig, context: IdentityContext = {}): SiteIdentityGap[] {
  const gaps: SiteIdentityGap[] = [];

  const name = text(config.getProperty('ngdpbase.application-name', '')).trim();
  if (name === '' || name === DEFAULT_SITE_IDENTITY.name) {
    gaps.push({
      key: 'name',
      label: 'Site name',
      text: "It is still the name the site shipped with, so a restore confirmation and a password manager's list of passkeys can't tell this site from another.",
      href: row('ngdpbase.application-name')
    });
  }

  const favicon = config.getCustomProperty('ngdpbase.favicon-path');
  const siteIcon = typeof favicon === 'string' ? favicon.trim() : '';
  const siteSetsOwn = siteIcon !== '' && siteIcon !== DEFAULT_SITE_IDENTITY.favicon;
  const themeBringsOwn = siteIcon === '' && typeof context.themeFavicon === 'string' && context.themeFavicon !== '';
  if (!siteSetsOwn && !themeBringsOwn) {
    gaps.push({
      key: 'favicon',
      label: 'Site icon (favicon)',
      text: 'It is still the icon the site shipped with, so its browser tab looks like every other site on it.',
      href: row('ngdpbase.favicon-path')
    });
  }

  const address = trimSlash(text(config.getProperty('ngdpbase.application.base-url', DEFAULT_SITE_IDENTITY.baseUrl)));
  if (config.isBaseUrlExplicit?.() === false || address === '' || address === DEFAULT_SITE_IDENTITY.baseUrl) {
    gaps.push({
      key: 'address',
      label: 'Site address',
      text: 'It is still the address the site shipped with. Links in email use it, and passkeys are tied to its host name, so two sites on the same host name share their passkeys. Change it before people set up passkeys: changing the host name later leaves existing passkeys unusable.',
      href: row('ngdpbase.application.base-url')
    });
  }

  return gaps;
}
