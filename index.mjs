// Flume's GitHub Action (SPEC 8.37, docs/INFRA.md "GitHub"). Four modes:
//
// - check: fails unless the pull request names a Flume key after Closes,
//   Fixes, Resolves or Part of, or has the no-ticket label, explaining how to
//   fix it in one sticky comment that is removed once the check passes.
// - sync: sends the pull request to Flume, which moves what it names, and
//   posts a new comment for each event saying where each item moved, so the
//   pull request keeps a record. Anything that didn't move as asked, and any
//   failure to reach Flume, tags the pull request's author.
// - issues: sends the repository's issues to Flume for a PM to triage: the
//   one issue an issues event is about, or every open issue in a sweep (on a
//   schedule or run by hand). Flume answers with the labels each should carry
//   (flume:<KEY> once a PM has made or attached an item, flume:dismissed once
//   dismissed) and the Action adds any it lacks; it never removes a label.
//   Flume never closes an issue because a sweep left it out: it names the ones
//   it holds open that weren't listed, and the Action asks GitHub about each.
// - changelogs: sends every CHANGELOG.md on the default branch, the version
//   tags and the releases, for the project's team to read in Flume. Always the
//   whole of it, whatever event ran it, so a file that isn't there is one the
//   repository deleted; if any of it can't be read, nothing is sent. The same
//   run sends every example environment file (.env.example and its like) in a
//   post of its own. The text of a file that could be a real environment is
//   never asked for, and no example's text is ever printed.
//
// The check skips pull requests a bot opened; the sync sends them, and Flume
// moves nothing they name. Any base counts, so stacked layers are checked and
// linked; Flume finishes nothing until work reaches the default branch.
// No dependencies: it runs on the runner's Node with fetch.

import { readFileSync } from "node:fs"

import { ticketCheck } from "./keys.mjs"

const input = (name, fallback = "") => process.env[`INPUT_${name.replaceAll(" ", "_").toUpperCase()}`]?.trim() || fallback
const mode = input("mode")
const githubToken = input("github-token")
const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"))
const pr = event.pull_request
const repo = event.repository
// A scheduled run's event may carry no repository; the runner always names it.
const repoName = repo?.full_name ?? process.env.GITHUB_REPOSITORY
const api = process.env.GITHUB_API_URL || "https://api.github.com"

/** A comment's hidden marker, one per mode. */
const marker = (kind) => `<!-- flume:${kind} -->`

async function github(path, init = {}) {
  const res = await fetch(`${api}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${githubToken}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", ...(init.body ? { "content-type": "application/json" } : {}) },
  })
  if (!res.ok && res.status !== 404) throw new Error(`GitHub ${init.method ?? "GET"} ${path}: ${res.status} ${await res.text()}`)
  return res.status === 204 || res.status === 404 ? null : res.json()
}

/** Every comment on the pull request, oldest first, however many pages. */
async function allComments() {
  const all = []
  for (let page = 1; ; page++) {
    const batch = (await github(`/repos/${repo.full_name}/issues/${pr.number}/comments?per_page=100&page=${page}`)) ?? []
    all.push(...batch)
    if (batch.length < 100) return all
  }
}

/** Writes, edits in place or (with null) removes the ticket check's one comment: a fix-it note, not a record. */
async function sticky(kind, body) {
  const mine = (await allComments()).find((c) => c.body?.includes(marker(kind)))
  if (body === null) {
    if (mine) await github(`/repos/${repo.full_name}/issues/comments/${mine.id}`, { method: "DELETE" })
    return
  }
  const text = `${marker(kind)}\n${body}`
  if (mine) await github(`/repos/${repo.full_name}/issues/comments/${mine.id}`, { method: "PATCH", body: JSON.stringify({ body: text }) })
  else await github(`/repos/${repo.full_name}/issues/${pr.number}/comments`, { method: "POST", body: JSON.stringify({ body: text }) })
}

/** Whether the pull request's latest review from each reviewer leaves it approved. */
async function approved() {
  const reviews = (await github(`/repos/${repo.full_name}/pulls/${pr.number}/reviews?per_page=100`)) ?? []
  const latest = new Map()
  for (const r of reviews) if (r.state !== "COMMENTED" && r.state !== "PENDING") latest.set(r.user?.login, r.state)
  const states = [...latest.values()]
  return states.includes("APPROVED") && !states.includes("CHANGES_REQUESTED")
}

function skipped() {
  if (!pr) return "Not a pull request event"
  // A bot's pull request needs no ticket, but its sync is recorded: Flume moves
  // nothing it names, and its merge carries the layers merged into its branch.
  // Dependabot's runs get no secrets, so a bot's sync without a token is skipped too.
  if (pr.user?.type === "Bot" && (mode === "check" || !input("flume-token"))) return "Opened by a bot"
  return null
}

/**
 * Posts a new sync comment, so the pull request keeps every move. Skipped when
 * it would repeat the latest one word for word: a push that moved nothing.
 */
async function record(body) {
  const text = `${marker("sync")}\n${body}`
  const latest = (await allComments()).filter((c) => c.body?.includes(marker("sync"))).at(-1)
  if (latest?.body === text) return
  await github(`/repos/${repo.full_name}/issues/${pr.number}/comments`, { method: "POST", body: JSON.stringify({ body: text }) })
}

/** The issue in Flume's shape. An issue GitHub no longer has comes with no title or author, so Flume keeps its own. */
const asIssue = (i) => ({ number: i.number, url: i.html_url, title: i.title ?? null, state: i.state, author: i.user?.login ?? null, updatedAt: i.updated_at ?? null })

/** A GitHub read that refuses anything but success, so a sweep never posts a list it couldn't read whole. */
async function githubRead(path) {
  const res = await fetch(`${api}${path}`, { headers: { authorization: `Bearer ${githubToken}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } })
  if (!res.ok) throw new Error(`GitHub GET ${path}: ${res.status} ${await res.text()}`)
  return res.json()
}

