// Stub so the failing tests fail on assertions, not on a missing import (#3001).
import type { SimplePlugin } from './types.js';

const DataTablePlugin: SimplePlugin = {
  name: 'DataTablePlugin',
  description: 'stub',
  author: 'ngdpbase',
  version: '0.0.0',
  execute(): string {
    return '';
  }
};

export default DataTablePlugin;
