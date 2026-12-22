/**
 * #2946: the SystemInfo page's "Intersite References" section asked for
 * `ngdpbase.interWikiRef*`, a JSPWiki-era name no key has, so it printed
 * "No config keys match pattern". Every wildcard a shipped page hands to
 * ConfigAccessor must match at least one key in the default configuration.
 *
 * Reads the real `required-pages/*.md` and `config/app-default-config.json`,
 * and the plugin's own pattern, so a page and the config cannot drift apart again.
 */
import { promises as fs } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { wildcardKeyPattern } from '../ConfigAccessorPlugin';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** A wildcard that matches nothing in the default config on purpose. Say why. */
const NO_DEFAULT_KEYS: Record<string, string> = {
  'jspwiki.*': 'stale group in the Configuration Reference appendix, to remove in #2947',
  'log4j.*': 'stale group in the Configuration Reference appendix, to remove in #2947',
  'ngdpbase.maximum.*': 'stale group in the Configuration Reference appendix, to remove in #2947',
  'ngdpbase.schedules.*': 'stale group in the Configuration Reference appendix, to remove in #2947',
  'ngdpbase.url.*': 'stale group in the Configuration Reference appendix, to remove in #2947'
};

/** `[{ConfigAccessor key='x'}]` and `[{ConfigAccessorPlugin key="x" ...}]` calls. */
const CALL = /\[\{ConfigAccessor(?:Plugin)?\s[^}]*?\bkey\s*=\s*(['"])(.*?)\1[^}]*\}\]/g;

async function wildcardCalls(): Promise<Array<{ file: string; key: string }>> {
  const dir = path.join(ROOT, 'required-pages');
  const found: Array<{ file: string; key: string }> = [];
  for (const file of (await fs.readdir(dir)).filter(f => f.endsWith('.md')).sort()) {
    const text = await fs.readFile(path.join(dir, file), 'utf8');
    for (const m of text.matchAll(CALL)) {
      // `<prefix>.*` is the placeholder a page uses to explain the syntax, not a call to run.
      if (m[2].includes('*') && !m[2].includes('<')) found.push({ file, key: m[2] });
    }
  }
  return found;
}

describe('required pages: every ConfigAccessor wildcard matches a default config key (#2946)', () => {
  test('the pages carry wildcard calls to check', async () => {
    expect((await wildcardCalls()).length).toBeGreaterThan(50);
  });

  test('each wildcard matches at least one key in app-default-config.json', async () => {
    const config = JSON.parse(await fs.readFile(path.join(ROOT, 'config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
    const keys = Object.keys(config);

    const matchesNothing = (await wildcardCalls())
      .filter(({ key }) => !(key in NO_DEFAULT_KEYS))
      .filter(({ key }) => !keys.some(k => wildcardKeyPattern(key).test(k)))
      .map(({ file, key }) => `${file}: ${key}`);

    expect(matchesNothing).toEqual([]);
  });

  test('an allow-listed wildcard still matches nothing, so the entry is not left behind', async () => {
    const config = JSON.parse(await fs.readFile(path.join(ROOT, 'config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
    const keys = Object.keys(config);
    const stale = Object.keys(NO_DEFAULT_KEYS).filter(key => keys.some(k => wildcardKeyPattern(key).test(k)));
    expect(stale).toEqual([]);
  });
});
