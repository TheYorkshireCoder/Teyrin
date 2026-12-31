import { useState } from "react";

import { Icon } from "../../components";
import { relativeTime } from "../../types/app";
import { Menu, type MenuItem } from "../Menu";
import { count, ProjectTile, type ProjectSummary } from "./project-helpers";

export interface ProjectActivity {
  readonly chats: number;
  readonly latest: string;
}

/** One project in a list: open it, or act on it from its menu. */
export function ProjectCard({
  activity,
  inside,
  items,
  onOpen,
  onRename,
  parentName,
  pinned,
  project,
  sharing,
}: {
  /** Its chats, with those of the projects inside it. */
  readonly activity: ProjectActivity | undefined;
  /** How many projects are inside it. */
  readonly inside: number;
  readonly items: readonly MenuItem[];
  readonly onOpen: () => void;
  readonly onRename: (name: string) => Promise<boolean>;
  /** Said only where the list does not already show it. */
  readonly parentName?: string | undefined;
  readonly pinned: boolean;
  readonly project: ProjectSummary;
  /** Whether other people can open it, in a word or two. */
  readonly sharing?: string | undefined;
}) {
  const [name, setName] = useState<string | null>(null);
  const details = [
    parentName && `In ${parentName}`,
    inside > 0 && count(inside, "project"),
    activity ? count(activity.chats, "chat") : inside === 0 && "No chats yet",
    activity && relativeTime(activity.latest),
    sharing,
  ].filter(Boolean);

  return (
    <li className="project-card" data-pinned={pinned || undefined}>
      {name !== null ? (
        <form
          className="project-card__rename"
          onSubmit={(event) => {
            event.preventDefault();
            const next = name.trim();
            if (!next || next === project.name) {
              setName(null);
              return;
            }
            void onRename(next).then((done) => done && setName(null));
          }}
        >
          <input
            aria-label={`Rename ${project.name}`}
            autoFocus
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") setName(null);
            }}
            value={name}
          />
          <button className="secondary-button" type="submit">
            Save
          </button>
        </form>
      ) : (
        <button className="project-card__open" onClick={onOpen} type="button">
          <ProjectTile project={project} />
          <span className="project-card__text">
            <strong>{project.name}</strong>
            <small>{details.join(" · ")}</small>
          </span>
          {pinned && <Icon className="project-card__pin" name="pin" />}
        </button>
      )}
      <Menu
        items={[
          {
            icon: "edit",
            label: "Rename",
            onSelect: () => setName(project.name),
          },
          ...items,
        ]}
        label={`More actions for ${project.name}`}
      />
    </li>
  );
}
