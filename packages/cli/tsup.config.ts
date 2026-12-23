import { cpSync } from "node:fs";
import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: ["src/ftd.ts", "src/create-ftd-app.ts"],
    format: ["esm"],
    dts: false,
    clean: true,
    target: "es2022",
    noExternal: ["@ftd/shared", "zod"],
    banner: { js: "#!/usr/bin/env node" },
    async onSuccess() {
      cpSync("../../templates/nextjs-zero-cost", "dist/template", {
        recursive: true,
        filter: (src) => !src.includes("node_modules") && !src.includes(".next"),
      });
    },
  },
]);