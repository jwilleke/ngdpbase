/**
 * Vetting of .xlsx and .ods (#2166): a formula cell is replaced by its value,
 * through the same vetting stage every kept file passes (`vetFile`).
 */
import { packZip, readZip, type ZipEntry } from '../../utils/zipArchive';
import { xlsxShim } from '../shims/xlsx';
import { odsShim } from '../shims/ods';
import { vetFile } from '../vet';
import type { RegisteredShim } from '../types';

const SHIMS: RegisteredShim[] = [xlsxShim, odsShim].map((s) => ({ ...s, id: `core.${s.name}`, owner: 'core' }));
const LIMITS = { maxEntries: 100, maxTotalBytes: 10 * 1024 * 1024 };
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const ODS_TYPE = 'application/vnd.oasis.opendocument.spreadsheet';

const text = (path: string, body: string): ZipEntry => ({ path, bytes: Buffer.from(body), mtime: new Date(2026, 0, 2, 3, 4, 6) });

const SHEET_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>';
const SHEET_TAIL = '</sheetData></worksheet>';

async function xlsx(cells: string, extra: ZipEntry[] = []): Promise<Buffer> {
  return packZip([
    text('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>'),
    text('xl/workbook.xml', '<workbook/>'),
    text('xl/worksheets/sheet1.xml', `${SHEET_HEAD}<row r="1">${cells}</row>${SHEET_TAIL}`),
    ...extra
  ]);
}

async function ods(cells: string, mimetype = ODS_TYPE): Promise<Buffer> {
  return packZip([
    { path: 'mimetype', bytes: Buffer.from(mimetype), stored: true },
    text('content.xml', '<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:spreadsheet><table:table table:name="S"><table:table-row>'
      + `${cells}</table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`),
    text('META-INF/manifest.xml', '<manifest/>')
  ]);
}

const member = (zip: Buffer, path: string): string => readZip(zip, LIMITS).find((e) => e.path === path)!.bytes.toString('utf8');

describe('an .xlsx upload (#2166)', () => {
  test('a formula cell keeps its cached value and loses the formula, with a count in the note', async () => {
    const bytes = await xlsx('<c r="A1"><f>SUM(B1:B2)</f><v>3</v></c><c r="B1" t="str"><f>"x"&amp;"y"</f><v>xy</v></c><c r="C1"><v>7</v></c>');
    const vetted = await vetFile(SHIMS, { name: 'a.xlsx', bytes, mediaType: XLSX_TYPE });
    const sheet = member(vetted.bytes, 'xl/worksheets/sheet1.xml');
    expect(sheet).not.toContain('<f');
    expect(sheet).toContain('<c r="A1"><v>3</v></c>');
    expect(sheet).toContain('<c r="B1" t="inlineStr"><is><t>xy</t></is></c>');
    expect(sheet).toContain('<c r="C1"><v>7</v></c>');
    expect(vetted.removed).toEqual([{ kind: 'xlsx-formula', detail: '2 formulas replaced by their values' }]);
    expect(vetted.cleanedBy).toBe('core.xlsx');
  });

  test('a cached text that starts with a formula character gets a leading apostrophe; a negative number stays a number', async () => {
    const bytes = await xlsx('<c r="A1" t="str"><f>"="&amp;"1"</f><v>=1</v></c><c r="B1"><f>0-5</f><v>-5</v></c><c r="C1" t="str"><f>"@x"</f><v>@x</v></c>');
    const sheet = member((await vetFile(SHIMS, { name: 'a.xlsx', bytes })).bytes, 'xl/worksheets/sheet1.xml');
    expect(sheet).toContain('<c r="A1" t="inlineStr"><is><t>\'=1</t></is></c>');
    expect(sheet).toContain('<c r="B1"><v>-5</v></c>');
    expect(sheet).toContain('<c r="C1" t="inlineStr"><is><t>\'@x</t></is></c>');
  });

  test('a formula with no cached value, a shared formula and a boolean result are handled', async () => {
    const bytes = await xlsx('<c r="A1"><f>NOW()</f></c><c r="B1"><f t="shared" si="0"/><v>4</v></c><c r="C1" t="b"><f>TRUE()</f><v>1</v></c>');
    const vetted = await vetFile(SHIMS, { name: 'a.xlsx', bytes });
    const sheet = member(vetted.bytes, 'xl/worksheets/sheet1.xml');
    expect(sheet).toContain('<c r="A1"/>');
    expect(sheet).toContain('<c r="B1"><v>4</v></c>');
    expect(sheet).toContain('<c r="C1" t="b"><v>1</v></c>');
    expect(vetted.removed[0].detail).toBe('3 formulas replaced by their values');
  });

  test('other parts are copied byte for byte, in the same order', async () => {
    const bytes = await xlsx('<c r="A1"><f>1+1</f><v>2</v></c>', [text('xl/styles.xml', '<styleSheet>  keep   me </styleSheet>')]);
    const before = readZip(bytes, LIMITS);
    const after = readZip((await vetFile(SHIMS, { name: 'a.xlsx', bytes })).bytes, LIMITS);
    expect(after.map((e) => e.path)).toEqual(before.map((e) => e.path));
    for (const e of before.filter((x) => x.path !== 'xl/worksheets/sheet1.xml')) {
      expect(after.find((x) => x.path === e.path)!.bytes.equals(e.bytes)).toBe(true);
    }
  });

  test('a character reference in an inline string or an attribute survives the rewrite as it was written', async () => {
    const bytes = await packZip([
      text('xl/worksheets/sheet1.xml', `${SHEET_HEAD}<row r="1"><c r="A1"><f>1+1</f><v>2</v></c><c r="B1" t="inlineStr"><is><t>a&#10;b &#x41; &amp; x</t></is></c></row></sheetData>`
        + '<dataValidations><dataValidation prompt="line1&#10;line2"/></dataValidations></worksheet>')
    ]);
    const sheet = member((await vetFile(SHIMS, { name: 'a.xlsx', bytes })).bytes, 'xl/worksheets/sheet1.xml');
    expect(sheet).not.toContain('<f');
    expect(sheet).toContain('<t>a&#10;b &#x41; &amp; x</t>');
    expect(sheet).toContain('prompt="line1&#10;line2"');
    expect(sheet).not.toContain('&amp;#');
  });

  test('a new inline string goes before an extLst, the order a cell requires (f, v, is, extLst)', async () => {
    const bytes = await xlsx('<c r="A1" t="str"><f>"x"</f><v>xy</v><extLst><ext uri="u"/></extLst></c>');
    const sheet = member((await vetFile(SHIMS, { name: 'a.xlsx', bytes })).bytes, 'xl/worksheets/sheet1.xml');
    expect(sheet).toContain('<c r="A1" t="inlineStr"><is><t>xy</t></is><extLst><ext uri="u"/></extLst></c>');
  });

  test('a file with no formulas comes back as the very bytes given', async () => {
    const bytes = await xlsx('<c r="A1"><v>1</v></c>');
    const vetted = await vetFile(SHIMS, { name: 'a.xlsx', bytes });
    expect(vetted.bytes).toBe(bytes);
    expect(vetted.removed).toEqual([]);
  });
});

