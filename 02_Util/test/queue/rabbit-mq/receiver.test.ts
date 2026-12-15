// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import * as amqplib from 'amqplib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RetryMessageError } from '@citrineos/base';
import { MemoryCache, RabbitMqReceiver } from '../../../src/index.js';

vi.mock('amqplib', () => ({
  connect: vi.fn(),
}));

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

function aFakeConnection(channel: ReturnType<typeof aFakeChannel>) {
  return {
    createChannel: vi.fn().mockResolvedValue(channel),
    on: vi.fn(),
    removeAllListeners: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

describe('RabbitMqReceiver reconnection', () => {
  let receiver: RabbitMqReceiver;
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

    receiver = new RabbitMqReceiver(config, undefined, undefined, new MemoryCache());
    await receiver.initConnection();
    await receiver.subscribe('cp001', ['Heartbeat' as any]);

    // Sanity check on the fixture itself before exercising the reconnect path.
    expect(amqplib.connect).toHaveBeenCalledTimes(1);
    expect(channels[0].consume).toHaveBeenCalledTimes(1);
  });

  afterEach(() => {
    const interval = (receiver as any)._reconnectInterval;
    if (interval) clearInterval(interval);
    vi.useRealTimers();
  });

  it('opens exactly one AMQP connection/consumer per reconnect cycle, despite the circuit breaker OPEN callback firing mid-reconnect', async () => {
    // `_connectWithRetry()` calls `triggerSuccess()` (which synchronously fires the circuit
    // breaker's OPEN state-change callback) before it awaits `_resubscribeAll()`. Before the
    // fix, that callback independently kicked off its own `_connectWithRetry()` call while the
    // original one was still resubscribing, opening a second connection/channel and
    // double-consuming the same queue - leaving `this._channel` pointing at whichever one
    // resolved last.
    await (receiver as any)._handleDisconnect();
    const reconnectedChannel = await (receiver as any)._connectOnce();

    expect(amqplib.connect).toHaveBeenCalledTimes(2);
    expect(channels).toHaveLength(2);
    expect(channels[1].consume).toHaveBeenCalledTimes(1);
    expect(reconnectedChannel).toBe(channels[1]);
    expect((receiver as any)._channel).toBe(channels[1]);
  });

  it('reuses the in-flight reconnect attempt instead of racing a second connection', async () => {
    await (receiver as any)._handleDisconnect();

    const [first, second] = await Promise.all([
      (receiver as any)._connectOnce(),
      (receiver as any)._connectOnce(),
    ]);

    expect(amqplib.connect).toHaveBeenCalledTimes(2); // 1 initial connect + 1 reconnect, not 3
    expect(first).toBe(second);
  });

  it('recovers via the reconnect interval after a real connection-close event without duplicating consumers', async () => {
    vi.useFakeTimers();

    // Grab the 'close' listener the receiver attached to the live connection, and fire it the
    // way amqplib would on an actual broker disconnect.
    const closeHandler = connections[0].on.mock.calls.find(([event]) => event === 'close')?.[1];
    expect(closeHandler).toBeDefined();
    closeHandler();

    // Reconnect interval fires after `maxReconnectDelay` seconds.
    await vi.advanceTimersByTimeAsync(30_000);

    expect(amqplib.connect).toHaveBeenCalledTimes(2);
    expect(channels).toHaveLength(2);
    expect(channels[1].consume).toHaveBeenCalledTimes(1);
    expect((receiver as any)._channel).toBe(channels[1]);
  });

  describe('broker-side consumer cancel (queue deleted, connection still up)', () => {
    const consumerCallback = (channel: ReturnType<typeof aFakeChannel>) =>
      channel.consume.mock.calls[0][1] as (msg: amqplib.ConsumeMessage | null) => void;

    it('re-declares the queue, its bindings and the consumer on the same connection', async () => {
      const channel = channels[0];
      channel.assertQueue.mockClear();
      channel.bindQueue.mockClear();

      consumerCallback(channel)(null);
      await vi.waitFor(() => expect(channel.consume).toHaveBeenCalledTimes(2));

      expect(channel.assertQueue).toHaveBeenCalledWith('rabbit_queue_cp001', expect.anything());
      expect(channel.bindQueue).toHaveBeenCalledWith(
        'rabbit_queue_cp001',
        'test-exchange',
        '',
        expect.objectContaining({ action: 'Heartbeat' }),
      );
      expect(amqplib.connect).toHaveBeenCalledTimes(1);
      expect(connections[0].close).not.toHaveBeenCalled();
    });

    it('does not re-subscribe when the cancel comes from our own unsubscribe', async () => {
      const channel = channels[0];
      channel.deleteQueue.mockImplementation(() => {
        // The broker sends basic.cancel before delete-ok.
        consumerCallback(channel)(null);
        return Promise.resolve({ messageCount: 0 });
      });

      await receiver.unsubscribe('cp001');
      await new Promise((res) => setTimeout(res, 0));

      expect(channel.consume).toHaveBeenCalledTimes(1);
    });

    it('forces a full reconnect when re-subscribing fails', async () => {
      const channel = channels[0];
      channel.assertQueue.mockRejectedValueOnce(new Error('NOT_FOUND - home node down'));

      consumerCallback(channel)(null);

      await vi.waitFor(() => expect(connections[0].close).toHaveBeenCalledTimes(1));
    });
  });

  it('binds a repeated subscribe of the same identifier without starting a second consumer', async () => {
    const channel = channels[0];
    await receiver.subscribe('cp001', undefined, { state: '2' });

    expect(channel.bindQueue).toHaveBeenCalledTimes(2);
    expect(channel.consume).toHaveBeenCalledTimes(1);
  });

  it('starts a single consumer for concurrent subscribes of a new identifier', async () => {
    const channel = channels[0];
    await Promise.all([
      receiver.subscribe('cp002', undefined, { state: '1' }),
      receiver.subscribe('cp002', undefined, { state: '2' }),
    ]);

    // cp001 from beforeEach, then a single one for cp002.
    expect(channel.consume).toHaveBeenCalledTimes(2);
  });

  describe('release (station now held by another instance)', () => {
    it('cancels this instance consumer without unbinding or deleting the shared queue', async () => {
      const channel = channels[0];
      await receiver.subscribe('cp001');

      expect(await receiver.release('cp001')).toBe(true);

      expect(channel.cancel).toHaveBeenCalledTimes(1);
      expect(channel.cancel).toHaveBeenCalledWith('ctag-1');
      expect(channel.unbindQueue).not.toHaveBeenCalled();
      expect(channel.deleteQueue).not.toHaveBeenCalled();
    });

    it('is not re-subscribed by a later reconnect', async () => {
      await receiver.release('cp001');

      await (receiver as any)._handleDisconnect();
      await (receiver as any)._connectOnce();

      expect(channels[1].consume).not.toHaveBeenCalled();
    });

    it('does not cancel consumers of a channel replaced by a reconnect', async () => {
      await (receiver as any)._handleDisconnect();
      await (receiver as any)._connectOnce();

      await receiver.release('cp001');

      expect(channels[0].cancel).not.toHaveBeenCalled();
      expect(channels[1].cancel).toHaveBeenCalledTimes(1);
    });
  });

  it('forces a full reconnect when the channel is closed while the connection stays up', () => {
    const channelCloseHandler = channels[0].on.mock.calls.find(([event]) => event === 'close')?.[1];
    expect(channelCloseHandler).toBeDefined();

    channelCloseHandler();

    return vi.waitFor(() => expect(connections[0].close).toHaveBeenCalledTimes(1));
  });

  it('closes the connection when its setup is refused after connect, instead of leaking one per retry', async () => {
    vi.useFakeTimers();
    await (receiver as any)._handleDisconnect();
    (amqplib.connect as any).mockImplementationOnce(() => {
      const channel = aFakeChannel();
      channel.assertExchange.mockRejectedValue(new Error('ACCESS_REFUSED'));
      const connection = aFakeConnection(channel);
      channels.push(channel);
      connections.push(connection);
      return Promise.resolve(connection);
    });

    const reconnect = (receiver as any)._connectOnce();
    await vi.advanceTimersByTimeAsync(1000);
    const channel = await reconnect;

    expect(amqplib.connect).toHaveBeenCalledTimes(3);
    expect(connections[1].close).toHaveBeenCalledTimes(1);
    expect(connections[2].close).not.toHaveBeenCalled();
    expect(channel).toBe(channels[2]);
    expect((receiver as any)._channel).toBe(channels[2]);
  });

  it('keeps retrying when closing the failed connection never settles (no Close-Ok from the broker)', async () => {
    vi.useFakeTimers();
    await (receiver as any)._handleDisconnect();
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

    const reconnect = (receiver as any)._connectOnce();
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

    expect(connectionErrorAt).toBeLessThan(connection.createChannel.mock.invocationCallOrder[0]);
    expect(channelErrorAt).toBeLessThan(channel.assertExchange.mock.invocationCallOrder[0]);
  });

  describe('RetryMessageError backoff', () => {
    const aMessage = () =>
      ({
        content: Buffer.from(
          JSON.stringify({
            origin: 'csms',
            eventGroup: 'smartcharging',
            action: 'SetChargingProfile',
            state: 1,
            context: { stationId: 'cp001', tenantId: 1, correlationId: 'c-1' },
            payload: {},
            protocol: 'ocpp2.0.1',
          }),
        ),
        properties: {},
        fields: {},
      }) as unknown as amqplib.ConsumeMessage;

    it('retries in-process with backoff instead of requeueing immediately', async () => {
      vi.useFakeTimers();
      const channel = channels[0];
      const handle = vi
        .spyOn(receiver, 'handle')
        .mockRejectedValueOnce(new RetryMessageError('Call already in progress'))
        .mockResolvedValueOnce(undefined);

      const done = (receiver as any)._onMessage(aMessage(), channel);
      await vi.advanceTimersByTimeAsync(499);
      expect(handle).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await done;

      expect(handle).toHaveBeenCalledTimes(2);
      expect(channel.ack).toHaveBeenCalledTimes(1);
      expect(channel.nack).not.toHaveBeenCalled();
    });

    it('requeues only once the retry budget is exhausted', async () => {
      vi.useFakeTimers();
      const channel = channels[0];
      const handle = vi
        .spyOn(receiver, 'handle')
        .mockRejectedValue(new RetryMessageError('Call already in progress'));

      const done = (receiver as any)._onMessage(aMessage(), channel);
      await vi.advanceTimersByTimeAsync(15_499);
      expect(channel.nack).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await done;

      // 1 initial attempt + 5 retries over 0.5 + 1 + 2 + 4 + 8 s
      expect(handle).toHaveBeenCalledTimes(6);
      expect(channel.nack).toHaveBeenCalledTimes(1);
      expect(channel.ack).not.toHaveBeenCalled();
    });

    it('acks without retrying on a non-retryable error', async () => {
      const channel = channels[0];
      const handle = vi.spyOn(receiver, 'handle').mockRejectedValue(new Error('boom'));

      await (receiver as any)._onMessage(aMessage(), channel);

      expect(handle).toHaveBeenCalledTimes(1);
      expect(channel.ack).toHaveBeenCalledTimes(1);
      expect(channel.nack).not.toHaveBeenCalled();
    });

    it('never logs a station password carried by a failed Call', async () => {
      const password = 'S3cret-Station-Password!';
      const message = {
        content: Buffer.from(
          JSON.stringify({
            origin: 'csms',
            eventGroup: 'configuration',
            action: 'ChangeConfiguration',
            state: 1,
            context: { stationId: 'cp001', tenantId: 1, correlationId: 'c-1' },
            payload: { key: 'AuthorizationKey', value: password },
            protocol: 'ocpp1.6',
          }),
        ),
        properties: {},
        fields: {},
      } as unknown as amqplib.ConsumeMessage;
      vi.spyOn(receiver, 'handle').mockRejectedValue(new Error('cache down'));
      const logError = vi.spyOn((receiver as any)._logger, 'error');

      await (receiver as any)._onMessage(message, channels[0]);

      expect(logError).toHaveBeenCalledTimes(1);
      // Decode Buffers: the raw amqp content is a Buffer, which would hide the password otherwise.
      const logged = JSON.stringify(logError.mock.calls[0], (_key, value) =>
        value?.type === 'Buffer' && Array.isArray(value.data)
          ? Buffer.from(value.data).toString()
          : value,
      );
      expect(logged).toContain('ChangeConfiguration');
      expect(logged).not.toContain(password);
    });

    it('does not throw when the channel closed during the backoff', async () => {
      vi.useFakeTimers();
      const channel = channels[0];
      vi.spyOn(receiver, 'handle')
        .mockRejectedValueOnce(new RetryMessageError('Call already in progress'))
        .mockResolvedValueOnce(undefined);
      channel.ack.mockImplementation(() => {
        throw new Error('Channel closed');
      });

      const done = (receiver as any)._onMessage(aMessage(), channel);
      await vi.advanceTimersByTimeAsync(500);

      await expect(done).resolves.toBeUndefined();
    });
  });
});
