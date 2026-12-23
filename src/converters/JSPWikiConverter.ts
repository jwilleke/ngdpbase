/**
 * JSPWiki to Markdown Converter
 *
 * Converts JSPWiki syntax to Markdown format for import into ngdpbase.
 * Implements IContentConverter interface for use with ImportManager.
 *
 * Reference: https://github.com/apache/jspwiki/blob/main/jspwiki-wikipages/en/src/main/resources/TextFormattingRules.txt
 *
 * @module JSPWikiConverter
 */

import { IContentConverter, ConversionResult } from './IContentConverter.js';
import { classifyWarnings } from './conversionWarning.js';
import { jspwikiHeadings } from './ncm/fix/jspwikiHeadings.js';
import { jspwikiDefinitions } from './ncm/fix/jspwikiDefinitions.js';
import { jspwikiItalic } from './ncm/fix/jspwikiItalic.js';
import { codeSpan } from './ncm/fix/jspwikiCodeMarkers.js';
import { STYLE_BLOCK_OPENER } from '../parsers/styleBlockSyntax.js';
import { buildBlockMap, joinLines } from './ncm/fix/blocks.js';

/**
 * JSPWiki syntax to Markdown converter
 */
class JSPWikiConverter implements IContentConverter {
  readonly formatId = 'jspwiki';
  readonly formatName = 'JSPWiki';
  readonly fileExtensions = ['.txt'];

  /**
   * Convert JSPWiki content to Markdown
   *
   * @param content - JSPWiki formatted content
   * @returns ConversionResult with Markdown content, metadata, and warnings
   */
  convert(content: string): ConversionResult {
    const warnings: string[] = [];
    const metadata: Record<string, unknown> = {};

    // Extract [{SET name=value}] attributes first
    let result = this.extractAttributes(content, metadata, warnings);

    // Extract %%category [Name]%% blocks and convert to user-keywords
    result = this.extractCategories(result, metadata, warnings);

    // Process in order to avoid conflicts:
    // - Code blocks first (protect their content from other conversions)
    // - Lists BEFORE headings (so JSPWiki `#` lists are converted before JSPWiki `!` headings become Markdown `#`)
    // - Emphasis must avoid list markers
    result = this.convertCodeBlocks(result, warnings);
    result = this.convertLists(result);           // Convert JSPWiki # lists before headings create Markdown # headers
    result = this.convertHeadings(result);        // Now safe to convert ! headings to # headers
    result = this.convertEmphasis(result);
    result = this.convertMonospace(result);
    result = this.convertDefinitionLists(result);
    result = this.convertHorizontalRules(result);
    result = this.convertLinks(result, warnings);
    result = this.convertFootnotes(result, warnings);
    // The status boxes become GitHub alerts (#2817). Last of the body
    // conversions, so the lists, headings and links inside a box are already
    // Markdown when each of its lines goes behind `> `.
    result = this.convertStatusBoxes(result);
    // Every other `%%` style run and block (%%sup, %%class …) and the `\\`
    // line break are NCM and pass through unchanged: the renderer owns them
    // (#1367, #1370, scope of #1339).
    result = this.convertImagePaths(result);

    // Tables are NOT converted during import — JSPWikiPreprocessor handles
    // ||/| table syntax at render time, preserving wiki links inside cells

    metadata['importedFrom'] = 'jspwiki';

    return {
      content: result.trim(),
      metadata,
      warnings: classifyWarnings(warnings)
    };
  }

