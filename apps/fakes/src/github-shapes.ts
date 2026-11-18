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
    private: false,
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
    archived: false,
    disabled: false,
    visibility: "public",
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
  readonly head: { readonly ref: string; readonly sha: string };
  readonly base: { readonly ref: string; readonly sha: string };
}

/** `pull-request-simple` (list items). */
export const pullRequestSimple = (api: string, web: string, p: PullInfo) => {
  const repoUrl = `${api}/repos/${p.owner.login}/${p.repo}`;
  const url = `${repoUrl}/pulls/${p.number}`;
  const html = `${web}/${p.owner.login}/${p.repo}/pull/${p.number}`;
  const issue = `${repoUrl}/issues/${p.number}`;
  const repo = repository(api, web, p.owner, p.repo, p.repoId);
  const ref = (r: { readonly ref: string; readonly sha: string }) => ({
    label: `${p.owner.login}:${r.ref}`,
    ref: r.ref,
    repo,
    sha: r.sha,
    user: simpleUser(api, web, p.owner),
  });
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
