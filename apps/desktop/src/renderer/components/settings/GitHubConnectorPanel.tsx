import { useMemo, useRef, useState, type FormEvent } from "react";

function repoStatusLabel(
  repo: DeveloperGitHubStateView["repositories"][number],
): string {
  if (repo.readable) return "Readable";
  if (repo.approved && !repo.available)
    return "Approval retained · not exposed";
  if (repo.available && !repo.approved) return "Available";
  return "Needs attention";
}

function repoSortRank(
  repo: DeveloperGitHubStateView["repositories"][number],
): number {
  if (repo.readable) return 0;
  if (repo.approved) return 1;
  if (repo.available) return 2;
  return 3;
}

export interface GitHubConnectorPanelProps {
  readonly account: ConnectionSummaryView;
  readonly attentionReason?: string | undefined;
  readonly isBusy: boolean;
  readonly github: DeveloperGitHubStateView;
  readonly onApproveRepo: (event: FormEvent<HTMLFormElement>) => Promise<void>;
  readonly onCopyDiagnosis?: () => Promise<void>;
  readonly onManageAccess?: () => void;
  readonly onSelectRepoChoice: (value: string) => void;
  readonly repoChoice: string;
}

export function GitHubConnectorPanel({
  account,
  attentionReason,
  isBusy,
  github,
  onApproveRepo,
  onCopyDiagnosis,
  onManageAccess,
  onSelectRepoChoice,
  repoChoice,
}: GitHubConnectorPanelProps) {
  const [filterText, setFilterText] = useState("");
  const enableFormRef = useRef<HTMLFormElement | null>(null);

  const availRepos = useMemo(
    () => github.repositories.filter((r) => r.available && !r.approved),
    [github.repositories],
  );

  const sortedRepos = useMemo(() => {
    const query = filterText.trim().toLowerCase();
    return [...github.repositories]
      .filter((repo) =>
        query ? repo.displayName.toLowerCase().includes(query) : true,
      )
      .sort((left, right) => {
        const rankDiff = repoSortRank(left) - repoSortRank(right);
        return rankDiff !== 0
          ? rankDiff
          : left.displayName.localeCompare(right.displayName);
      });
  }, [filterText, github.repositories]);

  const identity = github.account?.displayIdentity ?? account.displayIdentity;
  const enabledCount = github.discovery.readableRepositoryCount;
  const exposedCount = github.discovery.exposedRepositoryCount;

  return (
    <div className="conn-card__builtin-body gh-panel">
      {attentionReason && (
        <p className="route-copy" role="status" style={{ marginBottom: "8px" }}>
          {attentionReason}
        </p>
      )}
      <div className="gh-panel__header">
        <div className="gh-panel__header-top">
          <p className="gh-panel__summary">
            Signed in as <strong>{identity}</strong> · {enabledCount} of{" "}
            {exposedCount} repositories enabled
          </p>
          {(onManageAccess || onCopyDiagnosis) && (
            <div className="gh-panel__header-actions">
              {onManageAccess && (
                <button
                  className="text-button"
                  disabled={isBusy}
                  onClick={onManageAccess}
                  type="button"
                >
                  Manage access
                </button>
              )}
              {onCopyDiagnosis && (
                <button
                  className="text-button"
                  disabled={isBusy}
                  onClick={() => void onCopyDiagnosis()}
                  type="button"
                >
                  Copy diagnosis
                </button>
              )}
            </div>
          )}
        </div>
        <details className="gh-panel__details">
          <summary className="gh-panel__details-toggle">Details</summary>
          <dl className="store-card__github-facts">
            <div>
              <dt>Signed in as</dt>
              <dd>{identity}</dd>
            </div>
            <div>
              <dt>GitHub App installations found</dt>
              <dd>{github.discovery.installationCount}</dd>
            </div>
            <div>
              <dt>Repositories exposed by GitHub</dt>
              <dd>{github.discovery.exposedRepositoryCount}</dd>
            </div>
            <div>
              <dt>Repositories approved in this workspace</dt>
              <dd>{github.discovery.approvedRepositoryCount}</dd>
            </div>
            <div>
              <dt>Repositories currently readable</dt>
              <dd>{github.discovery.readableRepositoryCount}</dd>
            </div>
          </dl>
        </details>
      </div>
      {github.repositories.length > 0 && (
        <div className="gh-panel__repos">
          <input
            aria-label="Filter GitHub repositories"
            className="gh-panel__search"
            onChange={(event) => setFilterText(event.target.value)}
            placeholder="Filter repositories…"
            type="search"
            value={filterText}
          />
          <div className="gh-panel__repo-table-wrap">
            <table className="gh-panel__repo-table">
              <thead>
                <tr>
                  <th scope="col">Repository</th>
                  <th scope="col">Status</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {sortedRepos.map((repo) => {
                  const choiceValue = `${repo.connectionId}:${repo.providerRepositoryId}`;
                  const isSelected = repoChoice === choiceValue;
                  return (
                    <tr
                      className={
                        isSelected
                          ? "gh-panel__repo-tr gh-panel__repo-row--selected"
                          : "gh-panel__repo-tr"
                      }
                      key={repo.providerRepositoryId}
                    >
                      <td className="gh-panel__repo-cell gh-panel__repo-cell--name">
                        <strong className="gh-panel__repo-name">
                          {repo.displayName}
                        </strong>
                      </td>
                      <td className="gh-panel__repo-cell gh-panel__repo-cell--status">
                        <span
                          className={`muted gh-panel__repo-status${repo.readable ? " gh-panel__repo-status--ok" : ""}`}
                        >
                          {repoStatusLabel(repo)}
                        </span>
                      </td>
                      <td className="gh-panel__repo-cell gh-panel__repo-cell--action">
                        {repo.recovery === "manage_installation" && (
                          <button
                            className="text-button"
                            onClick={() =>
                              void window.teyrin?.developer?.manageGitHubInstallation()
                            }
                            type="button"
                          >
                            Manage access
                          </button>
                        )}
                        {repo.recovery === "approve" && (
                          <button
                            className="secondary-button gh-panel__select-btn"
                            onClick={() => {
                              onSelectRepoChoice(choiceValue);
                              enableFormRef.current?.scrollIntoView({
                                behavior: "smooth",
                                block: "nearest",
                              });
                            }}
                            type="button"
                          >
                            Select
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {sortedRepos.length === 0 && (
                  <tr>
                    <td className="gh-panel__empty muted" colSpan={3}>
                      No repositories match “{filterText.trim()}”.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {availRepos.length > 0 && (
        <form
          className="store-card__setup gh-panel__enable-form"
          onSubmit={(event) => void onApproveRepo(event)}
          ref={enableFormRef}
        >
          <select
            aria-label="GitHub repository"
            onChange={(event) => onSelectRepoChoice(event.target.value)}
            value={repoChoice}
          >
            <option value="">Choose a repository</option>
            {availRepos.map((repo) => (
              <option
                key={repo.providerRepositoryId}
                value={`${repo.connectionId}:${repo.providerRepositoryId}`}
              >
                {repo.displayName}
              </option>
            ))}
          </select>
          <button
            className="primary-button"
            disabled={!repoChoice || isBusy}
            type="submit"
          >
            Enable repository
          </button>
        </form>
      )}
    </div>
  );
}