describe('what a cleaned archive must not lose or leave stale (#2166)', () => {
  const FORMULA_CELL = '<c r="A1"><f>1+1</f><v>2</v></c>';

  test('an archive with a member readZip would leave out (macOS litter) is kept as it is, with a warning, so nothing is silently dropped', async () => {
    const bytes = await xlsx(FORMULA_CELL, [{ path: '__MACOSX/._sheet1.xml', bytes: Buffer.from('litter') }]);
    const vetted = await vetFile(SHIMS, { name: 'a.xlsx', bytes });
    expect(vetted.bytes).toBe(bytes);
    expect(vetted.warnings?.[0].detail).toMatch(/not checked: .*__MACOSX/);
  });

  test('a directory entry holds no data: it does not refuse the archive', async () => {
    const bytes = await xlsx(FORMULA_CELL, [{ path: 'xl/media/', bytes: Buffer.alloc(0) }]);
    const vetted = await vetFile(SHIMS, { name: 'a.xlsx', bytes });
    expect(vetted.removed).toHaveLength(1);
  });

  test('the calculation chain, which lists formula cells, goes with the formulas, and so do its references', async () => {
    const bytes = await xlsx(FORMULA_CELL, [
      text('xl/calcChain.xml', '<calcChain><c r="A1" i="1"/></calcChain>'),
      text('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/calcChain" Target="calcChain.xml"/></Relationships>')
    ]);
    const ct = await packZip(readZip(bytes, LIMITS).map((e) => e.path === '[Content_Types].xml'
      ? { ...e, bytes: Buffer.from('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/worksheets/sheet1.xml" ContentType="a"/><Override PartName="/xl/calcChain.xml" ContentType="b"/></Types>') }
      : e));
    const out = (await vetFile(SHIMS, { name: 'a.xlsx', bytes: ct })).bytes;
    const paths = readZip(out, LIMITS).map((e) => e.path);
    expect(paths).not.toContain('xl/calcChain.xml');
    expect(member(out, '[Content_Types].xml')).toContain('/xl/worksheets/sheet1.xml');
    expect(member(out, '[Content_Types].xml')).not.toContain('calcChain');
    expect(member(out, 'xl/_rels/workbook.xml.rels')).toContain('worksheets/sheet1.xml');
    expect(member(out, 'xl/_rels/workbook.xml.rels')).not.toContain('calcChain');
  });

  test('a file with no formulas keeps its calculation chain: it is returned as given', async () => {
    const bytes = await xlsx('<c r="A1"><v>1</v></c>', [text('xl/calcChain.xml', '<calcChain/>')]);
    expect((await vetFile(SHIMS, { name: 'a.xlsx', bytes })).bytes).toBe(bytes);
  });
});

