/**
 * Data sources (#2074): named lists of rows an add-on registers with
 * `host.registerDataSource`, shown by core's `[{Data source='slug.name'}]`
 * plugin.
 *
 * An add-on supplies data and never HTML: it returns columns and rows, and
 * core renders them through its own formatters and escapes every value. The
 * source decides, from the viewer it is given, what that viewer may see;
 * core adds no permission rule of its own.
 *
 * The registry is built like the import engine's export-source registry: an
 * id is `<owner>.<name>`, a name the host has already checked against the
 * add-on's manifest is checked again here for its shape, a taken id is
 * refused, and everything one owner registered is dropped when it stops.
 */
import type { ActorContext } from '../context/ActorContext.js';

/** How a column's values are shown. `text` when a column names none. */
export type DataColumnType = 'text' | 'number' | 'money' | 'date';

/**
 * One column of a source's result.
 *
 * A `money` column holds whole **minor units** (cents), as `formatMoney`
 * takes them: `125050` in `USD` is `$1,250.50`. The currency is a three-letter
 * code from, in order, the row's own field named by `currencyKey`, else the
 * column's fixed `currency`. A cell with neither, or whose value is not a whole
 * number, is shown empty: a wrong amount is worse than none.
 */
export interface DataColumn {
  /** The field of each row this column shows. */
  key: string;
  /** The header, plain text. */
  label: string;
  type?: DataColumnType;
  /** `money`: one currency for the whole column, e.g. `USD`. */
  currency?: string;
  /** `money`: the row field that holds each row's currency code. Wins over `currency`. */
  currencyKey?: string;
}

/** What a source returns. */
export interface DataSourceResult {
  columns: DataColumn[];
  rows: Array<Record<string, unknown>>;
}

/** The parameters the page author wrote, less the ones core's plugin reads itself. */
export type DataSourceParams = Record<string, string | number | boolean | undefined>;

/** What an add-on registers. */
export interface AddonDataSource {
  /** The short name, lower-case letters, numbers and dashes; the id is `<slug>.<name>`. */
  name: string;
  /**
   * The manager topics this source reads, e.g. `['DuesManager']`. A page that
   * shows it is cached until one of them is bumped. A source that names none
   * keeps every page that shows it out of the cache.
   */
  dependsOn?: string[];
  /**
   * The rows for this viewer: only what they may see. The page cache key
   * includes the viewer, but a cache key is not an access check, so filter here.
   */
  read(viewer: ActorContext, params: DataSourceParams): Promise<DataSourceResult> | DataSourceResult;
}

/** A source as the registry holds it. */
export interface RegisteredDataSource extends AddonDataSource {
  id: string;
  owner: string;
}

const NAME = /^[a-z0-9][a-z0-9-]*$/;

export class DataSourceRegistry {
  private readonly sources = new Map<string, RegisteredDataSource>();

  /**
   * @returns The source's id, `<owner>.<name>`
   * @throws Error when the name is malformed, `read` is missing, or the id is taken
   */
  register(owner: string, source: AddonDataSource): string {
    const id = `${owner}.${source?.name}`;
    if (!source || typeof source.name !== 'string' || !NAME.test(source.name)) {
      throw new Error(`Data source '${id}': a name is lower-case letters, numbers and dashes`);
    }
    if (typeof source.read !== 'function') throw new Error(`Data source '${id}': declare read()`);
    if (this.sources.has(id)) throw new Error(`Data source '${id}' is already registered`);
    this.sources.set(id, { ...source, id, owner });
    return id;
  }

  get(id: string): RegisteredDataSource | undefined {
    return this.sources.get(id);
  }

  ids(): string[] {
    return [...this.sources.keys()].sort();
  }

  /** Drop every source one owner registered; the count dropped. */
  forgetOwner(owner: string): number {
    let dropped = 0;
    for (const [id, source] of this.sources) {
      if (source.owner === owner) { this.sources.delete(id); dropped++; }
    }
    return dropped;
  }
}
