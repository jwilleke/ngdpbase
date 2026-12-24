/**
 * #1190 step 6: the rest of the unread list, triaged by hand. No value is read here.
 *
 * Removed, because no code in src/, addons/, views/ or scripts/ reads them, and
 * the configuration reference page and the guides still described them as live:
 *
 * - access-control.context-aware.enabled and .time-zone: their only reader,
 *   ConfigurationManager.getAccessControlConfig, was deleted in #3008.
 * - attachment.provider.basic.hashcontent, breadcrumbs.maxpages,
 *   default.template.dateformat, diff-provider, jsonorganizationsdatabase,
 *   jsonpersonsdatabase, markdown.footnotes.enabled, plugin.searchresult.showScore,
 *   plugin.versioning.use: no reader.
 * - directories.required-pages, directories.users: no reader (the pages and users
 *   folders come from other keys).
 * - logging.debug.enabled: no reader (the debug switches that act are
 *   logging.debug.login and logging.debug.requests).
 *
 * Kept: the 6 ngdpbase.features.export.* and ngdpbase.features.llm.* keys. The
 * ConfigAccessor "features" view lists every ngdpbase.features.* key, so they are
 * read there; they stay on the unread list with that reason.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const shipped = JSON.parse(read('config/app-default-config.json')) as Record<string, unknown>;
const unread = JSON.parse(read('scripts/config-key-unread.json')) as Record<string, string>;

const REMOVED = [
  'ngdpbase.access-control.context-aware.enabled',
  'ngdpbase.access-control.context-aware.time-zone',
  'ngdpbase.attachment.provider.basic.hashcontent',
  'ngdpbase.breadcrumbs.maxpages',
  'ngdpbase.default.template.dateformat',
  'ngdpbase.diff-provider',
  'ngdpbase.directories.required-pages',
  'ngdpbase.directories.users',
  'ngdpbase.jsonorganizationsdatabase',
  'ngdpbase.jsonpersonsdatabase',
  'ngdpbase.logging.debug.enabled',
  'ngdpbase.markdown.footnotes.enabled',
  'ngdpbase.plugin.searchresult.showScore',
  'ngdpbase.plugin.versioning.use'
];

const KEPT_FEATURES = [
  'ngdpbase.features.export.html',
  'ngdpbase.features.export.odt',
  'ngdpbase.features.export.pdf',
  'ngdpbase.features.llm.enabled',
  'ngdpbase.features.llm.endpoint',
  'ngdpbase.features.llm.model'
];

// Pages and guides an operator reads as the list of live settings.
const LIVE_DOCS = [
  'required-pages/928a1050-3542-4140-9cd4-515bac154c84.md',
  'config/README.md',
  'docs/admin/Backups.md',
  'docs/managers/AttachmentManager.md',
  'docs/managers/AttachmentManager-Complete-Guide.md',
  'docs/managers/ConfigurationManager-Complete-Guide.md',
  'docs/managers/PageManager-Complete-Guide.md',
  'docs/managers/RenderingManager-Complete-Guide.md',
  'docs/providers/BasicAttachmentProvider.md'
];

describe('#1190 step 6: the keys nothing reads are gone', () => {
  test.each(REMOVED)('%s is neither declared nor on the unread list', (key) => {
    expect(shipped).not.toHaveProperty(key);
    expect(unread).not.toHaveProperty(key);
  });

  test.each(LIVE_DOCS)('%s names none of them', (file) => {
    const text = read(file);
    for (const key of REMOVED) expect(text, `${file} still names ${key}`).not.toContain(key);
  });

  test.each(KEPT_FEATURES)('%s is read by the features view and stays, on the unread list', (key) => {
    expect(shipped).toHaveProperty(key);
    expect(unread).toHaveProperty(key);
  });

  test('the neighbours that act stay declared', () => {
    for (const key of [
      'ngdpbase.footnotes.enabled',
      'ngdpbase.logging.debug.login',
      'ngdpbase.logging.debug.requests',
      'ngdpbase.directories.pages',
      'ngdpbase.directories.data'
    ]) {
      expect(shipped, key).toHaveProperty(key);
    }
  });
});
