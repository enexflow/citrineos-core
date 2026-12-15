// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0

import type {
  CallAction,
  CircuitBreakerState,
  ICache,
  IModule,
  SystemConfig,
} from '@citrineos/base';
import {
  AbstractMessageHandler,
  CacheNamespace,
  CircuitBreaker,
  maskMessageForLog,
  Message,
  RetryMessageError,
} from '@citrineos/base';
import * as amqplib from 'amqplib';
import type { ILogObj } from 'tslog';
import { Logger } from 'tslog';
import { MemoryCache } from '../../index.js';

/**
 * Subscription metadata stored in cache for re-subscription after reconnect.
 */
interface SubscriptionMetadata {
  identifier: string;
  actions?: CallAction[];
  filter?: { [k: string]: string };
}

type SubscriptionMetadataList = SubscriptionMetadata[];

/**
 * Implementation of a {@link IMessageHandler} using RabbitMQ as the underlying transport.
 */
export class RabbitMqReceiver extends AbstractMessageHandler {
  /**
   * Constants
   */
  private static readonly QUEUE_PREFIX = 'rabbit_queue_';
  private static readonly CACHE_PREFIX = 'rabbit_subscription_';
  private static readonly METADATA_PREFIX = 'rabbit_subscription_metadata_';
  private static readonly REGISTRY_KEY = 'rabbit_subscription_registry';
  private static readonly RECONNECT_DELAY = 5000;
  /**
   * Backoff between in-process retries of a message whose handler threw a
   * {@link RetryMessageError} (typically: an outbound Call is already in progress for the
   * station). The total (15.5 s) stays under the default maxCallLengthSeconds (20 s), the TTL
   * of the station's outbound call lock, so the lock is usually released within the budget.
   */
  private static readonly RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000];

  /**
   * Fields
   */
  protected _cache: ICache;
  protected _connection?: amqplib.Connection;
  protected _channel?: amqplib.Channel;
  private _abortReconnectController?: AbortController;
  private _circuitBreaker: CircuitBreaker;
  private _reconnectInterval?: NodeJS.Timeout;
  private _connectPromise?: Promise<amqplib.Channel>;
  /** Identifiers whose queues we are deleting ourselves; their consumer cancels are expected. */
  private _unsubscribing = new Set<string>();
  /** Valid only while the cache is private to this receiver; a shared ICache would need a distributed lock. */
  private _bookkeeping: Promise<void> = Promise.resolve();
  /**
   * One consumer per identifier and channel: a repeated subscribe (same-instance reconnection,
   * request + response bindings) only adds bindings to the queue, never a second consumer.
   */
  private _consumers = new WeakMap<
    amqplib.Channel,
    Map<string, Promise<amqplib.Replies.Consume>>
  >();

  constructor(
    config: SystemConfig,
    logger?: Logger<ILogObj>,
    module?: IModule,
    cache?: ICache,
    circuitBreaker?: CircuitBreaker,
  ) {
    super(config, logger, module);
    this._cache = cache || new MemoryCache();
    this._circuitBreaker = circuitBreaker ?? new CircuitBreaker();
    this._circuitBreaker.onStateChange(this._onCircuitBreakerStateChange.bind(this));
  }

  async initConnection(): Promise<any> {
    if (this._circuitBreaker.state === 'CLOSED') {
      throw new Error('Circuit breaker is CLOSED. Cannot initialize RabbitMQ connection.');
    }
    this._abortReconnectController = new AbortController();
    this._channel = await this._connectOnce(this._abortReconnectController.signal);
  }

  /**
   * Methods
   */

  /**
   * Binds queue to an exchange given identifier and optional actions and filter.
   * Note: Due to the nature of AMQP 0-9-1 model, if you need to filter for the identifier, you **MUST** provide it in the filter object.
   *
   * @param {string} identifier - The identifier of the channel to subscribe to.
   * @param {CallAction[]} actions - Optional. An array of actions to filter the messages.
   * @param {{ [k: string]: string; }} filter - Optional. An object representing the filter to apply on the messages.
   * @return {Promise<boolean>} A promise that resolves to true if the subscription is successful, false otherwise.
   */
  async subscribe(
    identifier: string,
    actions?: CallAction[],
    filter?: { [k: string]: string },
  ): Promise<boolean> {
    // If actions are a defined but empty list, it is likely a module
    // with no available actions and should not have a queue.
    //
    // If actions are undefined, it is likely a charger,
    // which is "allowed" not to have actions.
    if (actions && actions.length === 0) {
      this._logger.debug(
        `Skipping queue binding for module ${identifier} as there are no available actions.`,
      );

      return true;
    }

    const exchange = this._config.util.messageBroker.amqp?.exchange as string;
    const queueName = `${RabbitMqReceiver.QUEUE_PREFIX}${identifier}`;

    // Ensure that filter includes the x-match header set to all
    filter = filter
      ? {
          'x-match': 'all',
          ...filter,
        }
      : { 'x-match': 'all' };

    if (!this._channel) {
      throw new Error('RabbitMQ is down: cannot subscribe.');
    }
    const channel = this._channel;

    // Assert exchange and queue
    await channel.assertExchange(exchange, 'headers', { durable: false });
    await channel.assertQueue(queueName, {
      durable: false,
      autoDelete: true,
      exclusive: false,
    });

    // Bind queue based on provided actions and filters
    if (actions && actions.length > 0) {
      for (const action of actions) {
        this._logger.debug(
          `Bind ${queueName} on ${exchange} for ${action} with filter ${JSON.stringify(filter)}.`,
        );
        await channel.bindQueue(queueName, exchange, '', { action, ...filter });
        this._logger.info(
          `Queue ${queueName} bound to exchange ${exchange} for action ${action} with filter ${JSON.stringify(filter)}.`,
        );
      }
    } else {
      this._logger.debug(`Bind ${queueName} on ${exchange} with filter ${JSON.stringify(filter)}.`);
      await channel.bindQueue(queueName, exchange, '', filter);
      this._logger.info(
        `Queue ${queueName} bound to exchange ${exchange} with filter ${JSON.stringify(filter)}.`,
      );
    }

    // Start consuming messages
    await this._consume(channel, queueName, identifier);

    // Read-modify-write of shared cache keys: concurrent subscribes must not lose each other's entries.
    await this._serialized(async () => {
      // Define cache keys
      const cacheKey = `${RabbitMqReceiver.CACHE_PREFIX}${identifier}`;
      const metadataKey = `${RabbitMqReceiver.METADATA_PREFIX}${identifier}`;

      // Retrieve cached queue names
      const cachedQueues = await this._cache
        .get<Array<string>>(cacheKey, CacheNamespace.Other, () => Array<string>)
        .then((value) => {
          if (value) {
            if (!value.includes(queueName)) {
              value.push(queueName);
            }
            return value;
          }
          return new Array<string>(queueName);
        });

      // Add queue name to cache
      await this._cache.set(cacheKey, JSON.stringify(cachedQueues), CacheNamespace.Other);

      // Store subscription metadata for re-subscription after reconnect
      const subscriptionMetadata: SubscriptionMetadata = {
        identifier,
        actions,
        filter,
      };
      // Multiple subscriptions can exist for the same identifier (e.g., OcppRouter registers request + response
      // bindings using the same connectionIdentifier). Persist them as a list so reconnect can restore all.
      const existingMetadataJson = await this._cache.get<string>(metadataKey, CacheNamespace.Other);
      let metadataList: SubscriptionMetadataList = [];
      if (existingMetadataJson) {
        try {
          const parsed = JSON.parse(existingMetadataJson);
          metadataList = Array.isArray(parsed) ? (parsed as SubscriptionMetadataList) : [parsed];
        } catch {
          // Ignore corrupt metadata and overwrite with fresh list.
          metadataList = [];
        }
      }
      const candidateKey = JSON.stringify({ actions, filter });
      const alreadyPresent = metadataList.some(
        (m) => JSON.stringify({ actions: m.actions, filter: m.filter }) === candidateKey,
      );
      if (!alreadyPresent) {
        metadataList.push(subscriptionMetadata);
      }
      await this._cache.set(metadataKey, JSON.stringify(metadataList), CacheNamespace.Other);

      // Add identifier to registry (list of all active subscriptions)
      const registry = await this._cache
        .get<Array<string>>(
          RabbitMqReceiver.REGISTRY_KEY,
          CacheNamespace.Other,
          () => Array<string>,
        )
        .then((value) => {
          if (value && !value.includes(identifier)) {
            value.push(identifier);
            return value;
          } else if (!value) {
            return new Array<string>(identifier);
          }
          return value; // Already in registry
        });
      await this._cache.set(
        RabbitMqReceiver.REGISTRY_KEY,
        JSON.stringify(registry),
        CacheNamespace.Other,
      );
    });

    return true;
  }

  unsubscribe(identifier: string): Promise<boolean> {
    const cacheKey = `${RabbitMqReceiver.CACHE_PREFIX}${identifier}`;
    this._unsubscribing.add(identifier);
    return this._cache
      .get<Array<string>>(cacheKey, CacheNamespace.Other, () => Array<string>)
      .then(async (queues) => {
        if (queues) {
          if (!this._channel) {
            throw new Error('RabbitMQ is down: cannot unsubscribe.');
          }
          const channel = this._channel;
          this._channel = channel;
          for (const queue of queues) {
            await channel.unbindQueue(
              queue,
              this._config.util.messageBroker.amqp?.exchange || '',
              '',
            );
            const messageCount = await this._channel?.deleteQueue(queue);
            this._logger.info(
              `Queue ${identifier} deleted with ${messageCount?.messageCount} messages remaining.`,
            );
          }
          this._consumers.get(channel)?.delete(identifier);
          await this._forgetSubscription(identifier);
          return true;
        } else {
          this._logger.warn(
            `Failed to delete queue for ${identifier}, queue name not found in cache.`,
          );
          return false;
        }
      })
      .finally(() => this._unsubscribing.delete(identifier));
  }

  async release(identifier: string): Promise<boolean> {
    // Consumers of a replaced channel died with it: only the current channel's one is live.
    const channel = this._channel;
    const consumer = channel ? this._consumers.get(channel)?.get(identifier) : undefined;
    if (channel) {
      this._consumers.get(channel)?.delete(identifier);
    }
    this._unsubscribing.add(identifier);
    try {
      const reply = await consumer?.catch(() => undefined);
      if (channel && reply) {
        await channel.cancel(reply.consumerTag);
      }
      // Without its metadata, a reconnect will not re-subscribe this instance to the queue.
      await this._forgetSubscription(identifier);
      this._logger.info(`Released ${reply ? 1 : 0} consumer(s) for ${identifier}.`);
      return reply !== undefined;
    } finally {
      this._unsubscribing.delete(identifier);
    }
  }

  shutdown(): Promise<void> {
    this._abortReconnectController?.abort();
    return Promise.resolve();
  }

  /**
   * Protected Methods
   */

  /**
   * Ensures a single reconnect+resubscribe sequence runs at a time.
   *
   * The reconnect interval and the circuit breaker's own OPEN state-change callback can
   * both independently trigger `_connectWithRetry()`. Since `_connectWithRetry()` calls
   * `triggerSuccess()` (which synchronously fires the OPEN state-change callback) before
   * awaiting `_resubscribeAll()`, an in-flight call could otherwise spawn a concurrent one,
   * producing two live AMQP channels/consumers for the same queue and leaving `this._channel`
   * pointing at whichever one happened to resolve last. Callers must go through this method
   * instead of calling `_connectWithRetry()` directly.
   *
   * @param {AbortSignal} [abortSignal] - Optional abort signal to stop retrying.
   * @return {Promise<amqplib.Channel>} A promise that resolves to the AMQP channel.
   */
  private _connectOnce(abortSignal?: AbortSignal): Promise<amqplib.Channel> {
    if (!this._connectPromise) {
      this._connectPromise = this._connectWithRetry(abortSignal).finally(() => {
        this._connectPromise = undefined;
      });
    }
    return this._connectPromise;
  }

  /**
   * Connect to RabbitMQ with retry logic.
   * This method will keep trying to connect until successful, unless aborted.
   *
   * @param {AbortSignal} [abortSignal] - Optional abort signal to stop retrying.
   * @return {Promise<amqplib.Channel>} A promise that resolves to the AMQP channel.
   */
  protected async _connectWithRetry(abortSignal?: AbortSignal): Promise<amqplib.Channel> {
    const url = this._config.util.messageBroker.amqp?.url;
    if (!url) {
      throw new Error('RabbitMQ URL is not configured');
    }
    while (true) {
      if (abortSignal?.aborted) {
        this._logger.warn('RabbitMQ reconnect aborted by signal.');
        throw new Error('RabbitMQ reconnect aborted');
      }
      if (this._circuitBreaker.state === 'CLOSED') {
        throw new Error('Circuit breaker is CLOSED. Cannot connect to RabbitMQ.');
      }
      let connection: Awaited<ReturnType<typeof amqplib.connect>> | undefined;
      try {
        connection = await amqplib.connect(url, { heartbeat: 10 });
        // Listeners go on before any setup call: an unhandled 'error' (e.g. ACCESS_REFUSED on
        // assertExchange) is thrown out of amqplib's frame loop and kills the process.
        connection.on('error', (err) => {
          this._logger.warn('RabbitMQ connection error during setup', err);
        });
        this._connection = connection;
        const channel = await connection.createChannel();
        channel.on('error', (err) => {
          this._logger.error('AMQP channel error', err);
        });
        // Assign channel immediately so post-reconnect resubscription can use it.
        this._channel = channel;
        const exchange = this._config.util.messageBroker.amqp?.exchange as string;
        if (exchange) {
          await channel.assertExchange(exchange, 'headers', { durable: false });
        }
        // A channel can be closed by the broker (e.g. a 404/405 on a queue whose home node is
        // gone) while the connection stays up. Without this, the receiver keeps a dead channel
        // and never consumes again.
        channel.on('close', () => {
          if (channel !== this._channel) return;
          this._logger.warn('AMQP channel closed while connection is up. Forcing reconnect.');
          this._forceReconnect(channel);
        });
        this._setupConnectionListeners();
        this._circuitBreaker.triggerSuccess();
        // Re-subscribe to all cached subscriptions after successful reconnection
        await this._resubscribeAll();
        return channel;
      } catch (err) {
        this._logger.error('RabbitMQ connect failed, triggering circuit breaker failure', err);
        if (connection) {
          this._closeFailedConnection(connection);
        }
        this._circuitBreaker.triggerFailure((err as Error)?.message);
        // Wait for circuit breaker to allow retry (exponential backoff handled by circuit breaker)
        await new Promise((res) => setTimeout(res, 1000));
      }
    }
  }

  /**
   * Closes a connection whose setup was refused after connect (e.g. ACCESS_REFUSED on
   * assertExchange); otherwise every retry of {@link _connectWithRetry} leaks one connection.
   */
  private _closeFailedConnection(connection: Awaited<ReturnType<typeof amqplib.connect>>): void {
    if (this._connection === connection) {
      // Cleared first so the channel 'close' handler sees a superseded channel and stays idle.
      this._connection = undefined;
      this._channel = undefined;
    }
    // Not awaited: close() only settles on Close-Ok, so a broker dying mid-close would stall
    // the retry loop (and every _connectOnce() caller) forever.
    Promise.resolve()
      .then(() => connection.close())
      .catch((error) => {
        this._logger.warn('Closing RabbitMQ connection after failed setup failed.', error);
      });
  }

  private _startReconnectInterval() {
    if (this._reconnectInterval) {
      clearInterval(this._reconnectInterval);
    }
    const delay = (this._config.maxReconnectDelay || 30) * 1000;
    this._logger.warn(
      `Starting continuous reconnect attempts every ${delay / 1000} seconds while circuit breaker is CLOSED.`,
    );
    this._reconnectInterval = setInterval(() => {
      this._logger.info('Attempting RabbitMQ reconnect due to circuit breaker CLOSED...');
      this._connectOnce()
        .then((channel) => {
          this._logger.info('RabbitMQ reconnect attempt succeeded.');
          this._channel = channel;
          this._circuitBreaker.triggerSuccess();
        })
        .catch((err) => {
          this._logger.error('RabbitMQ reconnect attempt failed.', err);
        });
    }, delay);
  }

  private _onCircuitBreakerStateChange(state: CircuitBreakerState, reason?: string) {
    this._logger.info(`[CircuitBreaker] State changed to ${state}${reason ? `: ${reason}` : ''}`);

    switch (state) {
      case 'CLOSED': {
        this._logger.error(
          'Circuit breaker CLOSED: shutting down RabbitMQ receiver. Reason:',
          reason,
        );
        void this.shutdown();
        if (this._reconnectInterval) {
          this._logger.info('Clearing reconnect interval as circuit breaker is now CLOSED.');
          clearInterval(this._reconnectInterval);
          this._reconnectInterval = undefined;
        }
        break;
      }
      case 'OPEN': {
        this._logger.info(
          'Circuit breaker is OPEN. Will attempt to (re)initialize RabbitMQ connection.',
        );
        if (this._reconnectInterval) {
          this._logger.info('Clearing reconnect interval as circuit breaker is now OPEN.');
          clearInterval(this._reconnectInterval);
          this._reconnectInterval = undefined;
        }
        this._connectOnce()
          .then((channel) => {
            this._logger.info('RabbitMQ connection (re)initialized.');
            this._channel = channel;
            this._circuitBreaker.triggerSuccess();
          })
          .catch((err) => {
            this._logger.error('RabbitMQ (re)init failed.', err);
          });
        break;
      }
      case 'FAILING': {
        this._logger.warn(
          'Circuit breaker is FAILING. RabbitMQ receiver will not receive messages until recovery. Reason:',
          reason,
        );
        this._logger.info('Attempting to start reconnect interval after circuit breaker FAILING.');
        this._startReconnectInterval();
        break;
      }
      default:
        this._logger.warn('Unknown circuit breaker state:', state);
        break;
    }
  }

  /**
   * Setup listeners for connection and channel events.
   * This will handle disconnections and errors.
   * Ensures listeners are not attached multiple times to the same connection.
   */
  private _setupConnectionListeners() {
    if (this._connection) {
      // Only attach listeners if not already attached to this connection
      if ((this._connection as any)._listenersAttached) return;
      this._connection.removeAllListeners('close');
      this._connection.removeAllListeners('error');
      this._connection.on('close', () => this._handleDisconnect());
      this._connection.on('error', () => this._handleDisconnect());
      (this._connection as any)._listenersAttached = true;
    }
  }

  /**
   * Handle RabbitMQ disconnection.
   * This method will attempt to reconnect to RabbitMQ when the connection is lost.
   * Debounces concurrent reconnects.
   */
  private async _handleDisconnect() {
    this._logger.warn('RabbitMQ connection lost. Triggering circuit breaker failure.');
    this._connection = undefined;
    this._channel = undefined;
    this._circuitBreaker.triggerFailure('RabbitMQ connection lost');
    if (this._circuitBreaker.state === 'CLOSED') {
      this._startReconnectInterval();
    }
    if (this._circuitBreaker.state === 'FAILING') {
      this._logger.warn(
        'Circuit breaker is FAILING. RabbitMQ receiver will not receive messages until recovery.',
      );
      this._startReconnectInterval();
    }
  }

  /**
   * Re-subscribe to all cached subscriptions after reconnection.
   * This ensures queues are recreated with the same bindings.
   * Uses cache to retrieve subscription metadata.
   */
  private async _resubscribeAll(): Promise<void> {
    if (!this._channel) {
      this._logger.warn('Cannot re-subscribe: channel not available.');
      return;
    }

    try {
      // Get registry of all active subscription identifiers
      const registry = await this._cache.get<Array<string>>(
        RabbitMqReceiver.REGISTRY_KEY,
        CacheNamespace.Other,
        () => Array<string>,
      );

      if (!registry || registry.length === 0) {
        this._logger.debug('No active subscriptions found in cache to re-subscribe.');
        return;
      }

      this._logger.info(
        `Re-subscribing ${registry.length} active subscription(s) after RabbitMQ reconnection.`,
      );

      // Re-subscribe to all subscriptions in registry
      const resubscribePromises: Promise<boolean>[] = [];
      const bindingCounts: number[] = [];
      for (const identifier of registry) {
        // Get subscription metadata from cache
        const metadataKey = `${RabbitMqReceiver.METADATA_PREFIX}${identifier}`;
        const metadataJson = await this._cache.get<string>(metadataKey, CacheNamespace.Other);

        if (!metadataJson) {
          this._logger.warn(
            `Subscription metadata not found for ${identifier}, skipping re-subscription.`,
          );
          continue;
        }

        try {
          const parsed = JSON.parse(metadataJson);
          const metadataList: SubscriptionMetadataList = Array.isArray(parsed)
            ? (parsed as SubscriptionMetadataList)
            : [parsed as SubscriptionMetadata];

          const validMetadata = metadataList.filter((m) => m?.identifier === identifier);
          if (validMetadata.length === 0) {
            this._logger.warn(
              `No valid subscription metadata entries found for ${identifier}, skipping re-subscription.`,
            );
            continue;
          }

          this._logger.debug(
            `Re-subscribing identifier: ${identifier} with ${validMetadata.length} binding(s).`,
          );

          // Recreate queue + consumer once, then apply all bindings.
          bindingCounts.push(validMetadata.length);
          resubscribePromises.push(
            this._resubscribeBindings(identifier, validMetadata).catch((error) => {
              this._logger.error(`Failed to re-subscribe ${identifier}:`, error);
              return false;
            }),
          );
        } catch (parseError) {
          this._logger.error(
            `Failed to parse subscription metadata for ${identifier}:`,
            parseError,
            metadataJson,
          );
        }
      }

      const results = await Promise.all(resubscribePromises);
      const successCount = results.filter((r) => r === true).length;
      const bindingCount = results.reduce(
        (sum, ok, i) => (ok === true ? sum + bindingCounts[i] : sum),
        0,
      );
      this._logger.info(
        `Re-subscription complete: ${successCount}/${registry.length} subscriptions, ${bindingCount} binding(s) recreated successfully.`,
      );
    } catch (error) {
      this._logger.error('Error during re-subscription:', error);
    }
  }

  /**
   * Internal method to re-subscribe without the channel check.
   * Used during reconnection to recreate queues.
   */
  private async _resubscribe(
    identifier: string,
    actions?: CallAction[],
    filter?: { [k: string]: string },
  ): Promise<boolean> {
    // If actions are a defined but empty list, skip (modules with no actions shouldn't have queues)
    if (actions && actions.length === 0) {
      this._logger.debug(`Skipping re-subscription for ${identifier}: actions array is empty.`);
      return true;
    }

    // Log warning if actions is undefined for module subscriptions (should have actions)
    // Router subscriptions (like "1_cp001") can have undefined actions, but module subscriptions should have them
    if ((!actions && identifier.includes('_requests')) || identifier.includes('_responses')) {
      this._logger.warn(
        `Re-subscribing module subscription ${identifier} without actions filter - this may cause messages to be routed incorrectly!`,
      );
    }

    const exchange = this._config.util.messageBroker.amqp?.exchange as string;
    // Recreate the exact same queue name so bindings and cache remain stable.
    const queueName = `${RabbitMqReceiver.QUEUE_PREFIX}${identifier}`;

    // Ensure that filter includes the x-match header set to all
    filter = filter
      ? {
          'x-match': 'all',
          ...filter,
        }
      : { 'x-match': 'all' };

    if (!this._channel) {
      throw new Error('RabbitMQ is down: cannot re-subscribe.');
    }
    const channel = this._channel;

    // Assert exchange and queue
    await channel.assertExchange(exchange, 'headers', { durable: false });
    await channel.assertQueue(queueName, {
      durable: false,
      autoDelete: true,
      exclusive: false,
    });

    // Bind queue based on provided actions and filters
    if (actions && actions.length > 0) {
      for (const action of actions) {
        this._logger.debug(
          `Re-bind ${queueName} on ${exchange} for ${action} with filter ${JSON.stringify(filter)}.`,
        );
        await channel.bindQueue(queueName, exchange, '', { action, ...filter });
      }
    } else {
      this._logger.debug(
        `Re-bind ${queueName} on ${exchange} with filter ${JSON.stringify(filter)}.`,
      );
      await channel.bindQueue(queueName, exchange, '', filter);
    }

    // Start consuming messages
    await this._consume(channel, queueName, identifier);

    // Update cache with new queue name
    const cacheKey = `${RabbitMqReceiver.CACHE_PREFIX}${identifier}`;
    // After reconnect, old auto-delete queues are gone; replace with the recreated queue.
    await this._cache.set(cacheKey, JSON.stringify([queueName]), CacheNamespace.Other);

    this._logger.debug(`Successfully re-subscribed ${identifier} with queue ${queueName}`);
    return true;
  }

  private async _resubscribeBindings(
    identifier: string,
    metadataList: SubscriptionMetadataList,
  ): Promise<boolean> {
    const exchange = this._config.util.messageBroker.amqp?.exchange as string;
    const queueName = `${RabbitMqReceiver.QUEUE_PREFIX}${identifier}`;

    if (!this._channel) {
      throw new Error('RabbitMQ is down: cannot re-subscribe.');
    }
    const channel = this._channel;

    await channel.assertExchange(exchange, 'headers', { durable: false });
    await channel.assertQueue(queueName, {
      durable: false,
      autoDelete: true,
      exclusive: false,
    });

    for (const meta of metadataList) {
      // If actions are a defined but empty list, skip (modules with no actions shouldn't have queues)
      if (meta.actions && meta.actions.length === 0) {
        this._logger.debug(`Skipping re-subscription for ${identifier}: actions array is empty.`);
        continue;
      }

      let filter = meta.filter;
      filter = filter
        ? {
            'x-match': 'all',
            ...filter,
          }
        : { 'x-match': 'all' };

      if (meta.actions && meta.actions.length > 0) {
        for (const action of meta.actions) {
          await channel.bindQueue(queueName, exchange, '', { action, ...filter });
        }
      } else {
        await channel.bindQueue(queueName, exchange, '', filter);
      }
    }

    await this._consume(channel, queueName, identifier);

    const cacheKey = `${RabbitMqReceiver.CACHE_PREFIX}${identifier}`;
    await this._cache.set(cacheKey, JSON.stringify([queueName]), CacheNamespace.Other);

    this._logger.debug(
      `Successfully re-subscribed ${identifier} with queue ${queueName} and ${metadataList.length} binding(s)`,
    );
    return true;
  }

  /**
   * Starts a consumer on `queueName`, routing broker-side consumer cancellations
   * (null message) to {@link _onConsumerCancelled}.
   */
  private _consume(
    channel: amqplib.Channel,
    queueName: string,
    identifier: string,
  ): Promise<amqplib.Replies.Consume> {
    const consumers = this._consumers.get(channel) ?? new Map();
    this._consumers.set(channel, consumers);
    const existing = consumers.get(identifier);
    if (existing) {
      return existing;
    }
    // Registered before the await, so concurrent subscribes of the same identifier share it.
    const reply = channel.consume(queueName, (msg) => {
      if (msg === null) {
        this._onConsumerCancelled(identifier, channel);
        return;
      }
      void this._onMessage(msg, channel);
    });
    consumers.set(identifier, reply);
    reply.catch(() => {
      if (consumers.get(identifier) === reply) {
        consumers.delete(identifier);
      }
    });
    return reply;
  }

  /** Runs fn after all earlier bookkeeping; a failure rejects its caller only, never the chain. */
  private _serialized<T>(fn: () => Promise<T>): Promise<T> {
    const result = this._bookkeeping.then(fn);
    this._bookkeeping = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Drops the cached queue names, metadata and registry entry of an identifier. */
  private async _forgetSubscription(identifier: string): Promise<void> {
    await this._serialized(async () => {
      await this._cache.remove(
        `${RabbitMqReceiver.CACHE_PREFIX}${identifier}`,
        CacheNamespace.Other,
      );
      await this._cache.remove(
        `${RabbitMqReceiver.METADATA_PREFIX}${identifier}`,
        CacheNamespace.Other,
      );
      const registry = await this._cache.get<Array<string>>(
        RabbitMqReceiver.REGISTRY_KEY,
        CacheNamespace.Other,
        () => Array<string>,
      );
      if (registry) {
        const updatedRegistry = registry.filter((id) => id !== identifier);
        if (updatedRegistry.length === 0) {
          await this._cache.remove(RabbitMqReceiver.REGISTRY_KEY, CacheNamespace.Other);
        } else {
          await this._cache.set(
            RabbitMqReceiver.REGISTRY_KEY,
            JSON.stringify(updatedRegistry),
            CacheNamespace.Other,
          );
        }
      }
    });
  }

  /**
   * Called when the broker cancels one of our consumers, which happens when its queue is
   * deleted. For our transient (non-durable, non-replicated) queues this is what happens when
   * the RabbitMQ node hosting the queue goes down while our connection lives on another node:
   * the connection stays up, so no reconnect is triggered, but the queue and its bindings are
   * gone and published messages are silently dropped.
   *
   * We re-declare the queue, its bindings and the consumer from the cached subscription
   * metadata. If that fails, we fall back to a full reconnect, which re-subscribes everything.
   */
  private _onConsumerCancelled(identifier: string, channel: amqplib.Channel): void {
    // Must stay synchronous up to here: the cancel frame for our own deleteQueue() arrives
    // before unsubscribe() gets to clear the flag.
    if (this._unsubscribing.has(identifier)) {
      return;
    }
    // The broker killed that consumer: forget it so the restore below starts a new one.
    this._consumers.get(channel)?.delete(identifier);
    if (channel !== this._channel) {
      // Stale channel: the reconnect that replaced it already re-subscribed everything.
      return;
    }
    this._logger.warn(
      `RabbitMQ cancelled the consumer for ${identifier} (queue deleted by the broker). Re-subscribing.`,
    );
    this._restoreSubscription(identifier, channel).catch((error) => {
      this._logger.error(
        `Failed to re-subscribe ${identifier} after consumer cancel. Forcing reconnect.`,
        error,
      );
      this._forceReconnect(channel);
    });
  }

  private async _restoreSubscription(identifier: string, channel: amqplib.Channel): Promise<void> {
    const metadataKey = `${RabbitMqReceiver.METADATA_PREFIX}${identifier}`;
    const metadataJson = await this._cache.get<string>(metadataKey, CacheNamespace.Other);
    if (!metadataJson) {
      this._logger.warn(`No subscription metadata for ${identifier}, not re-subscribing.`);
      return;
    }
    const parsed = JSON.parse(metadataJson);
    const metadataList = (Array.isArray(parsed) ? parsed : [parsed]) as SubscriptionMetadataList;
    const validMetadata = metadataList.filter((m) => m?.identifier === identifier);
    if (validMetadata.length === 0) {
      this._logger.warn(`No valid subscription metadata for ${identifier}, not re-subscribing.`);
      return;
    }
    if (channel !== this._channel) {
      // A reconnect happened meanwhile and took care of it.
      return;
    }
    await this._resubscribeBindings(identifier, validMetadata);
    this._logger.info(`Re-subscribed ${identifier} after consumer cancel.`);
  }

  /**
   * Closes the current connection so that the regular disconnect path
   * ({@link _handleDisconnect}) reconnects and re-subscribes everything.
   * No-op if `channel` has already been superseded by a newer connection.
   */
  private _forceReconnect(channel: amqplib.Channel): void {
    const connection = this._connection;
    if (channel !== this._channel || !connection) {
      return;
    }
    Promise.resolve()
      .then(() => connection.close())
      .catch((error) => {
        // Usually the connection is already closing (a real disconnect closes the channel
        // first), and its own 'close' event handles it. Not worth a WARN on every disconnect.
        this._logger.debug('RabbitMQ connection already closing, handling as disconnect.', error);
        if (this._connection === connection) {
          void this._handleDisconnect();
        }
      });
  }

  /**
   * Underlying RabbitMQ message handler.
   *
   * @param message The AMQPMessage to process
   * @param channel
   */
  protected async _onMessage(
    message: amqplib.ConsumeMessage | null,
    channel: amqplib.Channel,
  ): Promise<void> {
    if (message) {
      this._logger.debug(
        '_onMessage:Received message:',
        message.properties,
        message.content.toString(),
      );
      // A plain nack(requeue) makes the broker redeliver immediately, which spins in a hot loop
      // for as long as the retry condition lasts (TECH-2271: 2 040 "Call already in progress"
      // in 11 min for one station). Retry in-process with backoff instead, and only requeue
      // once the budget is exhausted.
      for (let attempt = 0; ; attempt++) {
        try {
          await this.handle(this._parseMessage(message), message.properties);
          break;
        } catch (error) {
          if (!(error instanceof RetryMessageError)) {
            this._logger.error(
              'Error while processing message:',
              error,
              message.fields,
              message.properties,
              this._maskedContentForLog(message),
            );
            break;
          }
          const delay = RabbitMqReceiver.RETRY_DELAYS_MS[attempt];
          if (delay === undefined) {
            this._logger.warn(
              `Retrying message: ${error.message}. Retry budget exhausted, requeueing.`,
            );
            this._settle(() => channel.nack(message));
            return;
          }
          this._logger.warn(`Retrying message in ${delay} ms: `, error.message);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
      this._settle(() => channel.ack(message));
    }
  }

  /** The content of a module-to-router Call can carry a station password in clear. */
  private _maskedContentForLog(message: amqplib.ConsumeMessage): unknown {
    try {
      return maskMessageForLog(this._parseMessage(message));
    } catch {
      return { unparseableContentBytes: message.content.length };
    }
  }

  private _parseMessage(message: amqplib.ConsumeMessage): Message<any> {
    const messageData = JSON.parse(message.content.toString());

    // Create Message instance with generic payload (no type transformation needed)
    return new Message(
      messageData.origin || messageData._origin,
      messageData.eventGroup || messageData._eventGroup,
      messageData.action || messageData._action,
      messageData.state || messageData._state,
      messageData.context || messageData._context,
      messageData.payload || messageData._payload, // Keep payload as generic object
      messageData.protocol || messageData._protocol,
    );
  }

  /**
   * Acks or nacks a message. If the channel closed meanwhile (e.g. during a retry backoff),
   * the broker has already requeued the message, so there is nothing left to do.
   */
  private _settle(settle: () => void): void {
    try {
      settle();
    } catch (error) {
      this._logger.warn('Could not ack/nack message, channel is closed:', error);
    }
  }
}
