/**
 * xlsx shim (#2166): cleans an .xlsx before it is kept as a file. A cell that
 * holds a formula (an `<f>` element) keeps its cached value and loses the
 * formula: a plain number stays a number, any other value becomes an inline
 * string, with a leading `'` when it starts with = + - @ (as in a CSV cell),
 * and a formula with no cached value leaves an empty cell. Other cells and
 * other parts are copied as they were.
 *
 * A vetting shim only (`clean`, no `read`): never picked for an import run.
 */

import type { IceShim } from '../types.js';
import type { ZipEntry } from '../../utils/zipArchive.js';
import { childrenOf, cleanSpreadsheet, formulaNote, guardText, localName, rebuildXmlPart, tagOf, type XmlNode } from './spreadsheet.js';

/** A part that may hold a formula cell: an `<f>` element, whatever its namespace prefix. */
const MAY_HAVE_FORMULA = /<(?:[\w.-]+:)?f[\s>/]/;

function textOf(node: XmlNode | undefined): string {
  return node ? childrenOf(node).map(k => (typeof k['#text'] === 'string' ? k['#text'] : '')).join('') : '';
}

function cleanCell(cell: XmlNode, tag: string): boolean {
  const kids = childrenOf(cell);
  if (!kids.some(k => localName(tagOf(k) ?? '') === 'f')) return false;
  const prefix = tag.slice(0, tag.length - 1);
  const rest = kids.filter(k => localName(tagOf(k) ?? '') !== 'f');
  const valueNode = rest.find(k => localName(tagOf(k) ?? '') === 'v');
  const value = textOf(valueNode);
  const attrs = cell[':@'] ?? {};
  const type = attrs['@_t'];
  let next: XmlNode[];
  if (!valueNode || value === '') {
    // No cached value: an empty cell, with no type to claim.
    next = rest.filter(k => k !== valueNode);
    delete attrs['@_t'];
  } else if (type === 'b' || type === 'e' || ((type === undefined || type === 'n') && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value))) {
    next = rest;
  } else {
    const guarded = guardText(value);
    const padded = guarded !== guarded.trim();
    const inline: XmlNode = { [`${prefix}is`]: [{ [`${prefix}t`]: [{ '#text': guarded }], ...(padded ? { ':@': { '@_xml:space': 'preserve' } } : {}) }] };
    const others = rest.filter(k => k !== valueNode);
    // A cell's children go in the order f, v, is, extLst: the new `is` comes before an extLst, not after it.
    const ext = others.findIndex(k => localName(tagOf(k) ?? '') === 'extLst');
    next = ext < 0 ? [...others, inline] : [...others.slice(0, ext), inline, ...others.slice(ext)];
    attrs['@_t'] = 'inlineStr';
  }
  cell[tag] = next;
  if (cell[':@'] === undefined && Object.keys(attrs).length > 0) cell[':@'] = attrs;
  return true;
}

function cleanTree(nodes: XmlNode[]): number {
  let count = 0;
  for (const node of nodes) {
    const tag = tagOf(node);
    if (!tag) continue;
    if (localName(tag) === 'c' && cleanCell(node, tag)) count++;
    count += cleanTree(childrenOf(node));
  }
  return count;
}

/**
 * The calculation chain lists the cells that hold a formula. With the formulas
 * gone it names cells that have none, and Excel then offers to repair the
 * file; it is rebuilt when the file is next calculated, so it goes, with the
 * entries that point at it.
 */
const CALC_CHAIN = 'xl/calcChain.xml';

function withoutCalcChain(entries: ZipEntry[]): ZipEntry[] {
  const dropTree = (tree: XmlNode[]): void => {
    for (const node of tree) {
      const kids = childrenOf(node);
      const tag = tagOf(node);
      if (!tag) continue;
      const kept = kids.filter(k => {
        const name = tagOf(k);
        const attrs = k[':@'] ?? {};
        if (name && localName(name) === 'Override') return attrs['@_PartName'] !== `/${CALC_CHAIN}`;
        if (name && localName(name) === 'Relationship') return !/calcChain\.xml$/i.test(attrs['@_Target'] ?? '');
        return true;
      });
      if (kept.length !== kids.length) node[tag] = kept;
      dropTree(kept);
    }
  };
  return entries
    .filter(e => e.path !== CALC_CHAIN)
    .map(e => (e.path === '[Content_Types].xml' || e.path === 'xl/_rels/workbook.xml.rels') && /calcChain/i.test(e.bytes.toString('utf8'))
      ? rebuildXmlPart(e, dropTree)
      : e);
}

export const xlsxShim: IceShim = {
  name: 'xlsx',
  label: 'Excel spreadsheet',
  direction: 'in',
  accepts: { extensions: ['.xlsx'], mediaTypes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'] },
  produces: 'file',
  receivers: [],

  async clean(input) {
    const original = input.bytes ?? Buffer.from(input.text ?? '', 'latin1');
    const { bytes, formulas } = await cleanSpreadsheet(
      original,
      (path, data) => /^xl\/.+\.xml$/i.test(path) && !/sharedStrings\.xml$/i.test(path) && MAY_HAVE_FORMULA.test(data.toString('utf8')),
      cleanTree,
      withoutCalcChain
    );
    return { bytes, removed: formulas > 0 ? [formulaNote('xlsx-formula', formulas)] : [] };
  }
};
