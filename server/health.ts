import * as Y from 'yjs';
import type {
  HealthCheckResult,
  HealthComponentName,
  HealthResponse,
} from '../shared/types.ts';

export interface HealthDependencies {
  persistence: {
    getStatus(): { dbMode: 'mongo' | 'offline'; dbConnected: boolean; dbName: string; dbReason: string | null };
    ping(): Promise<boolean>;
  };
  store: {
    users: Map<unknown, unknown>;
    workspaces: Map<unknown, unknown>;
    boards: Map<unknown, unknown>;
    memberships: Map<unknown, unknown>;
    shareLinks: Map<unknown, unknown>;
    comments: Map<unknown, unknown>;
    notifications: Map<unknown, unknown>;
  };
  aiEnabled: boolean;
  aiModel?: string;
  roomCount: number;
}

function elapsed(start: number): number {
  return Number((performance.now() - start).toFixed(2));
}

async function checkDatabase(dependencies: HealthDependencies): Promise<HealthCheckResult> {
  const started = performance.now();
  const status = dependencies.persistence.getStatus();

  if (!status.dbConnected) {
    return {
      name: 'database',
      status: 'fail',
      latencyMs: elapsed(started),
      message: status.dbReason || 'MongoDB is disconnected.',
      details: { mode: status.dbMode, name: status.dbName, connected: false, ping: false, reason: status.dbReason },
    };
  }

  const pinged = await dependencies.persistence.ping();
  if (!pinged) {
    return {
      name: 'database',
      status: 'fail',
      latencyMs: elapsed(started),
      message: 'MongoDB is connected in process state but a live ping failed.',
      details: { mode: status.dbMode, name: status.dbName, connected: true, ping: false, reason: status.dbReason },
    };
  }

  return {
    name: 'database',
    status: 'pass',
    latencyMs: elapsed(started),
    message: `Connected to ${status.dbName}.`,
    details: { mode: status.dbMode, name: status.dbName, connected: true, ping: true, reason: null },
  };
}

function checkStore(dependencies: HealthDependencies): HealthCheckResult {
  const started = performance.now();
  const collections = [
    dependencies.store.users,
    dependencies.store.workspaces,
    dependencies.store.boards,
    dependencies.store.memberships,
    dependencies.store.shareLinks,
    dependencies.store.comments,
    dependencies.store.notifications,
  ];

  if (collections.some((collection) => !(collection instanceof Map))) {
    return {
      name: 'store',
      status: 'fail',
      latencyMs: elapsed(started),
      message: 'The in-memory store has an invalid collection.',
      details: {
        users: dependencies.store.users instanceof Map,
        workspaces: dependencies.store.workspaces instanceof Map,
        boards: dependencies.store.boards instanceof Map,
        memberships: dependencies.store.memberships instanceof Map,
        shareLinks: dependencies.store.shareLinks instanceof Map,
        comments: dependencies.store.comments instanceof Map,
        notifications: dependencies.store.notifications instanceof Map,
      },
    };
  }

  return {
    name: 'store',
    status: 'pass',
    latencyMs: elapsed(started),
    message: `${dependencies.store.boards.size} boards and ${dependencies.store.users.size} users loaded.`,
    details: {
      users: dependencies.store.users.size,
      workspaces: dependencies.store.workspaces.size,
      boards: dependencies.store.boards.size,
      memberships: dependencies.store.memberships.size,
      shareLinks: dependencies.store.shareLinks.size,
      comments: dependencies.store.comments.size,
      notifications: dependencies.store.notifications.size,
    },
  };
}

