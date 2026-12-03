/**
 * Spec-shaped GitHub REST response bodies for the fake (`fake-github.ts`).
 * Each builder fills every property the official REST description marks
 * `required` (for `X-GitHub-Api-Version: 2026-03-10`) for its schema:
 * `simple-user`, `private-user`, `public-user`, `repository`, `installation`,
 * `installation-token`, `pull-request-simple`, `pull-request`. Contract-tested
 * in `test/github-openapi.contract.test.ts`.
 */

const nodeId = (kind: string, id: number) => btoa(`${kind}:${id}`).replace(/=+$/, "");

/** RFC 3339 without milliseconds, as GitHub emits (`2011-01-26T19:01:12Z`). */
export const githubTime = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

const FIXED_CREATED = "2020-01-01T00:00:00Z";

export interface UserInfo {
  readonly id: number;
  readonly login: string;
  readonly type: "User" | "Bot" | "Organization";
  readonly name?: string | null;
  readonly email?: string | null;
}

/** `simple-user` */
export const simpleUser = (api: string, web: string, u: UserInfo) => {
  const url = `${api}/users/${encodeURIComponent(u.login)}`;
  return {
    login: u.login,
    id: u.id,
    node_id: nodeId(u.type, u.id),
    avatar_url: `${web}/avatars/u/${u.id}`,
    gravatar_id: "",
    url,
    html_url: `${web}/${encodeURIComponent(u.login)}`,
    followers_url: `${url}/followers`,
    following_url: `${url}/following{/other_user}`,
    gists_url: `${url}/gists{/gist_id}`,
    starred_url: `${url}/starred{/owner}{/repo}`,
    subscriptions_url: `${url}/subscriptions`,
    organizations_url: `${url}/orgs`,
    repos_url: `${url}/repos`,
    events_url: `${url}/events{/privacy}`,
    received_events_url: `${url}/received_events`,
    type: u.type,
    site_admin: false,
    user_view_type: "public",
  };
};

const profile = (u: UserInfo) => ({
  name: u.name ?? null,
  company: null,
  blog: "",
  location: null,
  email: u.email ?? null,
  hireable: null,
  bio: null,
  public_repos: 1,
  public_gists: 0,
  followers: 0,
  following: 0,
  created_at: FIXED_CREATED,
  updated_at: FIXED_CREATED,
});

/** `public-user` (GET /users/{username}; `additionalProperties: false`). */
export const publicUser = (api: string, web: string, u: UserInfo) => ({
  ...simpleUser(api, web, u),
  ...profile(u),
  user_view_type: "public",
});

/** `private-user` (GET /user for the token's own user). */
export const privateUser = (api: string, web: string, u: UserInfo) => ({
  ...simpleUser(api, web, u),
  ...profile(u),
  user_view_type: "private",
  notification_email: u.email ?? null,
  private_gists: 0,
  total_private_repos: 0,
  owned_private_repos: 0,
  disk_usage: 0,
  collaborators: 0,
  two_factor_authentication: true,
});

