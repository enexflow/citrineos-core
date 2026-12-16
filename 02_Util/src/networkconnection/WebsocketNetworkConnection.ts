// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0
/* eslint-disable */
import type {
  IAuthenticator,
  ICache,
  IMessageRouter,
  INetworkConnection,
  IWebsocketConnection,
  OCPPVersionType,
  SystemConfig,
  WebsocketServerConfig,
} from '@citrineos/base';
import {
  CacheNamespace,
  createIdentifier,
  getStationIdFromIdentifier,
  getTenantIdFromIdentifier,
} from '@citrineos/base';
import { randomUUID } from 'crypto';
import fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import { Duplex } from 'stream';
import type { SecureContextOptions } from 'tls';
import type { ILogObj } from 'tslog';
import { Logger } from 'tslog';
import type { ErrorEvent, MessageEvent } from 'ws';
import { WebSocket, WebSocketServer } from 'ws';
import type { IUpgradeError } from './authenticator/errors/IUpgradeError.js';

interface ConnectionState {
  connectionId: string;
  serverId: string;
  // Reset at each ping, set back by a pong or any message: still false at the next ping = dead peer.
  isAlive: boolean;
  pingTimer?: NodeJS.Timeout;
}

export class WebsocketNetworkConnection implements INetworkConnection {
  // Multiplier applied to a server's pingInterval to derive the TTL of its
  // Connections cache entries, so a crashed instance's entries expire on their
  // own instead of blocking reconnection on another instance indefinitely.
  private static readonly CONNECTION_TTL_PING_INTERVAL_MULTIPLIER = 3;

  protected _cache: ICache;
  protected _config: SystemConfig;
  protected _logger: Logger<ILogObj>;
  private _identifierConnections: Map<string, WebSocket> = new Map();
  private _connectionStates: WeakMap<WebSocket, ConnectionState> = new WeakMap();
  // websocketServers id as key and http server as value
  private _httpServersMap: Map<string, http.Server | https.Server>;
  private _authenticator: IAuthenticator;
  private _router: IMessageRouter;
  private _doesChargingStationExistByStationId?: (
    tenantId: number,
    stationId: string,
  ) => Promise<boolean>;

  constructor(
    config: SystemConfig,
    cache: ICache,
    authenticator: IAuthenticator,
    router: IMessageRouter,
    logger?: Logger<ILogObj>,
    doesChargingStationExistByStationId?: (tenantId: number, stationId: string) => Promise<boolean>,
  ) {
    this._cache = cache;
    this._config = config;
    this._doesChargingStationExistByStationId = doesChargingStationExistByStationId;
    this._logger = logger
      ? logger.getSubLogger({ name: this.constructor.name })
      : new Logger<ILogObj>({ name: this.constructor.name });
    this._authenticator = authenticator;
    router.networkHook = this.sendMessage.bind(this);
    this._router = router;

    this._httpServersMap = new Map<string, http.Server | https.Server>();
    this._config.util.networkConnection.websocketServers.forEach(async (websocketServerConfig) => {
      const _httpServer = await this._createAndStartWebsocketServer(websocketServerConfig);
      this._httpServersMap.set(websocketServerConfig.id, _httpServer);
    });
  }

