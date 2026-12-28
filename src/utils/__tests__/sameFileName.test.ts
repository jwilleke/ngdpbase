import { sameFileName } from '../sameFileName';

describe('sameFileName (#3246)', () => {
  test('equal names are the same', () => {
    expect(sameFileName('Policy.pdf', 'Policy.pdf')).toBe(true);
  });

  test('case does not matter', () => {
    expect(sameFileName('Policy.pdf', 'policy.PDF')).toBe(true);
  });

  test('a decomposed and a composed form of one name are the same, in any case', () => {
    expect(sameFileName('Café.txt', 'café.TXT')).toBe(true);
    expect(sameFileName('CAFÉ.txt', 'café.txt')).toBe(true);
  });

  test('different names are different', () => {
    expect(sameFileName('Policy.pdf', 'Policy2.pdf')).toBe(false);
    expect(sameFileName('Policy.pdf', 'Policy.pdf ')).toBe(false);
  });
});