/** `repository` */
export const repository = (
  api: string,
  web: string,
  owner: UserInfo,
  name: string,
  id: number,
  defaultBranch = "main",
  isPrivate = false,
) => {
  const full = `${owner.login}/${name}`;
  const url = `${api}/repos/${full}`;
  return {
    id,
    node_id: nodeId("Repository", id),
    name,
    full_name: full,
    license: null,
    forks: 0,
    owner: simpleUser(api, web, owner),
    private: isPrivate,
    html_url: `${web}/${full}`,
    description: null,
    fork: false,
    url,
    archive_url: `${url}/{archive_format}{/ref}`,
    assignees_url: `${url}/assignees{/user}`,
    blobs_url: `${url}/git/blobs{/sha}`,
    branches_url: `${url}/branches{/branch}`,
    collaborators_url: `${url}/collaborators{/collaborator}`,
    comments_url: `${url}/comments{/number}`,
    commits_url: `${url}/commits{/sha}`,
    compare_url: `${url}/compare/{base}...{head}`,
    contents_url: `${url}/contents/{+path}`,
    contributors_url: `${url}/contributors`,
    deployments_url: `${url}/deployments`,
    downloads_url: `${url}/downloads`,
    events_url: `${url}/events`,
    forks_url: `${url}/forks`,
    git_commits_url: `${url}/git/commits{/sha}`,
    git_refs_url: `${url}/git/refs{/sha}`,
    git_tags_url: `${url}/git/tags{/sha}`,
    git_url: `${web.replace(/^https?:/, "git:")}/${full}.git`,
    issue_comment_url: `${url}/issues/comments{/number}`,
    issue_events_url: `${url}/issues/events{/number}`,
    issues_url: `${url}/issues{/number}`,
    keys_url: `${url}/keys{/key_id}`,
    labels_url: `${url}/labels{/name}`,
    languages_url: `${url}/languages`,
    merges_url: `${url}/merges`,
    milestones_url: `${url}/milestones{/number}`,
    notifications_url: `${url}/notifications{?since,all,participating}`,
    pulls_url: `${url}/pulls{/number}`,
    releases_url: `${url}/releases{/id}`,
    ssh_url: `git@${new URL(web).host}:${full}.git`,
    stargazers_url: `${url}/stargazers`,
    statuses_url: `${url}/statuses/{sha}`,
    subscribers_url: `${url}/subscribers`,
    subscription_url: `${url}/subscription`,
    tags_url: `${url}/tags`,
    teams_url: `${url}/teams`,
    trees_url: `${url}/git/trees{/sha}`,
    clone_url: `${web}/${full}.git`,
    mirror_url: null,
    hooks_url: `${url}/hooks`,
    svn_url: `${web}/${full}`,
    homepage: null,
    language: "TypeScript",
    forks_count: 0,
    stargazers_count: 0,
    watchers_count: 0,
    size: 1,
    default_branch: defaultBranch,
    open_issues_count: 0,
    open_issues: 0,
    watchers: 0,
    has_issues: true,
    has_projects: true,
    has_wiki: true,
    has_pages: false,
    has_downloads: true,
    has_discussions: false,
    topics: [],
    archived: false,
    disabled: false,
    visibility: isPrivate ? "private" : "public",
    pushed_at: FIXED_CREATED,
    created_at: FIXED_CREATED,
    updated_at: FIXED_CREATED,
  };
};

export interface InstallationInfo {
  readonly id: number;
  readonly appId: number;
  readonly appSlug: string;
  readonly account: UserInfo;
  readonly permissions: Readonly<Record<string, string>>;
}

/** `installation` */
export const installation = (api: string, web: string, i: InstallationInfo) => ({
  id: i.id,
  account: simpleUser(api, web, i.account),
  repository_selection: "all",
  access_tokens_url: `${api}/app/installations/${i.id}/access_tokens`,
  repositories_url: `${api}/installation/repositories`,
  html_url: `${web}/organizations/${i.account.login}/settings/installations/${i.id}`,
  app_id: i.appId,
  app_slug: i.appSlug,
  target_id: i.account.id,
  target_type: i.account.type,
  permissions: i.permissions,
  events: [],
  created_at: FIXED_CREATED,
  updated_at: FIXED_CREATED,
  single_file_name: null,
  has_multiple_single_files: false,
  single_file_paths: [],
  suspended_by: null,
  suspended_at: null,
});

export interface RepoInfo {
  readonly owner: UserInfo;
  readonly name: string;
  readonly id: number;
}

