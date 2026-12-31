/**
 * #3404 — child process for the disaster recovery acceptance test.
 * Each side runs as its own site, with its own folders and environment.
 */
 
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = process.env.DR_ROOT;
const mode = process.env.DR_MODE;
const fast = process.env.FAST_STORAGE;
const slow = process.env.SLOW_STORAGE;
const b64 = (b: Uint8Array | Buffer): string => Buffer.from(b).toString('base64url');
const sha = (b: Uint8Array | string): Buffer => crypto.createHash('sha256').update(b).digest();
const ORIGIN = 'https://wiki.example.com';

function write(file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

async function main(): Promise<void> {
  await import('../../../bootstrap-env.js');
  const engineModule: any = await import('../../../WikiEngine.js');
  const engine = new engineModule.default();
  await engine.initialize();
  await engine.initializeAddons();
  const m = (name: string): any => engine.getManager(name);
  const { markSubject } = await import('../../../context/coreMint.js');
  let admin: any = markSubject({ username: 'dradmin', roles: ['admin'], isAuthenticated: true });
  const password = 'Synthetic-Recovery-Password-42!';
  const keyFile = path.join(root, 'authenticator.json');
  const out: any = {};

  async function passkeySignIn(): Promise<any> {
    const saved = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
    const auth = m('AuthManager');
    const options = await auth.passkeyAuthenticationOptions();
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(mode === 'source' ? 1 : 2);
    const authData = Buffer.concat([sha('wiki.example.com'), Buffer.from([0x05]), counter]);
    const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: ORIGIN, crossOrigin: false }));
    const signature = crypto.sign('sha256', Buffer.concat([authData, sha(client)]), crypto.createPrivateKey(saved.pem));
    return await auth.authenticate('passkey', {
      webauthn: {
        response: {
          id: saved.id,
          rawId: saved.id,
          type: 'public-key',
          response: { clientDataJSON: b64(client), authenticatorData: b64(authData), signature: b64(signature) },
          clientExtensionResults: {}
        },
        expectedChallenge: options.challenge
      }
    });
  }

  if (mode === 'source') {
    const users = m('UserManager');
    const creator = markSubject({ username: 'system', roles: ['admin'], isAuthenticated: true });
    for (const [username, role] of [
      ['dradmin', 'admin'],
      ['drreader', 'reader']
    ]) {
      await users.createUser({ username, email: username + '@example.com', displayName: username, password, roles: [role] }, creator);
    }

    const auth = m('AuthManager');
    const signedIn = await auth.authenticate('password', { username: 'dradmin', password });
    if (!signedIn.success) throw new Error('Source admin could not sign in: ' + JSON.stringify(signedIn));
    admin = markSubject({ username: 'dradmin', roles: ['admin'], isAuthenticated: true, signIn: auth.signInRecord(signedIn) });
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const credId = crypto.randomBytes(16);
    const { encodeCBOR } = await import('@levischuck/tiny-cbor');
    const cose = encodeCBOR(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x, 'base64url')],
        [-3, Buffer.from(jwk.y, 'base64url')]
      ])
    );
    // Seed an enrolled passkey. Enrolment itself requires step-up authentication,
    // which the dedicated passkey tests cover; here the restored passkey must sign in.
    await auth.credentials.add({
      id: crypto.randomUUID(),
      username: 'dradmin',
      kind: 'passkey',
      subject: b64(credId),
      secret: JSON.stringify({ publicKey: b64(Buffer.from(cose)), counter: 0, transports: ['internal'] }),
      label: 'Recovery test phone',
      createdAt: new Date().toISOString()
    });
    write(keyFile, JSON.stringify({ id: b64(credId), pem: privateKey.export({ format: 'pem', type: 'pkcs8' }) }));
    out.sourcePasskey = (await passkeySignIn()).success;

    const pages = m('PageManager');
    await pages.savePage('RecoveryHome', 'First public revision', { uuid: '22222222-3333-4333-8444-555555555555' }, admin);
    await pages.savePage('RecoveryHome', 'Second public revision', { uuid: '22222222-3333-4333-8444-555555555555' }, admin);
    await pages.savePage('RecoveryTrash', 'Deleted public page', {}, admin);
    await pages.deletePage('RecoveryTrash', admin);

    await pages.seedRequiredPages();
    const required = await pages.getPage('RecoveryRequired', admin);
    if (!required || !required.content.includes('Required page content')) throw new Error('Source did not seed the required page');
    await pages.savePage('RecoveryRequired', 'Edited required page', { uuid: '33333333-4444-4555-8666-777777777777' }, admin);

    await m('CatalogManager')
      .getUserKeywordsProvider()
      .restoreStore({ recovery: { label: 'Recovery keyword' } });
    m('DatabaseManager').getHandle().exec("CREATE TABLE dr_acceptance (body TEXT); INSERT INTO dr_acceptance VALUES ('restored database row');");

    const { sealBytes } = await import('../../../utils/privateStoreCrypto.js');
    const vaultKey = crypto.randomBytes(32);
    write(path.join(root, 'vault-key'), vaultKey);
    const vault = path.join(slow, 'pages', 'vaults', 'dradmin', 'private');
    write(path.join(vault, 'store.json'), JSON.stringify({ kind: 'vault', encrypt: true }));
    write(path.join(vault, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.md'), sealBytes(vaultKey, Buffer.from('sealed private page')));
    write(path.join(vault, 'attachments', 'scan.pdf'), sealBytes(vaultKey, Buffer.from([0, 255, 1, 2])));

    const { jobContextFromOperator } = await import('../../../context/JobContext.js');
    out.backupFile = await m('BackupManager').createBackup(jobContextFromOperator('dradmin', 'disaster recovery acceptance test'), { requireComplete: true });
  } else if (mode === 'target') {
    const auth = m('AuthManager');
    const passwordResult = await auth.authenticate('password', { username: 'dradmin', password });
    const wrongResult = await auth.authenticate('password', { username: 'dradmin', password: 'wrong password' });
    out.password = { success: passwordResult.success, username: passwordResult.username };
    out.wrongPassword = wrongResult.success;
    const passkey = await passkeySignIn();
    out.passkey = { success: passkey.success, username: passkey.username };
    out.users = (await m('UserManager').getUsers()).map((u: any) => u.username);
    out.adminRole = await m('RoleManager').hasRole(admin, 'dradmin', 'admin');
    out.page = await m('PageManager').getPage('RecoveryHome', admin);
    out.required = await m('PageManager').getPage('RecoveryRequired', admin);
    out.trash = await m('PageManager').getPage('RecoveryTrash', admin);
    out.config = m('ConfigurationManager').getProperty('ngdpbase.application-name');
    out.keywords = await m('CatalogManager').getUserKeywordsProvider().readStoreForBackup();
    const db = m('DatabaseManager');
    out.db = { enabled: db.isEnabled(), encrypted: db.isEncrypted(), rows: db.isEnabled() ? db.getHandle().prepare('SELECT body FROM dr_acceptance').all() : [] };
    const attachment = await m('AttachmentManager').getAttachment('a'.repeat(64));
    out.attachment = attachment ? Array.from(attachment.buffer as Buffer) : null;
    out.fast = fast;
  }

  write(path.join(root, mode + '-result.json'), JSON.stringify(out, null, 2));
  await engine.shutdown();
  process.exit(0);
}

await main();
