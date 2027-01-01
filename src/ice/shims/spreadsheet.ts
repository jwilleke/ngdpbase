/**
 * What the .xlsx and .ods cleaners share (#2166): the archive is read with
 * `readZip`, the XML parts that hold formulas are parsed and their formula
 * cells replaced by their values, and the archive is written back with
 * `packZip`. A part that is not changed is copied byte for byte, and a file
 * with no formula is returned as the very bytes given.
 *
 * What could not be checked is kept as it is, with a warning (jwilleke,
 * 2027-01-01: ngdpbase advises and does not decide for the people running a
 * site): a password-protected file, an archive `readZip` refuses or leaves a
 * member out of, a part that is not well-formed XML or that carries a
 * document type (which can define entities). {@link CannotCheck} says why and
 * what to do, and {@link vetSpreadsheet} turns it into a warning on the very
 * bytes given. Any other error, a fault in the cleaner itself, is not caught:
 * vetting refuses the file, since nothing is known about it.
 *
 * Text and attribute values are carried as they are written (`processEntities`
 * is off): `&#10;` stays `&#10;`, and the builder writes back what the parser
 * read. Anything that reads a value as text decodes a copy (`decodeEntities`).
 */

import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
import type { IceCleanResult } from '../types.js';
import { packZip, readZip, type ZipEntry, type ZipReadLimits } from '../../utils/zipArchive.js';
import { FORMULA_START, PLAIN_NUMBER } from './csv.js';

/** One XML node in `preserveOrder` form: its tag maps to its children, its attributes sit under `:@`. */
export type XmlNode = Record<string, unknown> & { ':@'?: Record<string, string> };

const LIMITS: ZipReadLimits = { maxEntries: 5000, maxTotalBytes: 200 * 1024 * 1024, maxFileBytes: 50 * 1024 * 1024 };

const OPTIONS = {
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
  processEntities: false,
  ignoreDeclaration: false,
  ignorePiTags: false,
  commentPropName: '#comment',
  cdataPropName: '#cdata'
} as const;

const parser = new XMLParser(OPTIONS);
const builder = new XMLBuilder({ ...OPTIONS, suppressEmptyNode: true, format: false });

/** The tag a node has, if it has one (a text node has `#text`). */
export function tagOf(node: XmlNode): string | undefined {
  return Object.keys(node).find(k => k !== ':@');
}

/** A tag without its namespace prefix. */
export function localName(tag: string): string {
  return tag.slice(tag.lastIndexOf(':') + 1);
}

/** Children of a node, as the array the parser made. */
export function childrenOf(node: XmlNode): XmlNode[] {
  const tag = tagOf(node);
  const kids = tag ? node[tag] : undefined;
  return Array.isArray(kids) ? kids as XmlNode[] : [];
}

