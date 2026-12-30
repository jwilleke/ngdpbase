/**
 * Orphan files list: the Delete button on a file nothing links to (#3319).
 *
 * The App Health page renders each deletable orphan file with a native button carrying
 * data-orphan-file-id and data-orphan-file-name, and no inline handler (CSP, #1704). One delegated
 * click handler asks the link warning (AssetDeleteDialog, #3318) first, then sends the same
 * DELETE /attachments/:id the file picker uses. The server decides who may delete, on that request.
 * Cancel, Escape or a failed link check delete nothing. A refused delete keeps the row and says why.
 */
(function (global) {
    'use strict';

    var doc = global.document;

    function failureText(status) {
        var words = global.AssetDelete && typeof global.AssetDelete.failureText === 'function'
            ? global.AssetDelete.failureText(status)
            : null;
        return words || 'The file could not be deleted.';
    }

    function remove(button) {
        var row = button.closest('li');
        if (row && row.parentNode) row.parentNode.removeChild(row);
    }

    function onClick(event) {
        var target = event.target;
        var button = target && target.closest ? target.closest('button[data-orphan-file-id]') : null;
        if (!button) return;
        var id = button.getAttribute('data-orphan-file-id');
        var name = button.getAttribute('data-orphan-file-name') || id;
        button.disabled = true;
        global.AssetDeleteDialog.confirmDelete({
            type: 'file',
            id: id,
            name: name,
            plainText: 'Delete "' + name + '"? This can\'t be undone.'
        }).then(function (confirmed) {
            if (!confirmed) { button.disabled = false; return null; }
            return global.csrfFetch('/attachments/' + encodeURIComponent(id), { method: 'DELETE', credentials: 'same-origin' })
                .then(function (res) {
                    if (res.ok) { remove(button); return; }
                    button.disabled = false;
                    global.alert(failureText(res.status));
                });
        }).catch(function () {
            button.disabled = false;
            global.alert(failureText(0));
        });
    }

    // One handler per page, however many times this file is loaded.
    if (!doc.orphanFilesBound) {
        doc.orphanFilesBound = true;
        doc.addEventListener('click', onClick);
    }
})(window);
