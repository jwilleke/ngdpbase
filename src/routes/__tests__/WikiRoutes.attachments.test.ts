import WikiRoutes from '../WikiRoutes';
import { ANONYMOUS_SUBJECT } from '../../managers/UserManager';
import { VaultFileInUseError } from '../../managers/AttachmentManager';
import { policyShaped } from './__fixtures__/policyShaped';
import { withAttachmentRead } from './__fixtures__/withAttachmentRead';
import type { WikiEngine } from '../../types/WikiEngine';

// Mock dependencies
const mockAttachmentManager = {
  uploadAttachment: vi.fn(),
  getAttachment: vi.fn(),
  getAttachmentMetadata: vi.fn().mockResolvedValue(null), // null = not private
  // #1400: not one of the viewer's sealed files — the public path decides.
  getPrivateStoreAttachment: vi.fn().mockResolvedValue(null),
  deleteAttachment: vi.fn(),
  getAttachmentPath: vi.fn()
};

// #1059: serveAttachment gates on asset-read via WikiContext.hasPermission →
// the PDP. Default grant; individual tests flip it to exercise the deny path.
// #1431 step 14: decisions are the PDP's.
const mockPolicyDecisionPoint = {
  permits: vi.fn(policyShaped)   // #1198: anonymous holds only the read trio
};

const mockEngine = {
  getManager: vi.fn((name) => {
    if (name === 'AttachmentManager') return withAttachmentRead(mockAttachmentManager, mockEngine);
    if (name === 'PolicyDecisionPoint') return mockPolicyDecisionPoint;
    return null;
  })
};

// Create request object with proper structure
// #1399: an anonymous caller carries the anonymous PRINCIPAL, not null. The
// session middleware assigns it on every request that has no session, so a
// request with no subject at all is a shape the server never produces.
const createMockReq = (userContext = ANONYMOUS_SUBJECT, params = {}, body = {}, file = ANONYMOUS_SUBJECT) => ({
  params,
  body,
  file,
  session: {},
  path: '/test',
  userContext
});

const createMockRes = () => {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    send: vi.fn().mockReturnThis(),
    redirect: vi.fn().mockReturnThis(),
    set: vi.fn().mockReturnThis(),
    setHeader: vi.fn().mockReturnThis(),
    sendFile: vi.fn()
  };
  return res;
};

