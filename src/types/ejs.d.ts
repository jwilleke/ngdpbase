/**
 * Ambient declaration for `ejs` (no published types).
 *
 * Only what WidgetPlugin (#3001) calls: render a view file to a string.
 */
declare module 'ejs' {
  interface Ejs {
    renderFile(path: string, data?: Record<string, unknown>, options?: Record<string, unknown>): Promise<string>;
  }
  const ejs: Ejs;
  export default ejs;
}
