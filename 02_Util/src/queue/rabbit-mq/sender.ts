// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0
import type {
  CircuitBreakerState,
  IMessage,
  IMessageConfirmation,
  IMessageSender,
  OcppRequest,
  OcppResponse,
  SystemConfig,
} from '@citrineos/base';
import {
  AbstractMessageSender,
  CircuitBreaker,
  MessageOrigin,
  MessageState,
  OcppError,
} from '@citrineos/base';
import * as amqplib from 'amqplib';
import { instanceToPlain } from 'class-transformer';
import { randomUUID } from 'crypto';
import type { ILogObj } from 'tslog';
import { Logger } from 'tslog';

type ReturnedMessage = {
  fields: { replyCode: number; replyText: string };
  properties: { messageId?: string };
};

/**
 * Implementation of a {@link IMessageSender} using RabbitMQ as the underlying transport.
 */
export class RabbitMqSender extends AbstractMessageSender implements IMessageSender {
  /**
   * Constants
   */
  private static readonly QUEUE_PREFIX = 'amqp_queue_';
  private static readonly RECONNECT_DELAY = 5000;
  // The sender has no heartbeat, so a half-open TCP connection can leave the broker ack pending forever.
  private static readonly CONFIRM_TIMEOUT_MS = 5000;

  /**
   * Fields
   */
  protected _connection?: amqplib.Connection;
  protected _channel?: amqplib.ConfirmChannel;
  private _abortReconnectController?: AbortController;
  private _circuitBreaker: CircuitBreaker;
  private _reconnectInterval?: NodeJS.Timeout;
  private _connectPromise?: Promise<amqplib.ConfirmChannel>;
  // messageId of in-flight mandatory publications -> basic.return info, set when the broker returns it.
  private readonly _pendingMandatory = new Map<
    string,
    { replyCode: number; replyText: string } | null
  >();

  /**
   * Constructor for the class.
   *
   * @param {SystemConfig} config - The system configuration.
   * @param {Logger<ILogObj>} [logger] - The logger object.
   */
  constructor(config: SystemConfig, logger?: Logger<ILogObj>, circuitBreaker?: CircuitBreaker) {
    super(config, logger);
    this._circuitBreaker = circuitBreaker ?? new CircuitBreaker();
    this._circuitBreaker.onStateChange(this._onCircuitBreakerStateChange.bind(this));
    this._connectOnce()
      .then((channel) => {
        this._channel = channel;
      })
      .catch((error) => {
        this._logger.error('Failed to connect to RabbitMQ', error);
      });
  }

  /**
   * Methods
   */

  /**
   * Sends a request message with an optional payload and returns a promise that resolves to the confirmation message.
   *
   * @param {IMessage<OcppRequest>} message - The message to be sent.
   * @param {OcppRequest | undefined} payload - The optional payload to be sent with the message.
   * @return {Promise<IMessageConfirmation>} A promise that resolves to the confirmation message.
   */
  sendRequest(
    message: IMessage<OcppRequest>,
    payload?: OcppRequest | undefined,
  ): Promise<IMessageConfirmation> {
    return this.send(message, payload, MessageState.Request);
  }

  /**
   * Sends a response message and returns a promise of the message confirmation.
   *
   * @param {IMessage<OcppResponse | OcppError>} message - The message to send.
   * @param {OcppResponse | OcppError} payload - The payload to include in the response.
   * @return {Promise<IMessageConfirmation>} - A promise that resolves to the message confirmation.
   */
  sendResponse(
    message: IMessage<OcppResponse | OcppError>,
    payload?: OcppResponse | OcppError,
  ): Promise<IMessageConfirmation> {
    return this.send(message, payload, MessageState.Response);
  }

