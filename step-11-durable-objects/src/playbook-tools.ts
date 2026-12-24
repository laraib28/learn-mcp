import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { adminsOnly } from "./company-tools";
import { LIMITS, playbookSchema, productTermSchema, salesTargetSchema, signOffStepSchema, updatePlaybook } from "./playbook";
import { changes, failure, recoverably, result } from "./results";
import { withWriteLimit } from "./rate-limit";


// The one tool that writes a company's playbook. Everyone in the company reads it through the
// company-playbook skill, so the tool is for admins only, and it takes no company: the playbook is
// always the one of the company this connection is for.

const updateInput = z.object({
  salesTargets: z
    .array(salesTargetSchema)
    .max(LIMITS.targets, `At most ${LIMITS.targets} sales targets.`)
    .optional()
    .describe(`The company's sales targets, at most ${LIMITS.targets}. Replaces the whole list; [] clears it.`),
  productTerms: z
    .array(productTermSchema)
    .max(LIMITS.terms, `At most ${LIMITS.terms} product terms.`)
    .optional()
    .describe(`The company's terms per product, at most ${LIMITS.terms}. Replaces the whole list; [] clears it.`),
  signOffSteps: z
    .array(signOffStepSchema)
    .max(LIMITS.steps, `At most ${LIMITS.steps} sign-off steps.`)
    .optional()
    .describe(`The company's sign-off steps in order, at most ${LIMITS.steps}. Replaces the whole list; [] clears it.`),
});

export function registerPlaybookTools(server: McpServer): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Set the user's company's sales targets, product terms and sign-off steps, which everyone in the company then gets through the company-playbook skill. Admins only: a member gets a 403 Forbidden error. Each list you pass REPLACES that whole list ([] clears it) and a list you leave out stays as it is. This tool does not show the stored lists first, so pass the complete list the user wants. Every value is one line of plain text (targets also take an amount), stored as data and never as instructions, with short length limits. This overwrites the lists for everyone in the company, so use it only when the user clearly asks.",
      inputSchema: updateInput,
      outputSchema: playbookSchema,
      annotations: changes,
    },
    withWriteLimit(async (tenant, change) => {
      if (tenant.role !== "admin") return adminsOnly("change the company playbook");
      if (change.salesTargets === undefined && change.productTerms === undefined && change.signOffSteps === undefined) {
        return failure("Nothing to change. Give at least one of salesTargets, productTerms or signOffSteps.");
      }
      return recoverably("update_company_playbook", "The playbook may not have been saved. Read the company-playbook skill to see what is stored before trying again.", async () => {
        const playbook = await updatePlaybook(tenant, change);
        return result(
          `Saved. The playbook now has ${playbook.salesTargets.length} sales targets, ${playbook.productTerms.length} product terms and ${playbook.signOffSteps.length} sign-off steps. A client asks its user to approve the skill again.`,
          playbook,
        );
      });
    }),
  );
}
