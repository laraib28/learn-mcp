import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";
import type { InlineConfig, UserConfig } from "vite";

// Widgets live in widgets/<name>/index.html. Each one is built on its own into ONE html file with
// its JavaScript and CSS inlined, because the server hands the host a single `ui://` resource and
// the sandboxed iframe it runs in cannot fetch scripts, styles or fonts from anywhere else.
export const widgetsDir = resolve(import.meta.dirname, "widgets");
export const outDir = resolve(import.meta.dirname, "dist/widgets");

// The build for one widget. The build script calls this once per widget folder.
export function widgetBuildConfig(name: string): InlineConfig {
  return {
    configFile: false,
    root: resolve(widgetsDir, name),
    logLevel: "warn",
    plugins: [react(), viteSingleFile()],
    build: {
      // Written to a scratch folder, then copied to dist/widgets/<name>.html by the build script.
      outDir: resolve(outDir, ".tmp", name),
      emptyOutDir: true,
      target: "es2022",
      cssCodeSplit: false,
      // Never leave an image or font as a separate file: inline everything.
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      reportCompressedSize: false,
    },
  };
}

// Used only by `npm run dev:widgets`: open http://localhost:5173/<name>/ to see a widget in a
// normal browser tab. Outside a host the widget cannot connect, so it shows its waiting state.
export default {
  root: widgetsDir,
  plugins: [react()],
} satisfies UserConfig;
