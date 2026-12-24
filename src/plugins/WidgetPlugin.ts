import type { SimplePlugin } from './types.js';

// #3001: placeholder so the red tests fail on their assertions; the frame comes in the next commit.
const WidgetPlugin: SimplePlugin = {
  name: 'WidgetPlugin',
  execute(): string {
    return '';
  }
};

export default WidgetPlugin;
