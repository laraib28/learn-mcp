// Lets a test import a file's text with `import text from "./file.sql?raw"`.
declare module "*?raw" {
  const text: string;
  export default text;
}

// Vite's import.meta.glob, as the policy tests use it: every matching file's text.
interface ImportMeta {
  glob(pattern: string, options: { query: "?raw"; import: "default"; eager: true }): Record<string, unknown>;
}
