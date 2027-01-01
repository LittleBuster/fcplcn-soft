/** @file Package only the deterministic PLC service models needed by the isolated hub demo. */
import { copyFile, cp, mkdir } from 'node:fs/promises';

const source = new URL('../../firmware/simulator/', import.meta.url);
const destination = new URL('../dist/firmware/simulator/', import.meta.url);
await mkdir(destination, { recursive: true });
for (const file of [
  'service.cts',
  'hardware_mock.cts',
  'controllers_mock.cts',
  'static_assets.cts',
  'backup_mock.cts',
  'board_profiles_mock.cts',
  'meteo_mock.cts',
  'rs485_diagnostics_mock.cts',
  'thermostats_mock.cts',
  'heating_mock.cts',
  'boiler_protection_mock.cts',
  'power_mock.cts',
  'tanks_mock.cts',
  'leaks_mock.cts',
  'irrigation_mock.cts',
  'thermostat_policy.cts',
  'security_mock.cts',
  'firmware_mock.cts',
  'simulator-inputs.ts',
])
  await copyFile(new URL(file, source), new URL(file, destination));
await cp(
  new URL('../../firmware/web/', import.meta.url),
  new URL('../dist/firmware/web/', import.meta.url),
  { recursive: true },
);
