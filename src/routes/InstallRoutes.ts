import express, { Router, Request, Response } from 'express';
import logger from '../utils/logger.js';
import { plainRouteError } from '../utils/plainRouteError.js';
import InstallService, { describeDecisions, SITE_KINDS, type PartialInstallationState } from '../services/InstallService.js';
import { currentBackupKey } from '../utils/backupKey.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type ConfigurationManager from '../managers/ConfigurationManager.js';

/** Helper to extract error message from unknown error */
function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Installation form data
 */
interface InstallFormData {
  applicationName: string;
  baseURL: string;
  adminUsername: string;
  adminPassword: string;
  adminPasswordConfirm: string;
  adminEmail: string;
  orgName: string;
  orgLegalName: string;
  orgDescription: string;
  orgFoundingDate: string;
  /** Canonical URL of the organization (becomes Organization.@id). #617 */
  orgUrl: string;
  orgAddressLocality: string;
  orgAddressRegion: string;
  orgAddressCountry: string;
  sessionSecret: string;
  /** Answers to the security decisions, as `decision[<id>]` form fields (#1627). */
  decisions?: Record<string, unknown>;
}

/**
 * Installation result from service
 */
interface InstallResult {
  success: boolean;
  error?: string;
  message?: string;
  /** What the admin chose to do after install (#1627). */
  handoff?: { enrolPasskey: boolean };
}

/**
 * Extended session data for installation
 */
interface InstallSessionData {
  installFormData?: InstallFormData;
  installSuccess?: string;
  installError?: string;
}

/**
 * Form body data
 */
type InstallFormBody = Omit<InstallFormData, 'decisions'> & { decision?: Record<string, unknown> };

/**
 * Extended Request type with session data
 */
interface InstallRequest extends Request {
  session: Request['session'] & InstallSessionData;
  body: Partial<InstallFormBody>;
}

/**
 * InstallRoutes - Handles first-run installation routes
 *
 * Provides routes for:
 * - GET /install - Display installation form
 * - POST /install - Process installation
 *
 * Routes are only accessible when installation is required.
 *
 * @class InstallRoutes
 */
class InstallRoutes {
  private engine: WikiEngine;
  private router: Router;
  private installService: InstallService;

  /**
   * Creates a new InstallRoutes instance
   *
   * @constructor
   * @param {WikiEngine} engine - The wiki engine instance
   */
  constructor(engine: WikiEngine) {
    this.engine = engine;
    this.router = express.Router();
    this.installService = new InstallService(engine);
    this.#setupRoutes();
  }

  /**
   * Setup install routes
   *
   * @private
   */
  #setupRoutes(): void {
    // GET /install - Show installation form
    this.router.get('/', async (req: InstallRequest, res: Response): Promise<void> => {
      try {
        // Check if install is required
        const installRequired: boolean = await this.installService.isInstallRequired();

        if (!installRequired) {
          res.redirect('/');
          return;
        }

        // Check for partial installation
        const partialState: PartialInstallationState = await this.installService.detectPartialInstallation();

        // The steps come from the decision table and this site's own categories (#3169).
        const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
        const categories = configManager?.getProperty('ngdpbase.system-category', {}) as Parameters<typeof describeDecisions>[0];

        // Render install form
        res.render('install', {
          decisions: describeDecisions(categories),
          siteKinds: SITE_KINDS,
          // Reported only: whether the backup key is set, never its value (#1561).
          backupKeySet: currentBackupKey() !== '',
          formData: req.session.installFormData || {},
          sessionSecret: this.installService.generateSessionSecret(),
          messages: {
            info: req.session.installSuccess || 'Please complete the following fields to set up your wiki.',
            error: req.session.installError,
            warning: partialState.isPartial ?
              'Installation is incomplete from a previous attempt. Complete the form below to finish the setup.' : null
          },
          partialInstallation: partialState,
          csrfToken: req.session.csrfToken || ''
        });

        // Clear session data
        delete req.session.installFormData;
        delete req.session.installError;
        delete req.session.installSuccess;
      } catch (error) {
        logger.error('Error displaying install form:', error);
        res.status(500).send('Error loading installation page');
      }
    });

    // POST /install - Process installation
    this.router.post('/', async (req: InstallRequest, res: Response): Promise<void> => {
      try {
        // Check if install is required
        const installRequired: boolean = await this.installService.isInstallRequired();

        if (!installRequired) {
          res.redirect('/');
          return;
        }

        // Extract form data with defaults for optional fields
        const installData: InstallFormData = {
          applicationName: req.body.applicationName || '',
          baseURL: req.body.baseURL || '',
          adminUsername: 'admin', // Fixed - not from form
          adminPassword: req.body.adminPassword || '',
          adminPasswordConfirm: req.body.adminPasswordConfirm || '',
          adminEmail: 'admin@localhost', // Fixed - not from form
          orgName: req.body.orgName || '',
          orgLegalName: req.body.orgLegalName || '',
          orgDescription: req.body.orgDescription || '',
          orgFoundingDate: req.body.orgFoundingDate || '',
          orgUrl: req.body.orgUrl || req.body.baseURL || '',
          orgAddressLocality: req.body.orgAddressLocality || '',
          orgAddressRegion: req.body.orgAddressRegion || '',
          orgAddressCountry: req.body.orgAddressCountry || '',
          sessionSecret: req.body.sessionSecret || '',
          // Nested form fields, decision[<id>]; InstallService refuses an id or answer it does not know.
          decisions: req.body.decision
        };

        // Process installation
        const result: InstallResult = await this.installService.processInstallation(installData);

        if (!result.success) {
          // Save form data and error to session
          req.session.installFormData = installData;
          req.session.installError = result.error;
          res.redirect('/install');
          return;
        }

        // Installation successful - reload config
        const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
        if (configManager) {
          await configManager.reload();
        }

        // Show success page
        res.render('install-success', {
          applicationName: installData.applicationName,
          baseURL: installData.baseURL,
          adminUsername: installData.adminUsername,
          // The admin asked to enrol a passkey now: the page links to it after first sign-in (#1627).
          enrolPasskey: result.handoff?.enrolPasskey === true
        });

      } catch (error: unknown) {
        logger.error('Error processing installation:', error);
        req.session.installError = getErrorMessage(error);
        req.session.installFormData = req.body as InstallFormData;
        res.redirect('/install');
      }
    });

    // POST /install/reset - Reset partial installation
    this.router.post('/reset', async (req: InstallRequest, res: Response): Promise<void> => {
      try {
        // Reset the installation
        const result: InstallResult = await this.installService.resetInstallation();

        if (!result.success) {
          req.session.installError = result.error;
        } else {
          req.session.installSuccess = result.message;
        }

        res.redirect('/install');
      } catch (error: unknown) {
        logger.error('Error resetting installation:', error);
        req.session.installError = `Reset failed: ${getErrorMessage(error)}`;
        res.redirect('/install');
      }
    });

    // GET /install/status - Check installation status (API endpoint)
    this.router.get('/status', async (req: Request, res: Response): Promise<void> => {
      try {
        const partialState: PartialInstallationState = await this.installService.detectPartialInstallation();
        const installRequired: boolean = await this.installService.isInstallRequired();

        res.json({
          installRequired,
          partialInstallation: partialState
        });
      } catch (error: unknown) {
        res.status(500).json({ error: plainRouteError(req, error, 'The install status could not be checked. Try again in a moment.') });
      }
    });
  }

  /**
   * Get the router instance
   *
   * @returns {Router}
   */
  getRouter(): Router {
    return this.router;
  }
}

export default InstallRoutes;
