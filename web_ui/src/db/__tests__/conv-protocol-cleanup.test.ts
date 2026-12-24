import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LEGACY_CONV_MIGRATION_DONE_KEY,
  PROFILE_KEY,
  PROFILE_SECRET_KEY,
} from '../../lib/storage/persisted-keys';

let sequence = 0;
const VALID_PROFILE_SECRET = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
const allOpened: Array<InstanceType<typeof import('../index').DocQADatabase>> = [];

function nextPrefix(): string {
  sequence += 1;
  return `c${String(sequence).padStart(7, '0')}`;
}

function conversation(id: string) {
  return {
    id,
    title: id,
    messages: [],
    createdAt: 1,
    updatedAt: 1,
    mode: 'wllama' as const,
    modelUsed: 'test',
  };
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error(`delete blocked for ${name}`));
  });
}

async function freshAdoptionContext(): Promise<{
  index: typeof import('../index');
  convProtocol: typeof import('../conv-protocol');
  active: string;
  target: string;
}> {
  localStorage.clear();
  const active = nextPrefix();
  const target = nextPrefix();
  localStorage.setItem(PROFILE_KEY, active);
  localStorage.setItem(PROFILE_SECRET_KEY, JSON.stringify({
    [active]: VALID_PROFILE_SECRET,
    [target]: VALID_PROFILE_SECRET,
  }));
  localStorage.removeItem(LEGACY_CONV_MIGRATION_DONE_KEY);
  vi.resetModules();
  const index = await import('../index');
  const convProtocol = await import('../conv-protocol');
  allOpened.push(index.db);
  return { index, convProtocol, active, target };
}

async function seedLegacy(
  index: typeof import('../index'),
  id: string,
  claim?: { target: string; phase: 'copying' | 'done' },
): Promise<void> {
  const legacy = new index.DocQADatabase(index.LEGACY_CONVERSATIONS_DB_NAME);
  await legacy.conversations.add(conversation(id) as never);
  if (claim !== undefined) {
    await legacy.meta.put({ key: 'legacy-adopt-claim', value: claim });
  }
  legacy.close();
}

type DatabaseClass = typeof import('../index').DocQADatabase;
type DatabaseInstance = InstanceType<DatabaseClass>;

function trackConnections(
  DocQADatabase: DatabaseClass,
  failOpenFor?: string,
  failOnCall = 1,
): { opened: DatabaseInstance[]; closed: DatabaseInstance[] } {
  const opened: DatabaseInstance[] = [];
  const closed: DatabaseInstance[] = [];
  const openCounts = new Map<string, number>();
  const originalOpen = DocQADatabase.prototype.open;
  const originalClose = DocQADatabase.prototype.close;
  vi.spyOn(DocQADatabase.prototype, 'open').mockImplementation(function (this: DatabaseInstance) {
    opened.push(this);
    allOpened.push(this);
    const count = (openCounts.get(this.name) ?? 0) + 1;
    openCounts.set(this.name, count);
    if (this.name === failOpenFor && count === failOnCall) {
      return Promise.reject(new Error(`injected open failure for ${this.name}`)) as never;
    }
    return originalOpen.call(this);
  });
  vi.spyOn(DocQADatabase.prototype, 'close').mockImplementation(function (this: DatabaseInstance) {
    closed.push(this);
    return originalClose.call(this);
  });
  return { opened, closed };
}

function expectAdoptionConnectionsClosed(closed: DatabaseInstance[], target: string): void {
  const closedNames = closed.map((connection) => connection.name);
  expect(closedNames).toContain('docqa_conversations');
  expect(closedNames).toContain(`${target}-doc-qa-conversations`);
}

beforeEach(async () => {
  localStorage.clear();
  await deleteDatabase('docqa_conversations');
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const connection of allOpened.splice(0)) connection.close();
  vi.resetModules();
  localStorage.clear();
  await deleteDatabase('docqa_conversations');
});

describe('adoptLegacyConversations connection cleanup', () => {
  it('closes the legacy and non-singleton profile connections after success', async () => {
    const { index, convProtocol, target } = await freshAdoptionContext();
    await seedLegacy(index, 'cleanup-success');
    const { closed } = trackConnections(index.DocQADatabase);

    await expect(convProtocol.adoptLegacyConversations(target)).resolves.toEqual({ outcome: 'adopted', count: 1 });
    expectAdoptionConnectionsClosed(closed, target);
  });

  it('closes both connections after an ownership refusal', async () => {
    const { index, convProtocol, target } = await freshAdoptionContext();
    const other = nextPrefix();
    await seedLegacy(index, 'cleanup-refusal', { target: other, phase: 'copying' });
    const { closed } = trackConnections(index.DocQADatabase);

    await expect(convProtocol.adoptLegacyConversations(target)).resolves.toMatchObject({
      outcome: 'refused',
      reason: 'in-flight',
      inFlightTarget: other,
    });
    expectAdoptionConnectionsClosed(closed, target);
  });

  it('closes both connections after a generic adoption failure', async () => {
    const { index, convProtocol, target } = await freshAdoptionContext();
    await seedLegacy(index, 'cleanup-failure');
    const { closed } = trackConnections(index.DocQADatabase);
    const originalTransaction = index.DocQADatabase.prototype.transaction;
    vi.spyOn(index.DocQADatabase.prototype, 'transaction').mockImplementation(
      function (this: DatabaseInstance, ...args: unknown[]) {
        if (this.name === index.LEGACY_CONVERSATIONS_DB_NAME && args[0] === 'rw') {
          return Promise.reject(new Error('injected legacy transaction failure')) as never;
        }
        return originalTransaction.apply(this, args as never) as never;
      },
    );

    await expect(convProtocol.adoptLegacyConversations(target)).resolves.toMatchObject({
      outcome: 'refused',
      reason: 'in-flight',
    });
    expectAdoptionConnectionsClosed(closed, target);
  });

  it('closes both connections when the legacy open rejects', async () => {
    const { index, convProtocol, target } = await freshAdoptionContext();
    await seedLegacy(index, 'cleanup-legacy-open');
    const { closed } = trackConnections(index.DocQADatabase, index.LEGACY_CONVERSATIONS_DB_NAME);

    await expect(convProtocol.adoptLegacyConversations(target)).resolves.toMatchObject({
      outcome: 'refused',
      reason: 'in-flight',
    });
    expectAdoptionConnectionsClosed(closed, target);
  });

  it('closes both connections when the explicit profile open rejects', async () => {
    const { index, convProtocol, target } = await freshAdoptionContext();
    await seedLegacy(index, 'cleanup-profile-open');
    // migrationReady opens a temporary target connection first. Fail the
    // second open, which is the explicit profileDb.open in the adoption scope.
    const { closed } = trackConnections(index.DocQADatabase, `${target}-doc-qa-conversations`, 2);

    await expect(convProtocol.adoptLegacyConversations(target)).resolves.toMatchObject({
      outcome: 'refused',
      reason: 'in-flight',
    });
    expectAdoptionConnectionsClosed(closed, target);
  });
});