describe('an .ods upload (#2166)', () => {
  test('table:formula and office:formula go, the displayed value stays', async () => {
    const bytes = await ods('<table:table-cell table:formula="of:=SUM([.B1:.B2])" office:value-type="float" office:value="3"><text:p>3</text:p></table:table-cell>'
      + '<table:table-cell office:formula="of:=1+1" office:value-type="float" office:value="2"><text:p>2</text:p></table:table-cell>'
      + '<table:table-cell office:value-type="float" office:value="9"><text:p>9</text:p></table:table-cell>');
    const vetted = await vetFile(SHIMS, { name: 'a.ods', bytes });
    const content = member(vetted.bytes, 'content.xml');
    expect(content).not.toMatch(/formula/);
    expect(content).toContain('<table:table-cell office:value-type="float" office:value="3"><text:p>3</text:p></table:table-cell>');
    expect(content).toContain('<text:p>9</text:p>');
    expect(vetted.removed).toEqual([{ kind: 'ods-formula', detail: '2 formulas replaced by their values' }]);
  });

  test('a string result that starts with a formula character gets a leading apostrophe', async () => {
    const bytes = await ods('<table:table-cell table:formula="of:=&quot;=1&quot;" office:value-type="string" office:string-value="=1"><text:p>=1</text:p></table:table-cell>');
    const content = member((await vetFile(SHIMS, { name: 'a.ods', bytes })).bytes, 'content.xml');
    expect(content).toContain("<text:p>'=1</text:p>");
    expect(content).toContain('office:string-value="&apos;=1"');
  });

  test('a character reference in a paragraph or an attribute survives the rewrite as it was written', async () => {
    const bytes = await ods('<table:table-cell table:formula="of:=1" office:value-type="float" office:value="1"><text:p>one&#10;two</text:p></table:table-cell>'
      + '<table:table-cell office:value-type="string" office:string-value="a&#10;b"><text:p>a&#x41; &amp; b</text:p></table:table-cell>');
    const content = member((await vetFile(SHIMS, { name: 'a.ods', bytes })).bytes, 'content.xml');
    expect(content).not.toMatch(/formula/);
    expect(content).toContain('<text:p>one&#10;two</text:p>');
    expect(content).toContain('office:string-value="a&#10;b"');
    expect(content).toContain('<text:p>a&#x41; &amp; b</text:p>');
    expect(content).not.toContain('&amp;#');
  });

  test('a formula string that a character reference makes start with = still gets the apostrophe', async () => {
    const bytes = await ods('<table:table-cell table:formula="of:=1" office:value-type="string" office:string-value="&#61;1"><text:p>&#61;1</text:p></table:table-cell>');
    const content = member((await vetFile(SHIMS, { name: 'a.ods', bytes })).bytes, 'content.xml');
    expect(content).toContain("<text:p>'&#61;1</text:p>");
  });

  test('the mimetype entry stays first and stored, and other parts are byte for byte', async () => {
    const bytes = await ods('<table:table-cell table:formula="of:=1" office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell>');
    const out = (await vetFile(SHIMS, { name: 'a.ods', bytes })).bytes;
    expect(readZip(out, LIMITS)[0].path).toBe('mimetype');
    // First local header: method 0 (stored), and the name right after the header.
    expect(out.readUInt16LE(8)).toBe(0);
    expect(out.toString('latin1', 30, 38)).toBe('mimetype');
    expect(out.toString('latin1', 38, 38 + ODS_TYPE.length)).toBe(ODS_TYPE);
    expect(member(out, 'META-INF/manifest.xml')).toBe('<manifest/>');
  });

  test('a file with no formulas comes back as the very bytes given', async () => {
    const bytes = await ods('<table:table-cell office:value-type="float" office:value="9"><text:p>9</text:p></table:table-cell>');
    expect((await vetFile(SHIMS, { name: 'a.ods', bytes })).bytes).toBe(bytes);
  });
});

/**
 * What the cleaner cannot check is kept, with a warning (jwilleke, 2027-01-01, relayed by @guswillecke on
 * #3527): ngdpbase advises and does not decide for the people running a site. The uploader is told in plain
 * words that the formulas were not checked and why; the file is the very bytes given.
 */
