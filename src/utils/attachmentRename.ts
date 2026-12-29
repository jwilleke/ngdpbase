/**
 * The rules of renaming a local file that need no store (#2558, slice 1 of
 * #2536): which new names are accepted, how a page's text is rewritten, and
 * what a review token binds. AttachmentManager.renameAttachment decides who
 * may rename and does the writing.
 *
 * No message here repeats a file name: a file in an encrypted vault is named
 * nowhere but its own store (#2048), and one message serves every path.
 */
import { createHash } from 'crypto';
import path from 'path';

/** What the route turns into a status: FORBIDDEN 403, NOT_FOUND 404, BAD_NAME, EXTENSION, UNCHANGED 400, NAME_TAKEN, STALE 409, NOT_RENAMED 500. */
export type RenameCode = 'FORBIDDEN' | 'NOT_FOUND' | 'BAD_NAME' | 'EXTENSION' | 'UNCHANGED' | 'NAME_TAKEN' | 'STALE' | 'NOT_RENAMED';

export class AttachmentRenameError extends Error {
  readonly code: RenameCode;
  constructor(code: RenameCode, message: string) {
    super(message);
    this.name = 'AttachmentRenameError';
    this.code = code;
  }
}

const MAX_NAME_LENGTH = 255;
// eslint-disable-next-line no-control-regex -- a control character in a name is what this refuses
const FORBIDDEN_IN_NAME = /['"/\\\u0000-\u001f\u007f]/;

/**
 * The new name, trimmed, when it may replace `from`; otherwise an
 * AttachmentRenameError saying what to do. The extension must stay (case
 * ignored): a page's `[{Image}]` and a download both read the type from it.
 * A name equal to the current one is nothing to change; a change of case alone
 * is a change.
 */
export function checkNewName(from: string, requested: string): string {
  const to = typeof requested === 'string' ? requested.trim() : '';
  if (!to || to.length > MAX_NAME_LENGTH || FORBIDDEN_IN_NAME.test(to) || to.startsWith('.')) {
    throw new AttachmentRenameError('BAD_NAME', `A file name cannot be empty, start with a dot, run over ${MAX_NAME_LENGTH} characters, or hold a slash, backslash, quote or control character. Enter another name.`);
  }
  if (path.extname(to).toLowerCase() !== path.extname(from).toLowerCase()) {
    throw new AttachmentRenameError('EXTENSION', 'A rename keeps the file\'s extension. Use a name that ends the way the current one does, or upload the file again under the new name.');
  }
  if (to === from) {
    throw new AttachmentRenameError('UNCHANGED', 'That is the file\'s name already, so nothing was changed. Enter a different name.');
  }
  return to;
}

/**
 * Rewrite the references in `content` that name the file, and nothing else.
 *
 * The pattern is the one `AttachmentManager.extractLocalAttachmentRefs` reads,
 * `[{Image ...src='x'}]` and `[{ATTACH ...src='x'}]`, so free text, links, code
 * spans and a double-quoted `src` are left as they are. Only a `src` listed in
 * `refs` changes (the ones that resolve to this file for this page); a folder
 * prefix stays and its base name becomes `to`.
 */
export function rewriteAttachmentRefs(content: string, from: string, to: string, refs: ReadonlySet<string>): string {
  return content.replace(/(\[\{(?:Image|ATTACH)\s[^}]*?src=')([^']+)(')/gi, (whole, head: string, src: string, tail: string) => {
    if (!refs.has(src)) return whole;
    const folder = src === from ? '' : src.slice(0, src.lastIndexOf('/') + 1);
    return `${head}${folder}${to}${tail}`;
  });
}

/**
 * The review token: the file, both names and the file's last-modified stamp,
 * so a review cannot be applied after another edit or rename of the file, or
 * to another name. A hash of the state the apply recomputes; not a secret.
 */
export function renameToken(id: string, from: string, to: string, stamp: string): string {
  return createHash('sha256').update(JSON.stringify([id, from, to, stamp])).digest('hex');
}

/** A bracket link: `[target]` or `[text|target]` (optionally `|attributes`), never `[[escaped]]`, a plugin `[{...}]` or a markdown `[text](url)`. */
const BRACKET_LINK = /(?<!\[)\[((?:[^[\]|{}\n]*\|)?)([^[\]|{}\n]+)((?:\|[^[\]{}\n]*)?)\](?!\()/g;
/** Text a link inside is not a link: a fenced block, a `{{{ }}}` block, an inline code span. */
const CODE = /(```[\s\S]*?```|\{\{\{[\s\S]*?\}\}\}|`[^`\n]*`)/;

/**
 * Rewrite the bracket links in `content` whose target is the file name `from` to name `to` (#1854, #3276):
 * `[Harbour.png]` and `[the harbour|Harbour.png]`. Names compare in Unicode NFC, case kept, as a page's link
 * does, so a macOS NFD name and the name typed are one. An escaped `[[link]]`, a plugin, a markdown link, free
 * text and code are left as they are.
 */
export function rewriteFileNameLinks(content: string, from: string, to: string): string {
  const target = from.normalize('NFC');
  return content.split(CODE).map((part, i) => i % 2 === 1
    ? part
    : part.replace(BRACKET_LINK, (whole, label: string, name: string, attributes: string) =>
      name.trim().normalize('NFC') === target ? `[${label}${name.replace(name.trim(), () => to)}${attributes}]` : whole)).join('');
}
