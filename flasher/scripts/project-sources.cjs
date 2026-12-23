'use strict';

// The packaged firmware source and the release change detector must agree.
module.exports = [
  'config/product.json',
  'config/firmware-profiles.json',
  'firmware/CMakeLists.txt',
  'firmware/partitions.csv',
  'firmware/sdkconfig.defaults',
  'firmware/dependencies.lock',
  'firmware/cmake',
  'firmware/main',
  'firmware/web',
  'firmware/setup_web',
  'firmware/tools',
  'tools/firmware/build-base',
  'tools/firmware/idf',
  'tools/esp/requirements.lock.txt',
  'tools/esp/esptool',
  'tools/esp/ports',
  'install.sh',
  'deploy/entrypoint.sh',
  'deploy/platform.sh',
  'deploy/platform',
  'deploy/python/firmware.py',
  'deploy/python/lib',
];
