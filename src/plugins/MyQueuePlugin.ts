/**
 * MyQueuePlugin (#3030) — the requests waiting on the viewer: assigned to
 * them, routed to a permission group they hold, or escalated to them.
 * Parameters are those of [{MyRequests}].
 */
import type { SimplePlugin, PluginContext, PluginParams } from './types.js';
import { renderPersonalRequests } from './MyRequestsPlugin.js';

const MyQueuePlugin: SimplePlugin = {
  name: 'MyQueuePlugin',
  description: 'The requests waiting on the viewer, with links to act on each one',
  author: 'ngdpbase',
  version: '1.0.0',
  execute(context: PluginContext, params: PluginParams = {}): Promise<string> {
    return renderPersonalRequests(context, params, 'queue');
  }
};

export default MyQueuePlugin;
