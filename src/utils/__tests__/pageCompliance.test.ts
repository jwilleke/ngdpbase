import { describe, it, expect } from 'vitest';
import {
  checkPageFileCompliance,
  checkPageFilesCompliance,
  DEFAULT_VALID_SYSTEM_CATEGORIES
} from '../pageCompliance';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';

function makeValidPage(uuid = UUID_1, title = 'Sample Page', body = 'Clean markdown.') {
  return `---\ntitle: ${title}\nuuid: ${uuid}\nsystem-category: general\n---\n${body}\n`;
}

describe('pageCompliance (#1494)', () => {
  it('marks a valid page file as compliant', () => {
    const res = checkPageFileCompliance(
      { fileName: `${UUID_1}.md`, rawContent: makeValidPage(), directory: 'pages' },
      { validSystemCategories: DEFAULT_VALID_SYSTEM_CATEGORIES }
    );
    expect(res.compliant).toBe(true);
    expect(res.issues).toEqual([]);
    expect(res.convertible).toBe(true);
    expect(res.pageName).toBe('Sample Page');
  });

  it('does not flag more than 3 user-keywords (#3542)', () => {
    const raw = `---\ntitle: T\nuuid: ${UUID_1}\nsystem-category: general\nuser-keywords: [a, b, c, d, e]\n---\nbody\n`;
    const res = checkPageFileCompliance({ fileName: `${UUID_1}.md`, rawContent: raw, directory: 'pages' });
    expect(res.compliant).toBe(true);
    expect(res.issues).toEqual([]);
  });

  it('does not flag system-category General (#3542)', () => {
    const raw = `---\ntitle: T\nuuid: ${UUID_1}\nsystem-category: General\n---\nbody\n`;
    const res = checkPageFileCompliance({ fileName: `${UUID_1}.md`, rawContent: raw, directory: 'pages' });
    expect(res.compliant).toBe(true);
    expect(res.issues).toEqual([]);
  });

  it('still flags user-keywords that is not an array (#3542)', () => {
    const raw = `---\ntitle: T\nuuid: ${UUID_1}\nsystem-category: general\nuser-keywords: notalist\n---\nbody\n`;
    const res = checkPageFileCompliance({ fileName: `${UUID_1}.md`, rawContent: raw, directory: 'pages' });
    expect(res.issues.map((x) => x.code)).toContain('invalid-user-keywords');
  });

  it('flags missing frontmatter and marks non-convertible', () => {
    const res = checkPageFileCompliance({
      fileName: 'NoFrontmatter.md',
      rawContent: '# Just a heading\nSome text.',
      directory: 'pages'
    });
    expect(res.compliant).toBe(false);
    expect(res.convertible).toBe(false);
    expect(res.issues.map((i) => i.code)).toContain('missing-frontmatter');
  });

  it('flags frontmatter that fails to parse', () => {
    const res = checkPageFileCompliance({
      fileName: `${UUID_1}.md`,
      rawContent: '---\ntitle: [unclosed\n---\nbody',
      directory: 'pages'
    });
    expect(res.compliant).toBe(false);
    expect(res.convertible).toBe(false);
    expect(res.issues.map((i) => i.code)).toContain('yaml-parse-error');
  });

  it('flags missing required fields (title, uuid, system-category)', () => {
    const res = checkPageFileCompliance({
      fileName: 'Incomplete.md',
      rawContent: '---\ncategory: legacy\n---\nbody',
      directory: 'pages'
    });
    const codes = res.issues.map((i) => i.code);
    expect(codes).toContain('missing-title');
    expect(codes).toContain('missing-uuid');
    expect(codes).toContain('missing-system-category');
    expect(codes).toContain('deprecated-category');
  });

  it('flags filename not matching {uuid}.md', () => {
    const res = checkPageFileCompliance({
      fileName: 'WrongName.md',
      rawContent: makeValidPage(UUID_1),
      directory: 'pages'
    });
    expect(res.compliant).toBe(false);
    expect(res.issues.map((i) => i.code)).toContain('filename-uuid-mismatch');
  });

  it('flags invalid UUID format', () => {
    const res = checkPageFileCompliance({
      fileName: 'not-a-uuid.md',
      rawContent: makeValidPage('not-a-uuid'),
      directory: 'pages'
    });
    expect(res.compliant).toBe(false);
    expect(res.issues.map((i) => i.code)).toContain('invalid-uuid');
  });

  it('flags duplicate UUIDs across files', () => {
    const results = checkPageFilesCompliance([
      { fileName: `${UUID_1}.md`, rawContent: makeValidPage(UUID_1, 'First'), directory: 'pages', relativePath: `pages/${UUID_1}.md` },
      { fileName: `${UUID_1}.md`, rawContent: makeValidPage(UUID_1, 'Second'), directory: 'required-pages', relativePath: `required-pages/${UUID_1}.md` },
      { fileName: `${UUID_2}.md`, rawContent: makeValidPage(UUID_2, 'Unique'), directory: 'pages', relativePath: `pages/${UUID_2}.md` }
    ]);
    expect(results[0].compliant).toBe(false);
    expect(results[0].issues.map((i) => i.code)).toContain('duplicate-uuid');
    expect(results[1].compliant).toBe(false);
    expect(results[1].issues.map((i) => i.code)).toContain('duplicate-uuid');
    expect(results[2].compliant).toBe(true);
  });

  it('flags JSPWiki / non-NCM syntax via checkNcm callback without modifying content', () => {
    const raw = makeValidPage(UUID_1, 'Legacy', '!!! Heading\n__bold__');
    const res = checkPageFileCompliance(
      { fileName: `${UUID_1}.md`, rawContent: raw, directory: 'pages' },
      {
        checkNcm: () => ({
          changed: true,
          fixes: [{ step: 'jspwiki-headings', summary: 'Converted JSPWiki headings' }]
        })
      }
    );
    expect(res.compliant).toBe(false);
    expect(res.issues.map((i) => i.code)).toContain('ncm-syntax');
    expect(res.issues.find((i) => i.code === 'ncm-syntax')?.description).toContain('Converted JSPWiki headings');
  });

  it('detects private flag and owner from frontmatter', () => {
    const raw = `---\ntitle: Secret\nuuid: ${UUID_1}\nsystem-category: general\nprivate: true\nauthor: alice\n---\nhi\n`;
    const res = checkPageFileCompliance({ fileName: `${UUID_1}.md`, rawContent: raw, directory: 'pages' });
    expect(res.isPrivate).toBe(true);
    expect(res.owner).toBe('alice');
  });
});
