import test from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { apiRoutes } from '../routes/api.js';
import { bodySchemas } from '../routes/api/bodySchemas.js';
import { AppDatabase } from '../db/database.js';
import type { MigrationEngine } from '../services/migration/migrationEngine.js';
import { AlertService } from '../services/notifications/alertService.js';

const TOKEN = 'body-schema-token';

/** The POST and PUT routes whose body no schema of `bodySchemas` checks. */
const WITHOUT_BODY_SCHEMA = [
  // The handler checks the body itself.
  'POST /integrations/apply', 'POST /integrations/apply/dry-run', 'POST /integrations/import', 'POST /integrations/import/external',
  'POST /login', 'PUT /connections/:id',
  // The handler reads no body.
  'POST /backups', 'POST /connections/:id/test', 'POST /integrations/:id/metadata-check', 'POST /integrations/:id/poll', 'POST /integrations/:id/resync',
  'POST /logout', 'POST /migration/cancel/:id', 'POST /migration/clear', 'POST /migration/pause/:id', 'POST /migration/resume/:id',
  'POST /migration/retry-failed/:id', 'POST /migration/tasks/:id/delete', 'POST /notifications/:id/test', 'POST /notifications/discard',
  'POST /notifications/test', 'POST /queue/:id/retry', 'POST /queue/retry-all', 'POST /settings/maintenance/windows/:id/end'
];

test('every POST and PUT route has its body checked by a schema or is listed without one, and every schema belongs to a route', async t => {
  const prior = { management: process.env.MANAGEMENT_API_TOKEN, insecure: process.env.ALLOW_INSECURE_LOCAL };
  process.env.MANAGEMENT_API_TOKEN = TOKEN;
  process.env.ALLOW_INSECURE_LOCAL = 'false';
  const app = Fastify();
  const db = new AppDatabase(':memory:');
  t.after(async () => {
    await app.close();
    db.close();
    for (const [name, value] of [['MANAGEMENT_API_TOKEN', prior.management], ['ALLOW_INSECURE_LOCAL', prior.insecure]]) {
      if (value === undefined) delete process.env[name!];
      else process.env[name!] = value;
    }
  });
  const routes: Array<{ name: string; method: string; path: string }> = [];
  app.addHook('onRoute', route => {
    const path = route.url.replace(/^\/api/, '');
    for (const method of [route.method].flat()) routes.push({ name: `${method} ${path}`, method, path });
  });
  await app.register(apiRoutes, { prefix: '/api', db, migrationEngine: {} as MigrationEngine, alertService: new AlertService(db) });
  await app.ready();

  // No DELETE route takes a body.
  const withBody = routes.filter(route => !['GET', 'HEAD', 'OPTIONS', 'DELETE'].includes(route.method));
  const checked = withBody.filter(route => route.path in bodySchemas);
  assert.deepEqual(withBody.filter(route => !checked.includes(route)).map(route => route.name).sort(), [...WITHOUT_BODY_SCHEMA].sort(),
    'add a schema under the path of the route to bodySchemas in src/routes/api/bodySchemas.ts, or the route to WITHOUT_BODY_SCHEMA');
  assert.deepEqual(Object.keys(bodySchemas).filter(path => !checked.some(route => route.path === path)), [], 'a key that names no route checks nothing');

  // No schema accepts a list, so this shows that the hook applies each of them to its route.
  for (const { name, method, path } of checked) {
    const response = await app.inject({ method: method as 'POST' | 'PUT', url: `/api${path.replace(/:\w+/g, 'x')}`, headers: { authorization: `Bearer ${TOKEN}` }, payload: [] });
    assert.equal(response.statusCode, 400, name);
    assert.equal(response.json().error, 'Invalid request body', name);
  }
});
