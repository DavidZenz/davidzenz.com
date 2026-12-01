// Fetches repository data from GitHub and GitLab.
//
// Public repos are listed on the site. Private repos are only *counted* —
// their names/descriptions never leave this script.
//
// Env:
//   GH_PAT        GitHub token that can read the user's private repos
//                 (classic PAT with `repo`, or fine-grained with Metadata: read
//                 on all repos). Without it, only public GitHub repos count.
//   GITHUB_TOKEN  Fallback for rate limits (the Actions token cannot see
//                 private user repos).
//   GITLAB_TOKEN  GitLab PAT with `read_api`. Without it, only public
//                 GitLab projects count.
import { writeFile, mkdir } from "node:fs/promises";

const GITHUB_USER = "davidzenz";
const GITLAB_USER = "DavidZenz";
const LIST_LIMIT = 12;
const OUT_DIR = new URL("../src/_data/", import.meta.url);
const OUT_FILE = new URL("github.json", OUT_DIR);

const ghPat = process.env.GH_PAT;
const ghToken = ghPat || process.env.GITHUB_TOKEN;
const glToken = process.env.GITLAB_TOKEN;

const ghHeaders = {
  Accept: "application/vnd.github+json",
  "User-Agent": "website-build",
  ...(ghToken ? { Authorization: `Bearer ${ghToken}` } : {}),
};
const glHeaders = {
  "User-Agent": "website-build",
  ...(glToken ? { "PRIVATE-TOKEN": glToken } : {}),
};

async function fetchJson(url, headers) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${url} failed: ${res.status} ${res.statusText}`);
  return res.json();
}

async function fetchAllPages(makeUrl, headers) {
  const all = [];
  for (let page = 1; page <= 20; page++) {
    const batch = await fetchJson(makeUrl(page), headers);
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

async function fetchGitHub() {
  const user = await fetchJson(`https://api.github.com/users/${GITHUB_USER}`, ghHeaders);
  let repos;
  if (ghPat) {
    // Authenticated: includes private repos owned by the token's user.
    repos = await fetchAllPages(
      (p) => `https://api.github.com/user/repos?affiliation=owner&visibility=all&per_page=100&page=${p}`,
      ghHeaders
    );
  } else {
    repos = await fetchAllPages(
      (p) => `https://api.github.com/users/${GITHUB_USER}/repos?type=owner&per_page=100&page=${p}`,
      ghHeaders
    );
  }
  repos = repos.filter((r) => !r.fork);
  return {
    user,
    privateKnown: Boolean(ghPat),
    repos: repos.map((r) => ({
      source: "GitHub",
      private: r.private,
      name: r.name,
      description: r.description,
      url: r.html_url,
      language: r.language,
      stars: r.stargazers_count,
      pushedAt: r.pushed_at,
    })),
  };
}

async function fetchGitLab() {
  const [user] = await fetchJson(
    `https://gitlab.com/api/v4/users?username=${GITLAB_USER}`,
    glHeaders
  );
  if (!user) throw new Error(`GitLab user ${GITLAB_USER} not found`);
  const url = glToken
    ? (p) => `https://gitlab.com/api/v4/projects?owned=true&per_page=100&page=${p}`
    : (p) => `https://gitlab.com/api/v4/users/${user.id}/projects?per_page=100&page=${p}`;
  const projects = (await fetchAllPages(url, glHeaders)).filter((p) => !p.forked_from_project);
  return {
    user,
    privateKnown: Boolean(glToken),
    repos: projects.map((p) => ({
      source: "GitLab",
      // Unauthenticated responses omit `visibility`; they are public by definition.
      private: glToken ? p.visibility !== "public" : false,
      name: p.name,
      description: p.description,
      url: p.web_url,
      language: null,
      stars: p.star_count,
      pushedAt: p.last_activity_at,
    })),
  };
}

function counts(result) {
  if (!result) return null;
  const pub = result.repos.filter((r) => !r.private).length;
  return {
    public: pub,
    private: result.privateKnown ? result.repos.length - pub : null,
    total: result.repos.length,
  };
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true });

  const [gh, gl] = await Promise.all([
    fetchGitHub().catch((err) => {
      console.warn(`[fetch-github] GitHub unavailable: ${err.message}`);
      return null;
    }),
    fetchGitLab().catch((err) => {
      console.warn(`[fetch-github] GitLab unavailable: ${err.message}`);
      return null;
    }),
  ]);

  const ghCounts = counts(gh);
  const glCounts = counts(gl);
  const sum = (key) =>
    [ghCounts, glCounts].reduce((n, c) => (c && c[key] != null ? n + c[key] : n), 0);

  const publicRepos = [...(gh?.repos ?? []), ...(gl?.repos ?? [])]
    .filter((r) => !r.private)
    .sort((a, b) => new Date(b.pushedAt) - new Date(a.pushedAt))
    .slice(0, LIST_LIMIT)
    .map(({ private: _p, ...r }) => r);

  const data = {
    fetchedAt: new Date().toISOString(),
    user: gh
      ? {
          login: gh.user.login,
          name: gh.user.name,
          bio: gh.user.bio,
          publicRepos: ghCounts.public,
          followers: gh.user.followers,
          htmlUrl: gh.user.html_url,
        }
      : null,
    gitlab: gl ? { username: gl.user.username, htmlUrl: gl.user.web_url } : null,
    counts: {
      github: ghCounts,
      gitlab: glCounts,
      public: sum("public"),
      private: sum("private"),
      total: sum("public") + sum("private"),
    },
    repos: publicRepos,
  };

  await writeFile(OUT_FILE, JSON.stringify(data, null, 2) + "\n");
  console.log(
    `[fetch-github] GitHub ${JSON.stringify(ghCounts)}, GitLab ${JSON.stringify(glCounts)}; listed ${publicRepos.length} public repos`
  );
}

main();
