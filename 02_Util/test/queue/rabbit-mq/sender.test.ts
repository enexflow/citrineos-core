// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import * as amqplib from 'amqplib';
import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventGroup, MessageOrigin, MessageState } from '@citrineos/base';
import { RabbitMqSender } from '../../../src/index.js';

vi.mock('amqplib', () => ({
  connect: vi.fn(),
}));

type PublishCallback = (err: Error | null) => void;

function aFakeChannel() {
  const emitter = new EventEmitter();
  const channel = {
    assertExchange: vi.fn().mockResolvedValue(undefined),
    publish: vi.fn(
      (
        _exchange: string,
        _key: string,
        _content: Buffer,
        _options: unknown,
        cb?: PublishCallback,
      ) => {
        cb?.(null);
        return true;
      },
    ),
    on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener);
      return channel;
    }),
    emit: (event: string, ...args: unknown[]) => emitter.emit(event, ...args),
  };
  return channel;
}

function aFakeConnection(channel: ReturnType<typeof aFakeChannel>) {
  return {
    createConfirmChannel: vi.fn().mockResolvedValue(channel),
    on: vi.fn(),
    removeAllListeners: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

describe('RabbitMqSender reconnection', () => {
  let sender: RabbitMqSender;
  let channels: ReturnType<typeof aFakeChannel>[];
  let connections: ReturnType<typeof aFakeConnection>[];

  beforeEach(async () => {
    channels = [];
    connections = [];
    (amqplib.connect as any).mockReset();
    (amqplib.connect as any).mockImplementation(() => {
      const channel = aFakeChannel();
      const connection = aFakeConnection(channel);
      channels.push(channel);
      connections.push(connection);
      return Promise.resolve(connection);
    });

    const config: any = {
      util: {
        messageBroker: {
          amqp: { url: 'amqp://localhost', exchange: 'test-exchange' },
        },
      },
      maxReconnectDelay: 30,
    };

    sender = new RabbitMqSender(config);
    // The constructor kicks off the initial connect without awaiting it; wait for it to settle.
    await (sender as any)._connectPromise;

    // Sanity check on the fixture itself before exercising the reconnect path.
    expect(amqplib.connect).toHaveBeenCalledTimes(1);
  });

  afterEach(() => {
    const interval = (sender as any)._reconnectInterval;
    if (interval) clearInterval(interval);
    vi.useRealTimers();
  });

  it('opens exactly one AMQP connection per reconnect cycle, despite the circuit breaker OPEN callback firing mid-reconnect', async () => {
    // `_connectWithRetry()` calls `triggerSuccess()` synchronously (firing the circuit breaker's
    // OPEN state-change callback) before returning. Before the fix, that callback independently
    // kicked off its own `_connectWithRetry()` call while the original one was still in flight,
    // opening a second connection/channel - leaving `this._channel` pointing at whichever one
    // resolved last, so publishes could go out on a channel with no live connection behind it.
    // Unlike the receiver, `_connectWithRetry()` here doesn't assign `this._channel` itself -
    // callers do that in their `.then()` (constructor, reconnect interval, OPEN callback), so
    // we assert on the resolved channel rather than `this._channel` directly.
    await (sender as any)._handleDisconnect();
    const reconnectedChannel = await (sender as any)._connectOnce();

    expect(amqplib.connect).toHaveBeenCalledTimes(2);
    expect(channels).toHaveLength(2);
    expect(reconnectedChannel).toBe(channels[1]);
  });

  it('reuses the in-flight reconnect attempt instead of racing a second connection', async () => {
    await (sender as any)._handleDisconnect();

    const [first, second] = await Promise.all([
      (sender as any)._connectOnce(),
      (sender as any)._connectOnce(),
    ]);

    expect(amqplib.connect).toHaveBeenCalledTimes(2); // 1 initial connect + 1 reconnect, not 3
    expect(first).toBe(second);
  });

  it('recovers via the reconnect interval after a real connection-close event without opening a duplicate connection', async () => {
    vi.useFakeTimers();

    // Grab the 'close' listener the sender attached to the live connection, and fire it the way
    // amqplib would on an actual broker disconnect.
    const closeHandler = connections[0].on.mock.calls.find(([event]) => event === 'close')?.[1];
    expect(closeHandler).toBeDefined();
    closeHandler();

    // Reconnect interval fires after `maxReconnectDelay` seconds.
    await vi.advanceTimersByTimeAsync(30_000);

    expect(amqplib.connect).toHaveBeenCalledTimes(2);
    expect(channels).toHaveLength(2);
    expect((sender as any)._channel).toBe(channels[1]);
  });

  it('closes the connection when the broker closes the channel while the connection stays up, instead of leaking it', async () => {
    // e.g. a 403 on publish closes the channel only. Dropping the connection reference without
    // closing it left one open connection on the broker per reconnect.
    const channelCloseHandler = channels[0].on.mock.calls.find(([event]) => event === 'close')?.[1];
    expect(channelCloseHandler).toBeDefined();

    channelCloseHandler();

    await vi.waitFor(() => expect(connections[0].close).toHaveBeenCalledTimes(1));
  });

  it('leaves the current connection alone when a superseded channel closes', async () => {
    const staleChannelCloseHandler = channels[0].on.mock.calls.find(
      ([event]) => event === 'close',
    )?.[1];
    await (sender as any)._handleDisconnect();
    await (sender as any)._connectOnce();

    staleChannelCloseHandler();
    await new Promise((res) => setTimeout(res, 0));

    expect(connections[0].close).not.toHaveBeenCalled();
    expect(connections[1].close).not.toHaveBeenCalled();
  });

  it('handles the disconnect itself when closing the connection of a closed channel fails', async () => {
    connections[0].close.mockRejectedValue(new Error('Connection closed'));
    const channelCloseHandler = channels[0].on.mock.calls.find(([event]) => event === 'close')?.[1];

    channelCloseHandler();

    await vi.waitFor(() => expect((sender as any)._connection).toBeUndefined());
    expect((sender as any)._circuitBreaker.state).toBe('FAILING');
  });

  it('closes the connection when its setup is refused after connect, instead of leaking one per retry', async () => {
    vi.useFakeTimers();
    await (sender as any)._handleDisconnect();
    (amqplib.connect as any).mockImplementationOnce(() => {
      const channel = aFakeChannel();
      channel.assertExchange.mockRejectedValue(new Error('ACCESS_REFUSED'));
      const connection = aFakeConnection(channel);
      channels.push(channel);
      connections.push(connection);
      return Promise.resolve(connection);
    });

    const reconnect = (sender as any)._connectOnce();
    await vi.advanceTimersByTimeAsync(1000);
    const channel = await reconnect;

    expect(amqplib.connect).toHaveBeenCalledTimes(3);
    expect(connections[1].close).toHaveBeenCalledTimes(1);
    expect(connections[2].close).not.toHaveBeenCalled();
    expect(channel).toBe(channels[2]);
  });

  it('keeps retrying when closing the failed connection never settles (no Close-Ok from the broker)', async () => {
    vi.useFakeTimers();
    await (sender as any)._handleDisconnect();
    (amqplib.connect as any).mockImplementationOnce(() => {
      const channel = aFakeChannel();
      channel.assertExchange.mockRejectedValue(new Error('ACCESS_REFUSED'));
      const connection = aFakeConnection(channel);
      // amqplib only settles close() on Close-Ok: a broker dying mid-close leaves it pending.
      connection.close.mockReturnValue(new Promise(() => {}));
      channels.push(channel);
      connections.push(connection);
      return Promise.resolve(connection);
    });

    const reconnect = (sender as any)._connectOnce();
    await vi.advanceTimersByTimeAsync(1000);
    const channel = await reconnect;

    expect(connections[1].close).toHaveBeenCalledTimes(1);
    expect(amqplib.connect).toHaveBeenCalledTimes(3);
    expect(channel).toBe(channels[2]);
  });

  it('registers error listeners before any setup call, so a refused setup cannot crash the process', () => {
    const [connection] = connections;
    const [channel] = channels;
    const onError = (calls: unknown[][]) => calls.findIndex(([event]) => event === 'error');
    const connectionErrorAt =
      connection.on.mock.invocationCallOrder[onError(connection.on.mock.calls)];
    const channelErrorAt = channel.on.mock.invocationCallOrder[onError(channel.on.mock.calls)];

    expect(connectionErrorAt).toBeLessThan(
      connection.createConfirmChannel.mock.invocationCallOrder[0],
    );
    expect(channelErrorAt).toBeLessThan(channel.assertExchange.mock.invocationCallOrder[0]);
  });
});

function aMessage(overrides: Record<string, unknown> = {}) {
  return {
    origin: MessageOrigin.ChargingStationManagementSystem,
    eventGroup: EventGroup.EVDriver,
    action: 'RequestStartTransaction',
    state: MessageState.Request,
    context: {
      correlationId: 'corr-1',
      stationId: 'CS001',
      tenantId: 1,
      timestamp: '2026-01-01T00:00:00Z',
    },
    payload: { foo: 'bar' },
    ...overrides,
  } as never;
}

describe('RabbitMqSender mandatory publish', () => {
  let sender: RabbitMqSender;
  let channels: ReturnType<typeof aFakeChannel>[];
  let warn: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    channels = [];
    (amqplib.connect as any).mockReset();
    (amqplib.connect as any).mockImplementation(() => {
      const channel = aFakeChannel();
      channels.push(channel);
      return Promise.resolve(aFakeConnection(channel));
    });
    const config: any = {
      util: { messageBroker: { amqp: { url: 'amqp://localhost', exchange: 'test-exchange' } } },
      maxReconnectDelay: 30,
    };
    warn = vi.fn();
    const logger: any = { warn, debug: vi.fn(), info: vi.fn(), error: vi.fn() };
    logger.getSubLogger = () => logger;
    sender = new RabbitMqSender(config, logger);
    await (sender as any)._connectPromise;
  });

  afterEach(() => {
    const interval = (sender as any)._reconnectInterval;
    if (interval) clearInterval(interval);
    vi.useRealTimers();
  });

  const publishOptions = (channel: ReturnType<typeof aFakeChannel>, call = 0) =>
    channel.publish.mock.calls[call][3] as { mandatory?: boolean; messageId?: string };

  const returnOnPublish = (channel: ReturnType<typeof aFakeChannel>) =>
    channel.publish.mockImplementation((_e, _k, _c, options, cb) => {
      channel.emit('return', {
        fields: { replyCode: 312, replyText: 'NO_ROUTE' },
        properties: { messageId: (options as { messageId: string }).messageId },
      });
      cb?.(null);
      return true;
    });

  it('reports success on a confirmed CSMS request, published mandatory with a messageId', async () => {
    await expect(sender.send(aMessage())).resolves.toEqual({ success: true });

    const options = publishOptions(channels[0]);
    expect(options.mandatory).toBe(true);
    expect(options.messageId).toEqual(expect.any(String));
    expect((sender as any)._pendingMandatory.size).toBe(0);
  });

  it('reports failure with one WARN when the broker returns the message as unroutable', async () => {
    returnOnPublish(channels[0]);

    const result = await sender.send(aMessage());

    expect(result.success).toBe(false);
    expect(result.payload).toContain('unroutable');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls[0])).toContain('CS001');
    expect(JSON.stringify(warn.mock.calls[0])).toContain('RequestStartTransaction');
    expect((sender as any)._pendingMandatory.size).toBe(0);
  });

  it('reports failure on a nack', async () => {
    channels[0].publish.mockImplementation((_e, _k, _c, _o, cb) => {
      cb?.(new Error('message nacked'));
      return true;
    });

    const result = await sender.send(aMessage());

    expect(result.success).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('reports failure when the channel closes before the confirm', async () => {
    channels[0].publish.mockImplementation((_e, _k, _c, _o, cb) => {
      cb?.(new Error('channel closed'));
      return true;
    });

    const result = await sender.send(aMessage());

    expect(result.success).toBe(false);
    expect(result.payload).toContain('channel closed');
  });

  it('reports failure when no ack arrives before the timeout', async () => {
    vi.useFakeTimers();
    channels[0].publish.mockImplementation(() => true);

    const pending = sender.send(aMessage());
    await vi.advanceTimersByTimeAsync(5000);

    const result = await pending;
    expect(result.success).toBe(false);
    expect(result.payload).toContain('no ack');
    expect((sender as any)._pendingMandatory.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps responses fire-and-forget: not mandatory, ack not awaited', async () => {
    channels[0].publish.mockReturnValue(true);

    const result = await sender.send(aMessage({ state: MessageState.Response }));

    expect(result).toEqual({ success: true });
    expect(publishOptions(channels[0]).mandatory).toBeUndefined();
    expect(channels[0].publish.mock.calls[0][4]).toBeUndefined();
  });

  it('keeps station-originated messages fire-and-forget, returning the publish value', async () => {
    channels[0].publish.mockReturnValue(false);

    const result = await sender.send(aMessage({ origin: MessageOrigin.ChargingStation }));

    expect(result).toEqual({ success: false });
    expect(publishOptions(channels[0]).mandatory).toBeUndefined();
    expect(channels[0].publish.mock.calls[0][4]).toBeUndefined();
  });

  it('gives each of two concurrent publications its own result', async () => {
    const callbacks: { messageId: string; cb: PublishCallback }[] = [];
    channels[0].publish.mockImplementation((_e, _k, _c, options, cb) => {
      callbacks.push({ messageId: (options as { messageId: string }).messageId, cb: cb! });
      return true;
    });

    const first = sender.send(aMessage());
    const second = sender.send(aMessage());
    expect(callbacks).toHaveLength(2);
    expect(callbacks[0].messageId).not.toBe(callbacks[1].messageId);

    channels[0].emit('return', {
      fields: { replyCode: 312, replyText: 'NO_ROUTE' },
      properties: { messageId: callbacks[0].messageId },
    });
    callbacks[0].cb(null);
    callbacks[1].cb(null);

    expect((await first).success).toBe(false);
    expect((await second).success).toBe(true);
  });

  it('still detects a return on the channel opened by a reconnection', async () => {
    await (sender as any)._handleDisconnect();
    const channel = await (sender as any)._connectOnce();
    (sender as any)._channel = channel;
    expect(channel).toBe(channels[1]);
    returnOnPublish(channels[1]);

    const result = await sender.send(aMessage());

    expect(result.success).toBe(false);
    expect(result.payload).toContain('unroutable');
  });
});
