// SPDX-FileCopyrightText: 2025 Contributors to the CitrineOS Project
//
// SPDX-License-Identifier: Apache-2.0
import {
  OCPP1_6,
  OCPP1_6_CallAction,
  OCPP2_0_1,
  OCPP2_0_1_CallAction,
  OCPPVersion,
} from '@citrineos/base';
import { describe, expect, it, vi } from 'vitest';
import { ConfigurationDataApi } from '../../src/module/DataApi.js';

const STATION_ID = 'station-1';
const TENANT_ID = 1;
const PASSWORD = 'abcdefghijklmnop0123';

// The endpoint is invoked on a stub so the test needs neither fastify, a broker nor a database.
function aDataApi(protocol: OCPPVersion | null, stationResponse: object | null) {
  const module = {
    config: { maxCachingSeconds: 10 },
    cache: {
      onChange: vi
        .fn()
        .mockResolvedValue(stationResponse === null ? null : JSON.stringify(stationResponse)),
    },
    sendCall: vi.fn().mockResolvedValue({ success: true }),
    locationRepository: {
      readChargingStationByStationId: vi.fn().mockResolvedValue({ protocol }),
    },
    deviceModelRepository: {
      createOrUpdateDeviceModelByStationId: vi.fn().mockResolvedValue([]),
    },
  };
  const api = Object.create(ConfigurationDataApi.prototype);
  Object.assign(api, {
    _module: module,
    _logger: { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  });
  return { api, module };
}

function aRequest(body: { password?: string; setOnCharger?: boolean }) {
  return { body: { stationId: STATION_ID, ...body }, query: { tenantId: TENANT_ID } };
}

function storedPassword(module: ReturnType<typeof aDataApi>['module']): string | undefined {
  const call = module.deviceModelRepository.createOrUpdateDeviceModelByStationId.mock.calls[0];
  return call?.[1].variableAttribute[0].value;
}

describe('ConfigurationDataApi.updatePassword', () => {
  describe('given an OCPP 1.6 station', () => {
    it.each([
      OCPP1_6.ChangeConfigurationResponseStatus.Accepted,
      OCPP1_6.ChangeConfigurationResponseStatus.RebootRequired,
    ])('should push AuthorizationKey and store the hash when %s', async (status) => {
      const { api, module } = aDataApi(OCPPVersion.OCPP1_6, { status });

      const result = await api.updatePassword(aRequest({ password: PASSWORD }));

      expect(result.success).toBe(true);
      expect(module.sendCall).toHaveBeenCalledWith(
        STATION_ID,
        TENANT_ID,
        OCPPVersion.OCPP1_6,
        OCPP1_6_CallAction.ChangeConfiguration,
        { key: 'AuthorizationKey', value: PASSWORD },
        undefined,
        expect.any(String),
      );
      expect(storedPassword(module)).toBe(PASSWORD);
    });

    it('should generate a 20-byte hex AuthorizationKey when no password is given', async () => {
      const { api, module } = aDataApi(OCPPVersion.OCPP1_6, {
        status: OCPP1_6.ChangeConfigurationResponseStatus.Accepted,
      });

      await api.updatePassword(aRequest({}));

      const pushed = module.sendCall.mock.calls[0][4].value;
      expect(pushed).toMatch(/^[0-9a-f]{40}$/);
      expect(storedPassword(module)).toBe(pushed);
    });

    it.each([
      OCPP1_6.ChangeConfigurationResponseStatus.Rejected,
      OCPP1_6.ChangeConfigurationResponseStatus.NotSupported,
    ])('should not store the hash when the station answers %s', async (status) => {
      const { api, module } = aDataApi(OCPPVersion.OCPP1_6, { status });

      const result = await api.updatePassword(aRequest({ password: PASSWORD }));

      expect(result.success).toBe(false);
      expect(
        module.deviceModelRepository.createOrUpdateDeviceModelByStationId,
      ).not.toHaveBeenCalled();
    });

    it('should not store the hash when the station does not answer in time', async () => {
      const { api, module } = aDataApi(OCPPVersion.OCPP1_6, null);

      const result = await api.updatePassword(aRequest({ password: PASSWORD }));

      expect(result.success).toBe(false);
      expect(
        module.deviceModelRepository.createOrUpdateDeviceModelByStationId,
      ).not.toHaveBeenCalled();
    });

    it('should only store the hash when setOnCharger is true', async () => {
      const { api, module } = aDataApi(OCPPVersion.OCPP1_6, null);

      const result = await api.updatePassword(aRequest({ password: PASSWORD, setOnCharger: true }));

      expect(result.success).toBe(true);
      expect(module.sendCall).not.toHaveBeenCalled();
      expect(module.locationRepository.readChargingStationByStationId).not.toHaveBeenCalled();
      expect(storedPassword(module)).toBe(PASSWORD);
    });
  });

  it.each([OCPPVersion.OCPP2_0_1, null])(
    'should push SetVariables BasicAuthPassword for a %s station',
    async (protocol) => {
      const { api, module } = aDataApi(protocol, {
        setVariableResult: [{ attributeStatus: OCPP2_0_1.SetVariableStatusEnumType.Accepted }],
      });

      const result = await api.updatePassword(aRequest({ password: PASSWORD }));

      expect(result.success).toBe(true);
      expect(module.sendCall).toHaveBeenCalledWith(
        STATION_ID,
        TENANT_ID,
        OCPPVersion.OCPP2_0_1,
        OCPP2_0_1_CallAction.SetVariables,
        expect.objectContaining({
          setVariableData: [expect.objectContaining({ attributeValue: PASSWORD })],
        }),
        undefined,
        expect.any(String),
      );
      expect(storedPassword(module)).toBe(PASSWORD);
    },
  );
});
