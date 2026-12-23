import type { AnyRouter, RouterOptions } from "@tanstack/react-router";

type ViewTransitionOptions = Exclude<
  NonNullable<RouterOptions<AnyRouter["routeTree"], "never">["defaultViewTransition"]>,
  boolean
>;

// "Stage light" route transitions. Every navigation runs inside document.startViewTransition, and
// this decides which kind of cut it is. styles.css owns the actual motion for each type:
//   tab-forward / tab-back  sideways between the main destinations, following nav order (mirrored in RTL)
//   push / pop              into a detail screen and back out of it
//   rise / sink             into the create flow (record, upload, studio) from below, and back
//   stage                   anything else: the old screen dims, the new one comes up into the light
// The nav bars carry their own view-transition-name, so they hold still while only the content changes.

// Same order as the side nav. The phone's bottom nav is a subset in the same order, so direction
// always matches where the tapped item sits.
const TAB_ORDER = [
  "/",
  "/explore",
  "/competitions",
  "/live",
  "/messages",
  "/notifications",
  "/wallet",
  "/profile",
];
const CREATE_FLOW = new Set(["/record", "/upload", "/studio"]);
const AUTH = new Set(["/login", "/signup", "/welcome"]);

const depth = (path: string) => path.split("/").filter(Boolean).length;
const trim = (path: string) => (path.length > 1 ? path.replace(/\/+$/, "") : path);

export function routeTransitionType(from: string, to: string): string {
  if (AUTH.has(from) || AUTH.has(to)) return "stage";

  const fromCreate = CREATE_FLOW.has(from);
  const toCreate = CREATE_FLOW.has(to);
  if (toCreate && !fromCreate) return "rise";
  if (fromCreate && !toCreate) return "sink";
  if (fromCreate && toCreate) return "push";

  const fromDepth = depth(from);
  const toDepth = depth(to);
  if (toDepth > fromDepth) return "push";
  if (toDepth < fromDepth) return "pop";

  const a = TAB_ORDER.indexOf(from);
  const b = TAB_ORDER.indexOf(to);
  if (a !== -1 && b !== -1) return b > a ? "tab-forward" : "tab-back";
  return "stage";
}

export const routeViewTransition: ViewTransitionOptions = {
  types: ({ fromLocation, toLocation, pathChanged }) => {
    // Search-param and hash changes (typing in a search box, switching a tab kept in the URL) stay
    // in place: animating the whole page for them would feel like lag.
    if (!fromLocation) return false;
    if (!pathChanged) {
      // Studio's editing view lives on the post-take screen's own path (?edit=1), but going in
      // and out of it is a real screen change: into a detail screen and back out.
      const into = (toLocation.search as { edit?: unknown }).edit === 1;
      const outOf = (fromLocation.search as { edit?: unknown }).edit === 1;
      if (trim(toLocation.pathname) === "/studio" && into !== outOf) return [into ? "push" : "pop"];
      return false;
    }
    return [routeTransitionType(trim(fromLocation.pathname), trim(toLocation.pathname))];
  },
};
