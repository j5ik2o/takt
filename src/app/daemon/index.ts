import '../environment.js';
import { runDaemon } from '../../features/daemon/runDaemon.js';
import { putOwnBinFirstOnProcessPath } from '../../shared/utils/own-bin-path.js';

putOwnBinFirstOnProcessPath();
await runDaemon(process.argv.includes('--resident'));
