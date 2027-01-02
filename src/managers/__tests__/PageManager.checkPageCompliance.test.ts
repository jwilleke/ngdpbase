/**
 * #1494: PageManager.checkPageCompliance — report-only, admin-only,
 * private pages visible only to their owner, never writes to disk.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import PageManager from '../PageManager';
import { checkPageFilesCompliance } from '../../utils/pageCompliance';
import { parsePageFrontmatter } from '../../utils/pageFrontmatter';

const UUID_GOOD = '11111111-1111-4111-8111-111111111111';
const UUID_BAD = '22222222-2222-4222-8222-222222222222';
const UUID_PRIV_ADMIN = '33333333-3333-4333-8333-333333333333';
const UUID_PRIV_OTHER = '44444444-4444-4444-8444-444444444444';

describe('PageManager.checkPageCompliance (#1494)', () => {
  let tmpDir: string;
  let pagesDir: string;
  let reqDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdp-compliance-'));
    pagesDir = path.join(tmpDir, 'pages');
    reqDir = path.join(tmpDir, 'required-pages');
    fs.mkdirSync(pagesDir, { recursive: true });
    fs.mkdirSync(reqDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makePm(grantsAdmin: boolean) {
    const engine = {
      getManager: (name: string) => {
        if (name === 'PolicyDecisionPoint') {
          return { permits: async (_who: unknown, perm: string) => perm === 'admin-system' && grantsAdmin };
        }
        if (name === 'ConfigurationManager') {
          return {
            getResolvedDataPath: (key: string) => key === 'ngdpbase.page.provider.filesystem.storagedir' ? pagesDir : tmpDir,
            getProperty: (key: string) => key === 'ngdpbase.page.provider.filesystem.requiredpagesdir' ? reqDir : undefined
          };
        }
        return null;
      }
    };
    return new PageManager(engine);
  }

  it('returns null for non-admins', async () => {
    const pm = makePm(false);
    const res = await pm.checkPageCompliance({ username: 'alice', authenticated: true, roles: ['editor'] });
    expect(res).toBeNull();
  });

  it('finds non-compliant files, shows private pages only to their owner, and never writes', async () => {
    const goodPath = path.join(pagesDir, `${UUID_GOOD}.md`);
    const badPath = path.join(pagesDir, 'WrongName.md');
    const privAdminPath = path.join(pagesDir, `${UUID_PRIV_ADMIN}.md`);
    const privOtherPath = path.join(pagesDir, `${UUID_PRIV_OTHER}.md`);

    const goodContent = `---\ntitle: Good\nuuid: ${UUID_GOOD}\nsystem-category: general\n---\nClean body.\n`;
    const badContent = `---\ntitle: Bad\nuuid: ${UUID_BAD}\nsystem-category: general\n---\n!!! Legacy heading\n`;
    const privAdminContent = `---\ntitle: AdminSecret\nuuid: ${UUID_PRIV_ADMIN}\nsystem-category: general\nprivate: true\nauthor: admin\n---\n!!! Private heading\n`;
    const privOtherContent = `---\ntitle: BobSecret\nuuid: ${UUID_PRIV_OTHER}\nsystem-category: general\nprivate: true\nauthor: bob\n---\n!!! Bob heading\n`;

    fs.writeFileSync(goodPath, goodContent, 'utf8');
    fs.writeFileSync(badPath, badContent, 'utf8');
    fs.writeFileSync(privAdminPath, privAdminContent, 'utf8');
    fs.writeFileSync(privOtherPath, privOtherContent, 'utf8');

    const pm = makePm(true);
    const results = await pm.checkPageCompliance({ username: 'admin', authenticated: true, roles: ['admin'] });
    expect(results).not.toBeNull();
    const names = results!.map((r) => r.pageName);
    expect(names).toContain('Bad');
    expect(names).toContain('AdminSecret');
    expect(names).not.toContain('Good');
    expect(names).not.toContain('BobSecret');

    const badEntry = results!.find((r) => r.pageName === 'Bad')!;
    expect(badEntry.issues.map((i) => i.code)).toContain('filename-uuid-mismatch');
    expect(badEntry.issues.map((i) => i.code)).toContain('ncm-syntax');

    // Verify report-only: files on disk are byte-for-byte unchanged.
    expect(fs.readFileSync(badPath, 'utf8')).toBe(badContent);
    expect(fs.readFileSync(privAdminPath, 'utf8')).toBe(privAdminContent);
  });
});

describe('PageManager.checkPageCompliance: system and documentation pages (#3558)', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ngdp-compliance-3558-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makePmFor(pagesDir: string, reqDir: string) {
    const engine = {
      getManager: (name: string) => {
        if (name === 'PolicyDecisionPoint') {
          return { permits: async (_who: unknown, perm: string) => perm === 'admin-system' };
        }
        if (name === 'ConfigurationManager') {
          return {
            getResolvedDataPath: () => pagesDir,
            getProperty: () => reqDir
          };
        }
        return null;
      }
    };
    return new PageManager(engine);
  }

  const ADMIN = { username: 'admin', authenticated: true, roles: ['admin'] };

  it('does not list system or documentation pages, still lists general ones', async () => {
    const reqDir = path.join(tmpDir, 'required-pages');
    fs.mkdirSync(reqDir, { recursive: true });
    const page = (uuid: string, title: string, cat: string) =>
      fs.writeFileSync(
        path.join(reqDir, `${uuid}.md`),
        `---\ntitle: ${title}\nuuid: ${uuid}\nsystem-category: ${cat}\n---\n!!! Legacy heading\n`
      );
    page('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'SysPage', 'system');
    page('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'DocPage', 'documentation');
    page('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'CapDocPage', 'Documentation');
    page('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'GeneralPage', 'general');

    const pm = makePmFor(path.join(tmpDir, 'pages'), reqDir);
    const results = await pm.checkPageCompliance(ADMIN);
    expect(results!.map((r) => r.pageName)).toEqual(['GeneralPage']);
  });

  it('the shared check still flags a system page with legacy syntax', () => {
    const uuid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const results = checkPageFilesCompliance(
      [
        {
          fileName: `${uuid}.md`,
          rawContent: `---\ntitle: SysLegacy\nuuid: ${uuid}\nsystem-category: system\n---\n!!! Legacy heading\n`,
          directory: 'required-pages'
        },
        {
          fileName: 'WrongName.md',
          rawContent: `---\ntitle: DocBadName\nuuid: ${uuid.replace(/e/g, 'f')}\nsystem-category: Documentation\n---\nClean.\n`,
          directory: 'required-pages'
        }
      ],
      {
        checkNcm: (raw) => {
          const pm = makePmFor(path.join(tmpDir, 'pages'), path.join(tmpDir, 'required-pages'));
          const fixed = pm.normalizePageContent(parsePageFrontmatter(raw).content);
          return { changed: fixed.changes.length > 0, fixes: fixed.changes };
        }
      }
    );
    expect(results[0].compliant).toBe(false);
    expect(results[0].issues.map((i) => i.code)).toContain('ncm-syntax');
    expect(results[1].compliant).toBe(false);
    expect(results[1].issues.map((i) => i.code)).toContain('filename-uuid-mismatch');
  });

  it('finds zero problems in the shipped required-pages files, exempt categories included', async () => {
    const reqDir = path.resolve(__dirname, '../../../required-pages');
    const pm = makePmFor(path.join(tmpDir, 'pages'), reqDir);
    const inputs = fs.readdirSync(reqDir)
      .filter((f) => f.endsWith('.md'))
      .map((fileName) => ({
        fileName,
        rawContent: fs.readFileSync(path.join(reqDir, fileName), 'utf8'),
        directory: 'required-pages',
        relativePath: `required-pages/${fileName}`
      }));
    const results = checkPageFilesCompliance(inputs, {
      checkNcm: (raw) => {
        const fixed = pm.normalizePageContent(parsePageFrontmatter(raw).content);
        return { changed: fixed.changes.length > 0, fixes: fixed.changes };
      }
    });
    const summary = results
      .filter((r) => !r.compliant)
      .map((r) => `${r.relativePath}: ${r.issues.map((i) => i.code).join(',')}`);
    expect(summary).toEqual([]);
  });
});
