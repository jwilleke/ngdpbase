/**
 * Passkeys in the browser (#448): sign in, and enrol one from the profile.
 *
 * The server sends WebAuthn options with binary fields as base64url strings
 * (@simplewebauthn/server's JSON form); this turns them into ArrayBuffers for
 * navigator.credentials, and the result back into JSON. Only shown where
 * window.PublicKeyCredential exists. Every POST goes through csrfFetch.
 */
(function () {
  if (!window.PublicKeyCredential) return;
  // Bind once per page, however many times the script is included: the
  // step-down banner (header) and the profile both load it, and two handlers
  // on one button fetched two challenges for one click — the second replaced
  // the first in the session, so the passkey's answer never verified.
  if (window.__ngdpbasePasskeyBound) return;
  window.__ngdpbasePasskeyBound = true;

  function toBuffer(b64url) {
    var b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
    var pad = b64.length % 4 === 0 ? '' : '===='.slice(b64.length % 4);
    var bin = atob(b64 + pad);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function toB64url(buffer) {
    var bytes = new Uint8Array(buffer);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function credentialJSON(cred) {
    var r = cred.response;
    var response = { clientDataJSON: toB64url(r.clientDataJSON) };
    if (r.attestationObject) {
      response.attestationObject = toB64url(r.attestationObject);
      if (typeof r.getTransports === 'function') response.transports = r.getTransports();
    } else {
      response.authenticatorData = toB64url(r.authenticatorData);
      response.signature = toB64url(r.signature);
      if (r.userHandle) response.userHandle = toB64url(r.userHandle);
    }
    var ext = cred.getClientExtensionResults ? cred.getClientExtensionResults() : {};
    // #1700: the PRF output goes only to the vault-copy route, never with the credential.
    if (ext.prf) ext = Object.assign({}, ext, { prf: { enabled: ext.prf.enabled } });
    return {
      id: cred.id,
      rawId: toB64url(cred.rawId),
      type: cred.type,
      response: response,
      clientExtensionResults: ext,
      authenticatorAttachment: cred.authenticatorAttachment || undefined
    };
  }

  function prfFirst(ext) {
    return ext && ext.prf && ext.prf.results && ext.prf.results.first;
  }

  // #1700: the new passkey's PRF output, for the vault copy. Some authenticators
  // give none at create time; when they say PRF is on, one get() tap asks again.
  // Safari may refuse that get() without a fresh click. Null when no output
  // came: the passkey still signs in.
  function prfOutputOf(cred, options) {
    var ext = cred.getClientExtensionResults ? cred.getClientExtensionResults() : {};
    if (prfFirst(ext)) return Promise.resolve(prfFirst(ext));
    if (!ext.prf || ext.prf.enabled === false) return Promise.resolve(null);
    return navigator.credentials.get({ publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)).buffer,
      rpId: options.rp && options.rp.id,
      allowCredentials: [{ type: 'public-key', id: cred.rawId }],
      userVerification: 'required',
      extensions: { prf: { eval: { first: options.extensions.prf.eval.first } } }
    } }).then(function (again) {
      return prfFirst(again && again.getClientExtensionResults ? again.getClientExtensionResults() : null) || null;
    }).catch(function () { return null; });
  }

  // Tell the server what the passkey gave, so it logs one line and names the state
  // (#3340): the output when there is one, else only whether PRF was on. The output
  // is zeroed whatever the answer. Resolves to the state the server named, or
  // 'failed' when it refused: the passkey stays enrolled either way.
  var STATES = ['added', 'stored', 'pending', 'unsupported', 'vault-locked', 'failed'];
  function sendVaultCopy(cred, options) {
    var ext = cred.getClientExtensionResults ? cred.getClientExtensionResults() : {};
    var enabled = Boolean(ext.prf && (ext.prf.enabled || prfFirst(ext)));
    return prfOutputOf(cred, options).then(function (out) {
      var body = { credentialId: cred.id, prfEnabled: enabled || Boolean(out) };
      if (out) {
        var bytes = new Uint8Array(out);
        body.prfOutput = toB64url(bytes);
        bytes.fill(0);
      }
      return postJSON('/auth/passkey/register/prf', body).then(function (answer) {
        return STATES.indexOf(answer && answer.state) >= 0 ? answer.state : 'failed';
      }, function () { return 'failed'; });
    });
  }

  // #1700: after a sign-in with a passkey that holds a vault copy, ask that
  // passkey once more, with its salt, and post the new assertion with the PRF
  // output. The sign-in options name no passkey, so they cannot ask for it.
  // The session is new, so the server sends its CSRF token. Whatever happens,
  // the person is signed in; a refusal leaves the vault locked.
  function unlockVault(vault) {
    return navigator.credentials.get({ publicKey: {
      challenge: toBuffer(vault.challenge),
      rpId: vault.rpId,
      allowCredentials: [{ type: 'public-key', id: toBuffer(vault.credentialId) }],
      userVerification: 'required',
      extensions: { prf: { eval: { first: toBuffer(vault.prfSalt) } } }
    } }).then(function (cred) {
      var out = prfFirst(cred && cred.getClientExtensionResults ? cred.getClientExtensionResults() : null);
      if (!out) return null;
      var bytes = new Uint8Array(out);
      var body = { response: credentialJSON(cred), prfOutput: toB64url(bytes) };
      bytes.fill(0);
      return window.csrfFetch('/auth/passkey/authenticate/prf', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': vault.csrfToken || '' },
        body: JSON.stringify(body)
      });
    }).catch(function () { return null; });
  }

  // #3340: the page reads this state and says, in a status region, what the passkey holds.
  function addedUrl(state) { return '/profile?passkeyAdded=' + encodeURIComponent(state); }

  // #1525: an action that needs a fresh sign-in answers with where to give
  // one; go there, and come back to this page after.
  function failed(body) {
    if (body && body.reauth && window.followReauth) window.followReauth(body);
    return new Error((body && body.error) || 'Request failed');
  }

  // #2145: an answer that is not JSON (a proxy's error page, a plain-text 500)
  // is a failure the person is told about, never a parse error or a stall.
  function readJSON(r) {
    return r.json().catch(function () { return null; }).then(function (body) {
      if (!r.ok || !body) throw failed(body || { error: 'The server answered ' + r.status + '. Try again.' });
      return body;
    });
  }

  function getJSON(url) {
    return fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } }).then(readJSON);
  }

  function postJSON(url, body) {
    return window.csrfFetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body)
    }).then(readJSON);
  }

  function showError(el, message) {
    if (el) { el.textContent = message; el.classList.remove('d-none'); }
  }

  // #2779: the browser's own prompt refused. Marked, so the page can say what
  // the browser said rather than what the server did; the passkey host the
  // server asked for comes along to compare with the address bar.
  function askBrowser(options) {
    return navigator.credentials.get({ publicKey: options }).catch(function (e) {
      if (e && typeof e === 'object') { e.passkeyPrompt = true; e.passkeyRpId = options.rpId; }
      throw e;
    });
  }

  // Chrome answers NotAllowedError both for a cancel and for "no passkey for
  // this site here", on purpose, so the message cannot tell them apart.
  function refusalMessage(err, nextStep) {
    var host = window.location.host;
    var name = err.name || 'Error';
    var why;
    if (name === 'NotAllowedError') why = 'Passkey sign-in was cancelled, timed out, or found no passkey for ' + host + ' on this device.';
    else if (name === 'SecurityError') why = 'This browser refused a passkey on ' + host + (err.passkeyRpId && err.passkeyRpId !== window.location.hostname ? ': this site\'s passkeys are for ' + err.passkeyRpId + '.' : '.');
    else if (name === 'InvalidStateError') why = 'This browser could not start a passkey prompt on ' + host + '; another may still be open.';
    else why = 'This browser could not use a passkey on ' + host + '.';
    return why + ' (' + name + ') ' + nextStep;
  }

  // #2779: tell the server, so a refusal that never reaches it still leaves a record. Names only.
  function reportRefusal(err) {
    if (!window.csrfFetch) return;
    window.csrfFetch('/auth/passkey/client-error', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: String(err.name || 'Error'), host: window.location.host })
    }).catch(function () {});
  }

  // The login page's passkey section (#1781): its heading and "or" show with the button.
  document.querySelectorAll('[data-passkey-section]').forEach(function (section) {
    section.classList.remove('d-none');
  });

  // Sign in: any button with data-passkey-signin
  document.querySelectorAll('[data-passkey-signin]').forEach(function (button) {
    button.classList.remove('d-none');
    button.addEventListener('click', function () {
      var errorEl = document.getElementById(button.dataset.errorTarget || '');
      button.disabled = true;
      getJSON('/auth/passkey/authenticate/options')
        .then(function (options) {
          options.challenge = toBuffer(options.challenge);
          (options.allowCredentials || []).forEach(function (c) { c.id = toBuffer(c.id); });
          return askBrowser(options);
        })
        .then(function (cred) {
          return postJSON('/auth/passkey/authenticate/verify', { response: credentialJSON(cred), redirect: button.dataset.redirect || '/' });
        })
        .then(function (out) { return out.vault ? unlockVault(out.vault).then(function () { return out; }) : out; })
        .then(function (out) { window.location.href = out.redirect || '/'; })
        .catch(function (err) {
          button.disabled = false;
          if (err && err.passkeyPrompt) {
            reportRefusal(err);
            showError(errorEl, refusalMessage(err, 'Sign in with the emailed link or your password instead.'));
            return;
          }
          showError(errorEl, (err && err.message) || 'Passkey sign-in failed.');
        });
    });
  });

  // Step-up (#1525): confirm it is you with a passkey, then return to the page that asked.
  // #2145: the server names a page to return to (never a file, which would save
  // and leave this page stalled); anything but its `ok` is shown, and the button
  // is usable again.
  document.querySelectorAll('[data-passkey-reauth]').forEach(function (button) {
    button.classList.remove('d-none');
    button.addEventListener('click', function () {
      var errorEl = document.getElementById(button.dataset.errorTarget || '');
      button.disabled = true;
      getJSON('/auth/passkey/reauth/options')
        .then(function (options) {
          options.challenge = toBuffer(options.challenge);
          (options.allowCredentials || []).forEach(function (c) { c.id = toBuffer(c.id); });
          return askBrowser(options);
        })
        .then(function (cred) {
          // #2193: a script's prompt is named, so the page waiting on it knows it was confirmed.
          return postJSON('/auth/passkey/reauth/verify', { response: credentialJSON(cred), next: button.dataset.next || '/', prompt: button.dataset.prompt });
        })
        .then(function (out) {
          if (!out.ok) throw new Error(out.error || 'That did not work.');
          window.location.href = out.redirect || '/';
        })
        .catch(function (err) {
          button.disabled = false;
          if (err && err.passkeyPrompt) {
            reportRefusal(err);
            showError(errorEl, refusalMessage(err, 'Confirm with your password or another way on this page instead.'));
            return;
          }
          showError(errorEl, (err && err.message) || 'That did not work.');
        });
    });
  });

  // A starting name for a new passkey: the browser and the kind of device.
  // Browsers never reveal a device's own name ("Jim's Pixel"); Chromium can
  // report the phone model when asked, and that replaces the generic word.
  function suggestedName() {
    var ua = navigator.userAgent || '';
    var browser = /Edg(e|A|iOS)?\//.test(ua) ? 'Edge' : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox' : /Chrome\/|CriOS\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    var device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android phone'
      : /Macintosh|Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'this device';
    return { browser: browser, device: device };
  }

  function prefillName(input) {
    if (!input || input.value) return;
    var s = suggestedName();
    input.value = s.browser + ' on ' + s.device;
    var guess = input.value;
    var data = navigator.userAgentData;
    if (data && data.getHighEntropyValues) {
      data.getHighEntropyValues(['model']).then(function (v) {
        // Only while the field still holds our guess: never overwrite a typed name.
        if (v && v.model && input.value === guess) input.value = s.browser + ' on ' + v.model;
      }).catch(function () {});
    }
  }

  // #3340: the notice for a passkey just added is in the page already. Taking it out and putting it
  // back after a moment makes the polite status region announce it, which a message present at load does not.
  var enrolStatus = document.querySelector('[data-passkey-enrol-status]');
  if (enrolStatus && enrolStatus.textContent.trim()) {
    var enrolSaid = enrolStatus.textContent;
    enrolStatus.textContent = '';
    setTimeout(function () { enrolStatus.textContent = enrolSaid; }, 250);
  }

  // Enrol: any button with data-passkey-enrol (profile)
  document.querySelectorAll('[data-passkey-enrol]').forEach(function (button) {
    button.classList.remove('d-none');
    var labelInput = document.getElementById(button.dataset.labelInput || '');
    prefillName(labelInput);
    button.addEventListener('click', function () {
      var errorEl = document.getElementById(button.dataset.errorTarget || '');
      var labelEl = document.getElementById(button.dataset.labelInput || '');
      if (labelEl && !labelEl.value.trim()) {
        showError(errorEl, 'Give this passkey a name, so you can tell it apart from your others.');
        labelEl.focus();
        return;
      }
      button.disabled = true;
      var asked;
      getJSON('/auth/passkey/register/options')
        .then(function (options) {
          options.challenge = toBuffer(options.challenge);
          options.user.id = toBuffer(options.user.id);
          (options.excludeCredentials || []).forEach(function (c) { c.id = toBuffer(c.id); });
          // #1700: the server asks for PRF only when this session's vault is unlocked.
          if (options.extensions && options.extensions.prf) options.extensions.prf.eval.first = toBuffer(options.extensions.prf.eval.first);
          asked = options;
          return navigator.credentials.create({ publicKey: options });
        })
        .then(function (cred) {
          return postJSON('/auth/passkey/register/verify', { response: credentialJSON(cred), label: labelEl ? labelEl.value : '' })
            .then(function (verified) {
              if (asked.extensions && asked.extensions.prf) return sendVaultCopy(cred, asked);
              // PRF was not asked: the server says whether that is a locked vault or no vault at all (#3340).
              return verified && STATES.indexOf(verified.state) >= 0 ? verified.state : 'added';
            });
        })
        .then(function (state) { window.location.href = addedUrl(state); })
        .catch(function (err) {
          button.disabled = false;
          showError(errorEl, err && err.name === 'InvalidStateError' ? 'This device already has a passkey for this site.' : (err.message || 'Adding the passkey failed.'));
        });
    });
  });
})();