/** Every open issue, however many pages; pull requests, which GitHub lists as issues too, left out. */
async function openIssues() {
  const all = []
  for (let page = 1; ; page++) {
    const batch = await githubRead(`/repos/${repoName}/issues?state=open&per_page=100&page=${page}`)
    if (!Array.isArray(batch)) throw new Error("GitHub's list of issues wasn't a list")
    all.push(...batch.filter((i) => !i.pull_request))
    if (batch.length < 100) return all
  }
}

/** What GitHub says of one issue Flume holds open. Deleted (404, 410) or transferred elsewhere, it posts as closed. */
async function issueNow(number) {
  const path = `/repos/${repoName}/issues/${number}`
  const gone = { number, html_url: `https://github.com/${repoName}/issues/${number}`, title: null, state: "closed", user: null, updated_at: null, labels: [] }
  const res = await fetch(`${api}${path}`, { headers: { authorization: `Bearer ${githubToken}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } })
  if (res.status === 404 || res.status === 410) return gone
  if (!res.ok) throw new Error(`GitHub GET ${path}: ${res.status} ${await res.text()}`)
  const issue = await res.json()
  // A transferred issue redirects to its new repository.
  return issue.html_url?.toLowerCase() === gone.html_url.toLowerCase() ? issue : gone
}

const made = new Set()
/** Makes the label in the repository if it isn't there yet, so adding it never rests on GitHub making it. */
async function ensureLabel(name) {
  if (made.has(name)) return
  if (!(await github(`/repos/${repoName}/labels/${encodeURIComponent(name)}`))) {
    const description = name === "flume:dismissed" ? "Dismissed from Flume's triage queue" : "The Flume item this issue became"
    await github(`/repos/${repoName}/labels`, { method: "POST", body: JSON.stringify({ name, color: "ededed", description }) })
  }
  made.add(name)
}

/** As many issues as one post carries: core's ISSUES_PER_POST, which a core test holds this to. */
const PER_POST = 200

/**
 * Posts issues to Flume and adds the labels it answers that each lacks. With
 * open (a sweep's last post), Flume also answers with the issues it holds open
 * that aren't in it. Returns Flume's answer.
 */
async function postIssues(list, open) {
  const token = input("flume-token")
  if (!token) throw new Error("Set the FLUME_TOKEN secret: a repository token from the Flume project's settings page.")
  const res = await fetch(`${input("flume-url", "https://flume.zestdev.uk").replace(/\/+$/, "")}/api/github`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ kind: "issues", repository: repoName, issues: list.map(asIssue), ...(open ? { open } : {}) }),
  })
  const answer = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`Flume answered ${res.status}: ${answer.error ?? "no reason given"}`)
  const has = new Map(list.map((i) => [i.number, new Set((i.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)))]))
  for (const { number, labels } of answer.issues ?? []) {
    const missing = labels.filter((l) => !has.get(number)?.has(l))
    if (missing.length === 0) continue
    for (const l of missing) await ensureLabel(l)
    await github(`/repos/${repoName}/issues/${number}/labels`, { method: "POST", body: JSON.stringify({ labels: missing }) })
    console.log(`#${number}: labelled ${missing.join(", ")}`)
  }
  return answer
}

async function issues() {
  const name = process.env.GITHUB_EVENT_NAME
  if (name === "issues") {
    if (!event.issue || event.issue.pull_request) return console.log("Skipped: not an issue")
    await postIssues([event.issue])
    return console.log(`Sent #${event.issue.number} to Flume.`)
  }
  if (name !== "schedule" && name !== "workflow_dispatch") return console.log(`Skipped: issues mode runs on issues events and sweeps, not ${name}`)
  const open = await openIssues()
  // A few hundred to a post; the last one names every open issue.
  let answer = {}
  for (let at = 0; at === 0 || at < open.length; at += PER_POST) {
    const last = at + PER_POST >= open.length
    answer = await postIssues(open.slice(at, at + PER_POST), last ? open.map((i) => i.number) : undefined)
  }
  console.log(`Swept ${open.length} open ${open.length === 1 ? "issue" : "issues"} into Flume.`)
  const check = answer.check ?? []
  if (check.length === 0) return
  // Flume holds these open but the sweep didn't list them: post what GitHub says of each.
  const now = []
  for (const number of check) now.push(await issueNow(number))
  await postIssues(now)
  console.log(`Checked ${check.length} more with GitHub: ${now.filter((i) => i.state === "closed").length} closed.`)
}

/** Every item of one of GitHub's lists, however many pages. */
async function everyPage(path) {
  const all = []
  for (let page = 1; ; page++) {
    const batch = await githubRead(`${path}?per_page=100&page=${page}`)
    if (!Array.isArray(batch)) throw new Error(`GitHub's answer for ${path} wasn't a list`)
    all.push(...batch)
    if (batch.length < 100) return all
  }
}

/** A file's text, from its blob in the tree. */
async function textOf(blob) {
  const { content, encoding } = await githubRead(`/repos/${repoName}/git/blobs/${blob.sha}`)
  if (encoding !== "base64") throw new Error(`GitHub sent ${blob.path} as ${encoding}, not base64`)
  return Buffer.from(content, "base64").toString("utf8")
}

/** A tag that names a version, alone (v1.2.0, 1.2.0) or after a package's name (api/v1.2.0, web@1.2.0). */
const VERSION_TAG = /^(?:.+[/@_-])?v?\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.+-]+)?$/

