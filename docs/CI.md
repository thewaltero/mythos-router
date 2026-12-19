# CI and release verification

## In this repository

Use Node.js 22.13+ and Git. The source workflow builds with pinned dependencies on Linux, Windows and macOS. A local release check runs the same categories of tests.

```sh
npm ci --ignore-scripts
npm run test:release
```

The release script builds TypeScript, runs the test suite with coverage thresholds, exercises a real CLI in a disposable Git project and tests a fresh install of the locally packed tarball. The installation checks the version, SDK exports, schemas, command flags, and model-free examples. No step publishes a package or contacts a model.

The acceptance suite covers valid and invalid edits, test results, rollback, undo, Git recovery, opt-in content storage, and history versus file drift. It uses deterministic inputs. Pass rates on these fixtures do not measure model quality or cost savings.

## In another repository

Reference a reviewed, immutable commit of the action. Replace the placeholder with the full commit SHA **of a version containing this update**. A fork needs its own owner and repository in the reference.

```yaml
name: Review proposed changes
on: [pull_request]
permissions:
  contents: read
jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: thewaltero/mythos-router@REPLACE_WITH_REVIEWED_COMMIT_SHA
        with:
          node-version: '24'
          json: 'true'
```

The composite action builds the selected source revision in a temporary directory using its own lockfile with install scripts disabled. The target project's dependencies are not installed. The previous `version` input has been removed. Choose the revision through `uses`. CI requires Git history, npm registry access and an environment that can run Node.

`mythos verify --ci` checks changed paths, command surfaces, sensitive changes and any receipts in the diff. It does not run the project's test suite or enforce that every change came from Mythos. Add project-specific checks separately. The default exit status fails for high severity. Use `strict: 'true'` to fail on warnings. Set `base` to a valid Git ref to override comparison. Unavailable requested bases fail explicitly. Without an explicit or pull-request base, the CLI tries HEAD~1 and then a working tree comparison.

## Distributing a candidate

1. Confirm the lockfile, manifest, changelog and CLI agree on the version.
2. Run `npm run test:release`, then `npm pack --dry-run --ignore-scripts`. Check the packed file list for unintended data.
3. Produce the candidate with `npm pack --ignore-scripts`. Install the resulting tarball into an empty directory and try `mythos demo --json`.
4. Only an authorized package maintainer should publish. A GitHub commit does not update the npm registry. A fork should use a package name it controls and update self-imports, links and scope accordingly.
5. After release, compare `npm view mythos-router dist-tags --json` with the intended tag. Verify the exact published package in a clean environment before updating quick-start instructions.

## Measuring practical value

Compare the same agent on identical base commits, with and without the verification step. Use a held-out test set that the agent cannot change. Include edits that should be refused and tasks that require no writes. Record the count of accepted correct solutions, falsely accepted changes, review minutes, wall time and actual model charges per accepted solution. Report provider, model, date, limits and number of trials. Count a failed check separately from an API failure.
