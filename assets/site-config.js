/* HappyWan Generator — the site's own browser settings.
   NEXT_PUBLIC_BUILD_ENV gates production-only measurement; analyticsTags
   holds the owner's analytics ids, stored once here for the site's
   analytics loader and event helper to read. */
window.SHIPSITE_SITE_CONFIG = {
  NEXT_PUBLIC_BUILD_ENV: "production",
  runtimePrivacy: { analytics: "aggregate" },
  analyticsTags: {
    cloudflare: "71aa155407984085b24342b0dccc1b5f",
    plausible: {
      src: "https://plausible.shipsolo.io/js/script.js",
      domain: "happywangenerator.cc"
    }
  }
};
