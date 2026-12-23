import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
import { routeViewTransition } from "./lib/view-transitions";
import i18n, { loadLanguage } from "./lib/i18n";

export const getRouter = () => {
  const queryClient = new QueryClient();

  const router = createRouter({
    routeTree,
    context: { queryClient },
    scrollRestoration: true,
    defaultPreloadStaleTime: 0,
    // Every route change is a "stage light" cut; see lib/view-transitions.ts and styles.css.
    defaultViewTransition: routeViewTransition,
    // Awaited before the first client render: the server rendered the page in its language, so
    // that language's text (fetched on demand, see loadLanguage) must be here before hydrating.
    hydrate: () => loadLanguage(i18n.language),
  });

  return router;
};
