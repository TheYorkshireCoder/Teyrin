import { expect, test } from "@playwright/test";

test("Specialists & Chief of Staff: template creation, briefing & approved delegation, scoped memory, revoke permissions, and pause all", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const templates = [
      {
        defaultApprovedTools: ["memory_read", "proactive_read"],
        defaultBudget: {
          maxCostUsdCentsPerDay: 250,
          maxCostUsdCentsPerRun: 50,
          maxRunsPerDay: 10,
        },
        defaultInstructions:
          "Coordinate daily priorities and propose specialist delegations.",
        defaultMaxDelegationDepth: 2,
        defaultMemoryScope: "agent_private",
        defaultNonGoals: ["Sending emails without owner approval"],
        defaultResponsibilities: ["Daily workspace triage"],
        label: "Chief of Staff",
        purpose: "Coordinate priorities across projects and specialists.",
        roleTemplate: "chief_of_staff",
      },
      {
        defaultApprovedTools: ["calendar_read"],
        defaultBudget: {
          maxCostUsdCentsPerDay: 150,
          maxCostUsdCentsPerRun: 30,
          maxRunsPerDay: 10,
        },
        defaultInstructions: "Organise meetings and draft replies.",
        defaultMaxDelegationDepth: 0,
        defaultMemoryScope: "agent_private",
        defaultNonGoals: ["Sending messages automatically"],
        defaultResponsibilities: ["Inbox triage"],
        label: "Personal Assistant",
        purpose: "Organise daily schedule and follow-ups.",
        roleTemplate: "personal_assistant",
      },
      {
        defaultApprovedTools: ["repo_read"],
        defaultBudget: {
          maxCostUsdCentsPerDay: 300,
          maxCostUsdCentsPerRun: 60,
          maxRunsPerDay: 8,
        },
        defaultInstructions: "Review repository changes and blockers.",
        defaultMaxDelegationDepth: 1,
        defaultMemoryScope: "project",
        defaultNonGoals: ["Pushing to main"],
        defaultResponsibilities: ["Code review"],
        label: "Engineering Lead",
        purpose: "Track repository health and technical blockers.",
        roleTemplate: "engineering_lead",
      },
      {
        defaultApprovedTools: ["web_search", "document_read"],
        defaultBudget: {
          maxCostUsdCentsPerDay: 200,
          maxCostUsdCentsPerRun: 45,
          maxRunsPerDay: 8,
        },
        defaultInstructions:
          "Investigate topics using reliable sources and verify claims.",
        defaultMaxDelegationDepth: 0,
        defaultMemoryScope: "agent_private",
        defaultNonGoals: ["Fabricating citations"],
        defaultResponsibilities: ["Evidence-backed briefs"],
        label: "Research Scientist",
        purpose: "Conduct structured research and verify evidence.",
        roleTemplate: "research_scientist",
      },
      {
        defaultApprovedTools: ["document_read"],
        defaultBudget: {
          maxCostUsdCentsPerDay: 150,
          maxCostUsdCentsPerRun: 35,
          maxRunsPerDay: 8,
        },
        defaultInstructions: "Analyse metrics and operational trends.",
        defaultMaxDelegationDepth: 0,
        defaultMemoryScope: "project",
        defaultNonGoals: ["Initiating payments"],
        defaultResponsibilities: ["Metrics briefs"],
        label: "Business Analyst",
        purpose: "Turn metrics into operational insights.",
        roleTemplate: "business_analyst",
      },
      {
        defaultApprovedTools: ["test_read"],
        defaultBudget: {
          maxCostUsdCentsPerDay: 150,
          maxCostUsdCentsPerRun: 35,
          maxRunsPerDay: 10,
        },
        defaultInstructions: "Audit release readiness and test coverage.",
        defaultMaxDelegationDepth: 0,
        defaultMemoryScope: "project",
        defaultNonGoals: ["Bypassing failing checks"],
        defaultResponsibilities: ["Release readiness"],
        label: "QA Director",
        purpose: "Guard release quality and spot regressions.",
        roleTemplate: "qa_director",
      },
      {
        defaultApprovedTools: [],
        defaultBudget: {
          maxCostUsdCentsPerDay: 100,
          maxCostUsdCentsPerRun: 25,
          maxRunsPerDay: 5,
        },
        defaultInstructions: "Follow owner instructions within budget.",
        defaultMaxDelegationDepth: 0,
        defaultMemoryScope: "agent_private",
        defaultNonGoals: ["Widening own permissions"],
        defaultResponsibilities: ["Custom workflow"],
        label: "Custom Specialist",
        purpose: "Tailored specialist workflow.",
        roleTemplate: "custom",
      },
    ];

    interface MockProfile {
      approvedTools: string[];
      assignedProjectIds: string[];
      budget: {
        maxCostUsdCentsPerDay: number;
        maxCostUsdCentsPerRun: number;
        maxRunsPerDay: number;
      };
      createdAt: string;
      id: string;
      instructions: string;
      maxDelegationDepth: number;
      memoryScope: string;
      name: string;
      nonGoals: string[];
      permittedFolderIds: string[];
      purpose: string;
      responsibilities: string[];
      roleTemplate: string;
      runsToday: number;
      schemaVersion: 1;
      sharedProjectMemoryIds: string[];
      spentTodayUsdCents: number;
      status: "active" | "paused";
      triggers: unknown[];
      updatedAt: string;
    }

    const profiles: MockProfile[] = [
      {
        approvedTools: ["memory_read", "proactive_read"],
        assignedProjectIds: ["proj-1"],
        budget: {
          maxCostUsdCentsPerDay: 250,
          maxCostUsdCentsPerRun: 50,
          maxRunsPerDay: 10,
        },
        createdAt: "2026-12-08T09:00:00.000Z",
        id: "agent-cos",
        instructions: "Review active projects and inbox items.",
        maxDelegationDepth: 2,
        memoryScope: "agent_private",
        name: "Executive Chief of Staff",
        nonGoals: ["Sending external emails without approval"],
        permittedFolderIds: ["folder-1"],
        purpose: "Coordinate priorities across your workspace.",
        responsibilities: ["Daily briefing"],
        roleTemplate: "chief_of_staff",
        runsToday: 1,
        schemaVersion: 1,
        sharedProjectMemoryIds: ["proj-1"],
        spentTodayUsdCents: 12,
        status: "active",
        triggers: [],
        updatedAt: "2026-12-08T09:00:00.000Z",
      },
    ];

    const memoriesByAgent: Record<
      string,
      Array<{
        readonly agentId: string;
        readonly classification: string;
        readonly content: string;
        readonly createdAt: string;
        readonly id: string;
        readonly projectId?: string;
        readonly provenance: string;
        readonly scope: string;
      }>
    > = {
      "agent-cos": [
        {
          agentId: "agent-cos",
          classification: "internal",
          content: "Owner prefers morning briefings before 09:00.",
          createdAt: "2026-12-08T09:05:00.000Z",
          id: "mem-1",
          provenance: "owner",
          scope: "agent_private",
        },
      ],
    };

    const activity: Array<{
      readonly agentId: string;
      readonly agentName: string;
      readonly costUsdCents: number;
      readonly createdAt: string;
      readonly delegatedByAgentId?: string;
      readonly id: string;
      readonly kind: string;
      readonly status: string;
      readonly summary: string;
    }> = [];

    const calls = {
      create: [] as unknown[],
      delegate: [] as unknown[],
      pauseAll: 0,
      revokePermissions: [] as string[],
      run: [] as unknown[],
    };
    (window as unknown as Record<string, unknown>).__agentCalls = calls;

    Object.defineProperty(window, "teyrin", {
      configurable: true,
      value: {
        agents: {
          addMemory: async (
            agentId: string,
            input: { readonly content: string; readonly projectId?: string },
          ) => {
            const note = {
              agentId,
              classification: "internal",
              content: input.content,
              createdAt: new Date().toISOString(),
              id: `mem-${Date.now()}-${Math.random()}`,
              projectId: input.projectId,
              provenance: "owner",
              scope:
                profiles.find((entry) => entry.id === agentId)?.memoryScope ??
                "agent_private",
            };
            memoriesByAgent[agentId] = [
              ...(memoriesByAgent[agentId] ?? []),
              note,
            ];
            return note;
          },
          chiefOfStaffReview: async (agentId?: string) => {
            const researchAgent = profiles.find(
              (entry) => entry.roleTemplate === "research_scientist",
            );
            const briefing = {
              activeProjectCount: 2,
              activeSpecialistCount: profiles.filter(
                (entry) => entry.status === "active",
              ).length,
              agentId: agentId ?? "agent-cos",
              dismissedProposalIds: [] as string[],
              generatedAt: new Date().toISOString(),
              pendingInboxCount: 3,
              priorities: [
                "Verify Q4 launch readiness checklist",
                "Review competitor pricing research brief",
              ],
              proposals: [
                {
                  estimatedCostUsdCents: 35,
                  id: "prop-research-1",
                  objective:
                    "Compile competitor pricing changes from Q4 releases",
                  rationale:
                    "Research specialist has web search and document tools ready.",
                  requiresOwnerApproval: true as const,
                  roleTemplate: "research_scientist" as const,
                  targetAgentId: researchAgent?.id,
                  targetAgentName: researchAgent?.name ?? "Research Scientist",
                },
                {
                  estimatedCostUsdCents: 20,
                  id: "prop-dismiss-2",
                  objective: "Archive stale QA notes from last month",
                  rationale: "Optional housekeeping.",
                  requiresOwnerApproval: true as const,
                  roleTemplate: "qa_director" as const,
                  targetAgentId: undefined,
                  targetAgentName: "QA Director",
                },
              ],
              spentTodayUsdCents: 12,
              summary:
                "2 active projects and 3 inbox items need attention today.",
            };
            (
              window as unknown as { __mockBriefing?: typeof briefing }
            ).__mockBriefing = briefing;
            activity.unshift({
              agentId: briefing.agentId,
              agentName: "Executive Chief of Staff",
              costUsdCents: 4,
              createdAt: new Date().toISOString(),
              id: "act-briefing-1",
              kind: "briefing",
              status: "completed",
              summary: briefing.summary,
            });
            return briefing;
          },
          getLatestBriefing: async () =>
            (window as unknown as { __mockBriefing?: unknown })
              .__mockBriefing ?? null,
          dismissProposal: async (proposalId: string) => {
            const b = (
              window as unknown as {
                __mockBriefing?: { dismissedProposalIds: string[] };
              }
            ).__mockBriefing;
            if (b && !b.dismissedProposalIds.includes(proposalId)) {
              b.dismissedProposalIds.push(proposalId);
            }
            return b ?? null;
          },
          hideProposalResult: async (proposalId: string) => {
            const b = (
              window as unknown as {
                __mockBriefing?: { dismissedProposalIds: string[] };
              }
            ).__mockBriefing;
            if (b && !b.dismissedProposalIds.includes(proposalId)) {
              b.dismissedProposalIds.push(proposalId);
            }
            return b ?? null;
          },
          approveProposal: async (proposalId: string) => {
            const b = (
              window as unknown as {
                __mockBriefing?: {
                  agentId: string;
                  dismissedProposalIds: string[];
                  proposals: {
                    id: string;
                    objective: string;
                    targetAgentId?: string;
                    targetAgentName: string;
                  }[];
                };
              }
            ).__mockBriefing;
            const proposal = b?.proposals.find((p) => p.id === proposalId);
            if (!proposal || !proposal.targetAgentId) {
              return {
                ok: false,
                status: "not_found" as const,
                summary: "Proposal unavailable.",
                targetAgentName: "",
              };
            }
            calls.delegate.push({
              approvedByOwner: true,
              objective: proposal.objective,
              parentAgentId: b!.agentId,
              targetAgentId: proposal.targetAgentId,
            });
            const target = profiles.find(
              (entry) => entry.id === proposal.targetAgentId,
            );
            if (target) {
              target.runsToday += 1;
              target.spentTodayUsdCents += 18;
            }
            const entry = {
              agentId: proposal.targetAgentId,
              agentName: target?.name ?? proposal.targetAgentName,
              costUsdCents: 18,
              createdAt: new Date().toISOString(),
              delegatedByAgentId: b!.agentId,
              id: `act-del-${activity.length + 1}`,
              kind: "delegation",
              status: "completed",
              summary: `Delegated task completed: ${proposal.objective}`,
            };
            activity.unshift(entry);
            if (!b!.dismissedProposalIds.includes(proposalId)) {
              b!.dismissedProposalIds.push(proposalId);
            }
            const result = {
              activity: entry,
              outputText: `Completed delegated research: ${proposal.objective}`,
            };
            const fullProposal = b!.proposals.find(
              (p) => p.id === proposalId,
            ) as { status?: string; resultSummary?: string } | undefined;
            if (fullProposal) {
              fullProposal.status = "completed";
              fullProposal.resultSummary = result.outputText;
            }
            return {
              ok: true,
              result,
              status: "completed" as const,
              summary: result.outputText,
              targetAgentName: target?.name ?? proposal.targetAgentName,
            };
          },
          create: async (input: {
            readonly approvedTools?: readonly string[];
            readonly budget?: {
              readonly maxCostUsdCentsPerDay?: number;
              readonly maxCostUsdCentsPerRun?: number;
              readonly maxRunsPerDay?: number;
            };
            readonly instructions?: string;
            readonly maxDelegationDepth?: number;
            readonly memoryScope?: string;
            readonly name: string;
            readonly nonGoals?: readonly string[];
            readonly purpose?: string;
            readonly responsibilities?: readonly string[];
            readonly roleTemplate: string;
          }) => {
            calls.create.push(input);
            const created: MockProfile = {
              approvedTools: [...(input.approvedTools ?? [])],
              assignedProjectIds: [],
              budget: {
                maxCostUsdCentsPerDay:
                  input.budget?.maxCostUsdCentsPerDay ?? 200,
                maxCostUsdCentsPerRun:
                  input.budget?.maxCostUsdCentsPerRun ?? 45,
                maxRunsPerDay: input.budget?.maxRunsPerDay ?? 8,
              },
              createdAt: new Date().toISOString(),
              id: `agent-${profiles.length + 1}`,
              instructions: input.instructions ?? "",
              maxDelegationDepth: input.maxDelegationDepth ?? 0,
              memoryScope: input.memoryScope ?? "agent_private",
              name: input.name,
              nonGoals: [...(input.nonGoals ?? [])],
              permittedFolderIds: ["folder-research"],
              purpose: input.purpose ?? "",
              responsibilities: [...(input.responsibilities ?? [])],
              roleTemplate: input.roleTemplate,
              runsToday: 0,
              schemaVersion: 1,
              sharedProjectMemoryIds: [],
              spentTodayUsdCents: 0,
              status: "active",
              triggers: [],
              updatedAt: new Date().toISOString(),
            };
            profiles.push(created);
            return created;
          },
          delegate: async (input: {
            readonly approvedByOwner: boolean;
            readonly objective: string;
            readonly parentAgentId: string;
            readonly targetAgentId: string;
          }) => {
            calls.delegate.push(input);
            const target = profiles.find(
              (entry) => entry.id === input.targetAgentId,
            );
            if (target) {
              target.runsToday += 1;
              target.spentTodayUsdCents += 18;
            }
            const entry = {
              agentId: input.targetAgentId,
              agentName: target?.name ?? "Specialist",
              costUsdCents: 18,
              createdAt: new Date().toISOString(),
              delegatedByAgentId: input.parentAgentId,
              id: `act-del-${activity.length + 1}`,
              kind: "delegation",
              status: "completed",
              summary: `Delegated task completed: ${input.objective}`,
            };
            activity.unshift(entry);
            return {
              activity: entry,
              outputText: `Completed delegated research: ${input.objective}`,
            };
          },
          delete: async (agentId: string) => {
            const index = profiles.findIndex((entry) => entry.id === agentId);
            if (index >= 0) profiles.splice(index, 1);
            delete memoriesByAgent[agentId];
            return { deleted: index >= 0 };
          },
          deleteMemory: async (agentId: string, memoryId: string) => {
            const list = memoriesByAgent[agentId] ?? [];
            memoriesByAgent[agentId] = list.filter(
              (entry) => entry.id !== memoryId,
            );
            return { deleted: true };
          },
          list: async () => [...profiles],
          listActivity: async (agentId?: string) =>
            agentId
              ? activity.filter((entry) => entry.agentId === agentId)
              : [...activity],
          listMemories: async (agentId: string) => [
            ...(memoriesByAgent[agentId] ?? []),
          ],
          pause: async (agentId: string) => {
            const found = profiles.find((entry) => entry.id === agentId)!;
            found.status = "paused";
            return { ...found };
          },
          pauseAll: async () => {
            calls.pauseAll += 1;
            let pausedCount = 0;
            for (const entry of profiles) {
              if (entry.status === "active") {
                entry.status = "paused";
                pausedCount += 1;
              }
            }
            activity.unshift({
              agentId: "system",
              agentName: "All specialists",
              costUsdCents: 0,
              createdAt: new Date().toISOString(),
              id: `act-pause-all-${activity.length + 1}`,
              kind: "paused",
              status: "completed",
              summary: `Paused ${pausedCount} active specialist(s).`,
            });
            return { pausedCount };
          },
          resume: async (agentId: string) => {
            const found = profiles.find((entry) => entry.id === agentId)!;
            found.status = "active";
            return { ...found };
          },
          revokePermissions: async (agentId: string) => {
            calls.revokePermissions.push(agentId);
            const found = profiles.find((entry) => entry.id === agentId)!;
            found.approvedTools = [];
            found.permittedFolderIds = [];
            found.sharedProjectMemoryIds = [];
            found.triggers = [];
            activity.unshift({
              agentId,
              agentName: found.name,
              costUsdCents: 0,
              createdAt: new Date().toISOString(),
              id: `act-revoke-${activity.length + 1}`,
              kind: "permission_revoked",
              status: "completed",
              summary: `Revoked all tools, folders, and triggers for ${found.name}.`,
            });
            return { ...found };
          },
          run: async (agentId: string, objective: string) => {
            calls.run.push({ agentId, objective });
            const found = profiles.find((entry) => entry.id === agentId)!;
            found.runsToday += 1;
            found.spentTodayUsdCents += 10;
            const entry = {
              agentId,
              agentName: found.name,
              costUsdCents: 10,
              createdAt: new Date().toISOString(),
              id: `act-run-${activity.length + 1}`,
              kind: "run",
              status: "completed",
              summary: `Completed objective: ${objective}`,
            };
            activity.unshift(entry);
            return {
              activity: entry,
              outputText: `Result for "${objective}" from ${found.name}.`,
            };
          },
          templates: async () => templates,
          update: async (agentId: string) =>
            profiles.find((entry) => entry.id === agentId)!,
        },
        chat: { listConversations: async () => [] },
        proactive: {
          getState: async () => ({
            activeItems: [],
            config: {
              enabled: true,
              intervalMinutes: 30,
              monitors: {
                calendar: false,
                email: false,
                github: false,
                watchedUrls: [],
              },
              paused: false,
              quietHoursEnabled: false,
              quietHoursEnd: "08:00",
              quietHoursStart: "22:00",
            },
            items: [],
            lastRun: null,
            recentRuns: [],
            unreadCount: 0,
          }),
        },
        schedule: { list: async () => [] },
      },
    });
  });

  await page.goto("/");
  await page
    .getByRole("navigation", { name: "Primary" })
    .getByRole("button", { name: "Automations" })
    .click();
  await page.getByText("Specialists", { exact: true }).click();
  const specialists = page.getByRole("list", { name: "Your specialists" });
  const rows = specialists.getByTestId("specialist");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Executive Chief of Staff");

  // 1. A new one starts from a template, with the details folded away.
  await page.getByRole("button", { name: "New specialist" }).click();
  const form = page.getByRole("dialog", { name: "New specialist" });
  const templateGroup = form.getByRole("group", { name: "Start from" });
  await expect(templateGroup.getByRole("button")).toHaveCount(7);
  await templateGroup
    .getByRole("button", { name: "Research Scientist" })
    .click();
  await expect(form.getByLabel("Name", { exact: true })).toHaveValue(
    "Research Scientist",
  );
  await expect(form.getByLabel("Who sees its notes")).toBeHidden();
  await form.getByText("More options", { exact: true }).click();
  await expect(form.getByLabel("Who sees its notes")).toHaveValue(
    "agent_private",
  );
  await expect(form.getByLabel("Most it can spend a day")).toHaveValue("200");
  await expect(form.getByLabel("Can pass work on")).toHaveValue("0");
  await form.getByLabel("Name", { exact: true }).fill("Lead Researcher");
  await form.getByRole("button", { name: "Create" }).click();
  await expect(form).toBeHidden();
  await expect(page.getByText("Lead Researcher is ready.")).toBeVisible();
  await expect(rows).toHaveCount(2);
  const researcher = rows.filter({ hasText: "Lead Researcher" });

  // 2. A briefing suggests work, which waits for a yes.
  await page.getByRole("button", { name: "Brief me" }).click();
  const briefing = page.getByRole("region", { name: "Briefing" });
  await expect(briefing).toContainText(
    "2 active projects and 3 inbox items need attention today.",
  );
  await expect(briefing).toContainText("Verify Q4 launch readiness checklist");
  await briefing.getByRole("button", { name: "Dismiss" }).nth(1).click();
  await expect(
    briefing.getByText("Archive stale QA notes from last month"),
  ).toHaveCount(0);
  await briefing.getByRole("button", { name: "Approve" }).click();
  await expect(
    page.getByText("Draft ready from Lead Researcher."),
  ).toBeVisible();

  // 3. Ask one directly.
  await researcher.getByRole("button", { name: /^Lead Researcher/u }).click();
  await expect(researcher).toContainText(
    "Completed delegated research: Compile competitor pricing changes from Q4 releases",
  );
  await page
    .getByLabel("Ask Lead Researcher")
    .fill("Check latest customer feedback");
  await researcher.getByRole("button", { exact: true, name: "Ask" }).click();
  await expect(researcher).toContainText(
    'Result for "Check latest customer feedback" from Lead Researcher.',
  );

  // 4. Its own notes.
  const chief = rows.filter({ hasText: "Executive Chief of Staff" });
  await chief
    .getByRole("button", { name: /^Executive Chief of Staff/u })
    .click();
  const notes = page.getByRole("region", {
    name: "Notes for Executive Chief of Staff",
  });
  await expect(notes).toContainText(
    "Owner prefers morning briefings before 09:00.",
  );
  await notes
    .getByLabel("Add a note for Executive Chief of Staff")
    .fill("Escalate security blockers immediately.");
  await notes.getByRole("button", { name: "Save note" }).click();
  await expect(notes).toContainText("Escalate security blockers immediately.");
  await notes.getByRole("button", { name: "Delete note" }).first().click();
  await expect(
    notes.getByText("Owner prefers morning briefings before 09:00."),
  ).toHaveCount(0);

  // 5. Take away what it can reach.
  const moreForResearcher = researcher.getByRole("button", {
    name: "More actions for Lead Researcher",
  });
  await moreForResearcher.click();
  await expect(page.getByText("2 tools, 1 folders")).toBeVisible();
  await page.getByRole("menuitem", { name: /^Take away its access/u }).click();
  await moreForResearcher.click();
  await expect(page.getByText("0 tools, 0 folders")).toBeVisible();
  await page.keyboard.press("Escape");

  // 6. All off at once.
  await page
    .getByRole("button", { name: "More actions for specialists" })
    .click();
  await page.getByRole("menuitem", { name: "Turn all off" }).click();
  await expect(page.getByText("Turned 2 specialists off.")).toBeVisible();
  for (const name of ["Lead Researcher", "Executive Chief of Staff"]) {
    await expect(
      page.getByRole("switch", { name: `${name} is on` }),
    ).not.toBeChecked();
  }

  await page.getByText("What they did", { exact: true }).click();
  const did = page.getByRole("list", { name: "What your specialists did" });
  await expect(did).toContainText("Revoked all tools");
  await expect(did).toContainText("Completed objective");

  const calls = await page.evaluate(
    () =>
      (
        window as unknown as {
          __agentCalls: {
            create: unknown[];
            delegate: Array<{
              approvedByOwner: boolean;
              parentAgentId: string;
              targetAgentId: string;
            }>;
            pauseAll: number;
            revokePermissions: string[];
            run: unknown[];
          };
        }
      ).__agentCalls,
  );
  expect(calls.create).toHaveLength(1);
  expect(calls.delegate).toHaveLength(1);
  expect(calls.delegate[0]?.approvedByOwner).toBe(true);
  expect(calls.delegate[0]?.parentAgentId).toBe("agent-cos");
  expect(calls.revokePermissions).toHaveLength(1);
  expect(calls.pauseAll).toBe(1);
  expect(calls.run).toHaveLength(1);
});