  /**
   * Check if this converter can handle the given content
   * Uses filename extension and content pattern detection
   */
  canHandle(content: string, filename: string): boolean {
    // Check file extension
    if (this.fileExtensions.some(ext => filename.toLowerCase().endsWith(ext))) {
      return true;
    }

    // YAML frontmatter means markdown/NCM, never JSPWiki (#879) — NCM shares
    // ||table|| and %%style forms with JSPWiki, so without this guard the
    // patterns below claim NCM content and the conversion mangles it.
    if (/^---\r?\n/.test(content)) {
      return false;
    }

    // Content-based detection: check for JSPWiki-specific patterns
    const jspwikiPatterns = [
      /^\s*!{1,3}\s+\S/m,         // JSPWiki headings (!, !!, !!!)
      /\[\{SET\s+/,               // JSPWiki SET directive
      /\[\{INSERT\s+/,            // JSPWiki INSERT plugin
      /__[^_]+__/,                // JSPWiki bold (not markdown)
      /''[^']+''(?!')/,           // JSPWiki italic
      /^\s*\|\|[^|]+\|\|/m,       // JSPWiki table headers
      /%%[a-zA-Z0-9_-]+\s*$/m     // JSPWiki style blocks
    ];

    return jspwikiPatterns.some(pattern => pattern.test(content));
  }

  /**
   * Extract [{SET name=value}] attributes and convert to metadata
   */
  private extractAttributes(
    content: string,
    metadata: Record<string, unknown>,
    warnings: string[]
  ): string {
    // Pattern: [{SET name='value'}] or [{SET name=value}]
    const setPattern = /\[\{SET\s+([a-zA-Z0-9_-]+)\s*=\s*(?:'([^']*)'|"([^"]*)"|([^\s}]+))\s*}]/gi;

    const result = content.replace(setPattern, (_match: string, name: string, singleQuoted: string | undefined, doubleQuoted: string | undefined, unquoted: string | undefined) => {
      const value: string = singleQuoted ?? doubleQuoted ?? unquoted ?? '';

      // Map common JSPWiki attributes to ngdpbase metadata
      const normalizedName = name.toLowerCase();
      if (normalizedName === 'title' || normalizedName === 'pagetitle') {
        metadata['title'] = value;
      } else if (normalizedName === 'author') {
        metadata['author'] = value;
      } else if (normalizedName === 'alias') {
        // JSPWiki page aliases
        if (!metadata['aliases']) {
          metadata['aliases'] = [];
        }
        (metadata['aliases'] as string[]).push(value);
      } else {
        // Store other attributes in a jspwiki namespace
        if (!metadata['jspwiki']) {
          metadata['jspwiki'] = {};
        }
        (metadata['jspwiki'] as Record<string, string>)[name] = value;
      }

      return ''; // Remove the SET directive from content
    });

    // Detect unhandled plugin directives, excluding known-safe ones
    // Known safe: Image, ATTACH, SET (already extracted), $ (variables), TableOfContents
    const pluginPattern = /\[\{(?!Image\s|ATTACH\s|SET\s|\$|TableOfContents[\s}])([A-Za-z]\w*)\s[^}]*}]/gi;
    const plugins = content.match(pluginPattern);
    if (plugins && plugins.length > 0) {
      const pluginNames = [...new Set(
        plugins.map(p => p.match(/\[\{(\w+)/)?.[1]).filter(Boolean)
      )];
      warnings.push(`Found ${plugins.length} unhandled JSPWiki plugin(s): ${pluginNames.join(', ')}`);
    }

    return result;
  }

  /**
   * Extract %%category [Name]%% blocks and convert to user-keywords
   *
   * JSPWiki uses category blocks for page categorization:
   *   %%category [CategoryName]%%      - single line, %% closing
   *   %%category [CategoryName] /%     - may span lines, /% closing
   *
   * These are converted to ngdpbase's user-keywords metadata array.
   */
  private extractCategories(
    content: string,
    metadata: Record<string, unknown>,
    warnings: string[]
  ): string {
    const categories: string[] = [];

    // Match %%category [Name]%% or %%category [Name] /%
    const categoryPattern = /%%category\s+\[([^\]]+)\]\s*(?:%%|\/%)/gi;

    const result = content.replace(
      categoryPattern,
      (_match: string, categoryName: string) => {
        const trimmedName = categoryName.trim();
        if (trimmedName) {
          const normalizedName = trimmedName.toLowerCase();
          if (!categories.includes(normalizedName)) {
            categories.push(normalizedName);
          }
        }
        return ''; // Remove the category block from content
      }
    );

    if (categories.length > 0) {
      const existingKeywords = (metadata['user-keywords'] as string[]) || [];
      const mergedKeywords = [...new Set([...existingKeywords, ...categories])];
      metadata['user-keywords'] = mergedKeywords;

      if (mergedKeywords.length > 5) {
        warnings.push(
          `Extracted ${categories.length} categories, total ${mergedKeywords.length} user-keywords exceeds limit of 5`
        );
      }
    }

    return result;
  }

  /**
   * Convert JSPWiki headings to Markdown
   * !!! -> # (h1), !! -> ## (h2), ! -> ### (h3)
   */
  private convertHeadings(content: string): string {
    // One mapping for import and the NCM funnel (#1342); it leaves code alone.
    return jspwikiHeadings.apply(content).content;
  }

  /**
   * Convert JSPWiki emphasis to Markdown
   * __bold__ -> **bold**
   * ''italic'' -> *italic*
   */
  private convertEmphasis(content: string): string {
    // Bold: __text__ -> **text**
    // Use non-greedy match and avoid matching across lines
    let result = content.replace(/__([^_\n]+)__/g, '**$1**');

    // Italic: ''text'' -> *text* — one reading for import and the NCM funnel (#1342)
    result = jspwikiItalic.apply(result).content;

    return result;
  }

  /**
   * JSPWiki monospace `{{text}}` → an inline code span (#1342).
   *
   * Here only, never in the NCM funnel: in Markdown from anywhere else
   * `{{name}}` is template syntax, and converting it would strip the braces
   * (operator decision, 2026-09-26). The match is balanced, so braces inside
   * (`{{.mark {background:yellow;}}}`) stay in the span; inside it the
   * JSPWiki escapes `[[`, `&#91;` and `&#124;` read as the reader saw them.
   * In a table row a span that would hold a `|` is left as written, since
   * the bar would split the cell. Code, and `{{{ }}}` blocks, are left alone.
   */
  private convertMonospace(content: string): string {
    const map = buildBlockMap(content);
    const out = map.lines.map((line, i) => (map.code[i] || map.html[i] ? line : this.monospaceLine(line)));
    return joinLines(out, map.eols);
  }

  private monospaceLine(line: string): string {
    if (!line.includes('{{')) return line;
    const tableRow = line.trimStart().startsWith('|');
    let out = '';
    let pos = 0;
    while (pos < line.length) {
      const ticks = /^`+/.exec(line.slice(pos));
      if (ticks) {
        const close = line.indexOf(ticks[0], pos + ticks[0].length);
        const end = close === -1 ? pos + ticks[0].length : close + ticks[0].length;
        out += line.slice(pos, end);
        pos = end;
        continue;
      }
      if (line.startsWith('{{', pos) && line[pos - 1] !== '{' && line[pos + 2] !== '{') {
        const end = this.monospaceEnd(line, pos + 2);
        if (end !== -1) {
          const text = line.slice(pos + 2, end)
            .replace(/\[\[/g, '[').replace(/&#91;/g, '[').replace(/&#124;/g, '|').trim();
          if (text && !(tableRow && text.includes('|'))) {
            out += codeSpan(text);
            pos = end + 2;
            continue;
          }
        }
      }
      out += line[pos];
      pos++;
    }
    return out;
  }

  /** Where the `}}` closing a monospace run starts, counting nested braces; -1 if none. */
  private monospaceEnd(line: string, from: number): number {
    let depth = 0;
    for (let i = from; i < line.length; i++) {
      if (line[i] === '{') depth++;
      else if (line[i] === '}') {
        if (depth === 0 && line[i + 1] === '}') return i;
        if (depth > 0) depth--;
      }
    }
    return -1;
  }

  /**
   * Convert JSPWiki code blocks to Markdown
   * {{{ code }}} -> ``` code ```
   */
  private convertCodeBlocks(content: string, warnings: string[]): string {
    // Multi-line code blocks
    // JSPWiki: {{{
    //   code here
    // }}}
    // Markdown: ```
    //   code here
    // ```

    // Pattern matches opening {{{ on its own line, content, and closing }}} on its own line
    let result = content.replace(
      /^\{\{\{\s*$/gm,
      '```'
    );

    result = result.replace(
      /^\}\}\}\s*$/gm,
      '```'
    );

    // Inline code blocks: {{{ code }}} on same line
    // This is less common but valid
    result = result.replace(/\{\{\{([^}]+)\}\}\}/g, (match: string, code: string) => {
      // If code contains newlines, it's a block - already handled
      if (code.includes('\n')) {
        return match;
      }
      // Single line code
      return '`' + code.trim() + '`';
    });

    // Check for unclosed code blocks
    const openings = (result.match(/```/g) || []).length;
    if (openings % 2 !== 0) {
      warnings.push('Unbalanced code blocks detected - manual review may be needed');
    }

    return result;
  }

  /**
   * Convert %%information, %%warning and %%error boxes to GitHub alerts (#2817)
   *
   * Block form: the opener alone on its line, closed by a line that is only `/%`
   * (or a bare `%%`), nested `%%` blocks counted. Inline form: the whole line is
   * `%%information text /%`. A box in the middle of a sentence cannot be a
   * block quote and is left as written, as is a box never closed. Fenced code
   * is skipped.
   */
  private convertStatusBoxes(content: string): string {
    const kinds: Record<string, string> = { information: 'NOTE', warning: 'WARNING', error: 'CAUTION' };
    const lines = content.split('\n');
    const out: string[] = [];
    let fence = false;

    const alert = (kind: string, body: string[]): void => {
      if (out.length > 0 && out[out.length - 1].trim() !== '') out.push('');
      out.push(`> [!${kind}]`);
      for (const line of body) out.push(line.trim() === '' ? '>' : `> ${line}`);
    };
    const padAfter = (next: string | undefined): void => {
      if (next !== undefined && next.trim() !== '') out.push('');
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        fence = !fence;
        out.push(line);
        continue;
      }
      if (fence) {
        out.push(line);
        continue;
      }

      const inline = /^\s*%%(information|warning|error)[ \t]+(\S.*?)[ \t]*\/%[ \t]*$/.exec(line);
      if (inline && !inline[2].includes('/%')) {
        alert(kinds[inline[1]], [inline[2]]);
        padAfter(lines[i + 1]);
        continue;
      }

      const opener = /^\s*%%(information|warning|error)[ \t]*$/.exec(line);
      if (opener) {
        const body: string[] = [];
        let depth = 1;
        let inCode = false;
        let end = -1;
        for (let j = i + 1; j < lines.length && end < 0; j++) {
          const l = lines[j];
          if (/^\s*```/.test(l)) inCode = !inCode;
          if (!inCode) {
            if (/^\s*(?:\/%|%%)[ \t]*$/.test(l)) {
              depth--;
              if (depth === 0) {
                end = j;
                break;
              }
            } else if (STYLE_BLOCK_OPENER.test(l) || /^\s*%%\([^)]*\)[ \t]*$/.test(l)) {
              depth++;
            }
          }
          body.push(l);
        }
        if (end >= 0) {
          alert(kinds[opener[1]], body);
          padAfter(lines[end + 1]);
          i = end;
          continue;
        }
      }
      out.push(line);
    }
    return out.join('\n');
  }

  /**
   * Convert JSPWiki lists to Markdown
   * * item -> - item (unordered)
   * ** nested -> - - nested (indented unordered)
   * # item -> 1. item (ordered)
   * ## nested -> 1. 1. nested (indented ordered)
   */
  private convertLists(content: string): string {
    const lines = content.split('\n');
    const result: string[] = [];

    for (const line of lines) {
      // Check for unordered list: * or ** or ***
      const unorderedMatch = line.match(/^(\*+)\s*(.*)$/);
      if (unorderedMatch) {
        const depth = unorderedMatch[1].length;
        const text = unorderedMatch[2];
        const indent = '  '.repeat(depth - 1);
        result.push(`${indent}- ${text}`);
        continue;
      }

      // Check for ordered list: # or ## or ###
      const orderedMatch = line.match(/^(#+)\s*(.*)$/);
      if (orderedMatch) {
        const depth = orderedMatch[1].length;
        const text = orderedMatch[2];
        const indent = '  '.repeat(depth - 1);
        result.push(`${indent}1. ${text}`);
        continue;
      }

      result.push(line);
    }

    return result.join('\n');
  }

  /**
   * Convert JSPWiki definition lists to Markdown
   * ;term:definition -> - __term:__ definition
   */
  private convertDefinitionLists(content: string): string {
    // One mapping for import and the NCM funnel (#1342); it leaves code alone.
    return jspwikiDefinitions.apply(content).content;
  }

  /**
   * Convert JSPWiki horizontal rules to Markdown
   * ---- (or more dashes) -> ---
   */
  private convertHorizontalRules(content: string): string {
    // Replace ---- (or more) with --- and ensure a blank line precedes it,
    // so Markdown doesn't interpret --- as a setext heading underline
    const lines = content.split('\n');
    const result: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      if (/^-{4,}\s*$/.test(lines[i])) {
        // If previous line has content, insert a blank line first
        if (i > 0 && result.length > 0 && result[result.length - 1].trim().length > 0) {
          result.push('');
        }
        result.push('---');
      } else {
        result.push(lines[i]);
      }
    }

    return result.join('\n');
  }

  /**
   * Convert JSPWiki links to Markdown/WikiLink format
   * [link] -> [[link]]
   * [display text|link] -> [[link|display text]]
   */
  private convertLinks(content: string, warnings: string[]): string {
    let result = content;

    // External links with display text: [text|http://url]
    // Convert to Markdown: [text](url)
    result = result.replace(
      /\[([^|\]]+)\|(https?:\/\/[^\]]+)\]/g,
      '[$1]($2)'
    );

    // Bare external links: [http://url] -> plain URL
    result = result.replace(
      /\[(https?:\/\/[^\]]+)\]/g,
      '$1'
    );

    // ngdpbase natively supports JSPWiki wiki link syntax:
    //   [PageName], [DisplayText|PageName], [{$variable}], [{Plugin ...}]
    // These are left as-is — no conversion needed.

    // Detect CamelCase link disable syntax: ~NoLink
    const camelCaseDisable = result.match(/~([A-Z][a-z]+(?:[A-Z][a-z]+)+)/g);
    if (camelCaseDisable && camelCaseDisable.length > 0) {
      // Remove the ~ prefix
      result = result.replace(/~([A-Z][a-z]+(?:[A-Z][a-z]+)+)/g, '$1');
      warnings.push('CamelCase link prevention (~Word) converted - verify no unintended links');
    }

    return result;
  }

  /**
   * Convert JSPWiki footnotes to Markdown footnotes
   * [1] -> [^1]
   * [#1] footnote text -> [^1]: footnote text
   */
  private convertFootnotes(content: string, warnings: string[]): string {
    let result = content;

    // Footnote references: [1], [2], etc. -> [^1], [^2]
    result = result.replace(/\[(\d+)\]/g, '[^$1]');

    // Footnote definitions: [#1] text -> [^1]: text
    result = result.replace(/^\[#(\d+)\]\s*(.*)$/gm, '[^$1]: $2');

    // Check if there are unmatched footnotes
    const refs = new Set((result.match(/\[\^(\d+)\]/g) || []).map(m => m.slice(2, -1)));
    const defs = new Set((result.match(/\[\^(\d+)\]:/g) || []).map(m => m.slice(2, -2)));

    const missingDefs = [...refs].filter(r => !defs.has(r));
    if (missingDefs.length > 0) {
      warnings.push(`Footnote references without definitions: ${missingDefs.join(', ')}`);
    }

    return result;
  }

  /**
   * Strip page paths from Image plugin src attributes
   *
   * JSPWiki uses page-level attachments, so image paths include the page name:
   *   [{Image src='Geological Timeline/Geolog_path_text.svg.png' ...}]
   *
   * ngdpbase uses a flat attachment structure, so we strip the path:
   *   [{Image src='Geolog_path_text.svg.png' ...}]
   */
  private convertImagePaths(content: string): string {
    // Match [{Image src='path/to/file.ext' ...}] and strip path from src
    // Use regex to find and replace src values directly
    return content.replace(
      /\[\{Image\s+([^}]*)\}\]/gi,
      (fullMatch: string, attributes: string) => {
        // Replace src='path/file' or src="path/file" with just the filename
        const updatedAttributes = attributes.replace(
          /src\s*=\s*(['"])([^'"]+)\1/gi,
          (srcMatch: string, quote: string, srcValue: string) => {
            // Extract just the filename (after the last slash)
            if (!srcValue.includes('/')) {
              return srcMatch; // No path to strip, return original
            }
            const filename = srcValue.substring(srcValue.lastIndexOf('/') + 1);
            return `src=${quote}${filename}${quote}`;
          }
        );
        // Only return modified if attributes changed
        if (updatedAttributes !== attributes) {
          return `[{Image ${updatedAttributes}}]`;
        }
        return fullMatch;
      }
    );
  }

  // Table conversion removed — JSPWikiPreprocessor handles ||/| table syntax
  // at render time, preserving wiki links and other JSPWiki syntax inside cells
}

export default JSPWikiConverter;

