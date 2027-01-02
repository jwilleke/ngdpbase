/**
 * Shared page-file compliance checks (#1494).
 *
 * Report-only: inspects raw page files (frontmatter, required metadata, UUID,
 * filename, duplicate UUIDs, and optional NCM/JSPWiki body check) without ever
 * writing to disk. Reused by both AppHealthPlugin (via PageManager) and
 * `scripts/check-metadata-compliance.ts` so the rules stay in one place.
 */

import yaml from 'js-yaml';

export type ComplianceSeverity = 'HIGH' | 'MEDIUM' | 'LOW';

export interface PageComplianceIssue {
  code: string;
  severity: ComplianceSeverity;
  issue: string;
  description: string;
}

export interface PageComplianceInput {
  fileName: string;
  rawContent: string;
  directory: string;
  relativePath?: string;
  isPrivate?: boolean;
  owner?: string;
}

export interface PageComplianceResult {
  fileName: string;
  relativePath: string;
  directory: string;
  pageName: string;
  uuid?: string;
  compliant: boolean;
  convertible: boolean;
  isPrivate: boolean;
  owner?: string;
  issues: PageComplianceIssue[];
}

export interface NcmComplianceCheckResult {
  changed: boolean;
  fixes?: Array<{ step: string; summary: string }>;
  warnings?: Array<{ kind: string; detail: string }>;
}

export interface PageComplianceOptions {
  /** Allowed system-category values when checked; omit to accept any non-empty category. */
  validSystemCategories?: readonly string[];
  /** Optional report-only NCM dry-run callback (e.g. PageManager.convertPageToNcm). */
  checkNcm?: (raw: string) => NcmComplianceCheckResult;
  /** Check `system` and `documentation` pages too; the shipped-pages test sets it (#3558). */
  includeExempt?: boolean;
}

export const REQUIRED_METADATA_FIELDS = ['title', 'uuid', 'system-category'] as const;
export const DEFAULT_VALID_SYSTEM_CATEGORIES = ['general', 'System', 'Admin', 'Documentation', 'Test'] as const;
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ParsedFrontmatter =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; missing: true }
  | { ok: false; missing: false; error: string };

/**
 * Parse YAML frontmatter from raw page text without mutating or writing anything.
 */
export function parseRawFrontmatter(content: string): ParsedFrontmatter {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { ok: false, missing: true };
  }
  try {
    const loaded = yaml.load(match[1]);
    if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
      return { ok: false, missing: false, error: 'YAML frontmatter must be a key-value mapping' };
    }
    return { ok: true, data: loaded as Record<string, unknown> };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, missing: false, error: `YAML parsing error: ${message}` };
  }
}

/** `system` and `documentation` pages ship with the product and are not checked (#3558). */
const EXEMPT_SYSTEM_CATEGORIES = ['system', 'documentation'];

function isExemptCategory(data: Record<string, unknown>): boolean {
  const cat = data['system-category'];
  return typeof cat === 'string' && EXEMPT_SYSTEM_CATEGORIES.includes(cat.trim().toLowerCase());
}

function isPrivateMetadata(data: Record<string, unknown>): boolean {
  if (data.private === true) return true;
  if (typeof data.private === 'string' && data.private.trim().toLowerCase() === 'true') return true;
  return false;
}

function fallbackPageName(fileName: string): string {
  return fileName.endsWith('.md') ? fileName.slice(0, -3) : fileName;
}

/**
 * Check a single raw page file against the compliance rules (report-only).
 */
