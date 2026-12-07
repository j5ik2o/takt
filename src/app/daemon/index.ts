import '../environment.js';
import { runDaemon } from '../../features/daemon/runDaemon.js';
import { DAEMON_STARTUP_LOG_MAX_BYTES, limitDaemonStdio } from '../../infra/daemon/boundedStdio.js';
import { putOwnBinFirstOnProcessPath } from '../../shared/utils/own-bin-path.js';

putOwnBinFirstOnProcessPath();
if (process.argv.includes('--startup-log')) await limitDaemonStdio(DAEMON_STARTUP_LOG_MAX_BYTES);
await runDaemon(process.argv.includes('--resident'));