describe('a spreadsheet the cleaner cannot check is kept as it is, with a warning (#2166)', () => {
  const OLE_HEADER = Buffer.from('d0cf11e0a1b11ae1', 'hex');

  async function warned(name: string, bytes: Buffer) {
    const vetted = await vetFile(SHIMS, { name, bytes });
    expect(vetted.bytes).toBe(bytes);
    expect(vetted.removed).toEqual([]);
    expect(vetted.cleanedBy).toBeUndefined();
    expect(vetted.warnings).toHaveLength(1);
    return vetted.warnings![0];
  }

  test('a password-protected .xlsx (an OLE file, not a zip) is kept, and the warning says so in plain words', async () => {
    const warning = await warned('a.xlsx', Buffer.concat([OLE_HEADER, Buffer.alloc(512)]));
    expect(warning.kind).toBe('xlsx-unchecked');
    expect(warning.detail).toBe('Its formulas were not checked: it is password-protected, so it could not be opened. '
      + 'The file was kept as it is, so a formula in it can still run when it is opened. '
      + 'To have them checked, remove the password in Excel or LibreOffice and upload the file again.');
  });

  test('a zip with an encrypted member is password-protected too', async () => {
    const bytes = await xlsx('<c r="A1"><f>1</f><v>1</v></c>');
    const central = bytes.indexOf(Buffer.from('504b0102', 'hex'));
    bytes[central + 8] |= 1;
    expect((await warned('a.xlsx', bytes)).detail).toMatch(/^Its formulas were not checked: it is password-protected, so it could not be opened\./);
  });

  test('an .ods whose manifest lists encrypted data is password-protected', async () => {
    const bytes = await packZip([
      { path: 'mimetype', bytes: Buffer.from(ODS_TYPE), stored: true },
      text('content.xml', 'not readable: encrypted'),
      text('META-INF/manifest.xml', '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="content.xml"><manifest:encryption-data manifest:checksum-type="SHA1"/></manifest:file-entry></manifest:manifest>')
    ]);
    const warning = await warned('a.ods', bytes);
    expect(warning.kind).toBe('ods-unchecked');
    expect(warning.detail).toMatch(/^Its formulas were not checked: it is password-protected, so it could not be opened\./);
  });

  test('each other case the cleaner cannot check is kept with a warning that says why, that the file is as it was, and what to do', async () => {
    const good = await xlsx('<c r="A1"><v>1</v></c>');
    const doctype = await packZip([text('xl/worksheets/sheet1.xml', '<!DOCTYPE w [<!ENTITY x "y">]><w><c><f>1</f></c></w>')]);
    const litter = await xlsx('<c r="A1"><f>1</f><v>1</v></c>', [{ path: '__MACOSX/._a', bytes: Buffer.from('x') }]);
    const cases: Array<[string, Buffer, RegExp]> = [
      ['a truncated zip', good.subarray(0, good.length - 10), /it could not be opened as a spreadsheet \(not a zip archive\)/],
      ['text that is not a zip', Buffer.from('not a zip at all'), /it could not be opened as a spreadsheet \(not a zip archive\)/],
      ['a sheet that does not parse', await xlsx('<c r="A1"><f>1</c>'), /"xl\/worksheets\/sheet1\.xml" is not well-formed XML/],
      ['a sheet with a document type', doctype, /"xl\/worksheets\/sheet1\.xml" has a document type, which can define entities/],
      ['a member that cannot be carried over', litter, /it holds 1 file that cannot be carried over \(__MACOSX\/\._a\)/]
    ];
    for (const [, bytes, why] of cases) {
      const { detail } = await warned('a.xlsx', bytes);
      expect(detail).toMatch(why);
      expect(detail).toMatch(/^Its formulas were not checked: /);
      expect(detail).toMatch(/The file was kept as it is, so a formula in it can still run when it is opened\./);
      expect(detail).toMatch(/To have them checked, re-save the file in Excel or LibreOffice and upload it again\.$/);
    }
    const big = await xlsx('<c r="A1"><f>1</f><v>1</v></c>', [{ path: 'xl/media/huge.bin', bytes: Buffer.alloc(60 * 1024 * 1024, 1) }]);
    expect((await warned('a.xlsx', big)).detail).toMatch(/1 file inside it is too large to check\. The file was kept as it is.*To have them checked, remove it from the file, or save the file without it, and upload it again\.$/);
  });

  test('a truncated .ods is kept with an ods warning', async () => {
    const bytes = await ods('<table:table-cell office:value-type="float" office:value="9"><text:p>9</text:p></table:table-cell>');
    const warning = await warned('a.ods', bytes.subarray(0, bytes.length - 10));
    expect(warning.kind).toBe('ods-unchecked');
  });

  test('a file that was checked carries no warning', async () => {
    const vetted = await vetFile(SHIMS, { name: 'a.xlsx', bytes: await xlsx('<c r="A1"><f>1</f><v>1</v></c>') });
    expect(vetted.warnings).toBeUndefined();
  });
});
