/**
 * #3169 (PR 1 of #1627's form steps): the setup form is built from
 * INSTALL_DECISIONS, so what the form offers and what the server accepts
 * cannot drift apart. `describeDecisions` is the form's view of that table.
 */
import { describeDecisions, INSTALL_DECISIONS, SITE_KINDS } from '../InstallService.js';

const CATEGORIES = {
  general: { storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/default/' } },
  system: { storageLocation: { defaultstore: 'pages/' } },
  journal: { storageLocation: { defaultstore: 'journal/', privatestore: 'journal/vaults/{user}/' } }
};

describe('describeDecisions (#3169)', () => {
  const steps = describeDecisions(CATEGORIES);

  test('one step per decision in the table, in its order, with the table words', () => {
    expect(steps.map((s) => s.id)).toEqual(INSTALL_DECISIONS.map((d) => d.id));
    for (const step of steps) {
      const decision = INSTALL_DECISIONS.find((d) => d.id === step.id);
      expect(step.title).toBe(decision?.title);
      expect(step.summary).toBe(decision?.summary);
      expect(step.defaultLabel.length).toBeGreaterThan(0);
    }
  });

  test('private store encryption lists only the categories that have a private store', () => {
    const encrypt = steps.find((s) => s.id === 'encrypt');
    expect(encrypt?.categories).toEqual(['general', 'journal']);
  });

  test('a site with no category config offers no encryption category, and does not fail', () => {
    expect(describeDecisions(undefined).find((s) => s.id === 'encrypt')?.categories).toEqual([]);
  });

  test('every suggestion for a kind of site is an answer the server itself accepts', () => {
    const context = { categories: CATEGORIES };
    for (const step of steps) {
      for (const kind of SITE_KINDS) {
        const suggestion = step.suggested[kind.id];
        if (suggestion === undefined) continue;
        const decision = INSTALL_DECISIONS.find((d) => d.id === step.id);
        const answer = step.control === 'perCategory'
          ? Object.fromEntries((step.categories ?? []).map((c) => [c, suggestion]))
          : suggestion;
        expect(() => decision?.resolve(answer, context)).not.toThrow();
      }
    }
  });
});
