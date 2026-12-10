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

  it('ignores wildcard middleware registered after the handler', async () => {
    const { app, seen } = appCapturingRoute();
    const admin = new Hono();
    admin.use('*', async (_c, next) => {
      await next();
    });
    admin.get('/stats', (c) => c.text('stats'));
    app.route('/v1/admin', admin);
    app.use('/v1/*', async (_c, next) => {
      await next();
    });

    const res = await app.request('/v1/classes/7');
    expect(res.status).toBe(200);
    expect(seen()).toBe('/v1/classes/:id');
  });
});
