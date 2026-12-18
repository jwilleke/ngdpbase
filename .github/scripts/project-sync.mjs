#!/usr/bin/env node
// project-sync.mjs — copy issue labels into the GitHub Project's Priority and Status fields.
//
// Labels are the source of truth; the Project is a view of them. The sync is one way:
// user-owned Projects send no event when a field is edited on the board, so a hand edit is
// overwritten the next time the issue changes, or by the nightly full run.
//
//   Priority  P0 / P1 / P2 (the highest present), or empty
//   Status    closed → Done; else the state label → its column; no state label → Todo
//
// No dependencies: Node's fetch against the GraphQL API.
//
// Environment:
//   GH_TOKEN        token that can write the Project (a classic PAT with the `project` scope;
//                   GITHUB_TOKEN cannot write a user-owned Project)
//   PROJECT_OWNER   user that owns the Project, e.g. jwilleke
//   PROJECT_NUMBER  the Project's number, e.g. 5
//   ISSUE_NODE_ID   sync this one issue (adds it to the Project if missing);
//                   unset = sync every issue already in the Project
//   DRY_RUN         "1" to print the changes without making them
//
// https://github.com/jwilleke/mjs-project-template/issues/122

const PRIORITIES = ['P0', 'P1', 'P2'];

// First match wins. An issue should carry at most one state label; when it carries more, the one
// that most clearly says "do not pick this up" wins.
const STATES = [
  ['deferred', 'Deferred'],
  ['blocked', 'Blocked'],
  ['needs-answer', 'Needs Answer'],
  ['needs-verify', 'Verify'],
  ['in-progress', 'In Progress']
];

export function desiredPriority(labels) {
  return PRIORITIES.find((p) => labels.includes(p)) ?? null;
}

export function desiredStatus(labels, state) {
  if (state === 'CLOSED') return 'Done';
  const hit = STATES.find(([label]) => labels.includes(label));
  return hit ? hit[1] : 'Todo';
}

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
};

async function graphql(query, variables) {
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `bearer ${env('GH_TOKEN')}`,
      'Content-Type': 'application/json',
      'User-Agent': 'project-sync'
    },
    body: JSON.stringify({ query, variables })
  });
  const body = await response.json();
  if (!response.ok || body.errors) {
    throw new Error(`GraphQL ${response.status}: ${JSON.stringify(body.errors ?? body)}`);
  }
  return body.data;
}

const FIELD_VALUES = `
  priority: fieldValueByName(name: "Priority") { ... on ProjectV2ItemFieldSingleSelectValue { name } }
  status: fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } }`;

const ISSUE_FIELDS = `
  ... on Issue {
    id number state url
    repository { nameWithOwner }
    labels(first: 50) { nodes { name } }
  }`;

async function loadProject(owner, number) {
  const data = await graphql(
    `query($owner: String!, $number: Int!) {
      user(login: $owner) { projectV2(number: $number) {
        id
        fields(first: 50) { nodes { ... on ProjectV2SingleSelectField { id name options { id name } } } }
      } }
    }`,
    { owner, number }
  );
  const project = data.user?.projectV2;
  if (!project) throw new Error(`project ${owner}/${number} not found, or the token cannot read it`);

  const field = (name) => {
    const found = project.fields.nodes.find((f) => f.name === name);
    if (!found) throw new Error(`project has no single-select field "${name}"`);
    return { id: found.id, options: new Map(found.options.map((o) => [o.name, o.id])) };
  };
  return { id: project.id, priority: field('Priority'), status: field('Status') };
}

async function oneIssue(project, issueId) {
  const data = await graphql(
    `query($id: ID!) { node(id: $id) {
      ${ISSUE_FIELDS}
      ... on Issue { projectItems(first: 20) { nodes { id project { id } ${FIELD_VALUES} } } }
    } }`,
    { id: issueId }
  );
  const issue = data.node;
  if (!issue?.number) throw new Error(`${issueId} is not an issue`);

  let item = issue.projectItems.nodes.find((i) => i.project.id === project.id);
  if (!item) {
    if (process.env.DRY_RUN === '1') {
      console.log(`would add ${issue.url} to the project`);
      item = { id: null, priority: null, status: null };
    } else {
      const added = await graphql(
        `mutation($project: ID!, $content: ID!) {
          addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } }
        }`,
        { project: project.id, content: issue.id }
      );
      item = { id: added.addProjectV2ItemById.item.id, priority: null, status: null };
      console.log(`added ${issue.url} to the project`);
    }
  }
  return [{ ...item, content: issue }];
}

async function allItems(project) {
  const items = [];
  let after = null;
  do {
    const data = await graphql(
      `query($id: ID!, $after: String) { node(id: $id) { ... on ProjectV2 {
        items(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { id ${FIELD_VALUES} content { __typename ${ISSUE_FIELDS} } }
        }
      } } }`,
      { id: project.id, after }
    );
    const page = data.node.items;
    items.push(...page.nodes);
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (after);
  return items;
}

async function setField(project, itemId, field, optionName) {
  if (optionName === null) {
    await graphql(
      `mutation($p: ID!, $i: ID!, $f: ID!) {
        clearProjectV2ItemFieldValue(input: { projectId: $p, itemId: $i, fieldId: $f }) { clientMutationId }
      }`,
      { p: project.id, i: itemId, f: field.id }
    );
    return;
  }
  const optionId = field.options.get(optionName);
  if (!optionId) throw new Error(`field has no option "${optionName}"`);
  await graphql(
    `mutation($p: ID!, $i: ID!, $f: ID!, $o: String!) {
      updateProjectV2ItemFieldValue(input: {
        projectId: $p, itemId: $i, fieldId: $f, value: { singleSelectOptionId: $o }
      }) { clientMutationId }
    }`,
    { p: project.id, i: itemId, f: field.id, o: optionId }
  );
}

async function main() {
  const dryRun = process.env.DRY_RUN === '1';
  const project = await loadProject(env('PROJECT_OWNER'), Number(env('PROJECT_NUMBER')));
  const issueId = process.env.ISSUE_NODE_ID;
  const items = issueId ? await oneIssue(project, issueId) : await allItems(project);

  // Fail on a missing option before changing anything.
  for (const name of [...PRIORITIES]) {
    if (!project.priority.options.has(name)) throw new Error(`Priority has no option "${name}"`);
  }
  for (const name of ['Todo', 'Done', ...STATES.map(([, column]) => column)]) {
    if (!project.status.options.has(name)) throw new Error(`Status has no option "${name}"`);
  }

  let changed = 0;
  let skipped = 0;
  for (const item of items) {
    const issue = item.content;
    if (!issue || (issue.__typename && issue.__typename !== 'Issue')) {
      skipped += 1;
      continue;
    }
    const labels = issue.labels.nodes.map((l) => l.name);
    const want = {
      priority: desiredPriority(labels),
      status: desiredStatus(labels, issue.state)
    };
    const have = { priority: item.priority?.name ?? null, status: item.status?.name ?? null };

    for (const key of ['priority', 'status']) {
      if (want[key] === have[key]) continue;
      changed += 1;
      console.log(`${issue.repository.nameWithOwner}#${issue.number} ${key}: ${have[key] ?? '(empty)'} → ${want[key] ?? '(empty)'}`);
      if (!dryRun && item.id) await setField(project, item.id, project[key], want[key]);
    }
  }
  console.log(`${dryRun ? 'would change' : 'changed'} ${changed} field value(s) on ${items.length - skipped} issue(s); skipped ${skipped} non-issue item(s)`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
