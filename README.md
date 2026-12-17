# Flume Action

Moves [Flume](https://flume.zestdev.uk) stories and tasks as the pull requests that name them go, checks every pull request names one, and can send the repository's issues to Flume for triage, and its changelogs and example environment files for the team to read.

Write `Closes CT2-32` (or `Fixes`, `Resolves`) in a pull request's description to move that story with it, or `Part of CT2-32` just to link it. Then:

| The pull request | The story in Flume |
| --- | --- |
| Opened as a draft | In progress |
| Ready for review | In review |
| Converted back to a draft | In progress |
| Merged | Done, confirmed by whoever merged it |

A task's key moves only that task, through the same steps: In progress on a draft, In review when opened for review, Done when merged. Stacked pull requests close the story when the last one linked to it merges. For each event the Action posts a new comment saying where each item moved, so the pull request keeps a record; it tags the pull request's author when something didn't move as asked (a key Flume doesn't know, a story that is out of its release, done or reopened, a merge by someone Flume can't match) or when the sync couldn't reach Flume. Pull requests into other branches, such as a stack's upper layers, are checked and linked too, and move what they name; nothing is done until the work reaches the default branch. Keys in bot pull requests and inside backticks or code blocks move nothing; a bot's merge, such as a release promotion, still carries the layers merged into its branch.

## Setting up a repository

1. **Create a token in Flume.** On the project's Settings page, under GitHub, enter the repository as `owner/name` and choose Create token. Copy it: Flume shows it once. Create one per repository, and revoke it there if it leaks.
2. **Add it to the repository** as the Actions secret `FLUME_TOKEN` (Settings, Secrets and variables, Actions).
3. **Add the workflow** as `.github/workflows/flume.yml`:

   ```yaml
   name: Flume

   on:
     pull_request:
       types: [opened, edited, reopened, synchronize, ready_for_review, converted_to_draft, closed, labeled, unlabeled]
     pull_request_review:
       types: [submitted, dismissed]

   permissions:
     contents: read
     pull-requests: write

   jobs:
     flume:
       uses: TandemCreativeDev/flume-action/.github/workflows/flume.yml@v1
       secrets:
         FLUME_TOKEN: ${{ secrets.FLUME_TOKEN }}
   ```

   Another Flume (a local one through a tunnel, say) goes in `with: { flume-url: https://... }` under `uses`.
4. **Make the ticket check required.** Protect the default branch and require the status check `flume / ticket`; it appears once the workflow has run on one pull request. Pull requests with no ticket (CI, docs, chores) take the `no-ticket` label: create it in the repository.
5. **Require an approving review** in the same rule, with no bypass. Merging confirms work done, so this stops anyone, an agent included, merging their own work unreviewed.

Each person's GitHub username goes on their Flume Settings page. A merge by someone Flume can't match leaves the story In review for a PM to confirm.

## Triaging issues (optional)

Flume can also take the repository's issues for a PM to triage: each open issue that no Flume story or task names waits in the project's triage queue, where a PM makes a story or a task from it, attaches it to an existing one, or dismisses it. Flume answers with the labels each issue should carry, and the Action adds them with the repository's own token:

| In Flume | The issue's label |
| --- | --- |
| Not triaged yet | None |
| Made into, or attached to, CT2-32 | `flume:CT2-32` |
| Dismissed | `flume:dismissed` |

The Action only ever adds labels. Flume closes an issue only when GitHub says it is closed, deleted or moved to another repository: if the daily sweep leaves out an issue Flume holds open, the Action asks GitHub about that one issue, and a deleted or moved issue counts as closed. If the token loses access to the repository, the sweep's list of issues fails first, so nothing is posted or closed. If the story or task an issue names is deleted in Flume, the issue returns to the triage queue but keeps its `flume:` label on GitHub; remove it by hand if it misleads. Labels reach GitHub on the issue's next event or the next daily sweep, or at once from Actions, Flume issues, Run workflow.

It uses the same `FLUME_TOKEN` secret. Add a second workflow as `.github/workflows/flume-issues.yml`:

```yaml
name: Flume issues

on:
  issues:
    types: [opened, edited, closed, reopened]
  schedule:
    - cron: "17 6 * * *"
  workflow_dispatch:

permissions:
  issues: write

jobs:
  flume:
    uses: TandemCreativeDev/flume-action/.github/workflows/flume-issues.yml@v1
    secrets:
      FLUME_TOKEN: ${{ secrets.FLUME_TOKEN }}
```

The schedule is a daily sweep of every open issue, which catches anything an event missed. Change the cron to suit; each run takes a few seconds of Actions time in a private repository, and standard runners are free in a public one. GitHub turns scheduled workflows off in a public repository after 60 days without activity.

## Sending changelogs and example environment files (optional)

Flume can also show a repository's changelogs to the project's team, beside the project's documentation. The Action sends every `CHANGELOG.md` on the default branch, in any folder, with the repository's version tags and GitHub releases. Flume keeps the text as written and changes nothing in the repository. Only the team reads them: Flume's client viewers never do.

**The same run also sends the repository's example environment files**: every `.env.example`, `.env.sample` and `.env.template` on the default branch, in any folder, and names such as `.env.local.example`. There is no way to send changelogs without them, so check that yours hold no secrets before you add the workflow. See [Example environment files](#example-environment-files) below.

It uses the same `FLUME_TOKEN` secret. Add a workflow as `.github/workflows/flume-changelogs.yml`, with your default branch's name if it isn't `main`:

```yaml
name: Flume changelogs

on:
  push:
    branches: [main]
    paths:
      - CHANGELOG.md
      - "**/CHANGELOG.md"
      - .github/release-packages.json
      - "**/.env*.example"
      - "**/.env*.sample"
      - "**/.env*.template"
  schedule:
    - cron: "37 6 * * *"
  workflow_dispatch:

permissions:
  contents: read

jobs:
  flume:
    uses: TandemCreativeDev/flume-action/.github/workflows/flume-changelogs.yml@v1
    secrets:
      FLUME_TOKEN: ${{ secrets.FLUME_TOKEN }}
```

**The first time**, choose Actions, Flume changelogs, Run workflow. Every run sends the whole of it, history included, so there is nothing else to import.

- **Tags and releases** arrive with the next changelog change or the next daily sweep. The sweep matters: GitHub starts no workflow for a tag or a release that another workflow made with its own `GITHUB_TOKEN`.
- **A deleted or renamed changelog** goes from Flume on the next run, because a run lists every changelog there is. If any part of the repository can't be read, the run fails and sends nothing, so a failed read never removes one.
- **Version tags** are those that end in a version, alone (`v1.2.0`) or after a package's name (`api/v1.2.0`). Draft releases are left out.
- **In a repository of several packages**, a changelog's tags are matched by its folder's name: `apps/api/CHANGELOG.md` takes `api/v1.2.0`. Where the names differ, say so in `.github/release-packages.json`:

  ```json
  { "packages": [{ "changelog": "supabase/CHANGELOG.md", "prefix": "db/v" }] }
  ```

- **Limits:** 500 KB (500,000 bytes) a changelog, and 2 MB (2,000,000 bytes) for everything a run sends. Over either, the run fails and names the file.

### Example environment files

- **Already sending changelogs?** Your example files now go too, with the daily run, and you need change nothing. To send one as soon as it is pushed, add the three `.env` paths above to your workflow.
- **What is sent:** a file whose own name starts with `.env` and ends in `.example`, `.sample` or `.template`. Nothing else is, whatever its folder: not `.env`, `.env.local`, `.env.production`, `.env.example.local` or `name.env`. The Action never reads the text of those.
- **A new or edited file** reaches Flume with the run its push starts. **A deleted or renamed one** goes from Flume on the next run.
- **If a secret got into one**, replace the secret, then fix the file. Flume keeps only the latest text, so the next run removes it there, but your repository's history still has it. The Action prints file names and counts, never their text. Flume doesn't look for secrets; GitHub's push protection can.
- **Limits:** 100 KB (100,000 bytes) a file, and 500 KB (500,000 bytes) for all of them. Over either, the run fails and names the file, and the changelogs still go.

## Releases

This repository is published from a private one, so it takes no pull requests. To report a problem or ask for a change, [open an issue](https://github.com/TandemCreativeDev/flume-action/issues) here.

`v1` always points at the latest compatible release. Each release also carries a `v1.x.y` tag: pin one of those to hold a version, or to roll back.
