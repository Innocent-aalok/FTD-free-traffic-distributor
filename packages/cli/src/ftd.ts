// The `#!/usr/bin/env node` shebang is added by the tsup banner.
import { main } from "./cli.js";

/** The `ftd` executable. */
process.exitCode = await main(process.argv.slice(2));
