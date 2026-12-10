import { Gateway } from "./gateway.js";
import { loadConfig } from "./config.js";

const cfg = loadConfig();
const gw = await Gateway.start(cfg);

let shuttingDown = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    gw.log.info({ msg: "shutdown", signal: sig });
    gw.stop().then(() => process.exit(0), () => process.exit(1));
  });
}
