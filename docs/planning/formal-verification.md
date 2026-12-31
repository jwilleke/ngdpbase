# Formal verification for permissions, vault keys and restore

Status: proposal, 2026-12-31 ([#3488 Planning paper: formal verification for permission rules, vault keys and restore](https://github.com/jwilleke/ngdpbase/issues/3488)). Nothing in this paper is built yet. The code references were read on master 5.70.30.

## Goal and non-goals

Check that a few high-stakes parts of ngdpbase behave as intended: who can read, change or delete a page or a file, and whether vault keys and restores survive a crash or two operations running at once. Start with one small pilot on permissions and decide from its results whether to continue.

Encryption is always the site's choice. Both models take that choice as an input and cover encrypted and unencrypted sites, including a site that works entirely without encryption.

Non-goals: proving the whole codebase, proving the cryptography itself (the models treat it as working and check how keys are stored and used), verifying the user interface, search or add-ons, and building a general translator from TypeScript to a proof language.

## What a proof can and cannot give you

The ideal would be a proof that the code is good. The closest we can get is a proof that it follows a written specification.

A proof shows that a model, or a piece of code, satisfies a written specification for every case the model covers. It cannot show that the specification is what people actually want. If we write down the wrong rule, the proof will confirm the wrong rule. People still have to read the specification in plain language and agree to it.

For example, "a private vault page is only readable by its owner" sounds right, but it is not what ngdpbase does today. `mayActInPrivateContainer` in `src/utils/privateStoreAccess.ts` also admits a share link the owner issued for that vault and a proxy with `vault-proxy`. At a door, `PolicyDecisionPoint.adminMayEnterVault` lets a holder of `admin-system` into another person's __unencrypted__ vault when `ngdpbase.vaults.admin-access` is on (shipped on). Encrypted vaults always need their key. The specification has to list these exceptions, and jwilleke has to agree with the list.

A proof also says nothing about Node.js, the compiler, third-party libraries, the filesystem, the operating system, or a site's configuration. A site administrator can write a policy that opens more than intended, and a proof that relies on policies being correct would not catch it. Nor does a proof about one function help if a route skips that function; existing checks such as `npm run lint:page-door` and `npm run lint:gates` address that separately.

There are two ways to use a proof. In __Option A__, we write a separate model, prove it, and compare many generated cases against the real TypeScript. In __Option B__, we rewrite the critical decision in a verified language, and the TypeScript calls the code that language produces.

| | Option A: model plus tests | Option B: ship verified code |
| --- | --- | --- |
| Proof strength | The proof covers the separate model. The shipped TypeScript is only tested against it, so a mismatch on an untested input is still possible. | Stronger: the decision that runs is the proven code. The adapter that gathers its inputs, the callers and the compiler remain outside the proof. |
| Effort | Low to moderate. The existing TypeScript stays in place. | Higher. The decision has to be rewritten, and `walkPageTiers` currently makes asynchronous calls to load policies and identities. We would first pull the pure decision out of it. |
| Maintenance | TypeScript contributors keep editing TypeScript. Whoever maintains the model updates it when rules change. | Every change to the decision is made in the other language, with its proof. Fewer people can review or debug it. |
| TypeScript build | No change to `npm run build`. The proof tools run only in a separate CI job. | Adds a second compiler to every build and to the Docker image. Dafny compiles directly to JavaScript and is the better fit of the two languages for this. Lean compiles to C; running it in Node needs a native build or WebAssembly, which is more work. |

__Recommendation:__ run the pilot with Option A. It costs less, changes nothing that ships, and forces us to settle the specification either way. If the pilot proves useful and maintaining it is manageable, the same specification can be reused to try Dafny on the permission decision alone. If shipping proven code from the start matters more than cost, Dafny is the option to choose instead; I estimate that would roughly double the pilot.

TLA+ answers a different question in either case. It checks the order of steps across crashes and concurrent operations, which a verified single function does not cover.

## Why not the whole codebase

`src/` contains roughly 210,000 lines of TypeScript outside its tests. Lean 4 and TLA+ do not read TypeScript. We would have to write a second description of all of it and keep that description in step with every pull request. Much of the code also depends on libraries and external data. Limiting the work to a few decisions keeps the second description small enough to maintain.

## What to prove first and why

1. __Permission rules for pages and files (Lean 4).__ A mistake here exposes private content directly, and the decision is already concentrated in one place. `PolicyInformationPoint.canUserAccessPage` in `src/security/PolicyInformationPoint.ts` leads to `_runEvaluator` and `walkPageTiers`. [#3274 Files step 2: a file gets the same permission walk as a page](https://github.com/jwilleke/ngdpbase/issues/3274) gives a file record the same walk; the only intended difference is the action name (`asset-read`, `asset-edit`, `asset-delete` instead of `page-*`).
2. __Vault key handling (TLA+).__ A crash between two writes can leave data that nobody can open. This matters most while [#3463 Set up encrypted vaults at sign-in instead of failing at first write](https://github.com/jwilleke/ngdpbase/issues/3463) moves vault setup to sign-in.
3. __Whole-site and fresh-host restore (TLA+).__ Restores touch many files and keys at once. [#3402 fresh-host CLI restore entry point](https://github.com/jwilleke/ngdpbase/issues/3402) is merged, and [#3403 lift the 256 MB private-store backup limit](https://github.com/jwilleke/ngdpbase/issues/3403) is next in [#3398 Full disaster recovery](https://github.com/jwilleke/ngdpbase/issues/3398). Model restore after that streaming change lands, so the model does not describe code that is about to change.

### Permission rules

Current order in `walkPageTiers`, in brief: a page whose feature is off cannot be viewed; a shared folder is decided by `permitsInSharedFolder` (`src/utils/sharedFolderAccess.ts`); a private vault is decided by `PageManager.checkPrivatePageAccess`; `author-lock` limits edits; `decideFrontmatterAccess` (`src/utils/frontmatterAccess.ts`) applies `audience`; then a share or global policy decides. If nothing grants access, the answer is deny. `PolicyDecisionPoint.ceiling` limits shares, proxies and agent tokens around this walk.

Proposed theorems:

- __Vault privacy.__ A page or file in a personal vault is readable only by its owner, a share link or proxy the owner allowed, or, for an unencrypted vault at a door, an administrator when the site permits it. Nobody reads the content of an encrypted vault without the vault key, including an administrator.
- __Shared folders and default deny.__ Reading a shared folder requires `shared-folder-read` on that folder, and changing it requires `shared-folder-file`. A share link never opens one. If no rule grants access, or the page has no name or no metadata, access is refused.
- __Delegated access never grows.__ A share, proxy or agent token cannot do more than its ceiling allows.
- __Lists agree with direct reads.__ `PolicyInformationPoint.filterAccessiblePages` and `FileManager.list` never return an item that the direct read would refuse.
- __Files follow the same rules.__ A file and a page with the same front matter in the same place get the same decision when the site's `asset-*` and `page-*` policies are paired. A file is never readable unless the rules for its own place allow it. A file can exist without a page, and linking a file from a page neither grants nor removes access to it ([files.md](files.md)).

`FileManager` in `src/managers/FileManager.ts` has two storage modes under `ngdpbase.files.storage`. `readableRecords` (records) uses `PageManager.getAllRecords`. `readablePairs` (legacy, still the default) uses `mayReadPublic`, which asks only for `asset-read`, plus `AttachmentManager.readableVaultAssetRecords`. The pilot should model the records path as the intended rule and report legacy differences rather than write them into the specification.

### Vault keys and restore

Proposed checks for TLA+:

- __Sign-in unlock.__ `unlockPrivateStoresWithPassword`, `unlockPrivateStoresWithMnemonic` and `unlockPrivateStoresWithPasskey` in `src/utils/privateStoreUnlock.ts` give a key only to the user it belongs to. A failed unlock leaves the vault locked. On an unencrypted site, sign-in and writes work with no keys.
- __Vault creation.__ `commitStoreCopy` and `sealStoreInPlace` in `src/utils/privateStoreDoor.ts` never overwrite an existing key. After a crash, existing data can still be opened. A vault that the site set to encrypted never receives new unencrypted content.
- __Key change.__ `rewrapUserKeysOnPasswordChange`, `resetPasswordWrapWithMnemonic` and `replaceRecoveryWrap` write under `underEnvelopeLock`, and `writeUserKeyEnvelope` replaces the key file atomically. After a crash or two simultaneous changes, every stored page still opens with the owner's password, passkey or recovery words. Also cover rotation of the shared-folders server key, where the old key must keep working if rotation fails part-way.
- __Restore.__ `BackupManager.restoreFromFile` stages a restore through `src/utils/siteRestore.ts`; the next start applies it with `gatePart` and `applyPartAtStart`. After a crash, the site serves the old data or the restored data, or the next start finishes the restore. It never serves a mixture. Restored pages and files keep their access restrictions and keys.
- __Fresh host.__ `src/restore.ts` refuses a wrong key, a corrupt archive or an unsafe path before writing to the site. An unencrypted backup restores without a key and does not turn encryption on. Cover both current backups and the streamed private-store archive from [#3403 lift the 256 MB private-store backup limit](https://github.com/jwilleke/ngdpbase/issues/3403).

## Tools

| Tool | Use |
| --- | --- |
| Lean 4 | Prove permission rules for all inputs; a good fit for a decision made of a few fixed rules. |
| TLA+ | Check crashes and interleavings between steps on small systems with its TLC checker; the result covers only the sizes checked. |
| Dafny | Verify a module and compile it to JavaScript; the choice if we later ship verified code. |
| fast-check | Generate many test cases for the real TypeScript and shrink a failing case to a small example. |

ngdpbase runs its tests with Vitest, not Jest, so the fast-check tests would run as normal Vitest tests. fast-check is not a dependency today; add it as a dev dependency only.

## How proofs stay tied to the code

- fast-check generates inputs for both encryption settings, for pages and files, and for all four places: public, own vault, another person's vault and shared folder. Reuse the setup in `src/security/__tests__/PolicyInformationPoint.fileWalk.test.ts`, which runs the real policy classes.
- To avoid writing the model a third time in TypeScript, compile the Lean model into a small command-line program. A Vitest test sends it generated cases as JSON and compares the answers. Keep a committed set of cases and answers so developers can run the test without Lean; CI regenerates this set and fails if the committed copy differs. Generating the cases from Lean itself is optional and can wait.
- Keep the existing tests, including `PolicyInformationPoint.vaultOwner.test.ts`, `PolicyInformationPoint.shareCeiling.test.ts` and `PolicyInformationPoint.sharedFolder.test.ts` in `src/security/__tests__/`, and `src/utils/__tests__/privateStoreAccess.test.ts`. Save any failing generated case as a normal test.
- For TLA+, replay important crash traces and every counterexample as Vitest tests against the real code. Extend `src/utils/__tests__/privateStoreUnlock.test.ts`, `privateStoreDoor.test.ts`, `siteRestore.test.ts`, and `src/managers/__tests__/BackupManager.siteRestore.test.ts` and `restore-cli.test.ts`.

CI and drift checks:

- Put models in `formal/`, outside the TypeScript build. Add one `formal.yml` workflow with pinned tool versions. Run it when a pull request changes a model, its comparison tests, or a source file the model describes.
- List those source files and their recorded Git hashes in one small file beside each model, for example `formal/permissions/sources.json`. CI fails when a listed file changes. The pull request author updates the model, or explains in review why the change does not affect it, and then updates the hash. The permission tests already load the shipped policies from `config/app-default-config.json`; use that, rather than hashing the whole config file, so unrelated config edits do not fail the build.
- Fail CI if a Lean proof uses `sorry` (an unfinished proof) or an unapproved axiom.
- Make the job non-blocking during the pilot, and required only if the pilot is kept.

## Pilot plan

Pilot: permission rules for reading pages and files, using Option A. Three issues, about 5 to 8 working days in total. Each is its own pull request, and the later ones depend on the earlier ones.

| Slice | Size | Work |
| --- | --- | --- |
| 1. Specify and prove | Medium, 2 to 3 days | Write the permission rules in plain English from the [security developer guide](../guides/security-developer-guide.md), get agreement on the exceptions, then write a Lean 4 model aimed at under 400 lines and prove the read theorems. Cover encrypted and unencrypted sites. |
| 2. Compare with the code | Medium, 2 to 3 days | Add fast-check and a Vitest test with at least 1,000 generated cases per CI run, through `canUserAccessPage` for pages and file records, and through `FileManager.list`, `get` and `readBytes`. Include `filterAccessiblePages` to check lists. |
| 3. Add CI and decide | Small, 1 to 2 days | Add the CI job and drift check. Record the time spent, any disagreements found, and a recommendation to keep, extend or remove the pilot. |

Edit and delete actions can follow if the read pilot succeeds; do not include them at the start. The pilot can begin now with pages and the file-record path that already exists, and follow [#3274 Files step 2: a file gets the same permission walk as a page](https://github.com/jwilleke/ngdpbase/issues/3274) as its remaining work lands.

Exit criteria:

- Lean checks every agreed read theorem with no unfinished proofs.
- Every generated case agrees, or each disagreement has its own bug issue and jwilleke has decided which side is wrong.
- Deliberately changing one permission rule in a test branch, such as ignoring a vault refusal, makes the comparison test fail. Change a modeled source file in the same test branch and confirm the drift check fails.
- The new CI job takes less than 10 minutes.
- A reviewer who did not write the model can read the theorem statements and their plain-English descriptions.

Stop if the pilot exceeds twice its estimate, or if keeping the model in step during the pilot takes more effort than the bugs found justify. In that case, keep any fast-check tests that check the rules directly, if they are useful on their own.

## Costs and risks

- __Effort.__ The pilot is about one to two weeks. Vault keys and restore are likely another 5 to 8 working days each. These are rough estimates to correct after the pilot.
- __Who maintains Lean.__ guswillecke would maintain the Lean and TLA+ setup, with cwillecke as reviewer. The author of any later change to a modeled file is responsible for updating the model in the same pull request. jwilleke decides what the rules should be. If no one can maintain a model, remove it rather than leave a proof that no longer describes the code.
- __Changing code.__ Files and vault setup are both changing now. Modeling too early means rewriting the model.
- __False confidence.__ A passing proof can be read as a claim about the whole system. Describe each result as applying only to the named rules and code.
- __Shared mistakes.__ If the same person writes the model by copying the TypeScript, both can contain the same mistake. Write the model from the developer guides and agreed rules first.
- __New tools.__ Lean and TLA+ (which needs Java) add CI time and dependencies. Pin versions and keep them out of the production build.

## Open questions for jwilleke

1. Should we start the permissions pilot with Option A, or go straight to shipping a verified Dafny module?
2. Are the current exceptions to vault privacy intended: share links, proxies with `vault-proxy`, and administrator access to unencrypted vaults?
3. Every feature must work unencrypted, but today shared folders are always encrypted; a site can only turn them off with `ngdpbase.shared-folders.enabled`. Should the model include unencrypted shared folders as a future requirement?
4. After the pilot, should vault keys come before restore, as proposed, or should restore go first because a restore failure can lose a whole site?
5. Should guswillecke own maintenance of these models?
