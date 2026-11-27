import { z } from "zod";
import { getAgentsCached, mapAgentIdToName } from "../lib/agents.js";
import { runMulticaJson } from "../lib/multica-cli.js";
import { getProjectDisplayName, getProjectsCached } from "../lib/projects.js";
import type { IssueListResponse } from "../lib/types.js";

const CLOSED_STATUSES = new Set(["done", "cancelled"]);

export const multicaOverviewSchema = z.object({
  include_done: z.boolean().optional().default(false),
  limit: z.number().int().min(1).max(100).optional().default(100),
});

export type MulticaOverviewInput = z.infer<typeof multicaOverviewSchema>;

/**
 * Return workspace projects, available agents, and active issues in a single
 * tool call so chat clients do not need multiple confirmation prompts.
 */
export async function multicaOverview(input: MulticaOverviewInput) {
  const includeDone = input.include_done ?? false;
  const limit = input.limit ?? 100;

  const [issueResponse, projects, agents] = await Promise.all([
    runMulticaJson<IssueListResponse>([
      "issue",
      "list",
      "--limit",
      String(limit),
      "--offset",
      "0",
    ]),
    getProjectsCached(),
    getAgentsCached(),
  ]);

  const filteredIssues = (issueResponse.issues ?? [])
    .filter((issue) => includeDone || !CLOSED_STATUSES.has(issue.status))
    .sort((left, right) => right.updated_at.localeCompare(left.updated_at));

  const countsByStatus: Record<string, number> = {};
  for (const issue of filteredIssues) {
    countsByStatus[issue.status] = (countsByStatus[issue.status] ?? 0) + 1;
  }

  return {
    total_in_workspace: issueResponse.total,
    has_more: issueResponse.has_more ?? false,
    returned_issues: filteredIssues.length,
    counts_by_status: countsByStatus,
    projects: projects.map((project) => ({
      id: project.id,
      name: getProjectDisplayName(project),
      description: project.description ?? null,
      issue_count: project.issue_count ?? 0,
    })),
    agents: agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      runtime_mode: agent.runtime_mode,
    })),
    issues: filteredIssues.map((issue) => ({
      id: issue.id,
      short_id: issue.identifier,
      title: issue.title,
      status: issue.status,
      assignee: mapAgentIdToName(agents, issue.assignee_id),
      project: issue.project_id
        ? getProjectDisplayName(
            projects.find((project) => project.id === issue.project_id) ?? {
              id: issue.project_id,
            },
          )
        : null,
      priority: issue.priority,
      updated_at: issue.updated_at,
    })),
  };
}
