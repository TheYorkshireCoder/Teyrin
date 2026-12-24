import assert from "node:assert/strict";
import test from "node:test";

import {
  ProjectCatalogueConflictError,
  ProjectCatalogueRepository,
} from "./project-catalogue.js";

function fixture() {
  const records = new Map<string, unknown>();
  const state = {
    load: <T>(resource: string) => records.get(resource) as T | undefined,
    save: <T>(resource: string, payload: T) =>
      void records.set(resource, payload),
  };
  return {
    records,
    repository: new ProjectCatalogueRepository(state, "workspace_one"),
    state,
  };
}

test("project mutations are revisioned, replay safe and workspace local", () => {
  const { repository, state } = fixture();
  const created = repository.create({
    expectedRevision: 1,
    idempotencyKey: "create_gapton",
    name: "Gapton Hall",
  });
  assert.equal(created.project.selected, true);
  assert.equal(repository.safeCatalogue().projects.length, 1);
  assert.deepEqual(
    repository.create({
      expectedRevision: 1,
      idempotencyKey: "create_gapton",
      name: "Gapton Hall",
    }),
    created,
  );
  assert.throws(
    () =>
      repository.create({
        expectedRevision: 1,
        idempotencyKey: "create_gapton",
        name: "Changed",
      }),
    ProjectCatalogueConflictError,
  );
  const other = new ProjectCatalogueRepository(state, "workspace_two");
  assert.equal(other.safeCatalogue().projects.length, 0);
});

test("root selection narrows no project and archived projects cannot open", () => {
  const { repository } = fixture();
  const created = repository.create({
    expectedRevision: 1,
    idempotencyKey: "create_gapton",
    name: "Gapton Hall",
  });
  const root = repository.selectRoot({
    expectedRevision: created.catalogueRevision,
    idempotencyKey: "select_root",
  });
  assert.equal(root.selectedProjectId, undefined);
  const archived = repository.archive({
    expectedRevision: root.revision,
    idempotencyKey: "archive_gapton",
    projectId: created.project.id,
  });
  assert.equal(archived.project.status, "archived");
  assert.throws(
    () =>
      repository.select({
        expectedRevision: archived.catalogueRevision,
        idempotencyKey: "select_archived",
        projectId: created.project.id,
      }),
    ProjectCatalogueConflictError,
  );
});

test("subprojects persist under an active top-level project with independent selection", () => {
  const { repository, state } = fixture();
  const parent = repository.create({
    expectedRevision: 1,
    idempotencyKey: "create_development",
    name: "Development",
  });
  const childRequest = {
    expectedRevision: parent.catalogueRevision,
    idempotencyKey: "create_fieldradar",
    name: "FieldRadar",
    parentProjectId: parent.project.id,
  };
  const child = repository.create(childRequest);
  const reloaded = new ProjectCatalogueRepository(state, "workspace_one");
  assert.equal(reloaded.safeCatalogue().selectedProjectId, child.project.id);
  assert.equal(
    reloaded.safeCatalogue().projects.find(({ id }) => id === child.project.id)
      ?.parentProjectId,
    parent.project.id,
  );
  assert.deepEqual(reloaded.create(childRequest), child);
  assert.throws(
    () =>
      reloaded.create({
        ...childRequest,
        expectedRevision: child.catalogueRevision,
        idempotencyKey: "create_too_deep",
        parentProjectId: child.project.id,
      }),
    /active top-level/,
  );
  assert.throws(
    () =>
      reloaded.archive({
        expectedRevision: child.catalogueRevision,
        idempotencyKey: "archive_development",
        projectId: parent.project.id,
      }),
    /Archive or move the projects inside this one first/,
  );
});

test("a project can be moved into another one and back out", () => {
  const { repository, state } = fixture();
  let step = 0;
  const request = (extra: object) => ({
    expectedRevision: repository.safeCatalogue().revision,
    idempotencyKey: `step_${(step += 1)}`,
    ...extra,
  });
  const parent = repository.create(request({ name: "Development" })).project!;
  const child = repository.create(request({ name: "PPC Lab" })).project!;
  const parentOf = (id: string) =>
    repository.safeCatalogue().projects.find((item) => item.id === id)
      ?.parentProjectId;

  repository.move(request({ parentProjectId: parent.id, projectId: child.id }));
  assert.equal(parentOf(child.id), parent.id);
  // Two levels only, never inside itself, and never lost with its parent.
  for (const bad of [
    { parentProjectId: child.id, projectId: parent.id },
    { parentProjectId: child.id, projectId: child.id },
    { parentProjectId: "project_missing", projectId: child.id },
  ]) {
    assert.throws(
      () => repository.move(request(bad)),
      ProjectCatalogueConflictError,
    );
  }
  assert.throws(
    () => repository.archive(request({ projectId: parent.id })),
    ProjectCatalogueConflictError,
  );

  repository.move(request({ projectId: child.id }));
  assert.equal(parentOf(child.id), undefined);
  // What was saved still loads.
  assert.equal(
    new ProjectCatalogueRepository(state, "workspace_one").safeCatalogue()
      .projects.length,
    2,
  );
});
