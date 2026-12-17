import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/cli.ts"],
  format: ["esm"],
  platform: "node",
  target: "node22",
  clean: true,
  // node:sqlite only exists with its prefix; tsup strips it by default.
  removeNodeProtocol: false,
});