const PACKAGES = ".github/release-packages.json"
/** Each changelog's tag prefix, where the repository keeps a list of its packages. Without one Flume goes by the folder's name. */
async function tagPrefixes(tree) {
  const blob = tree.find((f) => f.type === "blob" && f.path === PACKAGES)
  if (!blob) return new Map()
  // Read outside the try: a list that can't be fetched fails the run, or every file would lose its prefix.
  const text = await textOf(blob)
  try {
    const { packages } = JSON.parse(text)
    const usable = (prefix) => typeof prefix === "string" && prefix.length > 0 && prefix.length <= 200 && !prefix.includes("\0")
    return new Map(packages.filter((p) => typeof p.changelog === "string" && usable(p.prefix)).map((p) => [p.changelog.replace(/^\.\//, ""), p.prefix]))
  } catch {
    console.log(`::warning::${PACKAGES} isn't a list of packages Flume can read, so tags are matched by folder name.`)
    return new Map()
  }
}

/** The default branch's files as one commit has them, and when GitHub's clock says they were read, which orders the post against any other. */
async function defaultBranchFiles() {
  const { default_branch: branch } = await githubRead(`/repos/${repoName}`)
  const head = await fetch(`${api}/repos/${repoName}/commits/${encodeURIComponent(branch)}`, { headers: { authorization: `Bearer ${githubToken}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } })
  if (!head.ok) throw new Error(`GitHub GET /repos/${repoName}/commits/${branch}: ${head.status} ${await head.text()}`)
  const readAt = new Date(head.headers.get("date") ?? Date.now()).toISOString()
  const { commit } = await head.json()
  const { tree, truncated } = await githubRead(`/repos/${repoName}/git/trees/${commit.tree.sha}?recursive=1`)
  if (truncated) throw new Error("This repository has more files than GitHub lists at once, so one could be missed. Nothing was sent.")
  return { readAt, tree }
}

/** The files whose path matches. A symlink's blob holds only the path it points at, so it is left out. */
const matching = (tree, pattern) => tree.filter((f) => f.type === "blob" && f.mode !== "120000" && pattern.test(f.path))

/** Posts the whole of one kind to Flume and returns its answer. */
async function postWhole(token, post) {
  const res = await fetch(`${input("flume-url", "https://flume.zestdev.uk").replace(/\/+$/, "")}/api/github`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ repository: repoName, ...post }),
  })
  const answer = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`Flume answered ${res.status}: ${answer.error ?? "no reason given"}`)
  return answer
}

/** An example environment file, by its own name: core's isEnvExample, which a core test holds this to. */
const ENV_EXAMPLE = /(?:^|\/)\.env(?:\.[^./]+)*\.(?:example|sample|template)$/i

async function changelogs() {
  const token = input("flume-token")
  if (!token) throw new Error("Set the FLUME_TOKEN secret: a repository token from the Flume project's settings page.")
  const { readAt, tree } = await defaultBranchFiles()

  const prefixes = await tagPrefixes(tree)
  const files = []
  for (const blob of matching(tree, /(^|\/)changelog\.md$/i)) {
    files.push({ path: blob.path, body: await textOf(blob), tagPrefix: prefixes.get(blob.path) ?? null })
  }
  const releases = new Map((await everyPage(`/repos/${repoName}/releases`)).filter((r) => !r.draft).map((r) => [r.tag_name, { url: r.html_url, publishedAt: r.published_at ?? null }]))
  const tags = (await everyPage(`/repos/${repoName}/tags`)).filter((t) => t.name.length <= 255 && VERSION_TAG.test(t.name)).map((t) => ({ name: t.name, release: releases.get(t.name) ?? null }))

  const examples = []
  for (const blob of matching(tree, ENV_EXAMPLE)) examples.push({ path: blob.path, body: await textOf(blob) })

  // Everything is read before anything is sent. Then each post stands alone: one Flume refuses doesn't hold back the other, and still fails the run.
  const count = (n, one) => `${n} ${one}${n === 1 ? "" : "s"}`
  const posts = [
    { what: `${count(files.length, "changelog")} and ${count(tags.length, "version tag")}`, post: { kind: "changelogs", readAt, files, tags } },
    { what: count(examples.length, "example environment file"), post: { kind: "env-examples", readAt, files: examples } },
  ]
  for (const { what, post } of posts) {
    try {
      const answer = await postWhole(token, post)
      if (answer.ignored) console.log(`Flume already holds a newer reading of this repository, so it ignored ${what}.`)
      else console.log(`Sent ${what} to Flume: ${answer.changed} changed, ${answer.removed} removed.`)
    } catch (error) {
      console.log(`::error::${error instanceof Error ? error.message : error}`)
      process.exitCode = 1
    }
  }
}

async function check() {
  const result = ticketCheck({ title: pr.title ?? "", body: pr.body ?? "", labels: (pr.labels ?? []).map((l) => l.name) }, input("no-ticket-label", "no-ticket"))
  await sticky("check", result.ok ? null : result.message)
  if (!result.ok) {
    console.log(result.message)
    process.exitCode = 1
  } else console.log("Names a Flume story or task.")
}

async function sync() {
  const token = input("flume-token")
  if (!token) throw new Error("Set the FLUME_TOKEN secret: a repository token from the Flume project's settings page.")
  const res = await fetch(`${input("flume-url", "https://flume.zestdev.uk").replace(/\/+$/, "")}/api/github`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      repository: repo.full_name,
      defaultBranch: repo.default_branch,
      base: pr.base.ref,
      // A fork's branch could share a name with one here, so only this repository's branches chain.
      head: pr.head.repo?.full_name === repo.full_name ? pr.head.ref : null,
      mergedAt: pr.merged_at ?? null,
      // An open pull request's merge_commit_sha is GitHub's test merge, so only a merged one sends it.
      mergeCommit: pr.merged ? (pr.merge_commit_sha ?? null) : null,
      number: pr.number,
      url: pr.html_url,
      title: pr.title ?? "",
      body: pr.body ?? "",
      state: pr.state,
      draft: Boolean(pr.draft),
      merged: Boolean(pr.merged),
      approved: await approved(),
      author: pr.user?.login ?? null,
      authorIsBot: pr.user?.type === "Bot",
      mergedBy: pr.merged_by?.login ?? null,
    }),
  })
  const answer = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`Flume answered ${res.status}: ${answer.error ?? "no reason given"}`)
  // Flume no longer ignores events; this keeps the Action working against an older server.
  if (answer.ignored) return console.log(`Flume ignored it: ${answer.ignored}`)
  if (answer.comment) await record(answer.comment)
  console.log(answer.comment ?? "Names nothing in Flume.")
}

try {
  const why = mode === "issues" || mode === "changelogs" ? null : skipped()
  if (why) console.log(`Skipped: ${why}`)
  else if (mode === "check") await check()
  else if (mode === "sync") await sync()
  else if (mode === "issues") await issues()
  else if (mode === "changelogs") await changelogs()
  else throw new Error(`mode is check, sync, issues or changelogs, not ${mode || "empty"}`)
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.log(`::error::${message}`)
  process.exitCode = 1
  // A sync that fails moves nothing in Flume: say so where the author will see it.
  if (mode === "sync" && pr) {
    const who = pr.user?.login && pr.user.type !== "Bot" ? `@${pr.user.login}, ` : ""
    await record(`**Flume** · Sync failed\n\n${who}Flume didn't record this pull request event, so nothing it names moved: ${message}`).catch((e) =>
      console.log(`::error::Couldn't comment on the pull request either: ${e instanceof Error ? e.message : e}`),
    )
  }
}
