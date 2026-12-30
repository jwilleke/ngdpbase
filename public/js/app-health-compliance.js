/**
 * App Health page-file compliance selection & bulk Convert to NCM (#1494).
 *
 * Delegated listeners only (zero inline handlers; CSP, #1704) and native
 * <dialog> + <details>/<summary> for mobile-first HTML5 (#3309).
 *
 * Flow:
 *   1. Select individual rows or "Select all".
 *   2. Click "Convert to NCM" -> POST /admin/convert/bulk/preview (writes nothing)
 *      -> shows per-page preview summary inside native <dialog>.
 *   3. Click "Apply" -> POST /admin/convert/bulk/execute -> updates rows & closes.
 *   4. Cancel or Escape closes the dialog without writing.
 */
(function (global) {
    'use strict';

    var doc = global.document;

    function rowBoxes(section) {
        return Array.prototype.slice.call(section.querySelectorAll('input[type="checkbox"][data-compliance-page]'));
    }

    function selectedPages(section) {
        return rowBoxes(section)
            .filter(function (cb) { return cb.checked && !cb.disabled; })
            .map(function (cb) { return cb.getAttribute('data-compliance-page'); })
            .filter(Boolean);
    }

    function syncControls(section) {
        var boxes = rowBoxes(section);
        var checked = boxes.filter(function (cb) { return cb.checked && !cb.disabled; });
        var selectAll = section.querySelector('input[type="checkbox"][data-compliance-select-all]');
        var btn = section.querySelector('button[data-compliance-convert]');
        if (selectAll) {
            selectAll.checked = boxes.length > 0 && checked.length === boxes.length;
            selectAll.indeterminate = checked.length > 0 && checked.length < boxes.length;
        }
        if (btn) {
            btn.disabled = checked.length === 0;
            btn.textContent = checked.length > 0
                ? 'Convert to NCM (' + checked.length + ')'
                : 'Convert to NCM';
        }
    }

    function renderPreview(bodyEl, results) {
        bodyEl.textContent = '';
        if (!results || results.length === 0) {
            var empty = doc.createElement('p');
            empty.textContent = 'No pages selected.';
            bodyEl.appendChild(empty);
            return;
        }
        results.forEach(function (item) {
            var details = doc.createElement('details');
            details.className = 'app-health-preview-item';
            if (item.changed || item.error) details.open = true;

            var summary = doc.createElement('summary');
            var label = item.page + ' — ';
            if (item.status === 'would-change') label += 'will update';
            else if (item.status === 'unchanged') label += 'no changes needed';
            else if (item.status === 'forbidden') label += 'skipped (not permitted)';
            else if (item.status === 'not-found') label += 'not found';
            else label += 'error';
            summary.textContent = label;
            details.appendChild(summary);

            if (item.error) {
                var errP = doc.createElement('p');
                errP.className = 'error';
                errP.textContent = item.error;
                details.appendChild(errP);
            } else {
                var list = doc.createElement('ul');
                var fixes = item.fixes || [];
                var warnings = item.warnings || [];
                if (fixes.length === 0 && warnings.length === 0) {
                    var li0 = doc.createElement('li');
                    li0.textContent = item.changed ? 'Frontmatter / NCM normalization updates.' : 'No changes.';
                    list.appendChild(li0);
                } else {
                    fixes.forEach(function (f) {
                        var li = doc.createElement('li');
                        li.textContent = (f.summary || f.step) + (f.step ? ' (' + f.step + ')' : '');
                        list.appendChild(li);
                    });
                    warnings.forEach(function (w) {
                        var li = doc.createElement('li');
                        li.textContent = String(w);
                        list.appendChild(li);
                    });
                }
                details.appendChild(list);
            }
            bodyEl.appendChild(details);
        });
    }

    function openDialog(dialog) {
        if (typeof dialog.showModal === 'function') {
            if (!dialog.open) dialog.showModal();
        } else {
            dialog.setAttribute('open', '');
        }
    }

    function closeDialog(dialog) {
        if (typeof dialog.close === 'function') {
            if (dialog.open) dialog.close();
        } else {
            dialog.removeAttribute('open');
        }
    }

    function onChange(event) {
        var target = event.target;
        if (!target || !target.closest) return;
        var section = target.closest('[data-app-health-compliance]');
        if (!section) return;

        if (target.matches('input[type="checkbox"][data-compliance-select-all]')) {
            var checked = !!target.checked;
            rowBoxes(section).forEach(function (cb) {
                if (!cb.disabled) cb.checked = checked;
            });
            syncControls(section);
            return;
        }
        if (target.matches('input[type="checkbox"][data-compliance-page]')) {
            syncControls(section);
        }
    }

    function onClick(event) {
        var target = event.target;
        if (!target || !target.closest) return;

        var convertBtn = target.closest('button[data-compliance-convert]');
        if (convertBtn) {
            var section = convertBtn.closest('[data-app-health-compliance]');
            if (!section) return;
            var pages = selectedPages(section);
            if (pages.length === 0) return;

            var dialog = section.querySelector('dialog[data-compliance-dialog]');
            var bodyEl = dialog ? dialog.querySelector('[data-compliance-preview-body]') : null;
            var applyBtn = dialog ? dialog.querySelector('button[data-compliance-apply]') : null;
            if (!dialog || !bodyEl || !applyBtn) return;

            convertBtn.disabled = true;
            convertBtn.textContent = 'Previewing…';
            global.csrfFetch('/admin/convert/bulk/preview', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pages: pages })
            }).then(function (res) {
                return res.json().then(function (data) { return { ok: res.ok, data: data }; });
            }).then(function (resp) {
                syncControls(section);
                if (!resp.ok || !resp.data || !resp.data.success) {
                    global.alert((resp.data && resp.data.error) || 'Could not preview conversion.');
                    return;
                }
                renderPreview(bodyEl, resp.data.results || []);
                var convertiblePages = (resp.data.results || [])
                    .filter(function (r) { return r.status === 'would-change'; })
                    .map(function (r) { return r.page; });
                dialog.dataset.pendingPages = JSON.stringify(convertiblePages);
                applyBtn.disabled = convertiblePages.length === 0;
                applyBtn.textContent = convertiblePages.length > 0
                    ? 'Apply (' + convertiblePages.length + ')'
                    : 'Nothing to apply';
                openDialog(dialog);
            }).catch(function () {
                syncControls(section);
                global.alert('Could not preview conversion.');
            });
            return;
        }

        var cancelBtn = target.closest('button[data-compliance-cancel]');
        if (cancelBtn) {
            var cancelDialog = cancelBtn.closest('dialog[data-compliance-dialog]');
            if (cancelDialog) closeDialog(cancelDialog);
            return;
        }

        var applyBtnEl = target.closest('button[data-compliance-apply]');
        if (applyBtnEl) {
            var applyDialog = applyBtnEl.closest('dialog[data-compliance-dialog]');
            var applySection = applyBtnEl.closest('[data-app-health-compliance]');
            if (!applyDialog || !applySection) return;
            var pending = [];
            try { pending = JSON.parse(applyDialog.dataset.pendingPages || '[]'); } catch { pending = []; }
            if (pending.length === 0) {
                closeDialog(applyDialog);
                return;
            }
            applyBtnEl.disabled = true;
            applyBtnEl.textContent = 'Converting…';
            global.csrfFetch('/admin/convert/bulk/execute', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ pages: pending })
            }).then(function (res) {
                return res.json().then(function (data) { return { ok: res.ok, data: data }; });
            }).then(function (resp) {
                if (!resp.ok || !resp.data || !resp.data.success) {
                    applyBtnEl.disabled = false;
                    applyBtnEl.textContent = 'Apply (' + pending.length + ')';
                    global.alert((resp.data && resp.data.error) || 'Could not apply conversion.');
                    return;
                }
                var convertedSet = {};
                (resp.data.results || []).forEach(function (r) {
                    if (r.status === 'converted') convertedSet[r.page] = true;
                });
                rowBoxes(applySection).forEach(function (cb) {
                    var name = cb.getAttribute('data-compliance-page');
                    if (name && convertedSet[name]) {
                        cb.checked = false;
                        cb.disabled = true;
                        var row = cb.closest('li');
                        if (row) row.classList.add('app-health-compliance-done');
                    }
                });
                syncControls(applySection);
                closeDialog(applyDialog);
            }).catch(function () {
                applyBtnEl.disabled = false;
                applyBtnEl.textContent = 'Apply (' + pending.length + ')';
                global.alert('Could not apply conversion.');
            });
        }
    }

    if (!doc.appHealthComplianceBound) {
        doc.appHealthComplianceBound = true;
        doc.addEventListener('change', onChange);
        doc.addEventListener('click', onClick);
    }
})(window);
