// Copyright 2026 OpenObserve Inc.

import config from "../aws-exports";

export const getPath = () => {
  const pos = window.location.pathname.indexOf("/web/");
  const path =
    window.location.origin == "http://localhost:8081"
      ? pos > -1
        ? "/web/"
        : "/"
      : pos > -1
        ? window.location.pathname.slice(0, pos + 5)
        : "";
  return config.isCloud == "true" ? path : path;
};

export const getImageURL = (image_path: string) => {
  return getPath() + "src/assets/" + image_path;
};

export const mergeRoutes: any = (route1: any, route2: any) => {
  const mergedRoutes = [];

  for (const r1 of route1) {
    const matchingRoute = route2.find((r2: any) => r2.path === r1.path && r2.name === r1.name);

    if (matchingRoute) {
      const mergedChildren = mergeRoutes(r1.children || [], matchingRoute.children || []);
      mergedRoutes.push({
        ...r1,
        children: mergedChildren.length ? mergedChildren : undefined,
      });

      route2 = route2.filter((r2: any) => r2 !== matchingRoute);
    } else {
      mergedRoutes.push({ ...r1 });
    }
  }

  for (const r2 of route2) {
    mergedRoutes.push({ ...r2 });
  }

  return mergedRoutes;
};
