// Only shared, framework-independent checks are bundled into Electron's main process.
export { cloudPermitted, cloudRoute } from '../../hub/shared/cloud';
export { historyRoute } from '../../hub/shared/history-routes';
export { parsePublicSnapshot } from '../../hub/shared/public-snapshot';
export { sceneRequiresOwner } from '../../hub/shared/scene-targets';
export { validLeakRevision, validLeakTelemetry, leakStatus } from '../../hub/shared/leaks';
