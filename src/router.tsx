import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
import { routeViewTransition } from "./lib/view-transitions";

export const getRouter = () => {
  const queryClient = new QueryClient();

  const router = createRouter({
    routeTree,
    context: { queryClient },
    scrollRestoration: true,
    defaultPreloadStaleTime: 0,
    // Every route change is a "stage light" cut; see lib/view-transitions.ts and styles.css.
    defaultViewTransition: routeViewTransition,
  });

  return router;
};
