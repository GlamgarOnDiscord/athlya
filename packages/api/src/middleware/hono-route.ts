/**
 * Route template of the handler that answered a Hono request, e.g.
 * `/v1/classes/:id`. Hono 5 removed `c.req.routePath`; the matched
 * routes list ends with the final handler, after every middleware.
 * Undefined when only wildcard middleware matched (unknown path).
 */
import { matchedRoutes } from 'hono/route';

import type { Context } from 'hono';

export function handlerRoutePath(c: Context): string | undefined {
  const path = matchedRoutes(c).at(-1)?.path;
  return path === undefined || path.endsWith('*') ? undefined : path;
}
