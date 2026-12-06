// DELIBERATELY BAD: a teaching example to compare with create_note in tools.ts.
// Nothing imports this file, so the server never offers this tool. Keep it that way: it can
// save notes that break list_notes. See TOOL-COMPARISON.md.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Category, saveNote } from "./notes";

export function registerBadTool(server: McpServer): void {
  server.registerTool(
    "process", // vague: process what, and how?
    {
      // no title, description, output schema or annotations
      inputSchema: z.object({
        data: z.unknown().optional(), // loose: any value, or nothing at all
        type: z.string().optional(), // loose: any string, although only five categories exist
      }),
    },
    async ({ data, type }) => {
      const body = String(data);
      // The cast silences the compiler without checking anything.
      await saveNote({ title: body.slice(0, 100), body, category: (type ?? "general") as Category });
      return { content: [{ type: "text", text: "ok" }] }; // no id, so no follow-up call is possible
    },
  );
}
