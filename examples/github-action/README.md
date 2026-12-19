# Pull request checks

Use [mythos-verify.yml](mythos-verify.yml) for a read-only check. Replace the placeholder after `@` with the reviewed 40-character commit SHA of a revision that includes the updated action. If using a fork, set the owner and repository too. Copy the completed workflow to `.github/workflows/` in the target project.

The action builds the selected source in a temporary directory with its own lockfile. It accepts `strict`, `working-directory`, `base`, `json` and `node-version`. High-severity findings fail the job by default. Warnings fail it when `strict` is true. The old npm version input has been retired.

[mythos-pr-receipt.yml](mythos-pr-receipt.yml) optionally posts a short, numeric summary for same-repository pull requests. Replace the verifier checkout ref with the full reviewed SHA. The comment excludes raw receipt content and file paths. Forked pull requests still get verification without a comment. The reporting step preserves the verifier's nonzero exit code.

See [CI and release verification](../../docs/CI.md) for troubleshooting.
