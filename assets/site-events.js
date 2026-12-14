/* HappyWan Generator — shared site events helper.
   Sends page_view once per page load and exposes track() so the site's
   own code reports existing key events at their real occurrence points.
   Follows the site's measurement mode: aggregate by default — every
   event is an anonymous count, no sid, nothing kept in the browser. */
(function () {
  var cfg = window.SHIPSITE_SITE_CONFIG || {};
  var mode = (cfg.runtimePrivacy && cfg.runtimePrivacy.analytics) || "aggregate";
  var production = cfg.NEXT_PUBLIC_BUILD_ENV === "production";
  var ENDPOINT = "/api/_site/events";
  var pageViewSent = false;

  function pagePath() {
    return location.pathname + location.search;
  }

  function isEntrance() {
    var nav = (performance.getEntriesByType && performance.getEntriesByType("navigation"))[0];
    var ref = document.referrer || "";
    var refHost = "";
    if (ref) {
      try { refHost = new URL(ref).hostname; } catch (e) { refHost = ""; }
    }
    return (!ref || (refHost && refHost !== location.hostname)) && (!nav || nav.type !== "reload");
  }

  function entranceProps() {
    var props = { entrance: true };
    var ref = document.referrer || "";
    if (ref) {
      try {
        var host = new URL(ref).hostname;
        if (host && host !== location.hostname) props.referrer = host;
      } catch (e) {}
    }
    try {
      var utm = new URL(location.href).searchParams.get("utm_source");
      if (utm) props.utm_source = utm;
    } catch (e) {}
    return props;
  }

  function post(body) {
    var payload = JSON.stringify(body);
    if (navigator.sendBeacon) {
      navigator.sendBeacon(ENDPOINT, new Blob([payload], { type: "application/json" }));
    } else {
      fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true
      }).catch(function () {});
    }
  }

  function report(name, props) {
    props = props || {};
    if (mode === "none") return;
    /* 1. in-memory queue — preview and production */
    (window.__shipsiteEvents = window.__shipsiteEvents || []).push({
      name: name,
      path: pagePath(),
      at: new Date().toISOString()
    });
    /* 2. analytics platforms — production only */
    if (production) {
      if (typeof window.gtag === "function") window.gtag("event", name, props);
      if (typeof window.plausible === "function") window.plausible(name, { props: props });
      if (typeof window.clarity === "function") {
        window.clarity("event", name);
        window.clarity("set", "funnel_step", name);
      }
    }
    /* 3. the site's own Worker keeps it */
    post({ name: name, path: pagePath(), props: props, sid: "" });
  }

  /* The one shared helper the site's code calls at real occurrence points. */
  window.shipsiteTrack = function (name, props) {
    report(name, props);
  };

  /* export on a press of a download link or a marked export control */
  document.addEventListener("click", function (e) {
    var t = e.target;
    while (t && t.nodeType === 1 && t !== document.body) {
      if (t.tagName === "A" && (t.hasAttribute("download") || t.hasAttribute("data-shipsite-export"))) {
        report("export", {});
        return;
      }
      t = t.parentNode;
    }
  });

  function init() {
    if (pageViewSent) return;
    pageViewSent = true;
    report("page_view", isEntrance() ? entranceProps() : {});
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
