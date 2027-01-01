#!/usr/bin/env node

/**
 * ngdpbase MCP Server
 *
 * Model Context Protocol server providing AI assistants with direct access
 * to ngdpbase content, search, validation, and metadata operations.
 *
 * @see https://modelcontextprotocol.io
 */

// Loads .env (root and <FAST_STORAGE>/.env) into process.env before anything else
// evaluates. MUST stay the first import: ES imports are hoisted, so a side-effecting
// module imported first is the only reliable way to populate the environment ahead of
// every other module's top-level code. Without it, ConfigurationManager falls back to
// './data' and the MCP server operates on the wrong instance entirely — it is launched
// by an MCP client that has no reason to export FAST_STORAGE.
// See src/bootstrap-env.ts and docs/bootstrap-methodology.md.
import './src/bootstrap-env.js';
import { jobContextFromOperator, type JobContext } from './src/context/JobContext.js';
import { systemPrincipalOf } from './src/context/bootActions.js';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool
} from '@modelcontextprotocol/sdk/types.js';

import * as path from 'path';
import * as fs from 'fs-extra';

// Import WikiEngine and types
import WikiEngine from './src/WikiEngine.js';
import type { WikiConfig } from './src/types/Config.js';
import matter from 'gray-matter';
import type { NcmResult } from './src/converters/ncm/index.js';
import { sourceFormatError, type PageConvertOptions } from './src/converters/ncm/jspwikiSource.js';
import { notifyNcmConversion } from './src/utils/ncmNotify.js';
import { isStaleSave, versionTokenOf } from './src/utils/pageVersionToken.js';

/**
 * Tool arguments interfaces
 */
interface QueryPageArgs {
  identifier: string;
  include_content?: boolean;
}

interface ListPagesArgs {
  category?: string;
  keywords?: string[];
  limit?: number;
}

interface SearchArgs {
  query: string;
  categories?: string[];
  keywords?: string[];
  search_in?: string[];
  max_results?: number;
}

interface GetMetadataArgs {
  identifier: string;
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
interface ListCategoriesArgs {}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
interface ListKeywordsArgs {}

interface ValidateMetadataArgs {
  metadata: Record<string, unknown>;
}

interface GenerateMetadataArgs {
  title: string;
  category?: string;
  keywords?: string[];
}

interface GetAttachmentsArgs {
  page_name: string;
}

interface SearchSimilarArgs {
  page_name: string;
  limit?: number;
}

interface GetConfigurationArgs {
  key?: string;
}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
interface GetSearchStatisticsArgs {}

interface UploadAttachmentArgs {
  file_path: string;
  place: string;
  page_name?: string;
  description?: string;
}

interface BulkUploadAttachmentsArgs {
  directory: string;
  place: string;
  pattern?: string;
  page_name?: string;
  recursive?: boolean;
}

interface CreatePageArgs {
  title: string;
  content: string;
  format?: unknown;
  category?: string;
  keywords?: string[];
}

interface UpdatePageArgs {
  identifier: string;
  content?: string;
  format?: unknown;
  category?: string;
  keywords?: string[];
  /**
   * #1081: optimistic-concurrency token — the `lastModified` this edit was
   * based on. Optional: omitting it keeps the previous last-writer-wins
   * behaviour, so existing callers and scripts are unaffected.
   */
  baseLastModified?: string;
}

interface DeletePageArgs {
  identifier: string;
  confirm: boolean;
}

/**
 * MIME type lookup by file extension
 */
const MIME_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.tiff': 'image/tiff',
  '.tif': 'image/tiff',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.xml': 'text/xml',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime'
};

function getMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return MIME_TYPES[ext] || 'application/octet-stream';
}

/**
 * Match filename against glob pattern (simple implementation)
 */
function matchesPattern(filename: string, pattern: string): boolean {
  if (!pattern || pattern === '*') return true;

  // Convert glob to regex
  const regexPattern = pattern
    .replace(/\./g, '\\.')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');

  return new RegExp(`^${regexPattern}$`, 'i').test(filename);
}

/**
 * Page metadata structure
 */
interface PageMetadata {
  title: string;
  uuid: string;
  slug: string;
  'system-category': string;
  'user-keywords'?: string[];
  lastModified: string;
  editor?: string;
}

/**
 * Wiki page with content and metadata
 */
interface WikiPage {
  content: string;
  metadata: PageMetadata;
}

/**
 * Search result structure
 */
interface SearchResult {
  title: string;
  score: number;
  excerpt: string;
  category: string;
  keywords: string[];
  uuid: string;
}

/**
 * Manager type interfaces for type-safe manager access
 */
