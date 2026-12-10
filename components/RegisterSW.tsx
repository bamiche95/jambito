"use client";

import { useEffect } from "react";
import { Serwist } from "@serwist/window";
import { wireInstallListeners } from "@/lib/pwa-install";

/**
 * Registers the Serwist service worker (built by `serwist build`).
 * We register manually via `@serwist/window` rather than `SerwistProvider`
 * to avoid the React Compiler runtime dependency.
 */
export default function RegisterSW() {
  useEffect(() => {
    if (typeof window === "undefined") return;
    // Kept in every mode: the install prompt is fired from `beforeinstallprompt`
    // and costs nothing on its own.
    wireInstallListeners(window);

    // Never in development.
    //
    // `npm run dev` runs `serwist build --watch` alongside `next dev`, and that
    // build reads the PRODUCTION `.next` output. Registering its worker while
    // the dev server is serving different, unhashed module URLs meant a
    // previously-installed worker could answer navigations with the cached
    // production document — so `next dev` showed a build that was not the code
    // on disk, and edits appeared not to take effect (or appeared to be applied
    // to the wrong version of a page). Offline support is a production concern;
    // in dev the network is always local and always the truth.
    if (process.env.NODE_ENV === "development") {
      // A worker installed by an earlier visit — to production, or to an earlier
      // run of this same dev server — still controls this origin until it is
      // explicitly unregistered. Tearing it down here is what stops the first
      // load of `next dev` from being yesterday's build; the page that is
      // already on screen stays under its control until the next reload, so one
      // reload after this change is expected. Its Cache Storage entries are
      // deliberately left alone: nothing reads them once the worker is gone, and
      // guessing at cache names is how the wrong cache gets deleted.
      navigator.serviceWorker
        ?.getRegistrations()
        .then((registrations) => {
          for (const registration of registrations) {
            void registration.unregister();
          }
        })
        .catch(() => {
          // Nothing to clean up, or the browser refused. Either way, carry on.
        });
      return;
    }
    if (!("serviceWorker" in navigator)) return;

    const serwist = new Serwist("/sw.js", {
      type: "module",
      scope: "/",
    });
    serwist.register().catch(() => {
      // Registration can fail in unsupported contexts; ignore.
    });
  }, []);

  return null;
}