function checkYjs(dependencies: HealthDependencies): HealthCheckResult {
  const started = performance.now();
  try {
    const source = new Y.Doc();
    const target = new Y.Doc();
    const sourceObjects = source.getMap<Y.Map<unknown>>('objects');
    const object = new Y.Map<unknown>();
    object.set('id', 'health-check');
    sourceObjects.set('health-check', object);

    Y.applyUpdate(target, Y.encodeStateAsUpdate(source));
    const targetObject = target.getMap<Y.Map<unknown>>('objects').get('health-check');
    if (targetObject?.get('id') !== 'health-check') {
      throw new Error('Yjs update round-trip did not preserve the test object');
    }

    source.destroy();
    target.destroy();
    return {
      name: 'yjs',
      status: 'pass',
      latencyMs: elapsed(started),
      message: `Y.Doc sync test passed with ${dependencies.roomCount} active room(s).`,
      details: { roundTrip: true, activeRooms: dependencies.roomCount, testObjectId: 'health-check' },
    };
  } catch (err) {
    return {
      name: 'yjs',
      status: 'fail',
      latencyMs: elapsed(started),
      message: err instanceof Error ? err.message : 'Yjs CRDT test failed.',
      details: {
        roundTrip: false,
        activeRooms: dependencies.roomCount,
        error: err instanceof Error ? err.message : 'Yjs CRDT test failed.',
      },
    };
  }
}

function checkAi(dependencies: HealthDependencies): HealthCheckResult {
  const started = performance.now();
  if (!dependencies.aiEnabled) {
    return {
      name: 'ai',
      status: 'warn',
      latencyMs: elapsed(started),
      message: 'GEMINI_API_KEY is not configured; AI features are disabled.',
      details: {
        configured: false,
        requiredEnvironmentVariable: 'GEMINI_API_KEY',
        model: dependencies.aiModel || null,
      },
    };
  }
  return {
    name: 'ai',
    status: 'pass',
    latencyMs: elapsed(started),
    message: 'AI credentials are configured.',
    details: {
      configured: true,
      model: dependencies.aiModel || null,
    },
  };
}

function checkProcess(): HealthCheckResult {
  const started = performance.now();
  const uptimeSeconds = Math.round(process.uptime());
  const memory = process.memoryUsage();
  const heapUsedMb = Math.round(memory.heapUsed / 1024 / 1024);
  return {
    name: 'process',
    status: 'pass',
    latencyMs: elapsed(started),
    message: `Running for ${uptimeSeconds}s with ${heapUsedMb} MB heap in use.`,
    details: {
      uptimeSeconds,
      pid: process.pid,
      nodeVersion: process.version,
      platform: process.platform,
      heapUsedMb,
      heapTotalMb: Math.round(memory.heapTotal / 1024 / 1024),
      rssMb: Math.round(memory.rss / 1024 / 1024),
    },
  };
}

export const HEALTH_COMPONENT_NAMES = ['database', 'store', 'yjs', 'ai', 'process'] as const;

export function isHealthComponentName(value: string): value is HealthComponentName {
  return (HEALTH_COMPONENT_NAMES as readonly string[]).includes(value);
}

export async function runComponentHealthCheck(
  name: HealthComponentName,
  dependencies: HealthDependencies,
): Promise<HealthCheckResult> {
  switch (name) {
    case 'database':
      return checkDatabase(dependencies);
    case 'store':
      return checkStore(dependencies);
    case 'yjs':
      return checkYjs(dependencies);
    case 'ai':
      return checkAi(dependencies);
    case 'process':
      return checkProcess();
  }
}

export async function runHealthChecks(dependencies: HealthDependencies): Promise<HealthResponse> {
  const [database] = await Promise.all([checkDatabase(dependencies)]);
  const checks = [
    database,
    checkStore(dependencies),
    checkYjs(dependencies),
    checkAi(dependencies),
    checkProcess(),
  ];

  const failures = checks
    .filter((check) => check.status === 'fail')
    .map((check) => `${check.name}: ${check.message ?? 'Failed'}`);
  const warnings = checks
    .filter((check) => check.status === 'warn')
    .map((check) => `${check.name}: ${check.message ?? 'Warning'}`);

  const status = failures.length > 0 ? 'error' : warnings.length > 0 ? 'degraded' : 'ok';
  const persistenceStatus = dependencies.persistence.getStatus();

  return {
    status,
    dbMode: persistenceStatus.dbMode,
    dbConnected: persistenceStatus.dbConnected,
    dbReason: persistenceStatus.dbReason,
    timestamp: new Date().toISOString(),
    checks,
    failures,
    warnings,
  };
}
