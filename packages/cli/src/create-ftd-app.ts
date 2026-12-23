// The `#!/usr/bin/env node` shebang is added by the tsup banner.
import { main } from "./cli.js";

/** The `create-ftd-app` executable: scaffolding with init semantics. */
process.exitCode = await main(["init", ...process.argv.slice(2)]);
