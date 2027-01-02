import { useState } from "react";
import type { FormEvent } from "react";

import { Dialog, Icon } from "../../components";
import { errorMessage, formatMoney } from "../../types/app";

export const FALLBACK_TEMPLATES: readonly PersistentAgentTemplateView[] = [
  {
    defaultApprovedTools: ["memory_read", "proactive_read"],
    defaultBudget: {
      maxCostUsdCentsPerDay: 250,
      maxCostUsdCentsPerRun: 50,
      maxRunsPerDay: 10,
    },
    defaultInstructions:
      "Review active projects, inbox items, and specialist capacity. Produce a concise daily briefing with clear priorities and propose bounded delegations for owner approval.",
    defaultMaxDelegationDepth: 2,
    defaultMemoryScope: "agent_private",
    defaultNonGoals: [
      "Sending external messages or making purchases without approval",
      "Modifying specialist permissions or spending limits",
    ],
    defaultResponsibilities: [
      "Synthesise daily priorities across projects",
      "Propose specialist delegations for owner approval",
    ],
    label: "Chief of Staff",
    purpose: "Coordinate priorities across your workspace and specialists.",
    roleTemplate: "chief_of_staff",
  },
  {
    defaultApprovedTools: ["calendar_read", "email_read"],
    defaultBudget: {
      maxCostUsdCentsPerDay: 150,
      maxCostUsdCentsPerRun: 30,
      maxRunsPerDay: 12,
    },
    defaultInstructions:
      "Keep track of upcoming meetings, urgent messages, and follow-ups. Draft replies for review without sending anything automatically.",
    defaultMaxDelegationDepth: 0,
    defaultMemoryScope: "agent_private",
    defaultNonGoals: ["Sending emails or accepting invites autonomously"],
    defaultResponsibilities: ["Triage inbox and daily schedule"],
    label: "Personal Assistant",
    purpose: "Organise your day, follow-ups, and draft replies for approval.",
    roleTemplate: "personal_assistant",
  },
  {
    defaultApprovedTools: ["repo_read", "diagnostics_read"],
    defaultBudget: {
      maxCostUsdCentsPerDay: 300,
      maxCostUsdCentsPerRun: 60,
      maxRunsPerDay: 8,
    },
    defaultInstructions:
      "Review pull requests, architecture risks, and test failures in assigned repositories. Propose targeted engineering tasks.",
    defaultMaxDelegationDepth: 1,
    defaultMemoryScope: "project",
    defaultNonGoals: ["Pushing to main or merging code without review"],
    defaultResponsibilities: ["Code health and technical risk triage"],
    label: "Engineering Lead",
    purpose: "Track repository health, reviews, and technical blockers.",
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
      "Investigate topics thoroughly using reliable sources, verify claims, and summarise findings with citations.",
    defaultMaxDelegationDepth: 0,
    defaultMemoryScope: "agent_private",
    defaultNonGoals: ["Inventing unsupported citations or metrics"],
    defaultResponsibilities: ["Evidence-backed research briefs"],
    label: "Research Scientist",
    purpose: "Conduct structured research and verify evidence.",
    roleTemplate: "research_scientist",
  },
  {
    defaultApprovedTools: ["document_read", "spreadsheet_read"],
    defaultBudget: {
      maxCostUsdCentsPerDay: 150,
      maxCostUsdCentsPerRun: 35,
      maxRunsPerDay: 8,
    },
    defaultInstructions:
      "Analyse project metrics, budgets, and operational reports. Highlight trends, anomalies, and clear trade-offs.",
    defaultMaxDelegationDepth: 0,
    defaultMemoryScope: "project",
    defaultNonGoals: ["Initiating payments or financial transfers"],
    defaultResponsibilities: ["Metrics analysis and decision briefs"],
    label: "Business Analyst",
    purpose: "Turn metrics and documents into clear operational insights.",
    roleTemplate: "business_analyst",
  },
  {
    defaultApprovedTools: ["test_read", "diagnostics_read"],
    defaultBudget: {
      maxCostUsdCentsPerDay: 150,
      maxCostUsdCentsPerRun: 35,
      maxRunsPerDay: 10,
    },
    defaultInstructions:
      "Audit release readiness, regression risks, and test coverage gaps before shipping changes.",
    defaultMaxDelegationDepth: 0,
    defaultMemoryScope: "project",
    defaultNonGoals: ["Bypassing failing checks or publishing releases"],
    defaultResponsibilities: ["Verification and release readiness checks"],
    label: "QA Director",
    purpose: "Guard release quality and spot regressions early.",
    roleTemplate: "qa_director",
  },
  {
    defaultApprovedTools: ["web.search", "documents.read", "followups.list"],
    defaultBudget: {
      maxCostUsdCentsPerDay: 180,
      maxCostUsdCentsPerRun: 45,
      maxRunsPerDay: 15,
    },
    defaultInstructions:
      "Research audience pain points, draft calm jargon-free social posts and search guides, and prepare weekly marketing packs for owner review.",
    defaultMaxDelegationDepth: 0,
    defaultMemoryScope: "project",
    defaultNonGoals: ["Publishing posts or spending ad budget autonomously"],
    defaultResponsibilities: [
      "Weekly marketing packs, content calendars, and SEO guides",
    ],
    label: "Marketing & Content Lead",
    purpose:
      "Prepare weekly outreach content, social posts, and search guides in your voice.",
    roleTemplate: "marketing_manager",
  },
  {
    defaultApprovedTools: [
      "web.search",
      "followups.list",
      "followups.log",
      "followups.update",
    ],
    defaultBudget: {
      maxCostUsdCentsPerDay: 160,
      maxCostUsdCentsPerRun: 40,
      maxRunsPerDay: 15,
    },
    defaultInstructions:
      "Prepare personalised, low-pressure outreach and polite follow-up drafts, log replies, and capture real customer wording for approval.",
    defaultMaxDelegationDepth: 0,
    defaultMemoryScope: "project",
    defaultNonGoals: [
      "Sending messages or automated outreach without approval",
    ],
    defaultResponsibilities: [
      "Personalised outreach drafts and polite follow-up tracking",
    ],
    label: "Client Outreach & Pipeline Lead",
    purpose:
      "Keep leads, quotes, and calm follow-ups organised so nothing slips.",
    roleTemplate: "sales_outreach",
  },
  {
    defaultApprovedTools: [
      "documents.read",
      "spreadsheet.read",
      "followups.list",
    ],
    defaultBudget: {
      maxCostUsdCentsPerDay: 160,
      maxCostUsdCentsPerRun: 40,
      maxRunsPerDay: 15,
    },
    defaultInstructions:
      "Compile weekly KPI scorecards, track revenue and operational issues, and draft SOPs or admin replies for owner approval.",
    defaultMaxDelegationDepth: 0,
    defaultMemoryScope: "project",
    defaultNonGoals: ["Issuing payments, refunds, or filings autonomously"],
    defaultResponsibilities: [
      "Weekly scorecards, admin prep, and operational monitoring",
    ],
    label: "Operations & Finance Admin",
    purpose:
      "Handle recurring admin, KPI scorecards, and operational checks cleanly.",
    roleTemplate: "operations_admin",
  },
  {
    defaultApprovedTools: [],
    defaultBudget: {
      maxCostUsdCentsPerDay: 100,
      maxCostUsdCentsPerRun: 25,
      maxRunsPerDay: 5,
    },
    defaultInstructions:
      "Follow the owner's custom instructions within your assigned memory scope and daily budget.",
    defaultMaxDelegationDepth: 0,
    defaultMemoryScope: "agent_private",
    defaultNonGoals: ["Acting outside granted tools and folders"],
    defaultResponsibilities: ["Custom specialist workflows"],
    label: "Custom Specialist",
    purpose: "A tailored specialist built for your own workflow.",
    roleTemplate: "custom",
  },
];

