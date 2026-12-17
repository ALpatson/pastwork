import { defineConfig } from "vitest/config";

export default defineConfig({
  // Tests that start git processes take several seconds on Windows CI runners.
  test: { testTimeout: 30_000 },
});
