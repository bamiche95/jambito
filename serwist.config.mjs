import { serwist } from "@serwist/next/config";

/**
 * Serwist "configurator mode" — Turbopack-compatible service worker build.
 *
 * Run via `serwist build` (see package.json scripts) which bundles `app/sw.ts`
 * into `public/sw.js` and injects the precache manifest after Next.js has
 * prerendered all routes.
 */
export default serwist({
  swSrc: "app/sw.ts",
  swDest: "public/sw.js",
  precachePrerendered: true,
  /*
   * The syllabus tree prerenders ~756 pages (index + exam + 25 subjects + 729
   * topics). Precaching them would add megabytes to `sw.js` and to every
   * install for reference content students read once, so keep them out of the
   * precache. They still hit the network normally and are picked up by the
   * defaultCache NetworkFirst document strategy after the first visit.
   *
   * `/admin` and `/blog` are excluded for a different reason: freshness is not
   * the worker's call. The dashboard must always be the build that is deployed
   * right now — a staff screen running yesterday's bundle is indistinguishable
   * from a bug in today's code (the title and excerpt fields appeared "inert"
   * because the browser was executing a precached, older dashboard document and
   * its chunk files). `/blog` is ISR-owned: `revalidatePath` in
   * app/api/admin/blog/route.js is how a published post appears, and that
   * signal never reaches a client being served a precached copy of the index,
   * so a new post stayed invisible to returning visitors until the next deploy.
   * Both are now NetworkOnly in app/sw.ts.
   */
  globIgnores: [
    ".next/server/app/syllabus.html",
    ".next/server/app/syllabus/**",
    ".next/server/app/admin.html",
    ".next/server/app/admin/**",
    ".next/server/app/blog.html",
    ".next/server/app/blog/**",
  ],
});