interface SearchManagerType {
  advancedSearch(options: Record<string, unknown>): Promise<SearchResult[]>;
  getAllSystemCategories(): Promise<string[]>;
  getAllUserKeywords(): Promise<string[]>;
  validateMetadata(metadata: Record<string, unknown>): Promise<{ valid: boolean; issues: unknown[] }>;
  generateValidMetadata(title: string, options?: Record<string, unknown>): Promise<Record<string, unknown>>;
  suggestSimilarPages(pageName: string, limit?: number): Promise<unknown[]>;
  getStatistics(): Promise<Record<string, unknown>>;
  updatePageInIndex(pageName: string, pageData: Record<string, unknown>): Promise<void>;
  removeFromIndex(pageName: string): Promise<void>;
}

interface ValidationManagerType {
  getAllSystemCategories(): string[];
  getAllUserKeywords(): Promise<string[]>;
  validateMetadata(metadata: Record<string, unknown>): { valid: boolean; issues: unknown[] };
  generateValidMetadata(title: string, options?: Record<string, unknown>): Record<string, unknown>;
}

interface AttachmentManagerType {
  getAttachmentsForPage(pageName: string): Promise<unknown[]>;
}

interface FileManagerType {
  placeForKey(ctx: unknown, key: string): Promise<unknown | null>;
  put(
    ctx: unknown,
    place: unknown,
    file: { bytes: Buffer; info: { originalName: string; mimeType: string; size: number } },
    options?: { description?: string }
  ): Promise<{ identifier: string; url?: string }>;
}

interface ConfigurationManagerType {
  get(key: string): unknown;
  getProperty(key: string, defaultValue?: unknown): unknown;
  getAllProperties(): Record<string, unknown>;
}

interface PageManagerType {
  pageExists(identifier: string, ctx: unknown): boolean;
  getPage(identifier: string, ctx: unknown): Promise<WikiPage>;
  getPageMetadata(identifier: string, ctx: unknown): Promise<PageMetadata>;
  getAllPages(): Promise<string[]>;
  /** #1462: the page door answers where the page landed; this server ignores it. */
  savePage(pageName: string, content: string, metadata: Record<string, unknown>, ctx: unknown, options?: { normaliseTitle?: boolean }): Promise<{ name: string; normalisedTitleFrom: string | null }>;
  deletePage(identifier: string, ctx: unknown): Promise<boolean>;
  /** #1332: NCM conversion with every fix step — the same path as Convert to NCM and agent ingest. */
  convertPageToNcm(raw: string, options?: PageConvertOptions): NcmResult;
  /** #1486: the NCM door's writing half — footnotes to the list (images stay links here). */
  completeNcmConversion(content: string, target: { pageName: string; uuid?: string }, ctx: unknown, options?: { dryRun?: boolean; localizeImages?: boolean }): Promise<{ content: string; warnings: string[] }>;
}

/**
 * Initialize WikiEngine instance
 */
async function initializeWikiEngine(): Promise<WikiEngine> {
  const engine = new WikiEngine({} as WikiConfig);
  await engine.initialize({} as WikiConfig);
  return engine;
}

/**
 * MCP Server Implementation
 */
class NgdpbaseMCPServer {
  private server: Server;
  private wikiEngine: WikiEngine | null = null;

  constructor() {
    this.server = new Server(
      {
        name: 'ngdpbase-mcp-server',
        version: '1.0.0'
      },
      {
        capabilities: {
          tools: {}
        }
      }
    );

    this.setupHandlers();
  }

  /**
   * The context an MCP write acts under (#1179, security-posture P1). There is
   * no request behind a stdio tool call: this is the operator running the
   * server, so the job states who asked and which tool asked.
   */
  private mcpContext(tool: string): JobContext {
    const principal = systemPrincipalOf(this.wikiEngine);
    return jobContextFromOperator(principal, `MCP tool: ${tool}`);
  }

