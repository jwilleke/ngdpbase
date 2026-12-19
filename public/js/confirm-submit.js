/**
 * Asks before a form submits (#1704). A form carries the question as
 *
 *   <form method="post" data-confirm="Revoke access for ci?">
 *
 * and a submit button may carry its own, so one form can hold two different
 * buttons. On No the submit is cancelled; with no text there is no prompt.
 * The text goes to window.confirm() as text, never as markup.
 *
 * This replaces `onsubmit="return confirm(this.dataset.confirm)"`, an inline
 * handler that a strict script-src blocks (#1489). Loaded once by the page
 * layout (header.ejs); a file, not inline, so it needs no CSP nonce. A
 * type="button" that has its own click listener never submits a form, so it
 * is not asked twice.
 */
(function () {
  document.addEventListener('submit', function (event) {
    var form = event.target;
    var submitter = event.submitter;
    var message = (submitter && submitter.getAttribute && submitter.getAttribute('data-confirm')) ||
      (form && form.getAttribute && form.getAttribute('data-confirm'));
    if (message && !window.confirm(message)) event.preventDefault();
  });
})();