describe('WikiRoutes - Attachment Security (Issue #22)', () => {
  let wikiRoutes;

  beforeEach(() => {
    wikiRoutes = new WikiRoutes(mockEngine);
    vi.clearAllMocks();
  });

  describe('serveAttachment', () => {
    test('a file in the caller\'s own vault is answered by the vault-aware read, not site-wide asset-read (#1539)', async () => {
      const mockReq = createMockReq({ username: 'molly', isAuthenticated: true, roles: ['vault-owner'] }, { attachmentId: 'own-1' });
      const mockRes = { ...createMockRes(), setHeader: vi.fn(), send: vi.fn() };
      const original = mockEngine.getManager.getMockImplementation();
      mockEngine.getManager.mockImplementation((name) => {
        if (name === 'AttachmentManager') {
          return withAttachmentRead({ ...mockAttachmentManager, getPrivateStoreAttachment: vi.fn(async () => ({ buffer: Buffer.from('x'), metadata: { name: 'x.txt', encodingFormat: 'text/plain' } })) }, mockEngine);
        }
        if (name === 'PolicyDecisionPoint') return mockPolicyDecisionPoint;
        return null;
      });
      mockPolicyDecisionPoint.permits.mockClear();

      try {
        await wikiRoutes.serveAttachment(mockReq, mockRes);
        expect(mockRes.send).toHaveBeenCalledWith(Buffer.from('x'));
        // The site-wide asset-read was never the question.
        expect(mockPolicyDecisionPoint.permits).not.toHaveBeenCalledWith(expect.anything(), 'asset-read');
      } finally {
        mockEngine.getManager.mockImplementation(original);
      }
    });

    test('an uploaded SVG is served sandboxed: it displays, its script does not run (#1624)', async () => {
      const mockReq = createMockReq({ username: 'molly', isAuthenticated: true, roles: ['vault-owner'] }, { attachmentId: 'own-svg' });
      const mockRes = { ...createMockRes(), setHeader: vi.fn(), send: vi.fn() };
      const original = mockEngine.getManager.getMockImplementation();
      mockEngine.getManager.mockImplementation((name) => {
        if (name === 'AttachmentManager') {
          return withAttachmentRead({ ...mockAttachmentManager, getPrivateStoreAttachment: vi.fn(async () => ({ buffer: Buffer.from('<svg/>'), metadata: { name: 'x.svg', encodingFormat: 'image/svg+xml' } })) }, mockEngine);
        }
        if (name === 'PolicyDecisionPoint') return mockPolicyDecisionPoint;
        return null;
      });
      try {
        await wikiRoutes.serveAttachment(mockReq, mockRes);
        expect(mockRes.setHeader).toHaveBeenCalledWith('Content-Type', 'image/svg+xml');
        expect(mockRes.setHeader).toHaveBeenCalledWith('Content-Security-Policy', 'sandbox');
      } finally {
        mockEngine.getManager.mockImplementation(original);
      }
    });

    /** Serve one file of the caller's own vault, with this metadata; return the headers set. */
    const serveOwn = async (metadata: Record<string, unknown>): Promise<Map<string, string>> => {
      const mockReq = createMockReq({ username: 'molly', isAuthenticated: true, roles: ['vault-owner'] }, { attachmentId: 'own-kept' });
      const headers = new Map<string, string>();
      const mockRes = { ...createMockRes(), setHeader: vi.fn((n: string, v: string) => headers.set(n, v)), send: vi.fn() };
      const original = mockEngine.getManager.getMockImplementation();
      mockEngine.getManager.mockImplementation((name) => {
        if (name === 'AttachmentManager') {
          return withAttachmentRead({ ...mockAttachmentManager, getPrivateStoreAttachment: vi.fn(async () => ({ buffer: Buffer.from('{}'), metadata })) }, mockEngine);
        }
        if (name === 'PolicyDecisionPoint') return mockPolicyDecisionPoint;
        return null;
      });
      try {
        await wikiRoutes.serveAttachment(mockReq, mockRes);
        expect(mockRes.send).toHaveBeenCalled();
      } finally {
        mockEngine.getManager.mockImplementation(original);
      }
      return headers;
    };

    test('an import\'s kept original is always a download, with nosniff (#2061)', async () => {
      const headers = await serveOwn({ name: 'Patient "A".json', encodingFormat: 'application/json', download: true });
      expect(headers.get('Content-Disposition')).toBe('attachment; filename="Patient _A_.json"');
      expect(headers.get('X-Content-Type-Options')).toBe('nosniff');
    });

    test('any other vault file still shows inline, so a picture on a private page displays (#2061)', async () => {
      const headers = await serveOwn({ name: 'scan.png', encodingFormat: 'image/png' });
      expect(headers.get('Content-Disposition')).toBe('inline; filename="scan.png"');
      expect(headers.get('Content-Type')).toBe('image/png');
    });

    test('should serve attachments to authorized users', async () => {
      // Setup - serveAttachment uses attachmentId param
      const mockReq = createMockReq(
        { username: 'testuser', isAuthenticated: true },
        { attachmentId: 'test-attachment-id' }
      );
      const mockRes = createMockRes();

      mockAttachmentManager.getAttachment.mockResolvedValue({
        buffer: Buffer.from('test file content'),
        metadata: {
          name: 'test.pdf',
          encodingFormat: 'application/pdf',
          contentSize: 17
        }
      });

      // Execute
      await wikiRoutes.serveAttachment(mockReq, mockRes);

      // Verify
      expect(mockAttachmentManager.getAttachment).toHaveBeenCalledWith('test-attachment-id');
      expect(mockRes.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
      expect(mockRes.send).toHaveBeenCalled();
    });

    test('should return 404 for non-existent attachments', async () => {
      // Setup
      const mockReq = createMockReq(
        { username: 'testuser', isAuthenticated: true },
        { attachmentId: 'nonexistent-id' }
      );
      const mockRes = createMockRes();

      mockAttachmentManager.getAttachment.mockResolvedValue(null);

      // Execute
      await wikiRoutes.serveAttachment(mockReq, mockRes);

      // Verify
      expect(mockRes.status).toHaveBeenCalledWith(404);
    });

    test('should handle file system errors', async () => {
      // Setup
      const mockReq = createMockReq(
        { username: 'testuser', isAuthenticated: true },
        { attachmentId: 'test-attachment-id' }
      );
      const mockRes = createMockRes();

      mockAttachmentManager.getAttachment.mockRejectedValue(new Error('File system error'));

      // Execute
      await wikiRoutes.serveAttachment(mockReq, mockRes);

      // Verify
      expect(mockRes.status).toHaveBeenCalledWith(500);
    });

    test('#1059: 403s when the caller lacks asset-read', async () => {
      const mockReq = createMockReq(
        { username: 'norights', isAuthenticated: true, roles: [] },
        { attachmentId: 'test-attachment-id' }
      );
      const mockRes = { ...createMockRes(), render: vi.fn().mockReturnThis() };

      mockPolicyDecisionPoint.permits.mockResolvedValueOnce(false);

      await wikiRoutes.serveAttachment(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(mockAttachmentManager.getAttachment).not.toHaveBeenCalled();
    });
  });

  describe('attachmentThumb (#1059)', () => {
    test('403s when the caller lacks asset-read, before touching the store', async () => {
      const mockReq = {
        ...createMockReq(
          { username: 'norights', isAuthenticated: true, roles: [] },
          { attachmentId: 'test-attachment-id' }
        ),
        query: {}
      };
      const mockRes = createMockRes();
      const getThumbnail = vi.fn();
      mockEngine.getManager.mockImplementation((name) => {
        // #1539: not a file in the caller's own vault, so the site-wide asset-read decides.
        if (name === 'AttachmentManager') return withAttachmentRead({ ...mockAttachmentManager, getThumbnail, isOwnPrivateStoreFile: vi.fn(async () => false) }, mockEngine);
        if (name === 'PolicyDecisionPoint') return mockPolicyDecisionPoint;
        return null;
      });
      mockPolicyDecisionPoint.permits.mockResolvedValueOnce(false);

      await wikiRoutes.attachmentThumb(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(getThumbnail).not.toHaveBeenCalled();

      // vi.clearAllMocks() does not undo mockImplementation — restore the
      // module-scope wiring so later describes see the original managers.
      mockEngine.getManager.mockImplementation((name) => {
        if (name === 'AttachmentManager') return withAttachmentRead(mockAttachmentManager, mockEngine);
        if (name === 'PolicyDecisionPoint') return mockPolicyDecisionPoint;
        return null;
      });
    });
  });

  describe('deleteAttachment', () => {
    test('should allow authorized users to delete attachments', async () => {
      // Setup - deleteAttachment uses attachmentId param
      const mockReq = createMockReq(
        { username: 'testuser', isAuthenticated: true },
        { attachmentId: 'test-attachment-id' }
      );
      const mockRes = createMockRes();

      mockAttachmentManager.deleteAttachment.mockResolvedValue(true);

      // Execute
      await wikiRoutes.deleteAttachment(mockReq, mockRes);

      // Verify
      expect(mockAttachmentManager.deleteAttachment).toHaveBeenCalled();
      expect(mockRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true })
      );
    });

    // #1080: attachment deletes produced no audit record at all. These pin
    // that one is emitted, that it carries the filename (read BEFORE the
    // delete, since afterwards the name is gone and an id alone does not
    // answer "what was lost?"), and that a failing audit backend cannot turn
    // a committed delete into an error.
    // #1183: the two audit tests that were here moved to
    // `src/managers/__tests__/AttachmentManager.audit.test.ts`.
    //
    // They asserted that THIS ROUTE records, which it did — while the media
    // browser's delete, the NCM-localization upload, the bulk import and the
    // thumbnail render recorded nothing. A route test can only ever prove the
    // route. The emit now lives at the manager door every caller passes
    // through, so the assertions live there too.

    test('should deny delete access for unauthenticated users', async () => {
      // #1539: the manager is the door; its refusal is classified 401 here.
      mockAttachmentManager.deleteAttachment.mockRejectedValue(new Error('Permission denied: You do not have permission to delete attachments'));
      const mockReq = createMockReq(ANONYMOUS_SUBJECT,  // Not authenticated
        { attachmentId: 'test-attachment-id' }
      );
      const mockRes = createMockRes();

      // Execute
      await wikiRoutes.deleteAttachment(mockReq, mockRes);

      // Verify - implementation returns 401 for unauthenticated
      expect(mockRes.status).toHaveBeenCalledWith(401);
    });

    test('should handle delete errors gracefully', async () => {
      // Setup
      const mockReq = createMockReq(
        { username: 'testuser', isAuthenticated: true },
        { attachmentId: 'test-attachment-id' }
      );
      const mockRes = createMockRes();

      // Its own engine mock: getManager's implementation persists between
      // tests, and the preceding one installs a failing audit sink that now
      // refuses the delete before it is attempted (#1121).
      mockEngine.getManager.mockImplementation((name) => {
        if (name === 'AttachmentManager') return withAttachmentRead(mockAttachmentManager, mockEngine);
        if (name === 'PolicyDecisionPoint') return mockPolicyDecisionPoint;
        return null;
      });

      mockAttachmentManager.deleteAttachment.mockRejectedValue(new Error('Delete failed'));

      // Execute
      await wikiRoutes.deleteAttachment(mockReq, mockRes);

      // Verify
      expect(mockRes.status).toHaveBeenCalledWith(500);
    });

    test('a file an add-on still holds is refused with 409 and the add-on named (#2838)', async () => {
      const mockReq = createMockReq(
        { username: 'testuser', isAuthenticated: true },
        { attachmentId: 'held-id' }
      );
      const mockRes = createMockRes();
      mockEngine.getManager.mockImplementation((name) => {
        if (name === 'AttachmentManager') return withAttachmentRead(mockAttachmentManager, mockEngine);
        if (name === 'PolicyDecisionPoint') return mockPolicyDecisionPoint;
        return null;
      });
      mockAttachmentManager.deleteAttachment.mockRejectedValue(new VaultFileInUseError('phr'));

      await wikiRoutes.deleteAttachment(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(409);
      expect(mockRes.json).toHaveBeenCalledWith({ success: false, error: expect.stringContaining('phr add-on') });
    });
  });

  // #3200: a file in a vault or shared folder is in no shared index, so the
  // route's not-found check has to ask the manager for it too. Whether the
  // caller may edit it stays the manager's asset-edit rule, never weaker than
  // the shared pool's.
  describe('attachmentApiMetadataUpdate: a vault file (#3200)', () => {
    const authedUser = { username: 'molly', isAuthenticated: true, roles: ['editor'] };
    const record = { id: 'vault-file', description: 'the board minutes' };
    let manager;

    const use = (overrides) => {
      manager = { ...mockAttachmentManager, isOwnPrivateStoreFile: vi.fn(async () => true), updateAssetMetadata: vi.fn(async () => record), ...overrides };
      mockEngine.getManager.mockImplementation((name) => {
        if (name === 'AttachmentManager') return manager;
        if (name === 'PolicyDecisionPoint') return mockPolicyDecisionPoint;
        return null;
      });
    };

    afterEach(() => {
      // vi.clearAllMocks() does not undo mockImplementation: restore the module-scope wiring.
      mockEngine.getManager.mockImplementation((name) => {
        if (name === 'AttachmentManager') return withAttachmentRead(mockAttachmentManager, mockEngine);
        if (name === 'PolicyDecisionPoint') return mockPolicyDecisionPoint;
        return null;
      });
    });

    test('a vault id the caller holds reaches the manager and answers with the refreshed record', async () => {
      use({});
      const mockReq = createMockReq(authedUser, { attachmentId: 'vault-file' }, { description: 'the board minutes' });
      const mockRes = createMockRes();

      await wikiRoutes.attachmentApiMetadataUpdate(mockReq, mockRes);

      expect(manager.updateAssetMetadata).toHaveBeenCalledWith('vault-file', { description: 'the board minutes' }, expect.objectContaining({ username: 'molly' }));
      expect(mockRes.json).toHaveBeenCalledWith(record);
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    test('without asset-edit the answer is 403 before the vault is asked about', async () => {
      use({});
      mockPolicyDecisionPoint.permits.mockResolvedValue(false);
      const mockReq = createMockReq(authedUser, { attachmentId: 'vault-file' }, { description: 'x' });
      const mockRes = createMockRes();

      await wikiRoutes.attachmentApiMetadataUpdate(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
      expect(manager.isOwnPrivateStoreFile).not.toHaveBeenCalled();
      expect(manager.updateAssetMetadata).not.toHaveBeenCalled();
      mockPolicyDecisionPoint.permits.mockImplementation(policyShaped);
    });

    test('an id that is in neither the shared pool nor the caller\'s stores is 404', async () => {
      use({ isOwnPrivateStoreFile: vi.fn(async () => false) });
      const mockReq = createMockReq(authedUser, { attachmentId: 'nowhere' }, { description: 'x' });
      const mockRes = createMockRes();

      await wikiRoutes.attachmentApiMetadataUpdate(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(404);
      expect(manager.updateAssetMetadata).not.toHaveBeenCalled();
    });

    test('a vault file the manager refuses to the caller is 403, as for the shared pool', async () => {
      use({ updateAssetMetadata: vi.fn(async () => { throw new Error('Permission denied: You do not have permission to edit this file'); }) });
      const mockReq = createMockReq(authedUser, { attachmentId: 'vault-file' }, { description: 'x' });
      const mockRes = createMockRes();

      await wikiRoutes.attachmentApiMetadataUpdate(mockReq, mockRes);

      expect(mockRes.status).toHaveBeenCalledWith(403);
    });
  });
});