  /**
   * Setup MCP request handlers
   */
  private setupHandlers(): void {
    // List available tools
    this.server.setRequestHandler(ListToolsRequestSchema, () => {
      const tools: Tool[] = [
        {
          name: 'ngdpbase_query_page',
          description: 'Get page content and metadata by identifier (title, UUID, or slug)',
          inputSchema: {
            type: 'object',
            properties: {
              identifier: {
                type: 'string',
                description: 'Page identifier: title (e.g., "Main"), UUID, or slug'
              },
              include_content: {
                type: 'boolean',
                description: 'Include full page content (default: true)',
                default: true
              }
            },
            required: ['identifier']
          }
        },
        {
          name: 'ngdpbase_list_pages',
          description: 'List all pages with optional filtering by category or keywords',
          inputSchema: {
            type: 'object',
            properties: {
              category: {
                type: 'string',
                description: 'Filter by system category (e.g., "general", "documentation", "system")'
              },
              keywords: {
                type: 'array',
                items: { type: 'string' },
                description: 'Filter by user keywords'
              },
              limit: {
                type: 'number',
                description: 'Maximum number of pages to return',
                default: 50
              }
            }
          }
        },
        {
          name: 'ngdpbase_search',
          description: 'Full-text search across wiki pages with advanced filtering',
          inputSchema: {
            type: 'object',
            properties: {
              query: {
                type: 'string',
                description: 'Search query text'
              },
              categories: {
                type: 'array',
                items: { type: 'string' },
                description: 'Filter by system categories'
              },
              keywords: {
                type: 'array',
                items: { type: 'string' },
                description: 'Filter by user keywords'
              },
              search_in: {
                type: 'array',
                items: { type: 'string', enum: ['title', 'content', 'metadata'] },
                description: 'Fields to search in',
                default: ['title', 'content', 'metadata']
              },
              max_results: {
                type: 'number',
                description: 'Maximum results to return',
                default: 20
              }
            },
            required: ['query']
          }
        },
        {
          name: 'ngdpbase_get_metadata',
          description: 'Get page metadata only (fast query without content)',
          inputSchema: {
            type: 'object',
            properties: {
              identifier: {
                type: 'string',
                description: 'Page identifier: title, UUID, or slug'
              }
            },
            required: ['identifier']
          }
        },
        {
          name: 'ngdpbase_list_categories',
          description: 'Get all system categories with their configurations',
          inputSchema: {
            type: 'object',
            properties: {}
          }
        },
        {
          name: 'ngdpbase_list_keywords',
          description: 'Get all user keywords currently in use across pages',
          inputSchema: {
            type: 'object',
            properties: {}
          }
        },
        {
          name: 'ngdpbase_validate_metadata',
          description: 'Validate page metadata structure and values',
          inputSchema: {
            type: 'object',
            properties: {
              metadata: {
                type: 'object',
                description: 'Page metadata object to validate'
              }
            },
            required: ['metadata']
          }
        },
        {
          name: 'ngdpbase_generate_metadata',
          description: 'Generate valid metadata template for a new page',
          inputSchema: {
            type: 'object',
            properties: {
              title: {
                type: 'string',
                description: 'Page title'
              },
              category: {
                type: 'string',
                description: 'System category (default: "general")'
              },
              keywords: {
                type: 'array',
                items: { type: 'string' },
                description: 'User keywords (max 5)'
              }
            },
            required: ['title']
          }
        },
        {
          name: 'ngdpbase_get_attachments',
          description: 'List attachments for a specific page',
          inputSchema: {
            type: 'object',
            properties: {
              page_name: {
                type: 'string',
                description: 'Page name or identifier'
              }
            },
            required: ['page_name']
          }
        },
        {
          name: 'ngdpbase_search_similar',
          description: 'Find pages similar to a given page',
          inputSchema: {
            type: 'object',
            properties: {
              page_name: {
                type: 'string',
                description: 'Page name to find similar pages for'
              },
              limit: {
                type: 'number',
                description: 'Maximum similar pages to return',
                default: 10
              }
            },
            required: ['page_name']
          }
        },
        {
          name: 'ngdpbase_get_configuration',
          description: 'Get wiki configuration value(s)',
          inputSchema: {
            type: 'object',
            properties: {
              key: {
                type: 'string',
                description: 'Configuration key (e.g., "ngdpbase.page.provider")'
              }
            }
          }
        },
        {
          name: 'ngdpbase_get_search_statistics',
          description: 'Get search index statistics',
          inputSchema: {
            type: 'object',
            properties: {}
          }
        },
        {
          name: 'ngdpbase_upload_attachment',
          description: 'Upload a single file to an explicit destination ("public", "vault:<id>", or "folder:<name>").',
          inputSchema: {
            type: 'object',
            properties: {
              file_path: {
                type: 'string',
                description: 'Absolute path to the file to upload'
              },
              place: {
                type: 'string',
                description: 'Required destination key: "public" for the public pool, "vault:<id>" for a vault, or "folder:<name>" for a shared folder'
              },
              description: {
                type: 'string',
                description: 'Optional description for the file'
              }
            },
            required: ['file_path', 'place']
          }
        },
        {
          name: 'ngdpbase_bulk_upload_attachments',
          description: 'Upload multiple files from a directory to an explicit destination ("public", "vault:<id>", or "folder:<name>"). Supports glob patterns and recursive directory scanning.',
          inputSchema: {
            type: 'object',
            properties: {
              directory: {
                type: 'string',
                description: 'Absolute path to the directory containing files to upload'
              },
              place: {
                type: 'string',
                description: 'Required destination key: "public" for the public pool, "vault:<id>" for a vault, or "folder:<name>" for a shared folder'
              },
              pattern: {
                type: 'string',
                description: 'Glob pattern to filter files (e.g., "*.png", "*.pdf", "image-*"). Default: all files'
              },
              recursive: {
                type: 'boolean',
                description: 'Include files from subdirectories (default: false)'
              }
            },
            required: ['directory', 'place']
          }
        },
        {
          name: 'ngdpbase_create_page',
          description: 'Create a new wiki page with content and metadata. Fails if a page with that title already exists.',
          inputSchema: {
            type: 'object',
            properties: {
              title: {
                type: 'string',
                description: 'Page title (must be unique)'
              },
              content: {
                type: 'string',
                description: 'Page content in wiki markup / Markdown'
              },
              format: {
                type: 'string',
                enum: ['jspwiki'],
                description: 'Optional: jspwiki when the content is JSPWiki source, to convert its lists, ~ escapes and numbered footnotes. Omit for Markdown / NCM.'
              },
              category: {
                type: 'string',
                description: 'System category (default: "general")'
              },
              keywords: {
                type: 'array',
                items: { type: 'string' },
                description: 'User keywords (max 5)'
              }
            },
            required: ['title', 'content']
          }
        },
        {
          name: 'ngdpbase_update_page',
          description: 'Update an existing wiki page. Supply any combination of content, category, or keywords — only provided fields are changed.',
          inputSchema: {
            type: 'object',
            properties: {
              identifier: {
                type: 'string',
                description: 'Page identifier: title, UUID, or slug'
              },
              content: {
                type: 'string',
                description: 'New page content (replaces existing content)'
              },
              format: {
                type: 'string',
                enum: ['jspwiki'],
                description: 'Optional: jspwiki when the content is JSPWiki source, to convert its lists, ~ escapes and numbered footnotes. Omit for Markdown / NCM.'
              },
              category: {
                type: 'string',
                description: 'New system category'
              },
              keywords: {
                type: 'array',
                items: { type: 'string' },
                description: 'New user keywords (replaces existing keywords)'
              },
              baseLastModified: {
                type: 'string',
                description:
                  'Optional optimistic-concurrency token: the `lastModified` value returned when you read this page. '
                  + 'If the page has changed since then the update is refused with a conflict error carrying the '
                  + 'current content, so you can merge and retry instead of silently overwriting someone else. '
                  + 'Omit it to keep the previous last-writer-wins behaviour.'
              }
            },
            required: ['identifier']
          }
        },
        {
          name: 'ngdpbase_delete_page',
          description: 'Permanently delete a wiki page. Requires confirm:true to prevent accidental deletion.',
          inputSchema: {
            type: 'object',
            properties: {
              identifier: {
                type: 'string',
                description: 'Page identifier: title, UUID, or slug'
              },
              confirm: {
                type: 'boolean',
                description: 'Must be true to confirm deletion'
              }
            },
            required: ['identifier', 'confirm']
          }
        }
      ];

      return { tools };
    });

    // Handle tool calls
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        // Ensure WikiEngine is initialized
        if (!this.wikiEngine) {
          this.wikiEngine = await initializeWikiEngine();
        }

        switch (name) {
        case 'ngdpbase_query_page':
          return await this.queryPage(args as unknown as QueryPageArgs);

        case 'ngdpbase_list_pages':
          return await this.listPages(args as unknown as ListPagesArgs);

        case 'ngdpbase_search':
          return await this.search(args as unknown as SearchArgs);

        case 'ngdpbase_get_metadata':
          return await this.getMetadata(args as unknown as GetMetadataArgs);

        case 'ngdpbase_list_categories':
          return this.listCategories(args as unknown as ListCategoriesArgs);

        case 'ngdpbase_list_keywords':
          return await this.listKeywords(args as unknown as ListKeywordsArgs);

        case 'ngdpbase_validate_metadata':
          return this.validateMetadata(args as unknown as ValidateMetadataArgs);

        case 'ngdpbase_generate_metadata':
          return this.generateMetadata(args as unknown as GenerateMetadataArgs);

        case 'ngdpbase_get_attachments':
          return await this.getAttachments(args as unknown as GetAttachmentsArgs);

        case 'ngdpbase_search_similar':
          return await this.searchSimilar(args as unknown as SearchSimilarArgs);

        case 'ngdpbase_get_configuration':
          return this.getConfiguration(args as unknown as GetConfigurationArgs);

        case 'ngdpbase_get_search_statistics':
          return await this.getSearchStatistics(args as unknown as GetSearchStatisticsArgs);

        case 'ngdpbase_upload_attachment':
          return await this.uploadAttachment(args as unknown as UploadAttachmentArgs);

        case 'ngdpbase_bulk_upload_attachments':
          return await this.bulkUploadAttachments(args as unknown as BulkUploadAttachmentsArgs);

        case 'ngdpbase_create_page':
          return await this.createPage(args as unknown as CreatePageArgs);

        case 'ngdpbase_update_page':
          return await this.updatePage(args as unknown as UpdatePageArgs);

        case 'ngdpbase_delete_page':
          return await this.deletePage(args as unknown as DeletePageArgs);

        default:
          throw new Error(`Unknown tool: ${name}`);
        }
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        return {
          content: [
            {
              type: 'text',
              text: `Error: ${errorMessage}`
            }
          ],
          isError: true
        };
      }
    });
  }

  /**
   * Tool Implementation: Query Page
   */
  private async queryPage(args: QueryPageArgs) {
    const { identifier, include_content = true } = args;
    const pageManager = this.wikiEngine!.getPageManager() as PageManagerType;

    if (!pageManager.pageExists(identifier, this.mcpContext('read page'))) {
      throw new Error(`Page not found: ${identifier}`);
    }

    const page: WikiPage = await pageManager.getPage(identifier, this.mcpContext('read page'));

    const result: Record<string, unknown> = {
      title: page.metadata.title,
      uuid: page.metadata.uuid,
      slug: page.metadata.slug,
      category: page.metadata['system-category'],
      keywords: page.metadata['user-keywords'] || [],
      lastModified: page.metadata.lastModified,
      editor: page.metadata.editor
    };

    if (include_content) {
      result.content = page.content;
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: List Pages
   */
  private async listPages(args: ListPagesArgs) {
    const { category, keywords, limit = 50 } = args;
    const pageManager = this.wikiEngine!.getPageManager() as PageManagerType;

    const pageTitles = await pageManager.getAllPages();

    // Fetch metadata for all pages
    const pagesWithMetadata: Array<{ title: string; metadata: PageMetadata }> = [];
    for (const title of pageTitles) {
      try {
        const metadata = await pageManager.getPageMetadata(title, this.mcpContext('read page metadata'));
        if (metadata) {
          pagesWithMetadata.push({ title, metadata });
        }
      } catch {
        // Skip pages that can't be loaded
        continue;
      }
    }

    // Filter by category
    let filteredPages = pagesWithMetadata;
    if (category) {
      filteredPages = filteredPages.filter(page =>
        page.metadata['system-category'] === category
      );
    }

    // Filter by keywords
    if (keywords && keywords.length > 0) {
      filteredPages = filteredPages.filter(page => {
        const pageKeywords = page.metadata['user-keywords'] || [];
        return keywords.some(kw => pageKeywords.includes(kw));
      });
    }

    // Apply limit
    filteredPages = filteredPages.slice(0, limit);

    // Format results
    const results = filteredPages.map(page => ({
      title: page.metadata.title,
      uuid: page.metadata.uuid,
      slug: page.metadata.slug,
      category: page.metadata['system-category'],
      keywords: page.metadata['user-keywords'] || [],
      lastModified: page.metadata.lastModified
    }));

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            total: results.length,
            pages: results
          }, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Search
   */
  private async search(args: SearchArgs) {
    const {
      query,
      categories,
      keywords,
      search_in = ['title', 'content', 'metadata'],
      max_results = 20
    } = args;

    const searchManager = this.wikiEngine!.getManager('SearchManager') as SearchManagerType;

    const options: Record<string, unknown> = {
      query,
      searchIn: search_in,
      maxResults: max_results
    };

    if (categories && categories.length > 0) {
      options.categories = categories;
    }

    if (keywords && keywords.length > 0) {
      options.userKeywords = keywords;
    }

    const results = await searchManager.advancedSearch(options);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            total: results.length,
            results: results.map((r: SearchResult) => ({
              title: r.title,
              score: r.score,
              excerpt: r.excerpt,
              category: r.category,
              keywords: r.keywords,
              uuid: r.uuid
            }))
          }, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Get Metadata
   */
  private async getMetadata(args: GetMetadataArgs) {
    const { identifier } = args;
    const pageManager = this.wikiEngine!.getPageManager() as PageManagerType;

    if (!pageManager.pageExists(identifier, this.mcpContext('read page'))) {
      throw new Error(`Page not found: ${identifier}`);
    }

    const metadata = await pageManager.getPageMetadata(identifier, this.mcpContext('read page metadata'));

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(metadata, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: List Categories
   */
  private listCategories(_args: ListCategoriesArgs) {
    const validationManager = this.wikiEngine!.getManager('ValidationManager') as ValidationManagerType;
    const categories = validationManager.getAllSystemCategories();

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ categories }, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: List Keywords
   */
  private async listKeywords(_args: ListKeywordsArgs) {
    const validationManager = this.wikiEngine!.getManager('ValidationManager') as ValidationManagerType;
    const keywords = await validationManager.getAllUserKeywords();

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ keywords }, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Validate Metadata
   */
  private validateMetadata(args: ValidateMetadataArgs) {
    const { metadata } = args;
    const validationManager = this.wikiEngine!.getManager('ValidationManager') as ValidationManagerType;

    const result = validationManager.validateMetadata(metadata);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Generate Metadata
   */
  private generateMetadata(args: GenerateMetadataArgs) {
    const { title, category, keywords } = args;
    const validationManager = this.wikiEngine!.getManager('ValidationManager') as ValidationManagerType;

    const options: Record<string, unknown> = {};
    if (category) options['system-category'] = category;
    if (keywords) options['user-keywords'] = keywords;

    const metadata = validationManager.generateValidMetadata(title, options);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(metadata, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Get Attachments
   */
  private async getAttachments(args: GetAttachmentsArgs) {
    const { page_name } = args;
    const attachmentManager = this.wikiEngine!.getManager('AttachmentManager') as AttachmentManagerType;

    const attachments = await attachmentManager.getAttachmentsForPage(page_name);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ attachments }, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Search Similar
   */
  private async searchSimilar(args: SearchSimilarArgs) {
    const { page_name, limit = 10 } = args;
    const searchManager = this.wikiEngine!.getManager('SearchManager') as SearchManagerType;

    const similar = await searchManager.suggestSimilarPages(page_name, limit);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ similar }, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Get Configuration
   */
  private getConfiguration(args: GetConfigurationArgs) {
    const { key } = args;
    const configManager = this.wikiEngine!.getManager('ConfigurationManager') as ConfigurationManagerType;

    if (key) {
      const value = configManager.get(key);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ [key]: value }, null, 2)
          }
        ]
      };
    }

    // Return all configuration (this could be large)
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(configManager.getAllProperties(), null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Get Search Statistics
   */
  private async getSearchStatistics(_args: GetSearchStatisticsArgs) {
    const searchManager = this.wikiEngine!.getManager('SearchManager') as SearchManagerType;
    const stats = await searchManager.getStatistics();

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(stats, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Upload Attachment
   */
  private async uploadAttachment(args: UploadAttachmentArgs) {
    const { file_path, place: placeKeyRaw, description } = args;
    const placeKey = typeof placeKeyRaw === 'string' ? placeKeyRaw.trim() : '';
    if (!placeKey) {
      throw new Error('Choose where this file goes before uploading: pass place ("public", "vault:<id>", or "folder:<name>").');
    }
    const fileManager = this.wikiEngine!.getManager('FileManager') as FileManagerType;
    if (!fileManager) {
      throw new Error('FileManager is not available');
    }
    const ctx = this.mcpContext('ngdpbase_upload_attachment');
    const resolvedPlace = await fileManager.placeForKey(ctx, placeKey);
    if (!resolvedPlace) {
      throw new Error('You cannot put a file in that place. Pass a writable place ("public", "vault:<id>", or "folder:<name>").');
    }

    // Validate file exists
    if (!await fs.pathExists(file_path)) {
      throw new Error(`File not found: ${file_path}`);
    }

    // Read file
    const fileBuffer = await fs.readFile(file_path);
    const filename = path.basename(file_path);
    const mimeType = getMimeType(filename);

    const fileInfo = {
      originalName: filename,
      mimeType,
      size: fileBuffer.length
    };

    const result = await fileManager.put(
      ctx,
      resolvedPlace,
      { bytes: fileBuffer, info: fileInfo },
      { description: description || filename }
    );

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            attachmentId: result.identifier,
            filename,
            size: fileBuffer.length,
            mimeType,
            place: placeKey,
            message: `File uploaded successfully to ${placeKey}`
          }, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Bulk Upload Attachments
   */
  private async bulkUploadAttachments(args: BulkUploadAttachmentsArgs) {
    const { directory, place: placeKeyRaw, pattern, recursive = false } = args;
    const placeKey = typeof placeKeyRaw === 'string' ? placeKeyRaw.trim() : '';
    if (!placeKey) {
      throw new Error('Choose where this file goes before uploading: pass place ("public", "vault:<id>", or "folder:<name>").');
    }
    const fileManager = this.wikiEngine!.getManager('FileManager') as FileManagerType;
    if (!fileManager) {
      throw new Error('FileManager is not available');
    }
    const ctx = this.mcpContext('ngdpbase_bulk_upload_attachments');
    const resolvedPlace = await fileManager.placeForKey(ctx, placeKey);
    if (!resolvedPlace) {
      throw new Error('You cannot put a file in that place. Pass a writable place ("public", "vault:<id>", or "folder:<name>").');
    }

    // Validate directory exists
    if (!await fs.pathExists(directory)) {
      throw new Error(`Directory not found: ${directory}`);
    }

    const dirStat = await fs.stat(directory);
    if (!dirStat.isDirectory()) {
      throw new Error(`Path is not a directory: ${directory}`);
    }

    // Collect files to upload
    const filesToUpload: string[] = [];

    const scanDirectory = async (dir: string): Promise<void> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory() && recursive) {
          await scanDirectory(fullPath);
        } else if (entry.isFile()) {
          // Skip hidden files
          if (entry.name.startsWith('.')) continue;

          // Check pattern match
          if (matchesPattern(entry.name, pattern || '*')) {
            filesToUpload.push(fullPath);
          }
        }
      }
    };

    await scanDirectory(directory);

    if (filesToUpload.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              uploaded: 0,
              failed: 0,
              total: 0,
              message: `No files found matching pattern "${pattern || '*'}" in ${directory}`,
              files: []
            }, null, 2)
          }
        ]
      };
    }

    // Upload each file
    const results: Array<{
      filename: string;
      success: boolean;
      attachmentId?: string;
      size?: number;
      error?: string;
    }> = [];

    for (const filePath of filesToUpload) {
      const filename = path.basename(filePath);

      try {
        const fileBuffer = await fs.readFile(filePath);
        const mimeType = getMimeType(filename);

        const fileInfo = {
          originalName: filename,
          mimeType,
          size: fileBuffer.length
        };

        const result = await fileManager.put(
          ctx,
          resolvedPlace,
          { bytes: fileBuffer, info: fileInfo },
          { description: filename }
        );

        results.push({
          filename,
          success: true,
          attachmentId: result.identifier,
          size: fileBuffer.length
        });
      } catch (error) {
        results.push({
          filename,
          success: false,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }

    const uploaded = results.filter(r => r.success).length;
    const failed = results.filter(r => !r.success).length;
    const totalSize = results
      .filter(r => r.success && r.size)
      .reduce((sum, r) => sum + (r.size || 0), 0);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: failed === 0,
            uploaded,
            failed,
            total: results.length,
            totalSize,
            place: placeKey,
            message: `Uploaded ${uploaded} of ${results.length} files to ${placeKey}${failed > 0 ? ` (${failed} failed)` : ''}`,
            files: results
          }, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Create Page
   */
  private async createPage(args: CreatePageArgs) {
    const formatError = sourceFormatError(args.format);
    if (formatError) throw new Error(formatError);
    const { content, category, keywords } = args;
    let title = args.title;
    const pageManager = this.wikiEngine!.getPageManager() as PageManagerType;
    const validationManager = this.wikiEngine!.getManager('ValidationManager') as ValidationManagerType;

    if (pageManager.pageExists(title, this.mcpContext('read page'))) {
      throw new Error(`Page already exists: ${title}`);
    }

    const metadataOptions: Record<string, unknown> = {};
    if (category) metadataOptions['system-category'] = category;
    if (keywords) metadataOptions['user-keywords'] = keywords;

    const metadata = validationManager.generateValidMetadata(title, metadataOptions);
    metadata.author = 'mcp-server';
    metadata.editor = 'mcp-server';

    // #728 S5c / #1486: through PageManager's NCM door like every convert
    // path — the pure conversion, then its writing half, which moves footnote
    // definitions to the page's list. Remote images stay links (non-preview).
    const sourceOptions: [PageConvertOptions] | [] = args.format === 'jspwiki' ? [{ format: 'jspwiki' }] : [];
    const ncm = pageManager.convertPageToNcm(matter.stringify(content, metadata), ...sourceOptions);
    const completed = await pageManager.completeNcmConversion(
      ncm.content,
      { pageName: title, uuid: metadata.uuid as string | undefined },
      this.mcpContext('create page')
    );
    const ncmDoc = matter(completed.content, {});
    const ncmWarnings = [...ncm.warnings.map(w => `${w.kind}: ${w.detail}`), ...completed.warnings];

    // #1455: MCP is an NCM funnel path — a title the rule refuses is
    // normalised by the door and reported here, never dropped.
    // #1462: the door indexes the page; this server does not.
    const written = await pageManager.savePage(title, ncmDoc.content, ncmDoc.data, this.mcpContext('create page'), {
      normaliseTitle: true
    });
    if (written.normalisedTitleFrom) {
      ncmWarnings.push(`Title "${written.normalisedTitleFrom}" contains characters a page title may not have; saved as "${written.name}".`);
    }
    title = written.name;
    notifyNcmConversion(this.wikiEngine!, 'MCP create_page', title, ncmWarnings);

    const savedPage = await pageManager.getPage(title, this.mcpContext('read page'));

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            title: savedPage.metadata.title,
            uuid: savedPage.metadata.uuid,
            slug: savedPage.metadata.slug,
            category: savedPage.metadata['system-category'],
            keywords: savedPage.metadata['user-keywords'] || [],
            ncmVersion: ncm.ncmVersion,
            ncmWarnings,
            message: `Page "${title}" created successfully`
          }, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Update Page
   */
  private async updatePage(args: UpdatePageArgs) {
    const formatError = sourceFormatError(args.format);
    if (formatError) throw new Error(formatError);
    if (args.format !== undefined && args.content === undefined) throw new Error('format needs the content it describes');
    const { identifier, content, category, keywords, baseLastModified } = args;
    const pageManager = this.wikiEngine!.getPageManager() as PageManagerType;

    if (!pageManager.pageExists(identifier, this.mcpContext('read page'))) {
      throw new Error(`Page not found: ${identifier}`);
    }

    if (content === undefined && category === undefined && keywords === undefined) {
      throw new Error('At least one of content, category, or keywords must be provided');
    }

    const existing = await pageManager.getPage(identifier, this.mcpContext('read page'));
    const pageName = existing.metadata.title;

    // #1081: refuse an edit built on a version someone else has already
    // replaced. Optional by design — a caller that sends no token keeps the
    // previous last-writer-wins behaviour, so existing scripts and satellite
    // ingest paths are unaffected.
    //
    // The error carries the current token AND the current content, because an
    // agent that cannot see what it collided with can only retry blindly,
    // which is the overwrite this check exists to prevent.
    if (isStaleSave(baseLastModified ?? null, versionTokenOf(existing.metadata))) {
      throw new Error(JSON.stringify({
        error: 'conflict',
        message:
          `Page "${pageName}" changed after you read it. Your edit was not applied. `
          + 'Merge your changes into currentContent and retry with the currentLastModified token.',
        currentLastModified: versionTokenOf(existing.metadata),
        currentContent: existing.content
      }, null, 2));
    }

    const updatedMetadata: Record<string, unknown> = {
      ...(existing.metadata as unknown as Record<string, unknown>),
      editor: 'mcp-server',
      lastModified: new Date().toISOString()
    };
    if (category !== undefined) updatedMetadata['system-category'] = category;
    if (keywords !== undefined) updatedMetadata['user-keywords'] = keywords;

    const updatedContent = content !== undefined ? content : existing.content;

    // #728 S5c / #1486: the NCM door — pure conversion, then its writing
    // half (footnotes to the list) — before save.
    const sourceOptions: [PageConvertOptions] | [] = args.format === 'jspwiki' ? [{ format: 'jspwiki' }] : [];
    const ncm = pageManager.convertPageToNcm(matter.stringify(updatedContent, updatedMetadata), ...sourceOptions);
    const completed = await pageManager.completeNcmConversion(
      ncm.content,
      { pageName, uuid: updatedMetadata.uuid as string | undefined },
      this.mcpContext('update page')
    );
    const ncmDoc = matter(completed.content, {});
    const ncmWarnings = [...ncm.warnings.map(w => `${w.kind}: ${w.detail}`), ...completed.warnings];

    // #1462: the door indexes the page; this server does not.
    await pageManager.savePage(pageName, ncmDoc.content, ncmDoc.data, this.mcpContext('update page'));
    notifyNcmConversion(this.wikiEngine!, 'MCP update_page', pageName, ncmWarnings);

    const savedPage = await pageManager.getPage(pageName, this.mcpContext('read page'));

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            title: savedPage.metadata.title,
            uuid: savedPage.metadata.uuid,
            slug: savedPage.metadata.slug,
            category: savedPage.metadata['system-category'],
            keywords: savedPage.metadata['user-keywords'] || [],
            lastModified: savedPage.metadata.lastModified,
            ncmVersion: ncm.ncmVersion,
            ncmWarnings,
            message: `Page "${pageName}" updated successfully`
          }, null, 2)
        }
      ]
    };
  }

  /**
   * Tool Implementation: Delete Page
   */
  private async deletePage(args: DeletePageArgs) {
    const { identifier, confirm } = args;
    const pageManager = this.wikiEngine!.getPageManager() as PageManagerType;
    const searchManager = this.wikiEngine!.getManager('SearchManager') as SearchManagerType;

    if (!confirm) {
      throw new Error('confirm must be true to delete a page');
    }

    if (!pageManager.pageExists(identifier, this.mcpContext('read page'))) {
      throw new Error(`Page not found: ${identifier}`);
    }

    const metadata = await pageManager.getPageMetadata(identifier, this.mcpContext('read page metadata'));
    const pageName = metadata.title;

    const deleted = await pageManager.deletePage(identifier, this.mcpContext('delete page'));

    if (deleted) {
      await searchManager.removeFromIndex(pageName);
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: deleted,
            identifier,
            title: pageName,
            message: deleted ? `Page "${pageName}" deleted successfully` : `Page "${pageName}" could not be deleted`
          }, null, 2)
        }
      ]
    };
  }

  /**
   * Start the MCP server
   */
  async start(): Promise<void> {
    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('ngdpbase MCP Server started');
  }
}

// Start the server
const server = new NgdpbaseMCPServer();
server.start().catch(console.error);
