/**
 * Builds the FullCalendar widget of each [{Calendar}] on the page (#1733).
 *
 * CalendarPlugin writes, for each calendar,
 *
 *   <div class="calendar-container" data-events-url="/api/calendar/events"
 *        data-calendar-view="dayGridMonth" data-calendar-height="650" ...></div>
 *
 * and loads this file after the FullCalendar loader tags. The file is the same
 * for every page, so a `script-src 'self'` allows it with no per-response
 * nonce: the rendered HTML is cached and could not carry one (#1705). It
 * replaces an inline script that pasted the options into its own text.
 *
 * It may be loaded once per calendar; a container already bound is skipped.
 */
(function () {
  function bool(el, name, fallback) {
    var value = el.getAttribute(name);
    return value === null ? fallback : value === 'true';
  }

  function num(el, name, fallback) {
    var value = el.getAttribute(name);
    if (value === null || value.trim() === '') return fallback;
    var n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function build(el) {
    if (el.getAttribute('data-calendar-bound')) return;
    if (!window.FullCalendar) return;
    el.setAttribute('data-calendar-bound', '1');

    var modal = el.getAttribute('data-modal') === 'true';
    var calendarId = el.getAttribute('data-calendar-id') || '';
    var editable = bool(el, 'data-calendar-editable', false);

    var options = {
      initialView: el.getAttribute('data-calendar-view') || 'dayGridMonth',
      height: num(el, 'data-calendar-height', 650),
      editable: editable,
      selectable: editable,
      weekNumbers: bool(el, 'data-calendar-week-numbers', false),
      firstDay: num(el, 'data-calendar-first-day', 0),
      headerToolbar: {
        left: 'prev,next today',
        center: 'title',
        right: 'dayGridMonth,timeGridWeek,timeGridDay,listWeek'
      },
      events: {
        url: el.getAttribute('data-events-url'),
        method: 'GET',
        failure: function () {
          el.insertAdjacentHTML('beforeend',
            '<p class="plugin-error">Calendar: could not load events.</p>');
        }
      },
      eventClick: function (info) {
        if (modal && window.calendarModal) {
          info.jsEvent.preventDefault();
          window.calendarModal.openEdit(info.event);
        } else if (info.event.url) {
          info.jsEvent.preventDefault();
          window.location.href = info.event.url;
        }
      }
    };

    if (modal) {
      options.dateClick = function (info) {
        if (window.calendarModal) window.calendarModal.openCreate(info.dateStr, calendarId);
      };
    }

    new window.FullCalendar.Calendar(el, options).render();
  }

  function buildAll() {
    document.querySelectorAll('.calendar-container[data-events-url]').forEach(build);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', buildAll);
  else buildAll();
})();
