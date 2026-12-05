import base from "./vite.config";
import path from "node:path";
export default {
  ...base,
  base: "./",
  build: { ...base.build, outDir: "dist-demo", rollupOptions: { input: { demo: path.resolve(__dirname, "demo.html") } } },
};