const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** A copy of XML text with its character references and five named entities decoded, for a check only: what is written back stays as it was. */
export function decodeEntities(value: string): string {
  return value.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/g, (whole, dec?: string, hex?: string, name?: string) => {
    if (name) return NAMED_ENTITIES[name];
    const code = dec !== undefined ? parseInt(dec, 10) : parseInt(hex ?? '', 16);
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/**
 * A cell's cached or displayed text as written in the XML, made safe to show
 * as text: a formula character at the start (in the decoded text, so
 * `&#61;` counts) gets a leading `'`, as in a CSV cell.
 */
export function guardText(value: string): string {
  const shown = decodeEntities(value);
  return FORMULA_START.test(shown) && !PLAIN_NUMBER.test(shown.trim()) ? `'${value}` : value;
}

const RESAVE = 'To have them checked, re-save the file in Excel or LibreOffice and upload it again.';
const PASSWORD = 'it is password-protected, so it could not be opened';

/** The first eight bytes of an OLE compound file, which is what Excel makes of a password-protected .xlsx. */
const OLE_MAGIC = Buffer.from('d0cf11e0a1b11ae1', 'hex');

/**
 * Something the cleaner cannot check. `reason` says why and `action` what the
 * uploader can do to have the file checked; the file is kept as it is.
 */
export class CannotCheck extends Error {
  constructor(readonly reason: string, readonly action: string = RESAVE) {
    super(reason);
    this.name = 'CannotCheck';
  }
}

export function cannotCheck(reason: string, action?: string): CannotCheck {
  return new CannotCheck(reason, action);
}

/** The password case, with the one thing to do about it. */
function passwordProtected(): CannotCheck {
  return cannotCheck(PASSWORD, 'To have them checked, remove the password in Excel or LibreOffice and upload the file again.');
}

export function parseXmlPart(path: string, bytes: Buffer): XmlNode[] {
  const source = bytes.toString('utf8');
  if (/<!DOCTYPE/i.test(source)) throw cannotCheck(`"${path}" has a document type, which can define entities`);
  const valid = XMLValidator.validate(source);
  if (valid !== true) throw cannotCheck(`"${path}" is not well-formed XML (${valid.err.msg})`);
  return parser.parse(source) as XmlNode[];
}

/**
 * Clean one spreadsheet archive. `wants` says which parts may hold formulas;
 * `clean` changes the parsed part in place and returns how many formulas it
 * replaced. A `mimetype` entry is kept first and stored, as an ODS requires.
 * `finish`, given the entries to write when at least one formula was replaced,
 * returns the entries to write instead (the .xlsx shim drops its calculation
 * chain there).
 */
export async function cleanSpreadsheet(
  bytes: Buffer,
  wants: (path: string, bytes: Buffer) => boolean,
  clean: (tree: XmlNode[]) => number,
  finish?: (entries: ZipEntry[]) => ZipEntry[],
  encrypted?: (entries: ZipEntry[]) => boolean
): Promise<{ bytes: Buffer; formulas: number }> {
  if (bytes.subarray(0, OLE_MAGIC.length).equals(OLE_MAGIC)) throw passwordProtected();
  const skipped: Array<{ path: string; size: number }> = [];
  const omitted: string[] = [];
  let entries: ZipEntry[];
  try {
    entries = readZip(bytes, LIMITS, undefined, skipped, 0, omitted);
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).replace(/^zipArchive: /, '');
    throw /is encrypted$/.test(message) ? passwordProtected() : cannotCheck(`it could not be opened as a spreadsheet (${message})`);
  }
  if (encrypted?.(entries)) throw passwordProtected();
  const big = skipped.length;
  if (big > 0) throw cannotCheck(`${big} file${big === 1 ? '' : 's'} inside it ${big === 1 ? 'is' : 'are'} too large to check`, 'To have them checked, remove it from the file, or save the file without it, and upload it again.');
  // A directory entry holds no data. Any other member readZip leaves out (macOS litter) would be lost when the archive is written back.
  const lost = omitted.filter(name => !name.endsWith('/'));
  if (lost.length > 0) throw cannotCheck(`it holds ${lost.length} file${lost.length === 1 ? '' : 's'} that cannot be carried over (${lost.slice(0, 3).join(', ')})`);
  let formulas = 0;
  const out: ZipEntry[] = [];
  for (const entry of entries) {
    const stored = entry.path === 'mimetype';
    if (!wants(entry.path, entry.bytes)) { out.push({ ...entry, stored }); continue; }
    const tree = parseXmlPart(entry.path, entry.bytes);
    const n = clean(tree);
    formulas += n;
    out.push(n > 0 ? { ...entry, bytes: Buffer.from(builder.build(tree), 'utf8') } : entry);
  }
  return formulas > 0 ? { bytes: await packZip(finish ? finish(out) : out), formulas } : { bytes, formulas };
}

/** Rebuild a small part after `edit` changed its parsed tree. */
export function rebuildXmlPart(entry: ZipEntry, edit: (tree: XmlNode[]) => void): ZipEntry {
  const tree = parseXmlPart(entry.path, entry.bytes);
  edit(tree);
  return { ...entry, bytes: Buffer.from(builder.build(tree), 'utf8') };
}

export function formulaNote(kind: string, formulas: number): { kind: string; detail: string } {
  return { kind, detail: `${formulas} formula${formulas === 1 ? '' : 's'} replaced by their values` };
}

/**
 * Run a spreadsheet cleaner for `format` (`xlsx` or `ods`). A file it cannot
 * check comes back as the very bytes given, with one warning that says, in
 * plain words, that its formulas were not checked, why, that a formula in it
 * can still run, and what to do; the same text is recorded with the upload.
 */
export async function vetSpreadsheet(
  format: 'xlsx' | 'ods',
  original: Buffer,
  run: () => Promise<{ bytes: Buffer; formulas: number }>
): Promise<IceCleanResult> {
  try {
    const { bytes, formulas } = await run();
    return { bytes, removed: formulas > 0 ? [formulaNote(`${format}-formula`, formulas)] : [] };
  } catch (err) {
    if (!(err instanceof CannotCheck)) throw err;
    return {
      bytes: original,
      removed: [],
      warnings: [{
        kind: `${format}-unchecked`,
        detail: `Its formulas were not checked: ${err.reason}. The file was kept as it is, so a formula in it can still run when it is opened. ${err.action}`
      }]
    };
  }
}
