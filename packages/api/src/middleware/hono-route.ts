/**
 * Route template of the handler that answered a Hono request, e.g.
 * `/v1/classes/:id`. Hono 5 removed `c.req.routePath`. The matched
 * routes list is in registration order, so a sub-router's `*`
 * middleware mounted later can follow the handler: take the last
 * non-wildcard entry. Undefined when only wildcard middleware matched
 * (unknown path).
 */
import { matchedRoutes } from 'hono/route';

import type { Context } from 'hono';

export function handlerRoutePath(c: Context): string | undefined {
  return matchedRoutes(c)
    .map((route) => route.path)
    .filter((path) => !path.endsWith('*'))
    .at(-1);
}
