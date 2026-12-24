/**
 * #1190 step 5: the SMS and storage keys, triaged by hand. No value is read here.
 *
 * Removed, because nothing reads them (src/, addons/, views/, scripts/, and the
 * default branches of ngdpbase-addons, ngdp-accounting-addons and yourphr):
 *
 * - backup.compress: archives are always compressed; no setting changes that.
 * - backup.auto-backup-interval: the schedule is auto-backup-time and auto-backup-days.
 * - media.readonly: FileSystemMediaProvider is built with `readonly: true` in code.
 *
 * Kept, because a reader exists: the 7 SMS keys. TwilioSmsTransport builds
 * `ngdpbase.sms.transport.twilio.<name>` and AndroidGatewayTransport builds
 * `ngdpbase.sms.android-gateway.<name>`, each on every send.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const shipped = JSON.parse(read('config/app-default-config.json')) as Record<string, unknown>;
const unread = JSON.parse(read('scripts/config-key-unread.json')) as Record<string, string>;

const REMOVED = ['ngdpbase.backup.compress', 'ngdpbase.backup.auto-backup-interval', 'ngdpbase.media.readonly'];

const KEPT_SMS = [
  'ngdpbase.sms.android-gateway.url',
  'ngdpbase.sms.android-gateway.username',
  'ngdpbase.sms.android-gateway.password',
  'ngdpbase.sms.transport.twilio.account-sid',
  'ngdpbase.sms.transport.twilio.auth-token',
  'ngdpbase.sms.transport.twilio.from',
  'ngdpbase.sms.transport.twilio.messaging-service-sid'
];

// Pages and guides an operator reads as the list of live settings.
const LIVE_DOCS = [
  'required-pages/928a1050-3542-4140-9cd4-515bac154c84.md',
  'docs/admin/Backups.md',
  'docs/guides/backup-restore-guide.md',
  'docs/managers/BackupManager.md',
  'docs/managers/BackupManager-Complete-Guide.md',
  'docs/planning/plan-private-folder.md'
];

// Whole key only: `backup.compress` is a prefix of the unrelated `backup.compression`.
function namesKey(text: string, key: string): boolean {
  for (let at = text.indexOf(key); at !== -1; at = text.indexOf(key, at + 1)) {
    const next = text.charAt(at + key.length);
    if (!/[\w-]/.test(next)) return true;
  }
  return false;
}

describe('#1190 step 5: the SMS and storage keys nothing reads are gone', () => {
  test.each(REMOVED)('%s is neither declared nor on the unread list', (key) => {
    expect(shipped).not.toHaveProperty(key);
    expect(unread).not.toHaveProperty(key);
  });

  test.each(LIVE_DOCS)('%s names none of them', (file) => {
    const text = read(file);
    for (const key of REMOVED) expect(namesKey(text, key), `${file} still names ${key}`).toBe(false);
  });

  test.each(KEPT_SMS)('%s has a reader and stays declared, off the unread list', (key) => {
    expect(shipped).toHaveProperty(key);
    expect(unread).not.toHaveProperty(key);
  });

  test('the backup and media settings that act stay declared', () => {
    for (const key of [
      'ngdpbase.backup.auto-backup',
      'ngdpbase.backup.auto-backup-time',
      'ngdpbase.backup.auto-backup-days',
      'ngdpbase.backup.max-backups',
      'ngdpbase.media.enabled',
      'ngdpbase.media.folders'
    ]) {
      expect(shipped, key).toHaveProperty(key);
    }
  });
});