  /**
   * Send a message to the charging station specified by the identifier.
   *
   * @param {string} identifier - The identifier of the client.
   * @param {string} message - The message to send.
   * @return {void} rejects the promise if message fails to send, otherwise returns void.
   */
  sendMessage(identifier: string, message: string): Promise<void> {
    return new Promise<void>(async (resolve, reject) => {
      try {
        const clientConnection = await this._getConnection(identifier);
        if (clientConnection) {
          const websocketConnection = this._identifierConnections.get(identifier);
          if (
            websocketConnection &&
            !this._isOwner(clientConnection, websocketConnection) &&
            websocketConnection.readyState === WebSocket.OPEN
          ) {
            const errorMsg = `${identifier} reconnected to another instance, not sending on the replaced websocket`;
            this._logger.warn(errorMsg);
            websocketConnection.close(1000, 'Replaced by a new connection');
            reject(new Error(errorMsg));
          } else if (websocketConnection && websocketConnection.readyState === WebSocket.OPEN) {
            websocketConnection.send(message, (error) => {
              if (error) {
                reject(error); // Reject the promise with the error
              } else {
                resolve(); // Resolve the promise with true indicating success
              }
            });
          } else {
            const errorMsg = 'Websocket connection is not ready - ' + identifier;
            this._logger.fatal(errorMsg);
            websocketConnection?.close(1011, errorMsg);
            reject(new Error(errorMsg)); // Reject with a new error
          }
        } else {
          const errorMsg = 'Cannot identify client connection for ' + identifier;
          // This can happen when a charging station disconnects in the moment a message is trying to send.
          // Retry logic on the message sender might not suffice as charging station might connect to different instance.
          this._logger.error(errorMsg);
          this._identifierConnections
            .get(identifier)
            ?.close(1011, 'Failed to get connection information for ' + identifier);
          reject(new Error(errorMsg)); // Reject with a new error
        }
      } catch (error) {
        reject(error);
      }
    });
  }

  bindNetworkHook(): (identifier: string, message: string) => Promise<void> {
    return (identifier: string, message: string) => this.sendMessage(identifier, message);
  }

  async disconnect(tenantId: number, stationId: string): Promise<boolean> {
    const identifier = createIdentifier(tenantId, stationId);

    const websocketConnection = this._identifierConnections.get(identifier);

    if (!websocketConnection) {
      this._logger.warn(
        `No websocket connection found for tenantId ${tenantId} and stationId ${stationId}, will still deregister from router.`,
      );
    }
    websocketConnection?.close(1000, 'Disconnected by admin request');
    const deregistered = await this._router?.deregisterConnection(tenantId, stationId);

    return !!websocketConnection && deregistered;
  }

  async shutdown(): Promise<void> {
    // Stop accepting new connections before closing the ones already established,
    // so their 'close' handler has a chance to run (deregistering from the cache
    // and the router) instead of being killed outright by the process exiting.
    await Promise.all(
      Array.from(this._httpServersMap.values()).map(
        (server) => new Promise<void>((resolve) => server.close(() => resolve())),
      ),
    );
    await this._closeActiveConnections();
  }

  /**
   * Closes every currently established websocket connection, waiting for each
   * to complete its close handshake (up to `gracePeriodMs`) before terminating
   * it, so the 'close' event handler runs and cleans up the cache/router state.
   *
   * @param {number} gracePeriodMs - Time to wait for a graceful close before forcing termination.
   */
  private async _closeActiveConnections(gracePeriodMs = 1000): Promise<void> {
    await Promise.all(
      Array.from(this._identifierConnections.values()).map(
        (ws) =>
          new Promise<void>((resolve) => {
            if (ws.readyState === WebSocket.CLOSED) {
              resolve();
              return;
            }
            const forceClose = setTimeout(() => {
              ws.terminate();
              resolve();
            }, gracePeriodMs);
            ws.once('close', () => {
              clearTimeout(forceClose);
              resolve();
            });
            ws.close(1001, 'Server shutting down');
          }),
      ),
    );
  }

  /**
   * Updates certificates for a specific server with the provided TLS key, certificate chain, and optional
   * root CA.
   *
   * @param {string} serverId - The ID of the server to update.
   * @param {string} tlsKey - The TLS key to set.
   * @param {string} tlsCertificateChain - The TLS certificate chain to set.
   * @param {string} [rootCA] - The root CA to set (optional).
   * @return {void} void
   */
  updateTlsCertificates(
    serverId: string,
    tlsKey: string,
    tlsCertificateChain: string,
    rootCA?: string,
  ): void {
    let httpsServer = this._httpServersMap.get(serverId);

    if (httpsServer && httpsServer instanceof https.Server) {
      const secureContextOptions: SecureContextOptions = {
        key: tlsKey,
        cert: tlsCertificateChain,
      };
      if (rootCA) {
        secureContextOptions.ca = rootCA;
      }
      httpsServer.setSecureContext(secureContextOptions);
      this._logger.info(`Updated TLS certificates in SecureContextOptions for server ${serverId}`);
    } else {
      throw new TypeError(`Server ${serverId} is not a https server.`);
    }
  }

