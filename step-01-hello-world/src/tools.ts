import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Both tools only read, and neither reaches out to another system.
const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const greetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("Name of the person to greet, for example 'Sara'."),
});

const greetOutput = z.object({
  greeting: z.string(),
});

const getTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("IANA timezone name, for example 'Asia/Karachi' or 'Europe/London'. Omit for UTC."),
});

const getTimeOutput = z.object({
  timezone: z.string().describe("The timezone that localTime is expressed in."),
  localTime: z.string().describe("Human-readable date and time in that timezone."),
  utcTime: z.string().describe("The same instant as an ISO 8601 UTC timestamp."),
});

// Returns null for a name the runtime doesn't know, so the caller can explain how to fix it.
function formatInZone(date: Date, timeZone: string) {
  try {
    const formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      dateStyle: "full",
      timeStyle: "long",
    });
    return { timezone: formatter.resolvedOptions().timeZone, localTime: formatter.format(date) };
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

export function registerTools(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Greet a person by name from the Stockroom server. Use this when the user asks to greet or say hello to someone.",
      inputSchema: greetInput,
      outputSchema: greetOutput,
      annotations: readOnly,
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Greetings from the Stockroom server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Get the current date and time, in a given IANA timezone or in UTC if none is given. Use this whenever the user asks what time or date it is. If they name a city, pass its IANA timezone.",
      inputSchema: getTimeInput,
      outputSchema: getTimeOutput,
      annotations: readOnly,
    },
    async ({ timezone }) => {
      const now = new Date();
      const formatted = formatInZone(now, timezone ?? "UTC");

      if (!formatted) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown timezone "${timezone}". Use an IANA name such as "Asia/Karachi" or "America/New_York", or omit it for UTC.`,
            },
          ],
        };
      }

      const result = { ...formatted, utcTime: now.toISOString() };
      // localTime already ends in the zone's short name, so only the default needs explaining.
      const note = timezone ? `in ${result.timezone}` : "(UTC, because no timezone was given)";
      return {
        content: [{ type: "text", text: `${result.localTime} ${note}` }],
        structuredContent: result,
      };
    },
  );
}
