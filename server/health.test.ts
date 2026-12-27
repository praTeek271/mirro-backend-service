import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isHealthComponentName,
  runComponentHealthCheck,
  runHealthChecks,
  type HealthDependencies,
} from './health.ts';

function createDependencies(dbConnected = true, dbPing = true, aiEnabled = true): HealthDependencies {
  return {
    persistence: {
      getStatus: () => ({
        dbMode: dbConnected ? 'mongo' : 'offline',
        dbConnected,
        dbName: 'mirro',
        dbReason: dbConnected ? null : 'Test database unavailable.',
      }),
      ping: async () => dbPing,
    },
    store: {
      users: new Map(),
      workspaces: new Map(),
      boards: new Map(),
      memberships: new Map(),
      shareLinks: new Map(),
      comments: new Map(),
      notifications: new Map(),
    },
    aiEnabled,
    aiModel: 'test-model',
    roomCount: 0,
  };
}

test('reports ok when database, store, Yjs, and AI are healthy', async () => {
  const response = await runHealthChecks(createDependencies(true, true, true));

  assert.equal(response.status, 'ok');
  assert.deepEqual(response.failures, []);
  assert.deepEqual(response.warnings, []);
  assert.equal(response.checks?.every((check) => check.status === 'pass'), true);
});

test('reports database failure and degrades HTTP health status', async () => {
  const response = await runHealthChecks(createDependencies(false, false, true));

  assert.equal(response.status, 'error');
  assert.equal(response.dbConnected, false);
  assert.equal(response.failures?.some((failure) => failure.startsWith('database:')), true);
});

test('reports AI as an advisory warning when credentials are absent', async () => {
  const response = await runHealthChecks(createDependencies(true, true, false));

  assert.equal(response.status, 'degraded');
  assert.equal(response.failures?.length, 0);
  assert.equal(response.warnings?.some((warning) => warning.startsWith('ai:')), true);
});

test('reports a live database ping failure even if connection state was previously true', async () => {
  const response = await runHealthChecks(createDependencies(true, false, true));

  assert.equal(response.status, 'error');
  assert.equal(response.failures?.some((failure) => failure.startsWith('database:')), true);
});

test('runs isolated database, store, Yjs, AI, and process checks', async () => {
  const dependencies = createDependencies(true, true, true);

  for (const name of ['database', 'store', 'yjs', 'ai', 'process'] as const) {
    const check = await runComponentHealthCheck(name, dependencies);
    assert.equal(check.name, name);
    assert.equal(['pass', 'warn', 'fail'].includes(check.status), true);
  }
});

test('validates supported health component names', () => {
  assert.equal(isHealthComponentName('ai'), true);
  assert.equal(isHealthComponentName('database'), true);
  assert.equal(isHealthComponentName('unknown'), false);
});
