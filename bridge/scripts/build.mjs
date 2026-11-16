import { build } from "esbuild";
import { mkdirSync, copyFileSync } from "node:fs";
await build({
  entryPoints: ["src/server.ts"],
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  outfile: "dist/centrehub-bridge.mjs",
  external: ["@anthropic-ai/claude-agent-sdk-*"],
  banner: {
    js: "import {createRequire as centreHubCreateRequire} from 'node:module'; const require=centreHubCreateRequire(import.meta.url);",
  },
  logLevel: "warning",
});
mkdirSync("dist", { recursive: true });
copyFileSync(
  "node_modules/@anthropic-ai/claude-agent-sdk/README.md",
  "dist/claude-agent-sdk-NOTICE.md",
);
