import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  minify: true,
  splitting: true,
  sourcemap: false,
  target: "node22",
  banner: {
    js: "#!/usr/bin/env node",
  },
});
