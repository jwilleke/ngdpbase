import AttachmentManager from '../../../managers/AttachmentManager';
import type { ActorContext } from '../../../context/ActorContext';

type Stub = {
  mayReadAttachment?: AttachmentManager['mayReadAttachment'];
  getPrivateStoreAttachment?: (id: string, ctx: ActorContext) => Promise<unknown>;
  isOwnPrivateStoreFile?: (id: string, ctx: ActorContext) => Promise<boolean>;
};

/** Let a route test's attachment stand-in use AttachmentManager's real read decision (#3334). */
export function withAttachmentRead<T>(stub: T, engine: unknown): T & Pick<AttachmentManager, 'mayReadAttachment'> {
  return Object.assign(stub, {
    mayReadAttachment(...args: [string, ActorContext, 'details'?]) {
      const s = stub as Stub;
      const manager = Object.assign(Object.create(AttachmentManager.prototype) as object, stub, {
        engine,
        isOwnPrivateStoreFile: s.isOwnPrivateStoreFile
          ?? (async (id: string, ctx: ActorContext) => Boolean(await s.getPrivateStoreAttachment?.(id, ctx)))
      }) as AttachmentManager;
      if (args[2] === 'details') return AttachmentManager.prototype.mayReadAttachment.call(manager, args[0], args[1], 'details');
      return AttachmentManager.prototype.mayReadAttachment.call(manager, args[0], args[1]);
    }
  }) as T & Pick<AttachmentManager, 'mayReadAttachment'>;
}
