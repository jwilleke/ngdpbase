/**
 * #3308: the link a search hit carries. A file's hit opens the file at
 * `/view/files/{uuid}`; every other hit links as its page name does.
 */
import { hitUrl, pageUrl } from '../pageUrl';

const UUID = '3f2b8c1e-5d4a-4e7b-9a6c-1d2e3f4a5b6c';

describe('hitUrl (#3308)', () => {
  test('a public file hit opens the file by its uuid, where pageUrl gives a link the page route takes', () => {
    const hit = { name: `files/${UUID}`, kind: 'file' };
    expect(hitUrl(hit)).toBe(`/view/files/${UUID}`);
    expect(pageUrl(hit.name)).toBe(`/view/files%2F${UUID}`);
  });

  test('a vault file hit opens the file by the uuid it carries, not by its private name', () => {
    const hit = { name: 'private/molly/papers/Diary Scan.pdf', kind: 'file', uuid: UUID };
    expect(hitUrl(hit)).toBe(`/view/files/${UUID}`);
  });

  test('a page named like a file key, with no marker, links as a page', () => {
    const hit = { name: `files/${UUID}` };
    expect(hitUrl(hit)).toBe(pageUrl(hit.name));
  });

  test('a marker set to anything but "file" links as a page', () => {
    expect(hitUrl({ name: `files/${UUID}`, kind: 'page' })).toBe(pageUrl(`files/${UUID}`));
    expect(hitUrl({ name: 'Main', kind: true })).toBe('/view/Main');
  });

  test('a marked hit with no usable uuid links as a page rather than to a broken file link', () => {
    expect(hitUrl({ name: 'private/molly/papers/Scan.pdf', kind: 'file' })).toBe(pageUrl('private/molly/papers/Scan.pdf'));
    expect(hitUrl({ name: 'private/molly/papers/Scan.pdf', kind: 'file', uuid: '../../etc' })).toBe(pageUrl('private/molly/papers/Scan.pdf'));
  });

  test('a public page and a vault page link as pageUrl gives them', () => {
    expect(hitUrl({ name: 'Main' })).toBe('/view/Main');
    expect(hitUrl({ name: 'vaults/molly/papers/Contents' })).toBe(pageUrl('vaults/molly/papers/Contents'));
  });
});
