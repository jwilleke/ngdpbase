/**
 * AssetDeleteDialog — the warning before a page or file that other assets link to is deleted (#3318).
 *
 *   AssetDeleteDialog.confirmDelete({ type, id, name, plainText }) -> Promise<boolean>
 *
 * `type` is 'page' or 'file', `id` the page name or the file id, `name` what the person calls it, and
 * `plainText` the plain confirm the delete button used before: it still decides when nothing links to
 * the asset. Resolves true only when the person confirms; Cancel, Escape, closing the dialog or a link
 * check that failed all resolve false, so the caller deletes nothing.
 *
 * It asks GET /api/assets/referrers, which has already kept only the assets this person may open and
 * counted the others, so a hidden asset is never named here. This file only words and shows the answer;
 * it never decides who may delete (the server does, on the delete request itself).
 *
 * A native <dialog>, built from DOM nodes: no innerHTML, no inline handlers (CSP, #1704). Titles are
 * text, and a link is made only for a path on this site. Styles: `.asset-delete-dialog` in themes/core.css.
 */
(function (global) {
    'use strict';

    var doc = global.document;

    function plural(n, one, many) { return n === 1 ? one : many; }

    function element(tag, className, text) {
        var el = doc.createElement(tag);
        if (className) el.className = className;
        if (text !== undefined) el.textContent = text;
        return el;
    }

    function button(label, kind) {
        var b = element('button', 'btn asset-delete-dialog__btn ' + kind, label);
        b.type = 'button';
        return b;
    }

    function check(opts) {
        var url = '/api/assets/referrers?type=' + encodeURIComponent(opts.type) + '&id=' + encodeURIComponent(opts.id);
        return global.fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } }).then(function (res) {
            if (!res.ok) throw new Error('status ' + res.status);
            return res.json();
        }).then(function (body) {
            var count = body && body.count;
            if (!body || body.success === false || typeof count !== 'number' || count < 0 || !Array.isArray(body.referrers)) {
                throw new Error('unexpected answer');
            }
            return { count: count, referrers: body.referrers, hidden: body.hidden > 0 ? body.hidden : 0 };
        });
    }

    /** A path on this site, never another scheme or host. */
    function isSitePath(url) {
        return typeof url === 'string' && url.charAt(0) === '/' && url.charAt(1) !== '/' && url.indexOf('\\') === -1;
    }

    /** Shows `dialog` as a modal; resolves with whether it closed on Confirm. It is removed from the page when it closes. */
    function present(dialog, resolve) {
        dialog.addEventListener('close', function () {
            var confirmed = dialog.returnValue === 'confirm';
            if (dialog.parentNode) dialog.parentNode.removeChild(dialog);
            resolve(confirmed);
        });
        // A click on the backdrop lands on the dialog element itself.
        dialog.addEventListener('click', function (e) { if (e.target === dialog) dialog.close(); });
        doc.body.appendChild(dialog);
        dialog.showModal();
    }

    function shell(titleText) {
        var dialog = element('dialog', 'asset-delete-dialog');
        dialog.setAttribute('aria-labelledby', 'asset-delete-dialog-title');
        var title = element('h2', 'asset-delete-dialog__title', titleText);
        title.id = 'asset-delete-dialog-title';
        dialog.appendChild(title);
        return dialog;
    }

    function showLinked(opts, found, resolve) {
        var dialog = shell('Delete "' + opts.name + '"?');
        dialog.appendChild(element('p', 'asset-delete-dialog__count',
            '"' + opts.name + '" is linked from ' + found.count + ' ' + plural(found.count, 'asset', 'assets') + '.'));

        var named = found.referrers.filter(function (r) { return r && typeof r.title === 'string'; });
        if (named.length > 0) {
            var list = element('ul', 'asset-delete-dialog__list');
            named.forEach(function (r) {
                var item = element('li');
                if (isSitePath(r.url)) {
                    var link = element('a', 'asset-delete-dialog__link', r.title);
                    link.setAttribute('href', r.url);
                    link.setAttribute('target', '_blank');
                    link.setAttribute('rel', 'noopener');
                    item.appendChild(link);
                } else {
                    item.textContent = r.title;
                }
                list.appendChild(item);
            });
            dialog.appendChild(list);
        }
        if (found.hidden > 0) {
            dialog.appendChild(element('p', 'asset-delete-dialog__hidden', named.length > 0
                ? 'Plus ' + found.hidden + ' more you can\'t open.'
                : 'You can\'t open ' + (found.hidden === 1 ? 'it' : 'any of them') + ', so ' + (found.hidden === 1 ? 'it is' : 'they are') + ' not listed.'));
        }
        dialog.appendChild(element('p', 'asset-delete-dialog__warning',
            'Only "' + opts.name + '" is deleted. The assets that link to it are kept, and their links will stop working. This can\'t be undone.'));

        var actions = element('div', 'asset-delete-dialog__actions');
        var cancel = button('Cancel', 'btn-secondary');
        var confirm = button('Confirm delete', 'btn-danger');
        cancel.autofocus = true;
        cancel.addEventListener('click', function () { dialog.close('cancel'); });
        confirm.addEventListener('click', function () { dialog.close('confirm'); });
        actions.appendChild(cancel);
        actions.appendChild(confirm);
        dialog.appendChild(actions);
        present(dialog, resolve);
    }

    function showFailed(opts, resolve) {
        var dialog = shell('Could not check the links');
        dialog.appendChild(element('p', 'asset-delete-dialog__count',
            'Could not check which assets link to "' + opts.name + '". Nothing was deleted. Try again in a moment.'));
        var actions = element('div', 'asset-delete-dialog__actions');
        var close = button('Close', 'btn-secondary');
        close.autofocus = true;
        close.addEventListener('click', function () { dialog.close('cancel'); });
        actions.appendChild(close);
        dialog.appendChild(actions);
        present(dialog, resolve);
    }

    var AssetDeleteDialog = {
        confirmDelete: function (opts) {
            return new Promise(function (resolve) {
                check(opts).then(function (found) {
                    if (found.count === 0) { resolve(global.confirm(opts.plainText)); return; }
                    showLinked(opts, found, resolve);
                }, function () {
                    showFailed(opts, resolve);
                });
            });
        }
    };

    global.AssetDeleteDialog = AssetDeleteDialog;
})(window);
