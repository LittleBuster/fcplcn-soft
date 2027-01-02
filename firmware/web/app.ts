/**
 * @file app.ts
 * @brief Compose explicitly connected service UI modules and start the application.
 */
import { createCoreUI } from './modules/core.ts';
import { installSelectMenus } from './modules/select.ts';
import { startStandaloneActionToast } from './modules/notices.ts';
import { createHardwareUI } from './modules/hardware.ts';
import { createControllersUI } from './modules/controllers.ts';
import { createMeteoUI } from './modules/meteo.ts';
import { createSecurityUI } from './modules/security.ts';
import { createIrrigationUI } from './modules/irrigation.ts';
import { createTanksUI } from './modules/tanks.ts';
import { createLeaksUI } from './modules/leaks.ts';
import { createThermostatsUI } from './modules/thermostats.ts';
import { createSettingsUI } from './modules/settings.ts';
import { createRs485SettingsUI } from './modules/rs485-settings.ts';
import { createBackupUI } from './modules/backup.ts';
import { createButtonsUI } from './modules/buttons.ts';
import { createFirmwareUI } from './modules/firmware.ts';
import { createBootstrapUI } from './modules/bootstrap.ts';

// Factories attach their own methods before the first event can be handled.
const context = {} as import('./modules/types.ts').UI;
// The bundled Home editor shares the same drafts, validation and command handlers.
export { context as serviceUI };
Object.assign(context, createCoreUI(context));
Object.assign(context, createHardwareUI(context));
Object.assign(context, createControllersUI(context));
Object.assign(context, createMeteoUI(context));
Object.assign(context, createThermostatsUI(context));
Object.assign(context, createSecurityUI(context));
Object.assign(context, createTanksUI(context));
Object.assign(context, createLeaksUI(context));
Object.assign(context, createIrrigationUI(context));
Object.assign(context, createButtonsUI(context));
Object.assign(context, createSettingsUI(context));
Object.assign(context, createRs485SettingsUI(context));
Object.assign(context, createBackupUI(context));
Object.assign(context, createFirmwareUI(context));
Object.assign(context, createBootstrapUI(context));
installSelectMenus();
startStandaloneActionToast();
context.start();
