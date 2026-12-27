/**
 * What `views/_search-bar.ejs` draws for /search (#2302): its menus, each
 * with the typed key that writes it in the box, and the API parameters each
 * choice turns into. The bar itself knows nothing of /search; #3105 passes
 * the media menus the same way.
 */

/** One choice in a menu. */
export interface SearchBarOption {
  /** What is typed after the key, `author:<value>`. */
  value: string;
  /** What the menu shows. */
  label: string;
  /** The API query string this choice adds, for a menu whose choices are fixed. */
  params?: string;
  /** The choice in force when nothing is typed for the key. */
  default?: boolean;
  /** Values of an old bookmark's parameter (`types=`, `tab=`) that mean this choice. */
  legacy?: string[];
}

/** One menu of the strip. */
export interface SearchBarMenu {
  /** The typed key, `author` in `author:jim`. */
  key: string;
  /** The menu's name, shown as its first choice when nothing is chosen. */
  label: string;
  /** The API parameter the chosen value is sent as, for a menu whose values come from data. */
  param?: string;
  /** The `facets` list of the search answer that fills the menu. */
  facet?: string;
  /** Old bookmark parameters read once on load (`types`, `tab`, `category`, `keywords`). */
  legacy?: string[];
  options: SearchBarOption[];
}

export interface SearchBar {
  menus: SearchBarMenu[];
  /** The box's text when the page opens. */
  q: string;
  fulltext: boolean;
  density: 'comfortable' | 'compact';
  signedIn: boolean;
  /** Where a signed-in person's density is saved. */
  densityUrl: string;
}

/**
 * The bar for /search: Source, Author, Editor, Keyword, Category and sort, in
 * the order of Jim's wireframe version 3 (2026-12-26). Source is Files by
 * default and runs the All-sources search with `type=file`, which gives each
 * signed-in reader the files they may read (#3127). Every keyword is listed,
 * since keywords are open to everyone; Author, Editor and Category are filled
 * from the answer's facets, which hold only what the reader may open.
 */
export function searchPageBar(args: { keywords: string[]; q: string; fulltext: boolean; density: string; signedIn: boolean }): SearchBar {
  return {
    menus: [
      {
        key: 'source',
        label: 'Source',
        legacy: ['types', 'tab'],
        options: [
          { value: 'files', label: 'Source: Files', params: 'types=all&type=file', default: true, legacy: ['file', 'attachment', 'attachments', 'media', 'local', 'media-library'] },
          { value: 'pages', label: 'Source: Pages', params: 'types=page', legacy: ['page', 'pages'] },
          { value: 'all', label: 'Source: All', params: 'types=all', legacy: ['all'] }
        ]
      },
      { key: 'author', label: 'Author', param: 'author', facet: 'authors', options: [] },
      { key: 'editor', label: 'Editor', param: 'editor', facet: 'editors', options: [] },
      { key: 'keyword', label: 'Keyword', param: 'keywords', legacy: ['keywords'], options: args.keywords.map((k) => ({ value: k, label: k })) },
      { key: 'category', label: 'Category', param: 'category', facet: 'categories', legacy: ['category'], options: [] },
      {
        key: 'sort',
        label: 'Sort',
        options: [
          { value: 'newest', label: 'Newest', params: 'sort=date&order=desc', default: true },
          { value: 'oldest', label: 'Oldest', params: 'sort=date&order=asc' },
          { value: 'name', label: 'Name A–Z', params: 'sort=caption&order=asc' },
          { value: 'name-desc', label: 'Name Z–A', params: 'sort=caption&order=desc' }
        ]
      }
    ],
    q: args.q,
    fulltext: args.fulltext,
    density: args.density === 'compact' ? 'compact' : 'comfortable',
    signedIn: args.signedIn,
    densityUrl: '/api/user/search-density'
  };
}
