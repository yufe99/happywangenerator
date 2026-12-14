/* HappyWan Generator — production analytics loader.
   Reads the site's settings (assets/site-config.js) and appends the
   owner's configured analytics tags to document.head on production
   builds only. Each vendor bootstrap is ordinary code here, never
   script text; every URL named in this file is an approved vendor
   endpoint (or the configured Plausible src, read from settings). */
(function () {
  function load() {
    var cfg = window.SHIPSITE_SITE_CONFIG;
    if (!cfg || cfg.NEXT_PUBLIC_BUILD_ENV !== "production") return;
    var tags = cfg.analyticsTags;
    if (!tags) return;

    function addScript(src, attrs) {
      var s = document.createElement("script");
      s.src = src;
      s.async = true;
      if (attrs) {
        for (var key in attrs) {
          if (Object.prototype.hasOwnProperty.call(attrs, key)) {
            s.setAttribute(key, attrs[key]);
          }
        }
      }
      document.head.appendChild(s);
    }

    /* GA4 */
    if (tags.ga4) {
      window.dataLayer = window.dataLayer || [];
      window.gtag = function () { window.dataLayer.push(arguments); };
      window.gtag("js", new Date());
      window.gtag("config", tags.ga4);
      addScript("https://www.googletagmanager.com/gtag/js?id=" + tags.ga4);
    }

    /* Microsoft Clarity */
    if (tags.clarity) {
      window.clarity = window.clarity || function () {
        (window.clarity.q = window.clarity.q || []).push(arguments);
      };
      addScript("https://www.clarity.ms/tag/" + tags.clarity);
    }

    /* Google Tag Manager */
    if (tags.gtm) {
      window.dataLayer = window.dataLayer || [];
      window.dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });
      addScript("https://www.googletagmanager.com/gtm.js?id=" + tags.gtm);
    }

    /* Cloudflare Web Analytics */
    if (tags.cloudflare) {
      addScript("https://static.cloudflareinsights.com/beacon.min.js", {
        "data-cf-beacon": JSON.stringify({ token: tags.cloudflare })
      });
    }

    /* Plausible — src read from the settings, never written here */
    if (tags.plausible && tags.plausible.src && tags.plausible.domain) {
      addScript(tags.plausible.src, { "data-domain": tags.plausible.domain });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", load);
  } else {
    load();
  }
})();
