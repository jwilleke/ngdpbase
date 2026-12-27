---
name: DataPlugin
description: "Shows the rows a data source an add-on registered returns: [{Data source='slug.name' format='table'}]"
dateModified: '2026-12-26'
category: plugins
code: src/plugins/DataPlugin.ts
---

# DataPlugin

Shows the rows a data source returns, as a table, a list or a count. One plugin renders every add-on's data, so the tables look the same and an add-on writes no display code.

## Usage

```wiki
[{Data source='accounting-dues.my-dues' format='table' columns='month,amount,status' sort='month' max=12}]
```

## Parameters

| Parameter | Default | Description |
|---|---|---|
| `source` | required | The source's id, `<add-on slug>.<name>` |
| `format` | `table` | `table`, `list` (the first column is the label, the other columns its value) or `count` (the number of rows; `max` does not apply) |
| `columns` | all the source's | Comma list of the source's column keys, with a header as `key:Header`. A key the source does not have is named in a message listing the ones it has |
| `sort` | the source's order | A column key, with `-asc` or `-desc`. Numbers sort as numbers |
| `max` | `50` | Most rows shown, with a "Showing 12 of 40" note when it cut some |
| `empty` | `Nothing to show.` | Text when there are no rows |

Any other parameter, such as `year='2026'`, goes to the source as it is written.

## Values are escaped, and failures are quiet

The source returns data and core writes the HTML. Every value, header and list item is escaped, so a source cannot put markup on a page.

A source that is not there (the add-on is not loaded), throws, takes longer than 10 seconds or returns something that is not columns and rows shows "Not available." in place of the table. The failure is logged with the source's id and the cause, never shown to the reader, and never turns the page into an error page.

## For an add-on author: registering a source

Name it in the manifest (`"ngdpbase": { "dataSources": ["my-dues"] }`), then in `register()`:

```ts
host.registerDataSource({
  name: 'my-dues',                       // id: accounting-dues.my-dues
  dependsOn: ['DuesManager'],            // topics this source reads
  read: async (viewer, params) => ({
    columns: [
      { key: 'month', label: 'Month' },
      { key: 'amount', label: 'Amount', type: 'money', currency: 'USD' },
      { key: 'paid', label: 'Paid on', type: 'date' }
    ],
    rows: await dues.rowsFor(viewer, params)   // only what this viewer may see
  })
});
```

- __The source decides who sees what.__ `read` gets the viewer's context and returns only the rows that viewer may see. The page cache key includes the viewer, but a cache key is not an access check; core adds no permission rule.
- __Column types.__ `text` (default), `number` (thousands separators), `date` (the viewer's date format; an unreadable date is shown empty) and `money`.
- __`money` is whole minor units in a named currency.__ The value is an integer count of the currency's smallest unit (cents): `125050` in `USD` is `$1,250.50`, `1250` in `JPY` is `¥1,250`. The currency is a three-letter code that comes from the row's own field named by the column's `currencyKey`, else the column's fixed `currency`. A row's field wins; when it holds something that is not a three-letter code, the cell is empty and the column's fixed currency is not used. A cell with no currency, or a value that is not a whole number, is shown empty, because a wrong amount is worse than none.
- __Caching.__ `dependsOn` names the manager topics the source reads; a page that shows it is cached until one of them is bumped, so the manager must bump its topic after every write ([plugin developer guide](../guides/plugin-developer-guide.md)). A source that names none keeps every page that shows it out of the cache, and so does an unavailable source.
- __Names.__ Lower-case letters, numbers and dashes. The host refuses a name the manifest does not list, so an add-on can register only under its own `<slug>.` prefix. Sources are dropped when the add-on is shut down or fails to load.

## Pages that show one person's data

A page whose data is private to each viewer turns off core's shared Comments and Footnotes in its frontmatter (`comments: false`, `footnotes: false`; see [Turning off Comments and Footnotes](../guides/addons-developer-guide.md#turning-off-comments-and-footnotes)). The plugin runs inside the page and cannot do that for the author; having the plugin signal it is [#3163](https://github.com/jwilleke/ngdpbase/issues/3163).

## See Also

- [DataTablePlugin](DataTablePlugin.md), a table from lines you write or from a page query
- [StatPlugin](StatPlugin.md), one number
