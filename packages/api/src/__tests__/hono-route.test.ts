import { Hono, type Context, type Next } from 'hono';
import { describe, expect, it } from 'vitest';

import { handlerRoutePath } from '../middleware/hono-route.js';

function appCapturingRoute(): { app: Hono; seen: () => string | undefined } {
  let route: string | undefined;
  const app = new Hono();
  app.use('*', async (c: Context, next: Next) => {
    await next();
    route = handlerRoutePath(c);
  });
  app.use('/v1/*', async (_c, next) => {
    await next();
  });
  app.get('/v1/classes/:id', (c) => c.text('ok'));
  return { app, seen: () => route };
}

describe('handlerRoutePath', () => {
  it('returns the template of the handler that answered, read after next()', async () => {
    const { app, seen } = appCapturingRoute();
    const res = await app.request('/v1/classes/42');
    expect(res.status).toBe(200);
    expect(seen()).toBe('/v1/classes/:id');
  });

  it('returns undefined when only wildcard middleware matched', async () => {
    const { app, seen } = appCapturingRoute();
    const res = await app.request('/v1/unknown');
    expect(res.status).toBe(404);
    expect(seen()).toBeUndefined();
  });
});