  /**
   * Sends a message and returns a promise that resolves to a message confirmation.
   * On the mandatory path (CSMS requests), `success` means routed to a queue and confirmed by the broker, not yet written to the socket or accepted by the station.
   *
   * @param {IMessage<OcppRequest | OcppResponse | OcppError>} message - The message to be sent.
   * @param {OcppRequest | OcppResponse | OcppError} [payload] - The payload to be included in the message.
   * @param {MessageState} [state] - The state of the message.
   * @return {Promise<IMessageConfirmation>} - A promise that resolves to a message confirmation.
   */
  async send(
    message: IMessage<OcppRequest | OcppResponse | OcppError>,
    payload?: OcppRequest | OcppResponse | OcppError,
    state?: MessageState,
  ): Promise<IMessageConfirmation> {
    if (this._circuitBreaker.state === 'CLOSED') {
      return { success: false, payload: 'Circuit breaker is CLOSED. Cannot send message.' };
    }

    if (payload) {
      message.payload = payload;
    }

    if (state) {
      message.state = state;
    }

    if (!message.state) {
      return { success: false, payload: 'Message state must be set' };
    }

    if (!message.payload) {
      return { success: false, payload: 'Message payload must be set' };
    }

    const exchange = this._config.util.messageBroker.amqp?.exchange as string;
    if (!this._channel) {
      throw new Error('RabbitMQ is down: cannot publish.');
    }
    const channel = this._channel;

    this._logger.debug(`Publishing to ${exchange}:`, message);

    const content = Buffer.from(JSON.stringify(instanceToPlain(message)), 'utf-8');
    const options: amqplib.Options.Publish = {
      contentEncoding: 'utf-8',
      contentType: 'application/json',
      headers: {
        origin: message.origin.toString(),
        eventGroup: message.eventGroup.toString(),
        action: message.action.toString(),
        state: message.state.toString(),
        ...message.context,
        tenantId: message.context.tenantId.toString(),
      },
    };

    // Only CSMS->station commands are mandatory: responses and station-originated messages keep
    // their fire-and-forget behaviour, as the station would otherwise see a different outcome.
    if (
      message.state === MessageState.Request &&
      message.origin === MessageOrigin.ChargingStationManagementSystem
    ) {
      return this._publishMandatory(channel, exchange || '', content, options, message);
    }

    const success = channel.publish(exchange || '', '', content, options);
    return { success };
  }

