/**
 * Policy System Integration Tests
 * Tests the integration of PolicyEvaluator and PolicyValidator over the
 * policies in configuration.
 *
 * #1431 step 10: there is no PolicyManager. The policies are read through
 * ConfigurationManager at decision time by the PDP (PolicyDecisionPoint.policies), so this
 * puts them where the system reads them — in the configuration — instead of
 * injecting them into a manager's private Map.
 */

import fs from 'fs';
import path from 'path';
import WikiEngine from '../../WikiEngine';
import type { WikiConfig } from '../../types/Config';
import type { Policy } from '../../types/Policy';
import { markSubject } from '../../context/coreMint';

describe('Policy System Integration', () => {
  let engine;
  let policies: () => Policy[];
  let policyEvaluator;
  let policyValidator;
  let policyInformationPoint;

  // Define test policies that will be loaded via ConfigurationManager
  const testPolicies = [
    {
      id: 'test-policy-allow-editors',
      name: 'Test Policy - Allow Editors',
      description: 'Allows editor role to edit pages',
      effect: 'allow',
      subjects: [
        { type: 'role', value: 'editor' }
      ],
      resources: [
        { type: 'page', pattern: '*' }
      ],
      actions: ['view', 'edit'],
      conditions: [],
      metadata: {
        created: new Date().toISOString(),
        author: 'test-system',
        tags: ['test', 'editor']
      }
    },
    {
      id: 'test-policy-deny-system-pages',
      name: 'Test Policy - Deny System Pages',
      description: 'Denies access to system pages',
      effect: 'deny',
      subjects: [
        { type: 'role', value: 'editor' }
      ],
      resources: [
        { type: 'page', pattern: 'System*' }
      ],
      actions: ['edit'],
      conditions: [],
      metadata: {
        created: new Date().toISOString(),
        author: 'test-system',
        tags: ['test', 'system']
      }
    }
  ];

  beforeAll(async () => {
    // Create and initialize the WikiEngine with policies in config
    // Note: ConfigurationManager uses nested objects, not dot-notation keys
    engine = await WikiEngine.createDefault({
      ngdpbase: {
        access: {
          policies: {
            enabled: true
          }
        }
      }
    });

    // The test policies go into the configuration, answered in memory. Not
    // setProperty: that writes the operator's config file, and a test must
    // never write an instance's data.
    const configManager = engine.getManager('ConfigurationManager');
    const original = configManager.getProperty.bind(configManager);
    vi.spyOn(configManager, 'getProperty').mockImplementation((key: string, def: unknown) => {
      if (key === 'ngdpbase.access.policies.enabled') return true;
      // Added to whatever the engine's configuration already holds, as the old
      // harness added them to PolicyManager's Map on top of the loaded ones.
      if (key === 'ngdpbase.access.policies') {
        const loaded = original(key, []);
        return [...(Array.isArray(loaded) ? loaded : []), ...testPolicies];
      }
      return original(key, def);
    });
    policies = () => engine.getManager('PolicyDecisionPoint').policies();

    policyEvaluator = engine.getManager('PolicyEvaluator');
    policyValidator = engine.getManager('PolicyValidator');
    policyInformationPoint = engine.getManager('PolicyInformationPoint');
  });

  afterAll(async () => {
    if (engine) {
      await engine.shutdown();
    }
    // Clean up test-created subdirectories from the FAST_STORAGE path used
    // during this test run (set to /tmp/ngdpbase-test-N by vi.setup.js).
    // Never touches live ./data/ directories.
    const dataDir = process.env.FAST_STORAGE || path.join(process.cwd(), 'data');
    const testSubdirs = ['sessions', 'logs', 'search-index'];
    for (const sub of testSubdirs) {
      try {
        fs.rmSync(path.join(dataDir, sub), { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    }
  });

  describe('Policy Loading from Configuration', () => {
    test('should load policies from ConfigurationManager', () => {
      const allPolicies = policies();

      expect(allPolicies).toBeDefined();
      expect(Array.isArray(allPolicies)).toBe(true);
      expect(allPolicies.length).toBeGreaterThanOrEqual(2); // At least our 2 test policies
    });

    test('should retrieve policy by ID', () => {
      const policy = policies().find((p) => p.id === 'test-policy-allow-editors');

      expect(policy).toBeDefined();
      expect(policy.id).toBe('test-policy-allow-editors');
      expect(policy.effect).toBe('allow');
    });

    test('should list policies in configuration order, with no priority (#2330)', () => {
      const allPolicies = policies();

      // Find our test policies in the sorted list
      const allowPolicy = allPolicies.find(p => p.id === 'test-policy-allow-editors');
      const denyPolicy = allPolicies.find(p => p.id === 'test-policy-deny-system-pages');

      expect(allowPolicy).toBeDefined();
      expect(denyPolicy).toBeDefined();

      const allowIndex = allPolicies.indexOf(allowPolicy);
      const denyIndex = allPolicies.indexOf(denyPolicy);

      // The allow is configured first and stays first: order carries no meaning under deny-overrides.
      expect(allowIndex).toBeLessThan(denyIndex);
      expect(allowPolicy.priority).toBeUndefined();
    });
  });

  describe('Policy Validation', () => {
    test('should validate policy successfully', () => {
      const policy = policies().find((p) => p.id === 'test-policy-allow-editors');
      const validation = policyValidator.validatePolicy(policy);

      expect(validation.isValid).toBe(true);
      expect(validation.errors).toHaveLength(0);
    });

    test('should validate all policies without conflicts', () => {
      const allPolicies = policies();
      const allValidation = policyValidator.validateAllPolicies(allPolicies);

      expect(allValidation).toBeDefined();
      expect(allValidation.isValid).toBe(true);
      expect(allValidation.summary.validPolicies).toBeGreaterThan(0);
    });
  });

  describe('Policy Evaluation', () => {
    test('should allow editor to edit pages', async () => {
      const editorContext = {
        pageName: 'TestPage',  // PolicyEvaluator expects pageName, not resource
        action: 'edit',
        userContext: markSubject({  // PolicyEvaluator expects userContext, not user
          username: 'test-editor',
          roles: ['editor'],
          isAuthenticated: true
        })
      };

      const result = await policyEvaluator.evaluateAccess(editorContext);

      expect(result.allowed).toBe(true);
      expect(result.reason).toBeDefined();
    });

    test('should deny anonymous user from editing', async () => {
      const anonymousContext = {
        pageName: 'TestPage',
        action: 'edit',
        userContext: markSubject({
          username: 'anonymous',
          roles: [],
          isAuthenticated: false
        })
      };

      const result = await policyEvaluator.evaluateAccess(anonymousContext);

      expect(result.allowed).toBe(false);
      expect(result.reason).toBeDefined();
    });

    test('should allow editor to view pages', async () => {
      const viewContext = {
        pageName: 'TestPage',
        action: 'view',
        userContext: markSubject({
          username: 'test-editor',
          roles: ['editor'],
          isAuthenticated: true
        })
      };

      const result = await policyEvaluator.evaluateAccess(viewContext);

      expect(result.allowed).toBe(true);
      expect(result.reason).toBeDefined();
    });

    test('should deny editor access to system pages due to the deny policy', async () => {
      const systemPageContext = {
        pageName: 'SystemConfiguration',  // Matches "System*" pattern
        action: 'edit',
        userContext: markSubject({
          username: 'test-editor',
          roles: ['editor'],
          isAuthenticated: true
        })
      };

      const result = await policyEvaluator.evaluateAccess(systemPageContext);

      // Denied: a matching deny overrides any allow (#2255), and names itself.
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('Policy deny');
    });
  });

  describe('PolicyInformationPoint Integration', () => {
    test('should integrate with PolicyInformationPoint for permission checks', async () => {
      // #632: migrated from deprecated 4-arg `checkPagePermission` to the
      // canonical `checkPagePermissionWithContext`. Both routed through
      // PolicyEvaluator so the integration outcome is the same.
      const user = markSubject({
        username: 'test-editor',
        roles: ['editor'],
        isAuthenticated: true
      });
      const wikiContext = {
        pageName: 'TestPage',
        content: '# Test Page Content\n\nThis is a test page.',
        userContext: user,
        // #1431 step 7: a page decision needs the page's metadata — without
        // it the decider refuses (no_page_metadata). A real page has some.
        pageMetadata: { title: 'TestPage', uuid: 'test-page', lastModified: '' }
      };

      const result = await policyInformationPoint.checkPagePermissionWithContext(wikiContext, 'edit');

      expect(result).toBe(true);
    });
  });
});
