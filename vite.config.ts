import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    // The Node host lives in its own entry so Cloudflare bundles never import node:sqlite.
    entry: { index: "src/index.ts", node: "src/hosts/node.ts" },
    dts: { tsgo: true },
    exports: true,
  },
  lint: {
    options: { typeAware: true, typeCheck: true },
  },
  fmt: {},
});
