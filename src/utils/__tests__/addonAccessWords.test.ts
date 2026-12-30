/**
 * #1825 slice 3: the plain words an add-on declares for its rows of a person's
 * access view, in its config/default-config.json under
 * `ngdpbase.addons.<slug>.access-words`, keyed by event type (or by the
 * resource type a refusal is recorded against). Core takes only short plain
 * text under the add-on's own `<slug>-` names, and logs what it takes and
 * what it refuses.
 */
import logger from '../logger';
import { ACCESS_WORDS_MAX, accessWordsKey, readAccessWords } from '../addonAccessWords';

const spy = (level: 'info' | 'warn') => logger[level] as unknown as ReturnType<typeof vi.fn>;
const lines = (level: 'info' | 'warn'): string[] => spy(level).mock.calls.map((call) => String(call[0]));

const declare = (slug: string, words: unknown) => ({ [accessWordsKey(slug)]: words });

describe('accessWordsKey', () => {
  test('is the add-on\'s own key', () => {
    expect(accessWordsKey('phr')).toBe('ngdpbase.addons.phr.access-words');
  });
});

describe('readAccessWords', () => {
  beforeEach(() => {
    spy('info').mockClear();
    spy('warn').mockClear();
  });

  test('takes plain text under the add-on\'s own names and logs the count', () => {
    const words = readAccessWords('phr', declare('phr', { 'phr-record-read': 'viewed a lab result', 'phr-record': 'a lab result' }));
    expect([...words]).toEqual([['phr-record-read', 'viewed a lab result'], ['phr-record', 'a lab result']]);
    expect(lines('info')).toEqual(['[AddonsManager] access words loaded: addon=phr count=2']);
    expect(lines('warn')).toEqual([]);
  });

  test('an add-on that declares nothing contributes nothing and logs nothing', () => {
    expect(readAccessWords('phr', {}).size).toBe(0);
    expect(spy('info')).not.toHaveBeenCalled();
    expect(spy('warn')).not.toHaveBeenCalled();
  });

  test('a declaration that is not a map is refused whole', () => {
    expect(readAccessWords('phr', declare('phr', ['viewed a lab result'])).size).toBe(0);
    expect(readAccessWords('phr', declare('phr', 'viewed a lab result')).size).toBe(0);
    expect(lines('warn')).toEqual([
      '[AddonsManager] access words refused: addon=phr key=ngdpbase.addons.phr.access-words why=not a map of name to text',
      '[AddonsManager] access words refused: addon=phr key=ngdpbase.addons.phr.access-words why=not a map of name to text'
    ]);
    expect(spy('info')).not.toHaveBeenCalled();
  });

  test('a name not starting with the add-on\'s slug and a dash is ignored and logged', () => {
    const declared = JSON.parse('{"page-read":"viewed a secret","phrase-read":"x","phr":"x","phr-":"x","__proto__":"x","phr-ok":"fine"}') as unknown;
    const words = readAccessWords('phr', declare('phr', declared));
    expect([...words]).toEqual([['phr-ok', 'fine']]);
    expect(lines('warn').map((l) => /key=(\S+) why=(.*)$/.exec(l)?.slice(1))).toEqual([
      ['page-read', 'not one of this add-on\'s own names (phr-...)'],
      ['phrase-read', 'not one of this add-on\'s own names (phr-...)'],
      ['phr', 'not one of this add-on\'s own names (phr-...)'],
      ['phr-', 'not one of this add-on\'s own names (phr-...)'],
      ['__proto__', 'not one of this add-on\'s own names (phr-...)']
    ]);
    expect(lines('info')).toEqual(['[AddonsManager] access words loaded: addon=phr count=1']);
  });

  test('a name that belongs to another add-on whose slug extends this one is ignored and logged', () => {
    const words = readAccessWords('phr', declare('phr', { 'phr-x-record-read': 'viewed something of x', 'phr-record-read': 'viewed a lab result' }), ['phr', 'phr-x', 'ledger']);
    expect([...words]).toEqual([['phr-record-read', 'viewed a lab result']]);
    expect(lines('warn')).toEqual(['[AddonsManager] access words refused: addon=phr key=phr-x-record-read why=the name belongs to the add-on phr-x']);
  });

  test('only text is taken: a number, a map, a list, null, an empty or blank string is refused and logged', () => {
    const words = readAccessWords('phr', declare('phr', {
      'phr-a': 7, 'phr-b': { text: 'x' }, 'phr-c': ['x'], 'phr-d': null, 'phr-e': '', 'phr-f': '  \n\t ', 'phr-g': 'kept'
    }));
    expect([...words]).toEqual([['phr-g', 'kept']]);
    expect(lines('warn').map((l) => /key=(\S+) why=(.*)$/.exec(l)?.slice(1))).toEqual([
      ['phr-a', 'not text'], ['phr-b', 'not text'], ['phr-c', 'not text'], ['phr-d', 'not text'],
      ['phr-e', 'nothing left after cleaning'], ['phr-f', 'nothing left after cleaning']
    ]);
  });

  test('control characters and line breaks are taken out and runs of spaces are squeezed', () => {
    const words = readAccessWords('phr', declare('phr', { 'phr-a': '  viewed\r\na  lab\tresult\u0000\u001b\u007f ', 'phr-b': 'viewed a result' }));
    expect(words.get('phr-a')).toBe('viewed a lab result');
    expect(words.get('phr-b')).toBe('viewed a result');
  });

  test('markup is kept as text for the page to escape, not stripped', () => {
    expect(readAccessWords('phr', declare('phr', { 'phr-a': '<b>viewed</b> a result' })).get('phr-a')).toBe('<b>viewed</b> a result');
  });

  test('text over the cap is cut to it and logged', () => {
    const words = readAccessWords('phr', declare('phr', { 'phr-long': 'x'.repeat(ACCESS_WORDS_MAX + 50), 'phr-edge': 'y'.repeat(ACCESS_WORDS_MAX) }));
    expect(words.get('phr-long')).toBe('x'.repeat(ACCESS_WORDS_MAX));
    expect(words.get('phr-edge')).toBe('y'.repeat(ACCESS_WORDS_MAX));
    expect(lines('warn')).toEqual([`[AddonsManager] access words cut: addon=phr key=phr-long why=longer than ${ACCESS_WORDS_MAX} characters`]);
  });
});
