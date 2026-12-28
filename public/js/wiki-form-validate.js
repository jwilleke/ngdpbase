/**
 * Bootstrap validation feedback for wiki forms (#1733).
 *
 * WikiFormHandler writes <form class="wiki-form" data-wiki-form> for
 * [{FormOpen}] (a custom class= replaces wiki-form but keeps the data-wiki-form
 * marker) and loads this file after each [{FormClose}]. The file is the same for
 * every page, so a `script-src 'self'` allows it with no per-response nonce: the
 * rendered HTML is cached and could not carry one (#1705). It replaces an inline
 * script that re-bound every form once per [{FormClose}].
 *
 * A form is bound once, so the tag repeating on a page with several forms, or the
 * file running again, adds no second listener.
 */
(function () {
  function bind() {
    document.querySelectorAll('form.wiki-form, form[data-wiki-form]').forEach(function (form) {
      if (form.hasAttribute('data-wiki-form-bound')) return;
      form.setAttribute('data-wiki-form-bound', '1');
      form.addEventListener('submit', function (e) {
        if (!form.checkValidity()) {
          e.preventDefault();
          e.stopPropagation();
        }
        form.classList.add('was-validated');
      });
    });
  }
  if (document.readyState !== 'loading') bind();
  else document.addEventListener('DOMContentLoaded', bind);
})();
