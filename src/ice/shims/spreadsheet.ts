/**
 * What the .xlsx and .ods cleaners share (#2166): the archive is read with
 * `readZip`, the XML parts that hold formulas are parsed and their formula
 * cells replaced by their values, and the archive is written back with
 * `packZip`. A part that is not changed is copied byte for byte, and a file
 * with no formula is returned as the very bytes given.
 *
 * What could not be checked is not kept: an archive `readZip` refuses or
 * leaves a member out of, and a part that is not well-formed XML or that
 * carries a document type (which can define entities), throws, and vetting
 * refuses the file. The reason reaches the uploader, so it ends with what to do.
 *
 * Text and attribute values are carried as they are written (`processEntities`
 * is off): `&#10;` stays `&#10;`, and the builder writes back what the parser
 * read. Anything that reads a value as text decodes a copy (`decodeEntities`).
 */

import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';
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

/** Refuse with a reason that ends with what the uploader can do. */
export function refusal(reason: string, action = 'Re-save the file in Excel or LibreOffice and upload it again.'): Error {
  return new Error(`${reason}. ${action}`);
}

export function parseXmlPart(path: string, bytes: Buffer): XmlNode[] {
  const source = bytes.toString('utf8');
  if (/<!DOCTYPE/i.test(source)) throw refusal(`"${path}" has a document type, which can define entities`);
  const valid = XMLValidator.validate(source);
  if (valid !== true) throw refusal(`"${path}" is not well-formed XML (${valid.err.msg})`);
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
  finish?: (entries: ZipEntry[]) => ZipEntry[]
): Promise<{ bytes: Buffer; formulas: number }> {
  const skipped: Array<{ path: string; size: number }> = [];
  const omitted: string[] = [];
  let entries: ZipEntry[];
  try {
    entries = readZip(bytes, LIMITS, undefined, skipped, 0, omitted);
  } catch (err) {
    throw refusal(err instanceof Error ? err.message : String(err));
  }
  if (skipped.length > 0) throw refusal(`${skipped.length} file${skipped.length === 1 ? '' : 's'} inside it are too large to check`, 'Remove it from the file, or save the file without it, and upload it again.');
  // A directory entry holds no data. Any other member readZip leaves out (macOS litter) would be lost when the archive is written back.
  const lost = omitted.filter(name => !name.endsWith('/'));
  if (lost.length > 0) throw refusal(`it holds ${lost.length} file${lost.length === 1 ? '' : 's'} that cannot be carried over (${lost.slice(0, 3).join(', ')})`);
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
