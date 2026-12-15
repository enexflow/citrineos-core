// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0
import * as amqplib from 'amqplib';
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CacheNamespace, DEFAULT_TENANT_ID, createIdentifier } from '@citrineos/base';
import { MemoryCache, RabbitMqReceiver, WebsocketNetworkConnection } from '../../src/index.js';

vi.mock('amqplib', () => ({ connect: vi.fn() }));

const PING_INTERVAL = 60;
const STATION_ID = 'cp001';

class FakeWebSocket extends EventEmitter {
  readyState = 1;
  protocol = 'ocpp2.0.1';
  onmessage?: (event: { data: string }) => void;
  onerror?: unknown;
  pause = vi.fn();
  resume = vi.fn();
  ping = vi.fn();
  pong = vi.fn();
  send = vi.fn((_message: string, cb: (error?: Error) => void) => cb());
  close = vi.fn(() => this.closed());
  terminate = vi.fn(() => this.closed());

  closed() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
}

function aFakeChannel() {
  let consumerCount = 0;
  return {
    assertExchange: vi.fn().mockResolvedValue(undefined),
    assertQueue: vi.fn().mockResolvedValue(undefined),
    bindQueue: vi.fn().mockResolvedValue(undefined),
    consume: vi.fn().mockImplementation(async () => ({ consumerTag: `ctag-${++consumerCount}` })),
    cancel: vi.fn().mockResolvedValue(undefined),
    ack: vi.fn(),
    nack: vi.fn(),
    unbindQueue: vi.fn().mockResolvedValue(undefined),
    deleteQueue: vi.fn().mockResolvedValue({ messageCount: 0 }),
    on: vi.fn(),
  };
}

// Mirrors MessageRouterImpl's registerConnection / deregisterConnection / releaseConnection.
function aRouterOver(handler: RabbitMqReceiver) {
  return {
    networkHook: undefined as unknown,
    registerConnection: vi.fn(async (tenantId: number, stationId: string) => {
      const id = createIdentifier(tenantId, stationId);
      const base = { tenantId: tenantId.toString(), stationId, origin: 'csms' };
      await Promise.all([
        handler.subscribe(id, undefined, { ...base, state: '1' }),
        handler.subscribe(id, undefined, { ...base, state: '2' }),
      ]);
      return true;
    }),
    deregisterConnection: vi.fn(async (tenantId: number, stationId: string) =>
      handler.unsubscribe(createIdentifier(tenantId, stationId)),
    ),
    releaseConnection: vi.fn(async (tenantId: number, stationId: string) =>
      handler.release(createIdentifier(tenantId, stationId)),
    ),
    onMessage: vi.fn().mockResolvedValue(true),
  };
}

async function anInstance(cache: MemoryCache) {
  const channel = aFakeChannel();
  (amqplib.connect as any).mockImplementationOnce(() =>
    Promise.resolve({
      createChannel: vi.fn().mockResolvedValue(channel),
      on: vi.fn(),
      removeAllListeners: vi.fn(),
      close: vi.fn().mockResolvedValue(undefined),
    }),
  );
  const config: any = {
    util: {
      messageBroker: { amqp: { url: 'amqp://localhost', exchange: 'x' } },
      networkConnection: { websocketServers: [] },
    },
    maxReconnectDelay: 30,
  };
  const receiver = new RabbitMqReceiver(config, undefined, undefined, new MemoryCache());
  await receiver.initConnection();
  const router = aRouterOver(receiver);
  const network = new WebsocketNetworkConnection(
    config,
    cache,
    {} as any,
    router as any,
    undefined,
    async () => true,
  );
  return { channel, receiver, router, network };
}

async function connect(network: WebsocketNetworkConnection, ws: FakeWebSocket) {
  const req: any = { url: `/${STATION_ID}`, headers: {}, socket: { remoteAddress: '10.0.0.1' } };
  await (network as any)._onConnection(
    ws,
    { id: '0', tenantId: DEFAULT_TENANT_ID },
    PING_INTERVAL,
    req,
  );
}

// Live consumers on the station queue: consume() calls since the last deleteQueue, minus cancels.
function liveConsumers(channel: ReturnType<typeof aFakeChannel>) {
  const lastDelete = channel.deleteQueue.mock.invocationCallOrder.at(-1) ?? 0;
  const consumes = channel.consume.mock.invocationCallOrder.filter((o) => o > lastDelete).length;
  const cancels = channel.cancel.mock.invocationCallOrder.filter((o) => o > lastDelete).length;
  return consumes - cancels;
}

const IDENTIFIER = createIdentifier(DEFAULT_TENANT_ID, STATION_ID);

