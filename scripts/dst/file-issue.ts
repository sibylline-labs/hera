import type { DstIssuePayload } from "./issue.js";

const LINEAR_URL = "https://api.linear.app/graphql";

type Fetch = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface FileTarget {
  readonly apiKey: string;
  readonly teamId: string;
  readonly fetch?: Fetch | undefined;
}

export type FileOutcome = { readonly action: "created" | "commented"; readonly identifier: string };

async function graphql<A>(target: FileTarget, query: string, variables: Record<string, unknown>): Promise<A> {
  const send = target.fetch ?? (globalThis.fetch as unknown as Fetch);
  const response = await send(LINEAR_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: target.apiKey },
    body: JSON.stringify({ query, variables }),
  });
  const payload = (await response.json()) as { data?: A; errors?: ReadonlyArray<{ message: string }> };
  if (!response.ok || payload.errors !== undefined || payload.data === undefined) {
    throw new Error(`Linear answered ${response.status}: ${payload.errors?.map((e) => e.message).join("; ") ?? "no data"}`);
  }
  return payload.data;
}

/**
 * Files the payload, or adds the new seed to the open issue that carries its dedup marker: one issue per
 * suite and invariant, however many nights it keeps failing.
 */
export async function fileDstIssue(target: FileTarget, payload: DstIssuePayload): Promise<FileOutcome> {
  const open = await graphql<{ issues: { nodes: ReadonlyArray<{ id: string; identifier: string }> } }>(
    target,
    `query($team: ID!, $title: String!) { issues(first: 1, filter: { team: { id: { eq: $team } }, title: { eq: $title }, state: { type: { nin: ["completed", "canceled"] } } }) { nodes { id identifier } } }`,
    { team: target.teamId, title: payload.title },
  );
  const existing = open.issues.nodes[0];
  if (existing !== undefined) {
    await graphql(target, `mutation($issue: String!, $body: String!) { commentCreate(input: { issueId: $issue, body: $body }) { success } }`, {
      issue: existing.id,
      body: `Seen again.\n\n${payload.body}`,
    });
    return { action: "commented", identifier: existing.identifier };
  }
  const created = await graphql<{ issueCreate: { issue: { identifier: string } } }>(
    target,
    `mutation($team: String!, $title: String!, $body: String!) { issueCreate(input: { teamId: $team, title: $title, description: $body }) { issue { identifier } } }`,
    { team: target.teamId, title: payload.title, body: payload.body },
  );
  return { action: "created", identifier: created.issueCreate.issue.identifier };
}
