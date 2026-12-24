/**
 * #1190 — a key that code reads is a key the shipped config declares.
 *
 * The guard is `scripts/check-config-keys.ts` (`npm run lint:config-keys`).
 * Run over this repository it must report nothing. Run over a planted tree it
 * must name a misspelt key, as `AttachmentHandler` once had six, and nothing
 * the config declares, allow-lists or builds at run time.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keyReads, readsByPrefix, scan } from '../check-config-keys';
import { CONFIG_KEY_ALLOWLIST } from '../../src/utils/configKeyAllowlist';

describe('#1190 lint:config-keys — a key read is a key declared', () => {
  test('this repository has no finding', () => {
    expect(scan().findings.map((f) => `${f.file}:${f.line} ${f.detail}`)).toEqual([]);
  });

  test('this repository is scanned against the one shared allow-list (#1190)', () => {
    // scan() with no list reads the module ConfigurationManager also reads,
    // so a key the check accepts is a key the run-time warning leaves silent.
    expect(scan().findings).toEqual(scan(undefined, CONFIG_KEY_ALLOWLIST).findings);
  });

  test('the sweep reads literal keys, not run-time-built ones', () => {
    const source = [
      "cm.getProperty('ngdpbase.a.b', 1);",
      'cm.getResolvedDataPath("ngdpbase.c.d", "./x");',
      'cm.getProperty(`ngdpbase.e.${slug}.f`, 1);',
      'cm.getProperty(key, 1);'
    ].join('\n');
    expect(keyReads(source)).toEqual([
      { key: 'ngdpbase.a.b', line: 1 },
      { key: 'ngdpbase.c.d', line: 2 }
    ]);
  });

  test('the sweep reads generic calls and optional-chaining calls', () => {
    const source = [
      "cm.getProperty<number>('ngdpbase.g.one', 1);",
      "cm.getProperty?.('ngdpbase.o.two', 1);",
      "cm?.getResolvedDataPath?.('ngdpbase.o.three', './x');",
      "cm.getProperty<string>?.('ngdpbase.g.four', 'x');",
      "cm.getResolvedDataPath<string>('ngdpbase.g.five', './x');"
    ].join('\n');
    expect(keyReads(source)).toEqual([
      { key: 'ngdpbase.g.one', line: 1 },
      { key: 'ngdpbase.o.two', line: 2 },
      { key: 'ngdpbase.o.three', line: 3 },
      { key: 'ngdpbase.g.four', line: 4 },
      { key: 'ngdpbase.g.five', line: 5 }
    ]);
  });

  test('the sweep skips a mention in a comment', () => {
    const source = [
      "// cm.getProperty('ngdpbase.in.line.comment', 1)",
      ' * cm.getProperty(\'ngdpbase.in.block.comment\', 1)',
      "/* cm.getProperty('ngdpbase.in.block.open', 1) */",
      "cm.getProperty('ngdpbase.real', 1);"
    ].join('\n');
    expect(keyReads(source)).toEqual([{ key: 'ngdpbase.real', line: 4 }]);
  });

  describe('a planted tree', () => {
    let root: string;
    const plant = (rel: string, text: string): void => {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'config-keys-'));
      plant('config/app-default-config.json', JSON.stringify({ 'ngdpbase.attachment.enhanced.generatethumbnails': true }));
      plant('addons/planted/config/default-config.json', JSON.stringify({ 'ngdpbase.addons.planted.enabled': true }));
      plant('src/Handler.ts', [
        "const ok = cm.getProperty('ngdpbase.attachment.enhanced.generatethumbnails', true);",
        "const typo = cm.getProperty('ngdpbase.attachment.enhanced.generate-thumbnails', true);",
        "const deliberate = cm.getProperty('ngdpbase.filters.unshipped', 1);",
        'const built = cm.getProperty(`ngdpbase.addons.${slug}.enabled`, true);',
        ''
      ].join('\n'));
      plant('addons/planted/index.ts', "export const on = (cm: any) => cm.getProperty('ngdpbase.addons.planted.enabled', true);\n");
      plant('src/__tests__/Handler.test.ts', "cm.getProperty('ngdpbase.only.in.a.test', 1);\n");
    });

    const planted = { 'ngdpbase.filters.unshipped': 'internal tuning' };

    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    test('a misspelt key is the one finding; declared, allow-listed, built and test keys are not', () => {
      const found = scan(root, planted).findings;
      expect(found.map((f) => `${f.file}:${f.line}`)).toEqual(['src/Handler.ts:2']);
      expect(found[0].detail).toMatch(/ngdpbase\.attachment\.enhanced\.generate-thumbnails/);
      expect(found[0].detail).toMatch(/configKeyAllowlist\.ts/);
    });

    test('an allow-list entry that is declared now, or read by nothing, is a finding', () => {
      const found = scan(root, {
        'ngdpbase.filters.unshipped': 'internal tuning',
        'ngdpbase.attachment.enhanced.generatethumbnails': 'was unshipped',
        'ngdpbase.gone': 'code removed'
      }).findings.filter((f) => f.file.endsWith('configKeyAllowlist.ts'));
      expect(found.map((f) => f.detail)).toEqual([
        expect.stringMatching(/"ngdpbase\.attachment\.enhanced\.generatethumbnails" is declared now/),
        expect.stringMatching(/"ngdpbase\.gone" is read by no code/)
      ]);
    });
  });
});