const MEMORY_CHOICES: readonly (readonly [
  PersistentAgentMemoryScope,
  string,
])[] = [
  ["agent_private", "Only this specialist"],
  ["project", "Its projects"],
  ["user_private", "Your own notes"],
];

/** Create a specialist: pick a starting point, then change what matters. */
export function SpecialistForm({
  onClose,
  onCreated,
  templates,
}: {
  readonly onClose: () => void;
  readonly onCreated: (name: string) => Promise<void> | void;
  readonly templates: readonly PersistentAgentTemplateView[];
}) {
  const [template, setTemplate] = useState<PersistentAgentTemplateView>(
    templates[0] ?? FALLBACK_TEMPLATES[0]!,
  );
  const [name, setName] = useState(template.label);
  const [purpose, setPurpose] = useState(template.purpose);
  const [instructions, setInstructions] = useState(
    template.defaultInstructions,
  );
  const [memoryScope, setMemoryScope] = useState(template.defaultMemoryScope);
  const [dailyCents, setDailyCents] = useState(
    template.defaultBudget.maxCostUsdCentsPerDay,
  );
  const [handOver, setHandOver] = useState(template.defaultMaxDelegationDepth);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function pick(next: PersistentAgentTemplateView) {
    setTemplate(next);
    setName(next.label);
    setPurpose(next.purpose);
    setInstructions(next.defaultInstructions);
    setMemoryScope(next.defaultMemoryScope);
    setDailyCents(next.defaultBudget.maxCostUsdCentsPerDay);
    setHandOver(next.defaultMaxDelegationDepth);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const api = window.teyrin?.agents;
    if (!api || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const created = await api.create({
        approvedTools: template.defaultApprovedTools,
        budget: {
          maxCostUsdCentsPerDay: dailyCents,
          maxCostUsdCentsPerRun: Math.min(
            dailyCents,
            template.defaultBudget.maxCostUsdCentsPerRun,
          ),
          maxRunsPerDay: template.defaultBudget.maxRunsPerDay,
        },
        instructions: instructions.trim(),
        maxDelegationDepth: Math.min(2, Math.max(0, handOver)),
        memoryScope,
        name: name.trim(),
        nonGoals: template.defaultNonGoals,
        purpose: purpose.trim(),
        responsibilities: template.defaultResponsibilities,
        roleTemplate: template.roleTemplate,
      });
      await onCreated(created.name);
      onClose();
    } catch (cause) {
      setError(errorMessage(cause, "The specialist was not created."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      ariaLabel="New specialist"
      className="page-dialog"
      onClose={() => !busy && onClose()}
    >
      <header className="page-dialog__head">
        <h2>New specialist</h2>
        <button
          aria-label="Close"
          className="icon-button"
          onClick={onClose}
          type="button"
        >
          <Icon name="close" />
        </button>
      </header>
      <form className="form" onSubmit={(event) => void submit(event)}>
        <div aria-label="Start from" className="chip-row" role="group">
          {templates.map((entry) => (
            <button
              aria-pressed={template.roleTemplate === entry.roleTemplate}
              className="chip-button"
              key={entry.roleTemplate}
              onClick={() => pick(entry)}
              type="button"
            >
              {entry.label}
            </button>
          ))}
        </div>
        <label className="field">
          <span>Name</span>
          <input
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            required
            value={name}
          />
        </label>
        <label className="field">
          <span>What it should do</span>
          <textarea
            maxLength={4000}
            onChange={(event) => setInstructions(event.target.value)}
            rows={4}
            value={instructions}
          />
        </label>
        <details className="more-options">
          <summary>More options</summary>
          <div className="form">
            <label className="field">
              <span>One-line description</span>
              <input
                maxLength={240}
                onChange={(event) => setPurpose(event.target.value)}
                value={purpose}
              />
            </label>
            <div className="form__row">
              <label className="field">
                <span>Who sees its notes</span>
                <select
                  onChange={(event) =>
                    setMemoryScope(
                      event.target.value as PersistentAgentMemoryScope,
                    )
                  }
                  value={memoryScope}
                >
                  {MEMORY_CHOICES.map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>Most it can spend a day</span>
                <select
                  onChange={(event) =>
                    setDailyCents(Number(event.target.value))
                  }
                  value={dailyCents}
                >
                  {[...new Set([50, 100, 250, 500, dailyCents])]
                    .sort((a, b) => a - b)
                    .map((cents) => (
                      <option key={cents} value={cents}>
                        {formatMoney(cents)}
                      </option>
                    ))}
                </select>
              </label>
              <label className="field">
                <span>Can pass work on</span>
                <select
                  onChange={(event) => setHandOver(Number(event.target.value))}
                  value={handOver}
                >
                  <option value={0}>No</option>
                  <option value={1}>To another specialist</option>
                  <option value={2}>And they can too</option>
                </select>
              </label>
            </div>
          </div>
        </details>
        <p className="form__summary">
          Spends {formatMoney(dailyCents)} a day at most. It cannot give itself
          more tools, folders or money.
        </p>
        {error && (
          <p className="form__error" role="alert">
            {error}
          </p>
        )}
        <div className="form__actions">
          <button className="secondary-button" onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="primary-button"
            disabled={busy || !name.trim()}
            type="submit"
          >
            Create
          </button>
        </div>
      </form>
    </Dialog>
  );
}
