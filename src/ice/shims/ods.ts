/**
 * ods shim (#2166): cleans an .ods before it is kept as a file. A cell with a
 * formula attribute (`table:formula`, or `office:formula`) keeps its displayed
 * value and loses the formula; a string result that starts with = + - @ gets
 * a leading `'`, as in a CSV cell. The `mimetype` entry stays first and
 * stored, as the format requires, and every other part is copied as it was.
 *
 * A vetting shim only (`clean`, no `read`): never picked for an import run.
 */

import type { IceShim } from '../types.js';
import { childrenOf, cleanSpreadsheet, guardText, tagOf, vetSpreadsheet, type XmlNode } from './spreadsheet.js';

const FORMULA_ATTRIBUTES = ['@_table:formula', '@_office:formula'];

/** The first text node under a `text:p`, where a cell shows its value. */
function guardFirstText(nodes: XmlNode[]): boolean {
  for (const node of nodes) {
    if (typeof node['#text'] === 'string') {
      const guarded = guardText(node['#text']);
      if (guarded !== node['#text']) node['#text'] = guarded;
      return true;
    }
    if (guardFirstText(childrenOf(node))) return true;
  }
  return false;
}

function cleanTree(nodes: XmlNode[]): number {
  let count = 0;
  for (const node of nodes) {
    const tag = tagOf(node);
    if (!tag) continue;
    const attrs = node[':@'];
    if (attrs && FORMULA_ATTRIBUTES.some(a => a in attrs)) {
      for (const a of FORMULA_ATTRIBUTES) delete attrs[a];
      if (attrs['@_office:value-type'] === 'string') {
        if (attrs['@_office:string-value'] !== undefined) attrs['@_office:string-value'] = guardText(attrs['@_office:string-value']);
        const paragraph = childrenOf(node).find(k => tagOf(k) === 'text:p');
        if (paragraph) guardFirstText(childrenOf(paragraph));
      }
      count++;
    }
    count += cleanTree(childrenOf(node));
  }
  return count;
}

export const odsShim: IceShim = {
  name: 'ods',
  label: 'OpenDocument spreadsheet',
  direction: 'in',
  accepts: { extensions: ['.ods'], mediaTypes: ['application/vnd.oasis.opendocument.spreadsheet'] },
  produces: 'file',
  receivers: [],

  async clean(input) {
    const original = input.bytes ?? Buffer.from(input.text ?? '', 'latin1');
    return vetSpreadsheet('ods', original, () => cleanSpreadsheet(
      original,
      (path, data) => path === 'content.xml' && /formula=/.test(data.toString('utf8')),
      cleanTree,
      undefined,
      // An ODS is encrypted member by member, named in its manifest; the parts then hold ciphertext, not XML.
      (entries) => entries.some(e => e.path === 'META-INF/manifest.xml' && /<(?:[\w.-]+:)?encryption-data[\s>/]/.test(e.bytes.toString('utf8')))
    ));
  }
};