export function checkPageFileCompliance(
  input: PageComplianceInput,
  options: PageComplianceOptions = {}
): PageComplianceResult {
  const relativePath = input.relativePath ?? input.fileName;
  const issues: PageComplianceIssue[] = [];
  const parsed = parseRawFrontmatter(input.rawContent);

  if (!parsed.ok) {
    if (parsed.missing) {
      issues.push({
        code: 'missing-frontmatter',
        severity: 'HIGH',
        issue: 'Missing frontmatter',
        description: 'Page has no YAML frontmatter metadata'
      });
    } else {
      issues.push({
        code: 'yaml-parse-error',
        severity: 'HIGH',
        issue: 'YAML parsing error',
        description: parsed.error
      });
    }
    return {
      fileName: input.fileName,
      relativePath,
      directory: input.directory,
      pageName: fallbackPageName(input.fileName),
      compliant: false,
      convertible: false,
      isPrivate: input.isPrivate === true,
      owner: input.owner,
      issues
    };
  }

  const metadata = parsed.data;
  const titleVal = typeof metadata.title === 'string' ? metadata.title.trim() : '';
  const uuidVal = typeof metadata.uuid === 'string' ? metadata.uuid.trim() : '';
  const pageName = titleVal || fallbackPageName(input.fileName);
  const isPrivate = input.isPrivate === true || isPrivateMetadata(metadata);
  const owner = input.owner ?? (typeof metadata.author === 'string' ? metadata.author : undefined);

  if (!options.includeExempt && isExemptCategory(metadata)) {
    return {
      fileName: input.fileName,
      relativePath,
      directory: input.directory,
      pageName,
      uuid: uuidVal || undefined,
      compliant: true,
      convertible: titleVal.length > 0,
      isPrivate,
      owner,
      issues
    };
  }

  for (const field of REQUIRED_METADATA_FIELDS) {
    const val = metadata[field];
    if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
      issues.push({
        code: `missing-${field}`,
        severity: 'HIGH',
        issue: `Missing required field: ${field}`,
        description: `The ${field} field is required but not present`
      });
    }
  }

  const sysCat = metadata['system-category'];
  if (typeof sysCat === 'string' && sysCat.trim() !== '') {
    if (options.validSystemCategories && options.validSystemCategories.length > 0) {
      if (!options.validSystemCategories.includes(sysCat)) {
        issues.push({
          code: 'invalid-system-category',
          severity: 'MEDIUM',
          issue: 'Invalid system-category',
          description: `system-category "${sysCat}" is not in valid list: ${options.validSystemCategories.join(', ')}`
        });
      }
    }
  }

  if (metadata.category && !metadata['system-category']) {
    issues.push({
      code: 'deprecated-category',
      severity: 'MEDIUM',
      issue: 'Deprecated field usage',
      description: 'Uses "category" field instead of "system-category"'
    });
  }

  if (uuidVal) {
    if (!UUID_PATTERN.test(uuidVal)) {
      issues.push({
        code: 'invalid-uuid',
        severity: 'HIGH',
        issue: 'Invalid UUID format',
        description: 'UUID does not match expected format'
      });
    } else {
      const expectedFileName = `${uuidVal}.md`;
      if (input.fileName !== expectedFileName) {
        issues.push({
          code: 'filename-uuid-mismatch',
          severity: 'MEDIUM',
          issue: 'Filename/UUID mismatch',
          description: `Filename should be ${expectedFileName} based on UUID`
        });
      }
    }
  }

  const keywords = metadata['user-keywords'];
  if (keywords !== undefined && keywords !== null) {
    if (!Array.isArray(keywords)) {
      issues.push({
        code: 'invalid-user-keywords',
        severity: 'MEDIUM',
        issue: 'Invalid user-keywords format',
        description: 'user-keywords must be an array'
      });
    }
  }

  if (options.checkNcm) {
    try {
      const ncm = options.checkNcm(input.rawContent);
      if (ncm.changed) {
        const summaries = (ncm.fixes ?? []).map((f) => f.summary).filter(Boolean);
        const detail = summaries.length > 0
          ? `NCM conversion would update: ${summaries.join('; ')}`
          : 'Page contains JSPWiki or non-NCM syntax that Convert to NCM would update';
        issues.push({
          code: 'ncm-syntax',
          severity: 'MEDIUM',
          issue: 'Non-NCM / JSPWiki syntax',
          description: detail
        });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      issues.push({
        code: 'ncm-check-error',
        severity: 'MEDIUM',
        issue: 'NCM check failed',
        description: `Could not evaluate NCM compliance: ${message}`
      });
    }
  }

  return {
    fileName: input.fileName,
    relativePath,
    directory: input.directory,
    pageName,
    uuid: uuidVal || undefined,
    compliant: issues.length === 0,
    convertible: titleVal.length > 0,
    isPrivate,
    owner,
    issues
  };
}

/**
 * Check a set of page files for compliance, including cross-file duplicate UUID detection.
 * Never writes anything.
 */
export function checkPageFilesCompliance(
  inputs: readonly PageComplianceInput[],
  options: PageComplianceOptions = {}
): PageComplianceResult[] {
  const results = inputs.map((input) => checkPageFileCompliance(input, options));

  // Cross-file duplicate UUID check
  const byUuid = new Map<string, PageComplianceResult[]>();
  for (const res of results) {
    if (!res.uuid) continue;
    const key = res.uuid.toLowerCase();
    const list = byUuid.get(key) ?? [];
    list.push(res);
    byUuid.set(key, list);
  }

  for (const group of byUuid.values()) {
    if (group.length <= 1) continue;
    for (const res of group) {
      const others = group
        .filter((other) => other !== res)
        .map((other) => other.relativePath);
      res.issues.push({
        code: 'duplicate-uuid',
        severity: 'HIGH',
        issue: 'Duplicate UUID',
        description: `UUID ${res.uuid} is also used by: ${others.join(', ')}`
      });
      res.compliant = false;
    }
  }

  return results;
}
