// GENERATED FILE — do not edit.
// Source: config/app-default-config.json → ngdpbase.audit.events and ngdpbase.permissions.definitions.*.audit
// Regenerate: npm run generate:permissions
//
// Every audit event core declares, as code (#1201, #1638). An emitter names
// one as AUDIT_EVENT.KEY, so a typo is a compile error. Import from
// ./auditEventNames.js, not from this file.

/** The `{target}-{action}` convention: target first, hyphens only (#1201). */
export const AUDIT_EVENT_NAME_PATTERN = /^[a-z]+(-[a-z]+)+$/;

/** Every audit event core declares, keyed by the name upper-cased with underscores. */
export const AUDIT_EVENT = {
  /** An add-on named in ngdpbase.addons.install installed into the data folder: package, version, sha512 and the repository its provenance names; recorded before it is written, which cannot proceed without it (#1830) */
  ADDON_INSTALL: 'addon-install',
  /** The release an installed add-on runs changed: an administrator's Update (who, the add-on, from and to version), recorded before the release is written, which cannot proceed without it; or core falling back to the previous release because the new one did not load (#2100) */
  ADDON_UPDATE: 'addon-update',
  /** An add-on refused or set aside by a check: its sha512, provenance, tarball contents, package.json, the lock file, or a changed installed folder (#1830) */
  ADDON_VERIFY_FAILED: 'addon-verify-failed',
  /** Admin dashboard read; not recorded, read volume */
  ADMIN_READ: 'admin-read',
  /** File deleted; destruction */
  ASSET_DELETE: 'asset-delete',
  /** Attachment metadata edited; EXIF/IPTC and catalog fields change provenance */
  ASSET_EDIT: 'asset-edit',
  /** Attachment read; not recorded, read volume */
  ASSET_READ: 'asset-read',
  /** File renamed; recorded before the name changes, and again with the outcome */
  ASSET_RENAME: 'asset-rename',
  /** File uploaded */
  ASSET_UPLOAD: 'asset-upload',
  /** Hash chain restarted, with the reason; the marker is the action and cannot half-complete */
  AUDIT_CHAIN_RESTART: 'audit-chain-restart',
  /** The audit trail exported to a file; who took a copy, in what format, with what filter */
  AUDIT_EXPORT: 'audit-export',
  /** Sign-in failed */
  AUTHENTICATION_FAILED: 'authentication-failed',
  /** User signed out */
  AUTHENTICATION_LOGOUT: 'authentication-logout',
  /** Sign-in succeeded */
  AUTHENTICATION_SUCCESS: 'authentication-success',
  /** Access granted; emitter exists, nothing in production calls it */
  AUTHORIZATION_ALLOW: 'authorization-allow',
  /** Access denied */
  AUTHORIZATION_DENY: 'authorization-deny',
  /** A full backup written; where it went and who asked */
  BACKUP_CREATE: 'backup-create',
  /** An administrator downloaded the backup key file from the backup-key page (#2134): who, and the key's fingerprint, never the key. Recorded before the file is made, which cannot proceed without it */
  BACKUP_KEY_DOWNLOAD: 'backup-key-download',
  /** A restore of a backup's databases started from Admin → Backup: which backup and who asked; recorded before the fresh backup and the staging, which cannot proceed without it (#1723) */
  BACKUP_RESTORE: 'backup-restore',
  /** A staged restore (site or databases-only) put in place at start: which backup, when it was taken, who started the restore and which parts were applied; written into the restored audit log, so the log itself says a restore happened (#1876) */
  BACKUP_RESTORE_APPLIED: 'backup-restore-applied',
  /** A staged database restore cancelled before the restart applied it: which backup, who staged it and who cancelled; recorded first, which cannot proceed without it (#1723) */
  BACKUP_RESTORE_CANCEL: 'backup-restore-cancel',
  /** A staged database restore replaced by another before the restart applied it: which backup replaced which, and who asked; recorded first, which cannot proceed without it (#1723) */
  BACKUP_RESTORE_REPLACE: 'backup-restore-replace',
  /** Channels: a verification message was sent to an address a user typed (#2663). Names the channel, never the address */
  CHANNEL_ADD: 'channel-add',
  /** Channels: the cutover ran (#2663): the instant and how many address rows were carried over for sign-in links. Written once; again only after a restore without the channels part */
  CHANNEL_MIGRATE: 'channel-migrate',
  /** Channels: a user changed their preferred sign-in address (#2663). Names the row id, never the address */
  CHANNEL_PREFERENCE: 'channel-preference',
  /** Channels: a request was refused: a bad or expired link, an address that cannot be used, no such address row, an unavailable channel (#2663). Never says who holds an address */
  CHANNEL_REFUSE: 'channel-refuse',
  /** Channels: a message was handed to a transport (#2663): channel, kind, address row id and outcome, never the address */
  CHANNEL_SEND: 'channel-send',
  /** Channels: the transport refused or failed a message (#2663). Never the address */
  CHANNEL_SENDFAIL: 'channel-sendfail',
  /** Channels: a message was not sent because of a limit (#2663) */
  CHANNEL_THROTTLE: 'channel-throttle',
  /** Channels: a user confirmed an address and its row was written (#2663); the row's own credential-add also fires. Names the row id, never the address */
  CHANNEL_VERIFY: 'channel-verify',
  /** Comment added to a page — user content written on someone's behalf, the page-edit class (#1232) */
  COMMENT_CREATE: 'comment-create',
  /** Comment marked deleted; who removed it and whose it was (#1232) */
  COMMENT_DELETE: 'comment-delete',
  /** Configuration changed by an administrator; standard so a broken audit configuration can still be repaired from the UI */
  CONFIG_CHANGE: 'config-change',
  /** Every custom configuration value discarded; recorded before the reset, which cannot proceed without it */
  CONFIG_RESET: 'config-reset',
  /** A user accepted a document they are asked to accept (#1603): which document (core's terms-of-service or privacy-policy, or an add-on's), its version and effective date, and how (sign-up, sign-in, turning an add-on on). Recorded before the acceptance is stored, which cannot proceed without it: consent must be provable */
  CONSENT_GRANT: 'consent-grant',
  /** A user's acceptances ended (#1603): today only when their account is deleted, which removes their consent records; names the documents and versions they had accepted. Recorded before the records are removed */
  CONSENT_WITHDRAW: 'consent-withdraw',
  /** A staged database key change settled at start: who staged it, when, and whether it was applied or failed; a change still waiting for the key is audited when it settles, not while it waits; never either key and not the key fingerprint (#3430) */
  DATABASE_KEY_CHANGE: 'database-key-change',
  /** A user's new email was confirmed by its emailed link and saved (#2073). Names only, never an address */
  EMAILCHANGE_CONFIRM: 'emailchange-confirm',
  /** A user asked to change their own email: a confirmation link was sent to the new address (#2073). Names only, never an address */
  EMAILCHANGE_REQUEST: 'emailchange-request',
  /** Executive Hub read; not recorded, read volume */
  EXECUTIVE_READ: 'executive-read',
  /** Files: the operator's copy-first migration of attachments into file records started or ended (#1859): phase start with the planned counts, phase end with copied, already copied, skipped and failed. The operator is named as in every operator job; never a file's name */
  FILE_MIGRATION_COPY: 'file-migration-copy',
  /** A page's footnote list changed — action add, import, transfer, update or delete; page content written on someone's behalf (#1233) — or a shared footnote source was changed: action create (#2454) */
  FOOTNOTE_EDIT: 'footnote-edit',
  /** Identity record or organization created, changed, deleted or linked to an account (recorded as contact-manage before #2038); metadata names the kind (person or organization), the operation and the fields changed, never their values */
  IDENTITY_MANAGE: 'identity-manage',
  /** Invitation cancelled (#2049): an administrator cancelled it or sent a new one, the email could not be sent, or the account was deleted; the link stops working */
  INVITATION_CANCEL: 'invitation-cancel',
  /** Invitation expired (#2049): the link was not used in time and was removed */
  INVITATION_EXPIRE: 'invitation-expire',
  /** Invitation sent (#2049): a one-time link emailed to a new user to set up their sign-in; user is who sent it, resource the account invited. A credential nobody knows exists is the worst case, so it is recorded before the link exists */
  INVITATION_SEND: 'invitation-send',
  /** Invitation used (#2049): the invited user opened their link and was signed in once; the link is spent */
  INVITATION_USE: 'invitation-use',
  /** A background job finished successfully */
  JOB_COMPLETED: 'job-completed',
  /** A background job failed */
  JOB_FAILED: 'job-failed',
  /** A scheduled run stopped by shutdown and handed to the next start, which resumes it */
  JOB_INTERRUPTED: 'job-interrupted',
  /** An administrator retried a scheduled run now instead of at its retry time */
  JOB_RETRY: 'job-retry',
  /** A scheduled job's rule changed; its slots are counted again from then */
  JOB_SCHEDULE_CHANGE: 'job-schedule-change',
  /** Scheduled slots a job passed over, by its catch-up or overlap rule */
  JOB_SKIPPED: 'job-skipped',
  /** A background job started, and who asked for it */
  JOB_STARTED: 'job-started',
  /** A background job's pass to a person's sealed vault ended, because their session ended or the run finished: who, the run and why (#1920) */
  JOB_VAULT_PASS_ENDED: 'job-vault-pass-ended',
  /** A person's own request gave one background job a pass to read their sealed vault while they stay signed in: who, the run and the vaults, never a key (#1920) */
  JOB_VAULT_PASS_GRANTED: 'job-vault-pass-granted',
  /** A background job read a person's sealed vault through its pass for the first time: who, the run and the vault, recorded once per run per vault (#1920) */
  JOB_VAULT_PASS_USED: 'job-vault-pass-used',
  /** A manager changed state: degraded, disabled, failed or recovered */
  MANAGER_STATE_CHANGE: 'manager-state-change',
  /** OpenID Connect: an app's sign-in request was allowed and a code issued (#1575) */
  OIDCAUTHORIZE_ALLOW: 'oidcauthorize-allow',
  /** OpenID Connect: an app's sign-in request was refused (denied consent, sign-in required, bad request) */
  OIDCAUTHORIZE_DENY: 'oidcauthorize-deny',
  /** OpenID Connect: an app's grant and every token under it were revoked */
  OIDCGRANT_REVOKE: 'oidcgrant-revoke',
  /** OpenID Connect: the provider failed while handling a request */
  OIDCSERVER_ERROR: 'oidcserver-error',
  /** OpenID Connect: the token endpoint refused an app's request */
  OIDCTOKEN_ERROR: 'oidctoken-error',
  /** OpenID Connect: tokens issued to an app, with the grant type that earned them */
  OIDCTOKEN_ISSUE: 'oidctoken-issue',
  /** OpenID Connect: a used code or refresh token was presented again; its grant was revoked (possible replay) */
  OIDCTOKEN_REUSE: 'oidctoken-reuse',
  /** OpenID Connect: an access or refresh token was destroyed */
  OIDCTOKEN_REVOKE: 'oidctoken-revoke',
  /** OpenID Connect: UserInfo refused a request (bad, expired or revoked token, unknown account) */
  OIDCUSERINFO_ERROR: 'oidcuserinfo-error',
  /** Page created */
  PAGE_CREATE: 'page-create',
  /** Page deleted; destruction, so the record must outlive the page */
  PAGE_DELETE: 'page-delete',
  /** Page edited */
  PAGE_EDIT: 'page-edit',
  /** Page exported to a file; bulk extraction of content, gated on read until a bulk surface exists */
  PAGE_EXPORT: 'page-export',
  /** Inbound links rewritten after a rename */
  PAGE_LINK_REWRITE: 'page-link-rewrite',
  /** Page edited through the admin raw editor */
  PAGE_RAW_EDIT: 'page-raw-edit',
  /** Page read; off by default so a general-purpose deployment does not drown its log in reads. On, a records-style deployment gets who looked at what (#1129) */
  PAGE_READ: 'page-read',
  /** Page renamed */
  PAGE_RENAME: 'page-rename',
  /** A passkey prompt the browser refused before reaching the server: the error name, the page's host, the browser and this site's passkey host (#2779) */
  PASSKEY_CLIENT_ERROR: 'passkey-client-error',
  /** Security policy evaluated; emitter exists, nothing in production calls it */
  POLICY_EVALUATE: 'policy-evaluate',
  /** Security posture at startup, compared against the previous start */
  POSTURE_RECORDED: 'posture-recorded',
  /** Proxy grant made: someone may act for the user named in user; actor is who made it (#1762) */
  PROXY_GRANT: 'proxy-grant',
  /** Proxy grant ended: revoked, or the account closed; user is the user represented, actor who ended it (#1762) */
  PROXY_REVOKE: 'proxy-revoke',
  /** A signed-in session started or stopped acting for someone under a proxy grant, or opens their private store: chosen, switched-back, ended because the grant no longer allows it (grant-ended, proxy-access-off), or vault-opened; user is the user represented, actor the user signed in (#1762) */
  PROXY_SWITCH: 'proxy-switch',
  /** Step-up: a re-authentication failed (wrong password, another user's passkey, throttled) */
  REAUTH_FAILURE: 'reauth-failure',
  /** Step-up: a signed-in user on a trusted network added a passkey without a fresh passkey (#2780); names the address and the network */
  REAUTH_NETWORK: 'reauth-network',
  /** Step-up: an action asked for a fresh sign-in (#1525) — or refused a delegated credential that cannot give one */
  REAUTH_PROMPT: 'reauth-prompt',
  /** Step-up: the user re-authenticated, with the factor used */
  REAUTH_SUCCESS: 'reauth-success',
  /** Credential removed for someone (#1698): an administrator removed a lost passkey or device from an account that could not sign in; user is who did it, resource the account, reason what they typed. Recorded before it is removed */
  RECOVERY_CREDENTIAL_REMOVE: 'recovery-credential-remove',
  /** Sessions ended (#1698): an administrator ended every session of an account that could not sign in safely; user is who did it, resource the account, reason what they typed. Recorded before the sessions end */
  RECOVERY_SESSIONS_END: 'recovery-sessions-end',
  /** Recovery words still waiting to be confirmed were downloaded as a file or opened to print (#2144): who, which words (the shared folders' or a user's vault key), the set's id and how, never the words. Recorded before the words are sent, which cannot proceed without it */
  RECOVERY_WORDS_EXPORT: 'recovery-words-export',
  /** A request was approved and the add-on's handler carried it out (#2072): who decided, its id, kind and handler; never the note, summary or details */
  REVIEW_APPROVED: 'review-approved',
  /** A request was assigned (#3029): who assigned it, its id, kind, handler, permission and the kind of handler it is routed to; never the note, summary, details or an email address */
  REVIEW_ASSIGNED: 'review-assigned',
  /** A request's generic email notice was sent again to its current email group (#3033): who sent it, its id, kind, handler and permission; never the summary, details or an email address */
  REVIEW_EMAIL_RESENT: 'review-email-resent',
  /** A request was approved but the add-on's handler did not carry it out, so it stays open (#2072): who approved it, its id, kind and handler */
  REVIEW_FAILED: 'review-failed',
  /** A request was filed for review (#2072): who filed it, its id, kind, the add-on handler and the permission whose holders decide; never its summary or details */
  REVIEW_FILED: 'review-filed',
  /** A request was forwarded to another handler (#3029): who forwarded it, its id, kind, handler, permission and the kind of handler it went to; never the note, summary, details or an email address */
  REVIEW_FORWARDED: 'review-forwarded',
  /** A request was rejected (#2072): who decided, its id, kind and handler; never the note, summary or details */
  REVIEW_REJECTED: 'review-rejected',
  /** A reply was added to a request by its requester or a handler (#3030): who replied, its id, kind, handler and permission; never the reply itself */
  REVIEW_REPLIED: 'review-replied',
  /** A request was withdrawn (#3030): who withdrew it, its id, kind, handler and permission; never the note, summary or details */
  REVIEW_WITHDRAWN: 'review-withdrawn',
  /** Page search; not recorded, read volume */
  SEARCH_PAGE: 'search-page',
  /** Users searched for; enumerating users is disclosive in a way searching pages is not. Off by default as read volume */
  SEARCH_USER: 'search-user',
  /** A masked configuration value shown to an administrator; the key is recorded, never the value */
  SECRET_REVEAL: 'secret-reveal',
  /** Security violation detected; the kind is in metadata.securityEventType */
  SECURITY_EVENT: 'security-event',
  /** Anonymous sessions cleared */
  SESSION_CLEAR_ANONYMOUS: 'session-clear-anonymous',
  /** Session revoked by an administrator */
  SESSION_REVOKE: 'session-revoke',
  /** Share link used; batched counts for keyword links, one record per page or file opened through a vault link (#1388) */
  SHARE_ACCESS: 'share-access',
  /** Share link created; mints an anonymous-access credential, the same shape as token-mint */
  SHARE_CREATE: 'share-create',
  /** Share link's lifetime extended by its issuer, by up to 24 hours (#1388) */
  SHARE_EXTEND: 'share-extend',
  /** Share link revoked; pairs with token-revoke */
  SHARE_REVOKE: 'share-revoke',
  /** An administrator changed who may read and who may file in a shared folder on the Shared folders screen (#2126): which folder, who, and the roles before and after for each. Recorded once the folder's policies are written; a failed write is recorded as a failure, with the error, and a record that cannot be written puts the policies back */
  SHARED_FOLDER_ACCESS_CHANGE: 'shared-folder-access-change',
  /** An administrator created a shared folder (#2125): which folder and who. Recorded before the folder is made, which cannot proceed without it */
  SHARED_FOLDER_CREATE: 'shared-folder-create',
  /** A shared folder's own key was made (#2124): which folder and who, never the key. Recorded before the key is saved, which cannot proceed without it */
  SHARED_FOLDER_KEY_CREATE: 'shared-folder-key-create',
  /** A shared folder's page or file was opened (#2125): who, the folder and what. On by default: every read of a shared folder is recorded (#1775) */
  SHARED_FOLDER_READ: 'shared-folder-read',
  /** An administrator removed an empty shared folder (#3066): which folder and who. Its place and its key are removed; recorded before anything is removed, which cannot proceed without it */
  SHARED_FOLDER_REMOVE: 'shared-folder-remove',
  /** An administrator encrypted the files of a shared folder that were not encrypted (#3100): which folder and who. The folder's own key is used and no key is made; recorded before any file is changed, which cannot proceed without it */
  SHARED_FOLDER_SEAL: 'shared-folder-seal',
  /** The organization's 12 recovery words for shared folders were made and saved (#2124): the admin who was shown them, and which set (an id, never the words). Recorded before the words are saved, which cannot proceed without it */
  SHARED_FOLDER_WORDS_CREATE: 'shared-folder-words-create',
  /** An administrator discarded the organization's shared-folders recovery words before the admin shown them confirmed saving them (#2124): who, which set (an id) and who it was shown to. Recorded before the words are removed, which cannot proceed without it */
  SHARED_FOLDER_WORDS_DISCARD: 'shared-folder-words-discard',
  /** An administrator, with a fresh sign-in, replaced the organization's shared-folders recovery words with a new set they typed back (#2144): who, the new set and the set it replaced (ids, never the words) and how many folder keys were sealed for the new set. The old words stop opening the folders. Recorded before the new set is saved, which cannot proceed without it */
  SHARED_FOLDER_WORDS_REPLACE: 'shared-folder-words-replace',
  /** Sign-in approval: the browser that was waiting gave up the sign-in (#1532) */
  SIGNINAPPROVAL_ABANDON: 'signinapproval-abandon',
  /** Sign-in approval: the user pressed Approve (#1532) */
  SIGNINAPPROVAL_APPROVE: 'signinapproval-approve',
  /** Sign-in approval: the user pressed Deny; that sign-in will not complete (#1532) */
  SIGNINAPPROVAL_DENY: 'signinapproval-deny',
  /** Sign-in approval: a waiting sign-in expired before it was completed (#1532) */
  SIGNINAPPROVAL_EXPIRE: 'signinapproval-expire',
  /** Sign-in approval: the approval page was opened, with the opener's IP and browser; opening changes nothing (#1532) */
  SIGNINAPPROVAL_OPEN: 'signinapproval-open',
  /** Sign-in approval: an approval message was sent for a waiting sign-in, saying from where (IP, approximate place, browser) (#1532) */
  SIGNINAPPROVAL_REQUEST: 'signinapproval-request',
  /** Sign-in approval: the approval message could not be sent (transport error, or no channel configured) (#1532) */
  SIGNINAPPROVAL_SENDFAIL: 'signinapproval-sendfail',
  /** Sign-in approval: another approval message was asked for too soon and not sent (#1532) */
  SIGNINAPPROVAL_THROTTLE: 'signinapproval-throttle',
  /** A text message refused before the transport: none selected, not fully configured, or not an E.164 number (#1707) */
  SMS_REFUSE: 'sms-refuse',
  /** A text message was handed to the transport (#1707); the number is cut to its last two digits and the body is not recorded */
  SMS_SEND: 'sms-send',
  /** A text message the transport could not send, or threw on (#1707) */
  SMS_SENDFAIL: 'sms-sendfail',
  /** A text message not sent because the number was over its limit for the window (#1707) */
  SMS_THROTTLE: 'sms-throttle',
  /** A user's private store copy created at its door (#1414) — with key material when sealed; never the words or a key in the record */
  STORE_CREATE: 'store-create',
  /** A takeout imported into its owner's private store; a bulk write — who, which store, pages and files written or skipped */
  STORE_IMPORT: 'store-import',
  /** A whole private store downloaded by its owner, DECRYPTED; who took it, which store, and how much left */
  STORE_TAKEOUT: 'store-takeout',
  /** Instance shut down cleanly; its absence before the next start is the signal */
  SYSTEM_SHUTDOWN: 'system-shutdown',
  /** Instance started; reports whether the previous run ended cleanly */
  SYSTEM_START: 'system-start',
  /** Agent token's expiry moved later by its owner; carries the old and new expiry (#1734) */
  TOKEN_EXTEND: 'token-extend',
  /** Agent token minted; a credential nobody knows exists is the worst case */
  TOKEN_MINT: 'token-mint',
  /** Agent token revoked */
  TOKEN_REVOKE: 'token-revoke',
  /** Account created; by an administrator, by self-registration, or provisioned by an identity provider */
  USER_CREATE: 'user-create',
  /** Account deleted; destruction of an identity and its attribution, recorded before the delete */
  USER_DELETE: 'user-delete',
  /** Account changed in a way that alters what it may do or who holds it: roles, password, active, external, email, profile lock. Preference edits are not recorded */
  USER_EDIT: 'user-edit',
  /** User profile read; not recorded, read volume */
  USER_READ: 'user-read',
  /** An administrator read or changed a page inside another person's vault that is not encrypted (ngdpbase.vaults.admin-access, #2255): the administrator is the actor, and the vault's owner, the vault and the page are named */
  VAULT_ADMIN_ACCESS: 'vault-admin-access',
  /** Not an action: read from a proxy grant at the vault door; the grant itself is recorded as proxy-grant */
  VAULT_PROXY: 'vault-proxy',
  /** A signed-in person, with their password and a fresh sign-in, replaced the recovery words of their own vault key with a new set they typed back (#1925): who, the new set and the set it replaced (ids, never the words). The old words stop opening the key; the key and every vault's data key are unchanged. Recorded before the new recovery wrap is written, which cannot proceed without it */
  VAULT_RECOVERY_WORDS_REPLACE: 'vault-recovery-words-replace',
  /** A vault page's leftovers moved into its vault (#1842): its shared-pool files (moved, or copied where other public pages use them) and its footnotes and comments from the public folders. Names the owner, vault and page uuid and the counts, never a title or file name. Run by the vault's owner, or for a vault that isn't sealed by someone holding admin-system */
  VAULT_REPAIR: 'vault-repair'
} as const;

/** A name core code may emit. */
export type AuditEventName = (typeof AUDIT_EVENT)[keyof typeof AUDIT_EVENT];