  /**
   * Dynamically adds a new websocket server at runtime and starts it.
   *
   * @param {WebsocketServerConfig} websocketServerConfig
   * @returns {Promise<void>}
   */
  async addWebsocketServer(websocketServerConfig: WebsocketServerConfig): Promise<void> {
    const httpServer = await this._createAndStartWebsocketServer(websocketServerConfig);
    this._httpServersMap.set(websocketServerConfig.id, httpServer);
  }

  private _onHttpRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'healthy' }));
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          message: `Route ${req.method}:${req.url} not found`,
          error: 'Not Found',
          statusCode: 404,
        }),
      );
    }
  }

  /**
   * Method to validate websocket upgrade requests and pass them to the socket server.
   *
   * @param {IncomingMessage} req - The request object.
   * @param {Duplex} socket - Websocket duplex stream.
   * @param {Buffer} head - Websocket buffer.
   * @param {WebSocketServer} wss - Websocket server.
   * @param {WebsocketServerConfig} websocketServerConfig - websocket server config.
   */
  private async _upgradeRequest(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    wss: WebSocketServer,
    websocketServerConfig: WebsocketServerConfig,
  ) {
    // Failed mTLS and TLS requests are rejected by the server before getting this far
    this._logger.debug(
      'On upgrade request',
      req.method,
      req.url,
      req.headers,
      websocketServerConfig,
    );

    try {
      // Resolve tenant at upgrade time (query param, path segment, header),
      // falling back to the server-configured tenant if none provided.
      const resolvedTenantId = websocketServerConfig.dynamicTenantResolution
        ? this._extractTenantIdFromRequest(req, websocketServerConfig) ??
          websocketServerConfig.tenantId
        : websocketServerConfig.tenantId;

      // Attach resolved tenant to request so downstream handlers (connection) can use it
      (req as any).__resolvedTenantId = resolvedTenantId;

      const { identifier } = await this._authenticator.authenticate(req, resolvedTenantId, {
        securityProfile: websocketServerConfig.securityProfile,
        allowUnknownChargingStations: websocketServerConfig.allowUnknownChargingStations,
      });

      this._logger.debug('Successfully registered websocket client', identifier);

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } catch (error: any) {
      /**
       * See {@link IUpgradeError.terminateConnection}
       **/
      error?.terminateConnection?.(socket) || this._terminateConnectionInternalError(socket);
      this._logger.warn(error);
    }
  }

  /**
   * Utility function to reject websocket upgrade requests with 500 status code.
   * @param socket - Websocket duplex stream.
   */
  private _terminateConnectionInternalError(socket: Duplex) {
    socket.write('HTTP/1.1 500 Internal Server Error\r\n');
    socket.write('\r\n');
    socket.end();
    socket.destroy();
  }

  /**
   * Internal method to handle new client connection and ensures supported protocols are used.
   *
   * @param {Set<string>} protocols - The set of protocols to handle.
   * @param {IncomingMessage} _req - The request object.
   * @param {string} wsServerProtocol - The websocket server protocol.
   * @return {boolean|string} - Returns the protocol version if successful, otherwise false.
   */
  private _handleProtocols(
    protocols: Set<string>,
    _req: http.IncomingMessage,
    wsServerProtocol: OCPPVersionType,
  ) {
    // Only supports configured protocol version
    if (protocols.has(wsServerProtocol)) {
      return wsServerProtocol;
    }
    this._logger.error(
      `Protocol mismatch. Charger supports: [${[...protocols].join(', ')}], but server expects: '${wsServerProtocol}'.`,
    );
    // Reject the client trying to connect
    return false;
  }

  /**
   * Internal method to handle the connection event when a WebSocket connection is established.
   * This happens after successful protocol exchange with client.
   *
   * @param {WebSocket} ws - The WebSocket object representing the connection.
   * @param {WebsocketServerConfig} websocketServerConfig - The websocket server configuration.
   * @param {number} pingInterval - The ping interval in seconds.
   * @param {IncomingMessage} req - The request object associated with the connection.
   * @return {void}
   */
  private async _onConnection(
    ws: WebSocket,
    websocketServerConfig: WebsocketServerConfig,
    pingInterval: number,
    req: http.IncomingMessage,
  ): Promise<void> {
    if (!ws.protocol) {
      this._logger.debug('Websocket connection without protocol');
      return;
    } else {
      // Pause the WebSocket event emitter until broker is established
      ws.pause();

      const stationId = this._getClientIdFromUrl(req.url as string);
      // Prefer tenant resolved during upgrade; fallback to server-configured tenant.
      const tenantId = (req as any).__resolvedTenantId ?? websocketServerConfig.tenantId;

      const checker =
        this._doesChargingStationExistByStationId ??
        this._router.doesChargingStationExistByStationId?.bind(this._router);

      if (!checker) {
        throw new Error('No method available to check if charging station exists');
      }

      const exists = await checker(tenantId, stationId);

      if (!exists && !websocketServerConfig.allowUnknownChargingStations) {
        this._logger.error(
          'Rejecting connection: station %s not found in tenant %s',
          stationId,
          tenantId,
        );
        ws.close(1011, 'Unknown charging station');
        return;
      }

      const identifier = createIdentifier(tenantId, stationId);

      // Enforce optional per-tenant connection limit if configured
      const maxConnections = websocketServerConfig.maxConnectionsPerTenant;
      if (typeof maxConnections === 'number' && maxConnections > 0) {
        const currentCount = [...this._identifierConnections.keys()].filter(
          (k) => getTenantIdFromIdentifier(k) === tenantId,
        ).length;
        if (currentCount >= maxConnections) {
          this._logger.warn(
            `Tenant ${tenantId} exceeded max connections (${maxConnections}), rejecting ${identifier}`,
          );
          ws.close(1013, 'Tenant connection limit exceeded');
          return;
        }
      }

      const connectionId = randomUUID();
      const previousWs = this._identifierConnections.get(identifier);
      this._identifierConnections.set(identifier, ws);
      this._connectionStates.set(ws, {
        connectionId,
        serverId: websocketServerConfig.id,
        isAlive: true,
      });
      try {
        // Get IP address of client
        const ip =
          req.headers['x-forwarded-for']?.toString().split(',')[0].trim() ||
          req.socket.remoteAddress ||
          'N/A';
        const port = req.socket.remotePort as number;
        const connLogger = this._logger.getSubLogger({
          name: `T${tenantId}:${stationId}`,
        });
        connLogger.info('Client websocket connected', identifier, ip, port, ws.protocol);

        // Register client
        const websocketConnection: IWebsocketConnection = {
          id: websocketServerConfig.id,
          protocol: ws.protocol,
          connectionId,
        };
        let registered = await this._cache.set(
          identifier,
          JSON.stringify(websocketConnection),
          CacheNamespace.Connections,
          pingInterval * WebsocketNetworkConnection.CONNECTION_TTL_PING_INTERVAL_MULTIPLIER,
        );
        registered =
          registered && (await this._router.registerConnection(tenantId, stationId, ws.protocol));
        if (!registered) {
          connLogger.fatal('Failed to register websocket client', identifier);
          throw new Error('Failed to register websocket client');
        }

        // A close emitted before the listeners below exist is lost, and nothing else would clean up.
        if (ws.readyState !== WebSocket.OPEN) {
          connLogger.warn('Websocket closed while registering, rolling back', identifier);
          await this._rollbackFailedConnection(identifier, ws, previousWs, pingInterval);
          return;
        }

        connLogger.info('Successfully connected new charging station.', identifier);

        // Register all websocket events
        this._registerWebsocketEvents(identifier, ws, pingInterval);

        // Resume the WebSocket event emitter after events have been subscribed to
        ws.resume();

        // The newer connection wins; the old one's close handler sees it no longer owns the station.
        if (previousWs && previousWs !== ws) {
          connLogger.info('Closing previous websocket replaced by the new connection', identifier);
          previousWs.close(1000, 'Replaced by a new connection');
        }
      } catch (error) {
        this._logger.fatal('Failed to subscribe to message broker for ', identifier);
        await this._rollbackFailedConnection(identifier, ws, previousWs, pingInterval).catch(
          (rollbackError) =>
            this._logger.error('Failed to roll back connection for', identifier, rollbackError),
        );
        ws.close(1011, 'Failed to subscribe to message broker for ' + identifier);
      }
    }
  }

  /**
   * Undoes a connection whose registration failed, so the station is left as if it never came:
   * the previous websocket, if still open, gets the station back; otherwise it is unregistered.
   */
  private async _rollbackFailedConnection(
    identifier: string,
    ws: WebSocket,
    previousWs: WebSocket | undefined,
    pingInterval: number,
  ): Promise<void> {
    if (this._identifierConnections.get(identifier) !== ws) {
      return;
    }
    const previousState = previousWs ? this._connectionStates.get(previousWs) : undefined;
    if (previousWs && previousState && previousWs.readyState === WebSocket.OPEN) {
      this._identifierConnections.set(identifier, previousWs);
      const previousConnection: IWebsocketConnection = {
        id: previousState.serverId,
        protocol: previousWs.protocol,
        connectionId: previousState.connectionId,
      };
      await this._cache.set(
        identifier,
        JSON.stringify(previousConnection),
        CacheNamespace.Connections,
        pingInterval * WebsocketNetworkConnection.CONNECTION_TTL_PING_INTERVAL_MULTIPLIER,
      );
      return;
    }
    await this._onWebsocketClosed(identifier, ws);
  }

  /**
   * Internal method to register event listeners for the WebSocket connection.
   *
   * @param {string} identifier - The unique identifier of the connection, i.e. the combination of tenantId and stationId.
   * @param {WebSocket} ws - The WebSocket object representing the connection.
   * @param {number} pingInterval - The ping interval in seconds.
   * @return {void} This function does not return anything.
   */
  private _registerWebsocketEvents(identifier: string, ws: WebSocket, pingInterval: number): void {
    ws.onerror = (event: ErrorEvent) => {
      this._logger.error(
        'Connection error encountered for',
        identifier,
        event.error,
        event.message,
        event.type,
      );
      ws.close(1011, event.message);
    };
    ws.onmessage = (event: MessageEvent) => {
      this._markAlive(ws);
      this._onMessage(identifier, event.data.toString(), ws.protocol as OCPPVersionType);
    };

    ws.once('close', () => {
      clearTimeout(this._connectionStates.get(ws)?.pingTimer);
      this._onWebsocketClosed(identifier, ws).catch((error) =>
        this._logger.error('Failed to clean up closed connection for', identifier, error),
      );
    });

    ws.on('ping', async (message) => {
      this._logger.debug(`Ping received for ${identifier} with message ${JSON.stringify(message)}`);
      ws.pong(message);
    });

    ws.on('pong', () => {
      this._logger.debug('Pong received for', identifier);
      this._markAlive(ws);
    });

    this._ping(identifier, ws, pingInterval);
  }

  /**
   * Unregisters a closed websocket, but only to the extent it still holds the station:
   * a late close of a replaced websocket must not tear down its successor.
   */
  private async _onWebsocketClosed(identifier: string, ws: WebSocket): Promise<void> {
    if (this._identifierConnections.get(identifier) !== ws) {
      this._logger.info('Replaced connection closed for', identifier);
      return;
    }
    this._identifierConnections.delete(identifier);
    const tenantId = getTenantIdFromIdentifier(identifier);
    const stationId = getStationIdFromIdentifier(identifier);
    const clientConnection = await this._getConnection(identifier);
    if (this._identifierConnections.has(identifier)) {
      this._logger.info('Replaced connection closed for', identifier);
      return;
    }
    if (clientConnection && !this._isOwner(clientConnection, ws)) {
      this._logger.info('Connection closed for', identifier, '- held by another instance now');
      await this._router.releaseConnection(tenantId, stationId);
      return;
    }
    this._logger.info('Connection closed for', identifier);
    await this._cache.remove(identifier, CacheNamespace.Connections);
    await this._router.deregisterConnection(tenantId, stationId);
  }

  /**
   * Internal method to handle the incoming message from the websocket client.
   *
   * @param {string} identifier - The client identifier.
   * @param {string} message - The incoming message from the client.
   * @param {OCPPVersionType} protocol - The OCPP protocol version of the client, 'ocpp1.6' or 'ocpp2.0.1'.
   * @return {void} This function does not return anything.
   */
  private _onMessage(identifier: string, message: string, protocol: OCPPVersionType): void {
    this._router.onMessage(identifier, message, new Date(), protocol);
  }

  /**
   * Internal method to handle the error event for the WebSocket server.
   *
   * @param {WebSocketServer} wss - The WebSocket server instance.
   * @param {Error} error - The error object.
   * @return {void} This function does not return anything.
   */
  private _onError(wss: WebSocketServer, error: Error): void {
    this._logger.error(error);
    // TODO: Try to recover the Websocket server
  }

  /**
   * Internal method to handle the event when the WebSocketServer is closed.
   *
   * @param {WebSocketServer} wss - The WebSocketServer instance.
   * @return {void} This function does not return anything.
   */
  private _onClose(wss: WebSocketServer): void {
    this._logger.debug('Websocket Server closed');
    // TODO: Try to recover the Websocket server
  }

  /**
   * Pings the client every `pingInterval` seconds, and terminates it when the previous ping
   * got neither a pong nor a message: a dead connection is closed within 2 x `pingInterval`.
   * Also closes the websocket once the station's cache entry is gone or held by a newer connection.
   *
   * @param {string} identifier - The identifier of the client connection.
   * @param {WebSocket} ws - The WebSocket connection to ping.
   * @param {number} pingInterval - The ping interval in seconds.
   */
  private _ping(identifier: string, ws: WebSocket, pingInterval: number): void {
    const state = this._connectionStates.get(ws);
    if (!state) {
      return;
    }
    state.pingTimer = setTimeout(() => {
      if (ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (!state.isAlive) {
        this._logger.warn(
          `No pong nor message from ${identifier} since the last ping, terminating connection`,
        );
        ws.terminate();
        return;
      }
      state.isAlive = false;
      this._logger.debug('Pinging client', identifier);
      ws.ping();
      this._ping(identifier, ws, pingInterval);
      this._refreshConnection(identifier, ws, pingInterval).catch((error) =>
        this._logger.error('Failed to refresh connection for', identifier, error),
      );
    }, pingInterval * 1000);
  }

  private async _refreshConnection(
    identifier: string,
    ws: WebSocket,
    pingInterval: number,
  ): Promise<void> {
    const clientConnection = await this._getConnection(identifier);
    if (!clientConnection) {
      ws.close(1011, 'Client is not alive');
    } else if (!this._isOwner(clientConnection, ws)) {
      this._logger.info(`${identifier} reconnected to another instance, closing this websocket`);
      ws.close(1000, 'Replaced by a new connection');
    } else {
      await this._cache.set(
        identifier,
        JSON.stringify(clientConnection),
        CacheNamespace.Connections,
        pingInterval * WebsocketNetworkConnection.CONNECTION_TTL_PING_INTERVAL_MULTIPLIER,
      );
    }
  }

  private _markAlive(ws: WebSocket): void {
    const state = this._connectionStates.get(ws);
    if (state) {
      state.isAlive = true;
    }
  }

  private async _getConnection(identifier: string): Promise<IWebsocketConnection | null> {
    const value: string | null = await this._cache.get(identifier, CacheNamespace.Connections);
    return value ? (JSON.parse(value) as IWebsocketConnection) : null;
  }

  // An entry without connectionId was written by an instance running an older version.
  private _isOwner(clientConnection: IWebsocketConnection, ws: WebSocket): boolean {
    return clientConnection.connectionId === this._connectionStates.get(ws)?.connectionId;
  }

  /**
   *
   * @param url Http upgrade request url used by charger
   * @returns Charger identifier
   */
  private _getClientIdFromUrl(url: string): string {
    // Remove query string first
    const pathOnly = url.split('?')[0];
    return pathOnly.split('/').pop() as string;
  }

  /**
   * Extract tenant id from the incoming upgrade request.
   * Supported sources (in order): query `tenant`/`tenantId`, header `x-tenant-id`,
   * path segment (second-last segment if URL is `/tenant/station`).
   */
  private _extractTenantIdFromRequest(
    req: http.IncomingMessage,
    config: WebsocketServerConfig,
  ): number | undefined {
    try {
      const rawUrl = req.url ?? '';
      const url = new URL(rawUrl, 'http://localhost');
      const segments = url.pathname.split('/').filter(Boolean);

      // Path segment mapping: assume /.../{pathSegment}/{station}
      // We look for a mapping of pathSegment to tenantId.
      if (segments.length >= 2 && config.tenantPathMapping) {
        const pathSegment = segments[segments.length - 2];
        if (config.tenantPathMapping[pathSegment]) {
          return config.tenantPathMapping[pathSegment];
        } else {
          this._logger.debug(`No mapping found for path segment: ${pathSegment}`);
        }
      }
    } catch (err) {
      // If parsing fails, ignore and fall back to server-configured tenant
      this._logger.debug('Failed to extract tenant from request', err);
    }
    return undefined;
  }

  private _generateServerOptions(config: WebsocketServerConfig): https.ServerOptions {
    const serverOptions: https.ServerOptions = {
      key: fs.readFileSync(config.tlsKeyFilePath as string),
      cert: fs.readFileSync(config.tlsCertificateChainFilePath as string),
    };

    if (config.rootCACertificateFilePath) {
      serverOptions.ca = fs.readFileSync(config.rootCACertificateFilePath as string);
    }

    if (config.securityProfile > 2) {
      serverOptions.requestCert = true;
      serverOptions.rejectUnauthorized = true;
    } else {
      serverOptions.rejectUnauthorized = false;
    }

    return serverOptions;
  }

  private _createAndStartWebsocketServer(
    wsConfig: WebsocketServerConfig,
  ): Promise<http.Server | https.Server> {
    return new Promise((resolve) => {
      let httpServer: http.Server | https.Server;
      switch (wsConfig.securityProfile) {
        case 3: // mTLS
        case 2: // TLS
          httpServer = https.createServer(
            this._generateServerOptions(wsConfig),
            this._onHttpRequest.bind(this),
          );
          break;
        case 1:
        case 0:
        default:
          httpServer = http.createServer(this._onHttpRequest.bind(this));
          break;
      }

      const wss = new WebSocketServer({
        noServer: true,
        handleProtocols: (protocols, req) =>
          this._handleProtocols(protocols, req, wsConfig.protocol as OCPPVersionType),
        clientTracking: false,
      });

      wss.on('connection', (ws, req) =>
        this._onConnection(ws, wsConfig, wsConfig.pingInterval, req),
      );
      wss.on('error', (server: any, error: any) => this._onError(server, error));
      wss.on('close', (server: any) => this._onClose(server));

      httpServer.on('upgrade', (req, socket, head) =>
        this._upgradeRequest(req, socket, head, wss, wsConfig),
      );
      httpServer.on('error', (error) => wss.emit('error', error));
      httpServer.on('close', () => wss.emit('close'));

      const protocol = wsConfig.securityProfile > 1 ? 'wss' : 'ws';
      httpServer.listen(wsConfig.port, wsConfig.host, () => {
        this._logger.info(
          `WebsocketServer running on ${protocol}://${wsConfig.host}:${wsConfig.port}/`,
        );
        resolve(httpServer);
      });
    });
  }
}
