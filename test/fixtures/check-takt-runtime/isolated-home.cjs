// Keep the OS fallback inside the fixture when HOME is absent. Keep Node's
// actual handling of an explicitly empty HOME.
const os = require('node:os');
const { syncBuiltinESMExports } = require('node:module');

if (process.env.HOME === undefined) {
  os.homedir = () => process.env.FIXTURE_OS_HOME;
  syncBuiltinESMExports();
}