describe('WebsocketNetworkConnection with a RabbitMQ receiver', () => {
  let cache: MemoryCache;

  beforeEach(() => {
    vi.useFakeTimers();
    (amqplib.connect as any).mockReset();
    cache = new MemoryCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds one consumer on the station queue for a connection', async () => {
    const a = await anInstance(cache);
    await connect(a.network, new FakeWebSocket());
    expect(liveConsumers(a.channel)).toBe(1);
  });

  it('does not add consumers when the station reconnects to the same instance', async () => {
    const a = await anInstance(cache);
    const ws1 = new FakeWebSocket();
    await connect(a.network, ws1);
    for (let i = 0; i < 5; i++) {
      await connect(a.network, new FakeWebSocket());
      await vi.runAllTicks();
    }

    expect(ws1.close).toHaveBeenCalledWith(1000, 'Replaced by a new connection');
    expect(liveConsumers(a.channel)).toBe(1);
    expect(a.channel.deleteQueue).not.toHaveBeenCalled();
  });

  it('releases the old instance consumer when the station reconnects to another instance', async () => {
    const a = await anInstance(cache);
    const b = await anInstance(cache);
    const wsA = new FakeWebSocket();
    await connect(a.network, wsA);
    await connect(b.network, new FakeWebSocket());

    // A notices at its next ping tick that B now owns the station.
    await vi.advanceTimersByTimeAsync(PING_INTERVAL * 1000);

    expect(wsA.close).toHaveBeenCalledWith(1000, 'Replaced by a new connection');
    expect(liveConsumers(a.channel)).toBe(0);
    expect(liveConsumers(b.channel)).toBe(1);
    expect(a.channel.deleteQueue).not.toHaveBeenCalled();
  });

  it('gives the station back to the previous websocket when the new one fails to register', async () => {
    const a = await anInstance(cache);
    const ws1 = new FakeWebSocket();
    await connect(a.network, ws1);
    a.router.registerConnection.mockRejectedValueOnce(new Error('RabbitMQ down'));
    const ws2 = new FakeWebSocket();
    await connect(a.network, ws2);

    expect(ws2.close).toHaveBeenCalledWith(1011, expect.any(String));
    expect((a.network as any)._identifierConnections.get(IDENTIFIER)).toBe(ws1);
    const entry = JSON.parse((await cache.get<string>(IDENTIFIER, CacheNamespace.Connections))!);
    expect(entry.connectionId).toBe((a.network as any)._connectionStates.get(ws1).connectionId);

    // ws1 answers its ping and keeps the station.
    ws1.emit('pong');
    await vi.advanceTimersByTimeAsync(PING_INTERVAL * 1000);
    ws1.emit('pong');
    await vi.advanceTimersByTimeAsync(PING_INTERVAL * 1000);
    expect(ws1.readyState).toBe(1);
    expect(a.router.deregisterConnection).not.toHaveBeenCalled();
    expect(liveConsumers(a.channel)).toBe(1);
  });

  it('unregisters the station when its first websocket fails to register', async () => {
    const a = await anInstance(cache);
    a.router.registerConnection.mockImplementationOnce(async () => {
      await a.receiver.subscribe(IDENTIFIER, undefined, { stationId: STATION_ID });
      throw new Error('DB down');
    });
    const ws = new FakeWebSocket();
    await connect(a.network, ws);

    expect(ws.close).toHaveBeenCalledWith(1011, expect.any(String));
    expect((a.network as any)._identifierConnections.has(IDENTIFIER)).toBe(false);
    expect(await cache.get<string>(IDENTIFIER, CacheNamespace.Connections)).toBeNull();
    expect(a.router.deregisterConnection).toHaveBeenCalledTimes(1);
    expect(liveConsumers(a.channel)).toBe(0);
  });

  it('leaves one consumer when a websocket dies while registering and the station moves on', async () => {
    const a = await anInstance(cache);
    const b = await anInstance(cache);
    const dead = new FakeWebSocket();
    const register = a.router.registerConnection.getMockImplementation()!;
    a.router.registerConnection.mockImplementationOnce(async (tenantId, stationId) => {
      await register(tenantId, stationId);
      dead.closed();
      return true;
    });
    await connect(a.network, dead);
    await connect(b.network, new FakeWebSocket());

    expect(liveConsumers(a.channel)).toBe(0);
    expect(liveConsumers(b.channel)).toBe(1);
  });

  it('only releases its consumer when the station already moved on while registering', async () => {
    const a = await anInstance(cache);
    const b = await anInstance(cache);
    const dead = new FakeWebSocket();
    const register = a.router.registerConnection.getMockImplementation()!;
    a.router.registerConnection.mockImplementationOnce(async (tenantId, stationId) => {
      await register(tenantId, stationId);
      dead.closed();
      await connect(b.network, new FakeWebSocket());
      return true;
    });
    await connect(a.network, dead);

    expect(liveConsumers(a.channel)).toBe(0);
    expect(liveConsumers(b.channel)).toBe(1);
    expect(a.channel.deleteQueue).not.toHaveBeenCalled();
    expect(await cache.get<string>(IDENTIFIER, CacheNamespace.Connections)).not.toBeNull();
  });

  it('deletes the queue when the last websocket closes for good', async () => {
    const a = await anInstance(cache);
    await connect(a.network, new FakeWebSocket());
    await connect(a.network, new FakeWebSocket());
    await vi.runAllTicks();
    const ws3 = new FakeWebSocket();
    await connect(a.network, ws3);
    await vi.runAllTicks();

    ws3.closed();
    await vi.waitFor(() => expect(a.channel.deleteQueue).toHaveBeenCalledTimes(1));
    expect(liveConsumers(a.channel)).toBe(0);
  });
});
