/**
 * Draws the Leaflet map of each [{DataFeed format='map'}] on the page (#1733).
 *
 * DataFeedPlugin writes, for each map,
 *
 *   <div class="datafeed-map">
 *     <div id="datafeed-map-ab12cd" data-datafeed-map data-center-lat="20"
 *          data-center-lon="0" data-zoom="2"></div>
 *     <script type="application/json" class="datafeed-map-data">[...]</script>
 *   </div>
 *
 * and loads this file after the Leaflet tag. The file is the same for every
 * page, so a `script-src 'self'` allows it with no per-response nonce: the
 * rendered HTML is cached and could not carry one (#1705). It replaces an
 * inline script that pasted the points into its own text.
 *
 * Popup text arrives already HTML-escaped by the server; it is not rebuilt here.
 * It may be loaded once per map; a map already bound is skipped.
 */
(function () {
  function num(el, name, fallback) {
    var value = el.getAttribute(name);
    if (value === null || value.trim() === '') return fallback;
    var n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function points(el) {
    var block = el.parentNode && el.parentNode.querySelector('script.datafeed-map-data');
    if (!block) return [];
    try {
      var data = JSON.parse(block.textContent || '[]');
      return Array.isArray(data) ? data : [];
    } catch (e) {
      return [];
    }
  }

  function draw(el, pts) {
    var map = L.map(el.id).setView([num(el, 'data-center-lat', 20), num(el, 'data-center-lon', 0)], num(el, 'data-zoom', 2));
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 18
    }).addTo(map);
    pts.forEach(function (p) {
      L.circleMarker([p.lat, p.lon], {
        radius: p.radius, color: '#e63946', fillColor: '#e63946',
        fillOpacity: 0.6, weight: 1
      }).bindPopup(p.popup).addTo(map);
    });
  }

  function build(el) {
    if (el.getAttribute('data-datafeed-map-bound')) return;
    el.setAttribute('data-datafeed-map-bound', 'true');
    var pts = points(el);
    (function start() {
      if (typeof L === 'undefined') { setTimeout(start, 100); return; }
      draw(el, pts);
    })();
  }

  function init() {
    var maps = document.querySelectorAll('.datafeed-map [data-datafeed-map]');
    for (var i = 0; i < maps.length; i++) build(maps[i]);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