describe('#1190 lint:config-keys — a key declared is a key read', () => {
  test('this repository declares no key that nothing reads, except those listed with a reason', () => {
    const unread = scan().findings.filter((f) => /no code reads/.test(f.detail));
    expect(unread.map((f) => f.detail)).toEqual([]);
  });

  test('no reason in the unread list is left as "pending triage"', () => {
    const list = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config-key-unread.json'), 'utf8')) as Record<string, string>;
    expect(Object.keys(list).length).toBeGreaterThan(0);
    for (const [key, reason] of Object.entries(list)) {
      expect(reason, key).not.toMatch(/pending triage/i);
      expect(reason.length, key).toBeGreaterThan(20);
    }
  });

  test('a key built from a prefix constant is a read of that key', () => {
    const source = [
      "const KEY = 'ngdpbase.sms.transport.twilio.';",
      'const sid = text(`${KEY}account-sid`);',
      "const prefix = 'ngdpbase.managers.addons-manager.install';",
      'const reg = read(`${prefix}.registry`, 1);'
    ].join('\n');
    expect(readsByPrefix(source, 'ngdpbase.sms.transport.twilio.account-sid')).toBe(true);
    expect(readsByPrefix(source, 'ngdpbase.managers.addons-manager.install.registry')).toBe(true);
    // The prefix is there, the name is not: nothing reads this one.
    expect(readsByPrefix(source, 'ngdpbase.sms.transport.twilio.never-built')).toBe(false);
    // A prefix of two segments is a namespace, not a reader: it proves nothing.
    expect(readsByPrefix("const n = 'ngdpbase.user'; const x = 'enabled';", 'ngdpbase.user.enabled')).toBe(false);
  });

  describe('a planted tree', () => {
    let root: string;
    const plant = (rel: string, text: string): void => {
      const file = path.join(root, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    const detail = (unread: Record<string, string>): string[] =>
      scan(root, {}, unread).findings.filter((f) => /no code reads|is read now|is not declared/.test(f.detail)).map((f) => f.detail);

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'config-keys-unread-'));
      plant('config/app-default-config.json', JSON.stringify({
        '_comment_x': 'a comment key is not a setting',
        'ngdpbase.read.literal': 1,
        'ngdpbase.read.in.comment.only': 1,
        'ngdpbase.dead.key': 1,
        'ngdpbase.listed.dead': 1,
        'ngdpbase.sms.gateway.url': '',
        'ngdpbase.managers.page-manager.enabled': true,
        'ngdpbase.filters.spam.priority': 1,
        'ngdpbase.addons.planted.enabled': true
      }));
      plant('src/Reader.ts', [
        "const a = cm.getProperty('ngdpbase.read.literal', 1);",
        "// cm.getProperty('ngdpbase.read.in.comment.only', 1)",
        "const KEY = 'ngdpbase.sms.gateway';",
        'const url = cm.getProperty(`${KEY}.url`, "");',
        ''
      ].join('\n'));
      plant('src/__tests__/Reader.test.ts', "expect(cm.getProperty('ngdpbase.dead.key', 1)).toBe(1);\n");
    });

    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    test('a declared key nothing reads is a finding; literal, prefix, built and comment keys are judged correctly', () => {
      const found = detail({ 'ngdpbase.listed.dead': 'No code reads it; the docs still describe it, to be removed with them.' });
      expect(found).toEqual([
        expect.stringMatching(/"ngdpbase\.dead\.key".*no code reads/),
        expect.stringMatching(/"ngdpbase\.read\.in\.comment\.only".*no code reads/)
      ]);
    });

    test('an unread-list entry that is read now, or no longer declared, is a finding', () => {
      const found = detail({
        'ngdpbase.dead.key': 'listed with a reason that is long enough',
        'ngdpbase.read.literal': 'listed although a literal read exists',
        'ngdpbase.listed.dead': 'listed with a reason that is long enough',
        'ngdpbase.read.in.comment.only': 'listed with a reason that is long enough',
        'ngdpbase.gone.from.config': 'removed from the config already'
      });
      expect(found).toEqual([
        expect.stringMatching(/"ngdpbase\.gone\.from\.config" is not declared/),
        expect.stringMatching(/"ngdpbase\.read\.literal" is read now/)
      ]);
    });
  });
});
