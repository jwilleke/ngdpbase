/**
 * #2668 — the /profile contact details are separate titled cards, each with a
 * closed-state summary of what is set; a rejected save marks the bad box.
 * Renders the real view, which route tests stub.
 */

import ejs from 'ejs';
import path from 'path';
import { contactDetailsCard } from '../profileContactDetails';
import type { Person } from '../../types/Person';

const VIEW = path.join(process.cwd(), 'views', '_profile-contact-details.ejs');

const record: Person = {
  '@context': 'https://schema.org', '@type': 'Person', '@id': 'urn:uuid:1', identifier: 'pat',
  contactPoint: [
    { '@type': 'ContactPoint', contactType: 'mobile', telephone: '+442079460958' },
    { '@type': 'ContactPoint', contactType: 'emergency', name: 'Sam Sibling', telephone: '+14155552672' }
  ],
  address: { '@type': 'PostalAddress', streetAddress: '1 Home St', addressLocality: 'Town' }
} as Person;

const render = (extra: Record<string, unknown> = {}): Promise<string> =>
  ejs.renderFile(VIEW, {
    contactDetails: contactDetailsCard(record, { displayName: 'Pat Doe', email: 'pat@example.org' }, 'US'),
    contactDetailsSaved: null, contactDetailsError: null, pendingEmail: null, csrfToken: 'tok', ...extra
  });

/** The `<details>` element whose summary has this title. */
const card = (html: string, title: string): string => {
  const found = html.split('<details').slice(1).map((d) => d.split('</details>')[0]).find((d) => new RegExp(`<h6[^>]*>${title}</h6>`).test(d));
  if (!found) throw new Error(`no card titled ${title}`);
  return found;
};

describe('the contact details cards (#2668)', () => {
  test('Name and email, Phones, Emergency contact, Home address and Mailing address are separate closed cards', async () => {
    const html = await render();
    for (const title of ['Name and email', 'Phones', 'Emergency contact', 'Home address', 'Mailing address']) {
      expect(card(html, title)).toMatch(/^[^>]*id="[^"]+"[^>]*>\s*<summary class="card-summary"/);
      expect(card(html, title).split('>')[0]).not.toMatch(/\sopen/);
    }
    expect(html.match(/<form /g)).toHaveLength(1);
    expect(html.match(/type="submit"/g)).toHaveLength(1);
  });

  test('each closed card says what is set', async () => {
    const html = await render();
    const summary = (title: string): string => card(html, title).split('</summary>')[0];
    expect(summary('Name and email')).toContain('Pat Doe');
    expect(summary('Phones')).toContain('Mobile phone');
    expect(summary('Emergency contact')).toContain('Sam Sibling');
    expect(summary('Home address')).toContain('Town');
    expect(summary('Mailing address')).toContain('Not set');
  });

  test('a rejected box is marked, and only its card is open', async () => {
    const html = await render({ contactDetailsError: 'Mobile phone is wrong. Nothing was saved.', contactDetailsInvalid: 'mobilePhone' });
    const box = html.match(/<input[^>]*id="mobilePhone"[^>]*>/)?.[0] ?? '';
    expect(box).toContain('is-invalid');
    expect(box).toContain('aria-invalid="true"');
    expect(card(html, 'Phones').split('>')[0]).toMatch(/\sopen/);
    expect(card(html, 'Home address').split('>')[0]).not.toMatch(/\sopen/);
  });
});
