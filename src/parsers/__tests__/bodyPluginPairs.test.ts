import { findBodyPluginPairs } from '../bodyPluginPairs';

describe('findBodyPluginPairs (#2786)', () => {
  test('reads name, parameters and body of one pair', () => {
    const text = "x [{Probe title='A'}]body [{Hello}] here[{/Probe}] y";
    const [pair] = findBodyPluginPairs(text);
    expect(pair.name).toBe('Probe');
    expect(pair.inner).toBe("Probe title='A'");
    expect(pair.body).toBe('body [{Hello}] here');
    expect(text.slice(pair.start, pair.end)).toBe("[{Probe title='A'}]body [{Hello}] here[{/Probe}]");
  });

  test('text with no end tag has no pairs', () => {
    expect(findBodyPluginPairs('[{Probe}] and [{Hello}]')).toEqual([]);
  });

  test('an end tag with whitespace before the closing brace still closes', () => {
    expect(findBodyPluginPairs('[{A}]x[{/A }]')).toHaveLength(1);
  });

  test('same-name nesting returns the outer pair only, closing each on the nearest end tag', () => {
    const pairs = findBodyPluginPairs('[{A}]1[{A}]2[{/A}]3[{/A}]');
    expect(pairs).toHaveLength(1);
    expect(pairs[0].body).toBe('1[{A}]2[{/A}]3');
  });

  test('an open tag of another name left open inside a body belongs to the body', () => {
    const pairs = findBodyPluginPairs('[{A}]1[{B}]2[{/A}]');
    expect(pairs).toHaveLength(1);
    expect(pairs[0].body).toBe('1[{B}]2');
  });

  test('a later end tag cannot reach back past a closed pair of its own name', () => {
    expect(findBodyPluginPairs('[{A}]1[{/A}]2[{/A}]')).toHaveLength(1);
  });

  test('escaped tags and tags in inline code are not tags', () => {
    expect(findBodyPluginPairs('[[{A}]x[{/A}]')).toEqual([]);
    expect(findBodyPluginPairs('[{A}]x[[{/A}]')).toEqual([]);
    expect(findBodyPluginPairs('`[{A}]` x `[{/A}]`')).toEqual([]);
    expect(findBodyPluginPairs('\\[{A}]x[{/A}]')).toEqual([]);
  });

  test('variables are not tags', () => {
    expect(findBodyPluginPairs('[{$A}]x[{/A}]')).toEqual([]);
  });

  test('sibling pairs come back in page order', () => {
    expect(findBodyPluginPairs('[{A}]1[{/A}] [{B}]2[{/B}]').map((p) => p.name)).toEqual(['A', 'B']);
  });
});