  /**
   * Publishes a mandatory message and waits for the broker confirm, never rejecting.
   */
  private _publishMandatory(
    channel: amqplib.ConfirmChannel,
    exchange: string,
    content: Buffer,
    options: amqplib.Options.Publish,
    message: IMessage<OcppRequest | OcppResponse | OcppError>,
  ): Promise<IMessageConfirmation> {
    const messageId = randomUUID();
    const { stationId, tenantId, correlationId } = message.context;
    const describe = `stationId=${stationId} tenantId=${tenantId} action=${message.action} correlationId=${correlationId}`;

    return new Promise<IMessageConfirmation>((resolve) => {
      let settled = false;
      const settle = (confirmation: IMessageConfirmation) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this._pendingMandatory.delete(messageId);
        resolve(confirmation);
      };
      const fail = (reason: string) => {
        if (settled) {
          return;
        }
        this._logger.warn(`RabbitMQ publish not confirmed (${reason}): ${describe}`);
        settle({
          success: false,
          payload: `Message not confirmed by broker (${reason}) for identifier ${tenantId}:${stationId}, action ${message.action}`,
        });
      };

      this._pendingMandatory.set(messageId, null);
      const timer = setTimeout(
        () => fail(`no ack within ${RabbitMqSender.CONFIRM_TIMEOUT_MS} ms`),
        RabbitMqSender.CONFIRM_TIMEOUT_MS,
      );

      try {
        channel.publish(
          exchange,
          '',
          content,
          { ...options, mandatory: true, messageId },
          (err) => {
            if (err) {
              fail(`nack or channel error: ${err instanceof Error ? err.message : String(err)}`);
              return;
            }
            // basic.return is delivered before basic.ack for an unroutable mandatory message.
            const returned = this._pendingMandatory.get(messageId);
            if (returned) {
              this._logger.warn(
                `RabbitMQ returned unroutable message (${returned.replyCode} ${returned.replyText}): ${describe}`,
              );
              settle({
                success: false,
                payload: `Message unroutable: no queue bound for identifier ${tenantId}:${stationId}, action ${message.action}`,
              });
              return;
            }
            settle({ success: true });
          },
        );
      } catch (err) {
        fail(`publish failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }

  /**
   * Shuts down the sender by closing the client.
   *
   * @return {Promise<void>} A promise that resolves when the client is closed.
   */
  shutdown(): Promise<void> {
    this._abortReconnectController?.abort();
    return Promise.resolve();
  }

  /**
   * Protected Methods
   */

  /**
   * Ensures a single reconnect sequence runs at a time.
   *
   * The reconnect interval and the circuit breaker's own OPEN state-change callback can
   * both independently trigger `_connectWithRetry()`. Since `_connectWithRetry()` calls
   * `triggerSuccess()` synchronously (which can itself fire the OPEN state-change callback)
   * before returning, an in-flight call could otherwise spawn a concurrent one, producing two
   * live AMQP channels and leaving `this._channel` pointing at whichever one resolved last.
   * Callers must go through this method instead of calling `_connectWithRetry()` directly.
   *
   * @param {AbortSignal} [abortSignal] - Optional abort signal to stop retrying.
   * @return {Promise<amqplib.ConfirmChannel>} A promise that resolves to the AMQP channel.
   */
  private _connectOnce(abortSignal?: AbortSignal): Promise<amqplib.ConfirmChannel> {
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
   * @return {Promise<amqplib.ConfirmChannel>} A promise that resolves to the AMQP channel.
   */
  protected async _connectWithRetry(abortSignal?: AbortSignal): Promise<amqplib.ConfirmChannel> {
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
        connection = await amqplib.connect(url);
        // Listeners go on before any setup call: an unhandled 'error' (e.g. ACCESS_REFUSED on
        // assertExchange) is thrown out of amqplib's frame loop and kills the process.
        connection.on('error', (err) => {
          this._logger.warn('RabbitMQ connection error during setup', err);
        });
        this._connection = connection;
        const channel = await connection.createConfirmChannel();
        channel.on('error', (err) => {
          this._logger.error('AMQP channel error', err);
        });
        // Attached per channel so it follows every reconnect.
        // @types/amqplib omits replyCode/replyText from the basic.return fields.
        channel.on('return', (returned: ReturnedMessage) => {
          const messageId = returned.properties.messageId;
          if (messageId !== undefined && this._pendingMandatory.has(messageId)) {
            this._pendingMandatory.set(messageId, {
              replyCode: returned.fields.replyCode,
              replyText: returned.fields.replyText,
            });
          }
        });
        const exchange = this._config.util.messageBroker.amqp?.exchange as string;
        if (exchange) {
          await channel.assertExchange(exchange, 'headers', { durable: false });
        }
        // A channel can be closed by the broker (e.g. a 403/404 on publish) while the connection
        // stays up. Dropping the connection instead of closing it would leak one per reconnect.
        const channelConnection = connection;
        channel.on('close', () => this._closeConnectionOfClosedChannel(channelConnection));
        this._setupConnectionListeners();
        this._circuitBreaker.triggerSuccess();
        return channel;
      } catch (err) {
        this._logger.error('RabbitMQ connect failed, triggering circuit breaker failure', err);
        if (connection) {
          this._closeFailedConnection(connection);
        }
        this._circuitBreaker.triggerFailure((err as Error)?.message);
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
      this._connection = undefined;
    }
    // Not awaited: close() only settles on Close-Ok, so a broker dying mid-close would stall
    // the retry loop (and every _connectOnce() caller) forever.
    Promise.resolve()
      .then(() => connection.close())
      .catch((error) => {
        this._logger.warn('Closing RabbitMQ connection after failed setup failed.', error);
      });
  }

  /**
   * Closes the connection behind a channel that was closed, so that the connection 'close'
   * listener ({@link _handleDisconnect}) reconnects without leaving it open on the broker.
   * No-op if `connection` has already been dropped or superseded by a newer connection.
   */
  private _closeConnectionOfClosedChannel(
    connection: Awaited<ReturnType<typeof amqplib.connect>>,
  ): void {
    if (connection !== this._connection) {
      return;
    }
    this._logger.warn('AMQP channel closed. Closing its connection to reconnect.');
    Promise.resolve()
      .then(() => connection.close())
      .catch((error) => {
        this._logger.warn('Closing RabbitMQ connection failed, handling as disconnect.', error);
        if (this._connection === connection) {
          void this._handleDisconnect();
        }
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
          'Circuit breaker CLOSED: shutting down RabbitMQ sender. Reason:',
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
          'Circuit breaker is FAILING. RabbitMQ sender will not send messages until recovery. Reason:',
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
    if (this._circuitBreaker.state === 'CLOSED' || this._circuitBreaker.state === 'FAILING') {
      this._startReconnectInterval();
    }
  }
}