export interface CommentInfo extends RepoInfo {
  readonly commentId: number;
  readonly issueNumber: number;
  readonly body: string;
  readonly author: UserInfo;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const noReactions = (url: string) => ({
  url,
  total_count: 0,
  "+1": 0,
  "-1": 0,
  laugh: 0,
  hooray: 0,
  confused: 0,
  heart: 0,
  rocket: 0,
  eyes: 0,
});

/** `issue-comment` */
export const issueComment = (api: string, web: string, c: CommentInfo) => {
  const repoUrl = `${api}/repos/${c.owner.login}/${c.name}`;
  const url = `${repoUrl}/issues/comments/${c.commentId}`;
  return {
    id: c.commentId,
    node_id: nodeId("IssueComment", c.commentId),
    url,
    html_url: `${web}/${c.owner.login}/${c.name}/issues/${c.issueNumber}#issuecomment-${c.commentId}`,
    issue_url: `${repoUrl}/issues/${c.issueNumber}`,
    body: c.body,
    user: simpleUser(api, web, c.author),
    created_at: c.createdAt,
    updated_at: c.updatedAt,
    author_association: "MEMBER",
    performed_via_github_app: null,
    reactions: noReactions(`${url}/reactions`),
  };
};

/** `reaction` */
export const reaction = (api: string, web: string, r: { readonly id: number; readonly user: UserInfo; readonly content: string; readonly createdAt: string }) => ({
  id: r.id,
  node_id: nodeId("Reaction", r.id),
  user: simpleUser(api, web, r.user),
  content: r.content,
  created_at: r.createdAt,
});

export interface CheckRunInfo extends RepoInfo {
  readonly checkRunId: number;
  readonly checkName: string;
  readonly headSha: string;
  readonly externalId: string | null;
  readonly status: string;
  readonly conclusion: string | null;
  readonly startedAt: string;
  readonly completedAt: string | null;
  readonly title: string | null;
  readonly summary: string | null;
}

/** `check-run` */
export const checkRun = (api: string, web: string, c: CheckRunInfo) => {
  const url = `${api}/repos/${c.owner.login}/${c.name}/check-runs/${c.checkRunId}`;
  const html = `${web}/${c.owner.login}/${c.name}/runs/${c.checkRunId}`;
  return {
    id: c.checkRunId,
    node_id: nodeId("CheckRun", c.checkRunId),
    head_sha: c.headSha,
    external_id: c.externalId,
    url,
    html_url: html,
    details_url: html,
    name: c.checkName,
    status: c.status,
    conclusion: c.conclusion,
    started_at: c.startedAt,
    completed_at: c.completedAt,
    output: { title: c.title, summary: c.summary, text: null, annotations_count: 0, annotations_url: `${url}/annotations` },
    check_suite: { id: c.checkRunId },
    app: null,
    pull_requests: [],
  };
};

export interface IssueInfo extends RepoInfo {
  readonly number: number;
  readonly title: string;
  readonly body: string | null;
  readonly author: UserInfo;
  readonly createdAt: string;
  readonly comments: number;
  readonly labels: ReadonlyArray<string>;
  readonly isPullRequest: boolean;
}

/** `webhooks_label` */
export const label = (api: string, r: RepoInfo, name: string) => ({
  id: 7000 + name.length,
  node_id: nodeId("Label", 7000 + name.length),
  url: `${api}/repos/${r.owner.login}/${r.name}/labels/${encodeURIComponent(name)}`,
  name,
  color: "ededed",
  default: false,
  description: null,
  archived_at: null,
  archived_by: null,
});

/** The `issue` of a webhook. */
export const webhookIssue = (api: string, web: string, i: IssueInfo) => {
  const repoUrl = `${api}/repos/${i.owner.login}/${i.name}`;
  const url = `${repoUrl}/issues/${i.number}`;
  const html = `${web}/${i.owner.login}/${i.name}/${i.isPullRequest ? "pull" : "issues"}/${i.number}`;
  return {
    url,
    repository_url: repoUrl,
    labels_url: `${url}/labels{/name}`,
    comments_url: `${url}/comments`,
    events_url: `${url}/events`,
    html_url: html,
    id: 800000 + i.number,
    node_id: nodeId("Issue", 800000 + i.number),
    number: i.number,
    title: i.title,
    user: simpleUser(api, web, i.author),
    labels: i.labels.map((name) => label(api, i, name)),
    state: "open",
    locked: false,
    assignee: null,
    assignees: [],
    milestone: null,
    comments: i.comments,
    created_at: i.createdAt,
    updated_at: i.createdAt,
    closed_at: null,
    author_association: "MEMBER",
    active_lock_reason: null,
    body: i.body,
    reactions: noReactions(`${url}/reactions`),
    performed_via_github_app: null,
    ...(i.isPullRequest
      ? { pull_request: { url: `${repoUrl}/pulls/${i.number}`, html_url: html, diff_url: `${html}.diff`, patch_url: `${html}.patch` } }
      : {}),
  };
};

/** The `comment` of a `pull_request_review_comment` webhook. */
export const reviewComment = (
  api: string,
  web: string,
  c: CommentInfo & { readonly path: string; readonly diffHunk: string; readonly commitSha: string },
) => {
  const repoUrl = `${api}/repos/${c.owner.login}/${c.name}`;
  const url = `${repoUrl}/pulls/comments/${c.commentId}`;
  const html = `${web}/${c.owner.login}/${c.name}/pull/${c.issueNumber}#discussion_r${c.commentId}`;
  const pull = `${repoUrl}/pulls/${c.issueNumber}`;
  return {
    url,
    pull_request_review_id: 600000 + c.commentId,
    id: c.commentId,
    node_id: nodeId("PullRequestReviewComment", c.commentId),
    diff_hunk: c.diffHunk,
    path: c.path,
    commit_id: c.commitSha,
    original_commit_id: c.commitSha,
    user: simpleUser(api, web, c.author),
    body: c.body,
    created_at: c.createdAt,
    updated_at: c.updatedAt,
    html_url: html,
    pull_request_url: pull,
    author_association: "MEMBER",
    _links: { self: { href: url }, html: { href: html }, pull_request: { href: pull } },
    reactions: noReactions(`${url}/reactions`),
    start_line: null,
    original_start_line: null,
    start_side: null,
    line: 1,
    original_line: 1,
    side: "RIGHT",
    position: 1,
    original_position: 1,
    subject_type: "line",
  };
};

export interface PullInfo {
  readonly id: number;
  readonly number: number;
  readonly state: "open" | "closed";
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
  readonly createdAt: string;
  readonly author: UserInfo;
  readonly owner: UserInfo;
  readonly repo: string;
  readonly repoId: number;
  /** `repo`: where the head is, when not in the base repository; `null` when that fork is gone. */
  readonly head: { readonly ref: string; readonly sha: string; readonly repo?: RepoInfo | null };
  readonly base: { readonly ref: string; readonly sha: string };
}

/** `pull-request-simple` (list items). */
export const pullRequestSimple = (api: string, web: string, p: PullInfo) => {
  const repoUrl = `${api}/repos/${p.owner.login}/${p.repo}`;
  const url = `${repoUrl}/pulls/${p.number}`;
  const html = `${web}/${p.owner.login}/${p.repo}/pull/${p.number}`;
  const issue = `${repoUrl}/issues/${p.number}`;
  const repo = repository(api, web, p.owner, p.repo, p.repoId);
  const ref = (r: PullInfo["head"]) => {
    const owner = r.repo?.owner ?? p.owner;
    return {
      label: `${owner.login}:${r.ref}`,
      ref: r.ref,
      repo: r.repo === undefined ? repo : r.repo === null ? null : repository(api, web, r.repo.owner, r.repo.name, r.repo.id),
      sha: r.sha,
      user: simpleUser(api, web, owner),
    };
  };
  return {
    url,
    id: p.id,
    node_id: nodeId("PullRequest", p.id),
    html_url: html,
    diff_url: `${html}.diff`,
    patch_url: `${html}.patch`,
    issue_url: issue,
    commits_url: `${url}/commits`,
    review_comments_url: `${url}/comments`,
    review_comment_url: `${repoUrl}/pulls/comments{/number}`,
    comments_url: `${issue}/comments`,
    statuses_url: `${repoUrl}/statuses/${p.head.sha}`,
    number: p.number,
    state: p.state,
    locked: false,
    title: p.title,
    user: simpleUser(api, web, p.author),
    body: p.body === "" ? null : p.body,
    labels: [],
    milestone: null,
    active_lock_reason: null,
    created_at: p.createdAt,
    updated_at: p.createdAt,
    closed_at: null,
    merged_at: null,
    assignees: [],
    requested_reviewers: [],
    requested_teams: [],
    head: ref(p.head),
    base: ref(p.base),
    _links: {
      self: { href: url },
      html: { href: html },
      issue: { href: issue },
      comments: { href: `${issue}/comments` },
      review_comments: { href: `${url}/comments` },
      review_comment: { href: `${repoUrl}/pulls/comments{/number}` },
      commits: { href: `${url}/commits` },
      statuses: { href: `${repoUrl}/statuses/${p.head.sha}` },
    },
    author_association: "NONE",
    auto_merge: null,
    draft: p.draft,
  };
};

/** `pull-request` (create / get). */
export const pullRequest = (api: string, web: string, p: PullInfo) => ({
  ...pullRequestSimple(api, web, p),
  merged: false,
  mergeable: null,
  rebaseable: null,
  mergeable_state: "unknown",
  merged_by: null,
  comments: 0,
  review_comments: 0,
  maintainer_can_modify: false,
  commits: 1,
  additions: 0,
  deletions: 0,
  changed_files: 0,
});
