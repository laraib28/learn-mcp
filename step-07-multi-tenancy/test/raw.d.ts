// Lets a test import a file's text with `import text from "./file.sql?raw"`.
declare module "*?raw" {
  const text: string;
  export default text;
}
