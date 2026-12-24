/**
 * The addresses a person can be reached at, as their identity record holds
 * them (#1969): the postal address to post to, and the email to send to.
 *
 * A person has a home address (`address`) and may have a `mailing`
 * PostalAddress in `contactPoint`. Postal mail goes to the mailing address
 * when there is one, else the home address. An address counts only when it
 * has a street and a town or a postal code: a town alone cannot be posted to.
 */
import type { Person } from '../types/Person.js';
import type { PostalAddress } from '../types/Organization.js';

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Whether `a` can be posted to: a street, and a town or a postal code. */
export function isPostable(a: unknown): a is PostalAddress {
  if (!a || typeof a !== 'object') return false;
  const x = a as Record<string, unknown>;
  return text(x.streetAddress) !== '' && (text(x.addressLocality) !== '' || text(x.postalCode) !== '');
}

/** The postal address to post to: the `mailing` PostalAddress, else the home address, else null. */
export function postalAddressOf(person: Pick<Person, 'address' | 'contactPoint'>): PostalAddress | null {
  const mailing = (person.contactPoint ?? []).find((c) => c && c['@type'] === 'PostalAddress' && (c as { contactType?: unknown }).contactType === 'mailing');
  if (isPostable(mailing)) return mailing;
  return isPostable(person.address) ? person.address : null;
}

/** The email on the identity record, trimmed, or null. */
export function recordEmailOf(person: Pick<Person, 'email'>): string | null {
  return text(person.email) || null;
}
