# Release recovery

Edge cases and one-time procedures pulled out of [RELEASE.md](../RELEASE.md)
so the normal path stays short. Come here from the step that failed.

## The release gate is red, cancelled or missing

RELEASE.md section 4 step 4 checks three jobs of the push `CI` run on the
release commit. Read which part failed:

- No push `CI` run, or `cancelled` gate jobs: a pull request landed on `main`
  before the run finished and the branch's concurrency group cancelled it. This
  is not a failure of the commit. Dispatch `ci.yml` on `release-ci/X.Y.Z` at the
  same commit as step 4 shows (`-f full=false`) and check that run's three jobs.
  Do not re-run the cancelled run: it would cancel the newest `main` run.
- A red gate job: the candidate failed. Fix it with a new commit and repeat
  steps 2 to 4. Do not tag.
- `test (windows)`, `test (macos)`, the process-inspection jobs and `Native E2E`
  gate a stable version only through its `Full suite (native E2E)` run (RELEASE.md
  section 4, step 4). The full Windows suite never gates. Their nightly
  failures follow RELEASE.md section 5.
- A tag push that fails in its first job with `No successful "Full suite (native
E2E)" run`: the stable version has no green `Full suite` run on that commit.
  Nothing was published. Dispatch the suite on a branch at the tagged commit,
  and re-run the failed job once it passes.

## A tag exists but npm does not have it

The npm registry is the source of truth for "what was last released" -- a
publish can fail after the tag is pushed, leaving the tag ahead of the
registry. Post-stable, the last-published version can sit on either the
`latest` or the `next` dist-tag; RELEASE.md section 1 shows the
`npm view stim dist-tags --json` invocation that checks both and picks
the semver-higher one. If `git describe --tags --abbrev=0` is higher than
that, a previous release got tagged but never landed. **Retry that publish
at the existing version** (RELEASE.md section 4 step 7, or the manual
fallback below) rather than incrementing past it.

## One publish failed after another succeeded

Do NOT bump the version to retry -- re-run only the failed publish at the
same version. The tagged workflow already skips exact versions that exist,
so re-running the whole workflow is also safe. That safety flips once a
newer release has since shipped: the smoke job's dist-tag check now
fails the run red, because the freshly computed `DIST_TAG` no longer matches
what actually got published, and a backfill publish for the old version can
re-point `latest` or `next` backwards onto it -- confirm with
`npm dist-tag ls <package>` afterward if you do this.

## Smoke job failed after the publish job passed

npm can take several minutes to serve a new version's metadata and longer for
its tarball; for 1.9.0 they appeared about 5 and 8 minutes after the publish,
and `npx stim@1.9.0` failed with E404 until then. The `smoke` job waits up to
15 minutes for each check. Read which check failed:

- A version or tarball that is still not visible, or an `npx` E404: the
  packages are published and npm is slow. Wait, then use "Re-run failed jobs"
  on the run, or run RELEASE.md section 4 step 8 by hand. Do not
  republish or bump the version.
- A dist-tag that points elsewhere: see the section above and
  [Stale or wrong dist-tags](#stale-or-wrong-dist-tags).
- `npx stim@X.Y.Z --version`, `npx stim@X.Y.Z serve --version` or
  `npx stim@X.Y.Z ci --version` that installs but fails or prints another version: the published package is broken. A published version cannot be
  replaced, so fix it and release a new version. First confirm that you ran it from a scratch directory: inside this
  repository npx runs the workspace's own bin or a `stim` on `PATH` when the version matches the workspace's
  (RELEASE.md section 4 step 8).

## Manual publish fallback

For when the workflow cannot run: the publishes below, by hand. `pnpm publish` packs with pnpm, so it substitutes the
`workspace:` ranges the packages declare -- a bare `npm publish` from a package
directory would upload them verbatim. Compute the dist-tag exactly as the
workflow does (RELEASE.md section 1): `latest`, unless this version is a
release candidate AND `npm view stim version` is already a stable
release, in which case `next`. 2FA is on, so each publish prompts for an OTP:

```bash
npm whoami                                          # confirm login; if 401, `npm login` first
pnpm --filter @stim-cli/cache-s3 publish --access public --tag <dist-tag> --otp <code>
pnpm --filter stim publish --access public --tag <dist-tag> --otp <code>
```

## First publication of a NEW package

npm's trusted-publisher settings live on the package page, which does not
exist until the package is published once -- so a new package must be
published by hand (OTP) before the workflow can cover it. Then configure the
package's trusted publisher for `appandflow/stim`, workflow `release.yml`,
environment `release`. The workflow's already-exists skip makes the next
tagged release pick it up cleanly.

When an acquired package name already has a placeholder version, publish the
CLI at the version the scoped packages already share. Verify that version
exists for every dependency before packing. The rename goes through a reviewed
PR and required CI; inspect and smoke-test its pnpm tarball before the manual
publish. Preserve existing version tags and publish only the new package name.
Future releases resume the normal workflow.

For a from-scratch bootstrap (first release ever): confirm all the package
names are available, use the intended first version, review the full release
diff, create the `@stim-cli` npm organization, publish every package
manually in dependency order, then configure each package's trusted
publisher as above -- all before pushing the first tag.

## First publication of a plugin

A project plugin (`packages/plugin-<name>`, RELEASE.md
[Releasing a plugin](../RELEASE.md#releasing-a-plugin)) is a new package the
first time it ships, so it follows the bootstrap above: trusted publishing can
only be configured for a package npm already has. Two npm rules shape the
order ([trusted publishers](https://docs.npmjs.com/trusted-publishers/)): a
new trusted publisher configuration expires unless its first publish succeeds
within 2 days, and its "Allowed actions" must include direct `npm publish`,
which the workflow uses. So the hand publish below is a placeholder `0.0.0`,
and the workflow publishes the real first version, `1.0.0`, with provenance,
which also validates the configuration. The first plugin tag also needs the
repository to admit `plugin-*` tags. A maintainer does this once, in order,
starting only when `main` carries a publishable manifest at the first version
for each package, which this check run from an up-to-date `main` checkout
confirms (it prints the package, or names what blocks the tag):

```bash
node scripts/plugin-release-prep.mjs --tag plugin-exact-v1.0.0
node scripts/plugin-release-prep.mjs --tag plugin-godot-v1.0.0
node scripts/plugin-release-prep.mjs --tag plugin-nitro-ui-v1.0.0
```

Steps 1 to 3 set up the repository and were done for the first plugins,
`exact` and `godot`; they cover every later `plugin-*` tag. A later plugin,
such as `nitro-ui`, starts at step 4 with its own name in each command, or at
step 5 when npm already has its `0.0.0` placeholder.

1. Add `refs/tags/plugin-*` to the `release tags` ruleset (Settings, Rules,
   Rulesets), which restricts who can create, update and delete those tags,
   as it does for the other release tags. The `Release` workflow checks that
   a tag is on `main`, but a tag can carry a modified workflow, so only the
   ruleset keeps the `release` environment from such a tag.
2. Check that every `plugin-*` tag already on the remote points at an
   approved commit on `main`, and delete any that does not:

   ```bash
   git fetch origin main --tags
   git ls-remote --tags origin 'refs/tags/plugin-*' | while read -r sha ref; do
     commit=$(git rev-parse "$sha^{commit}")
     git merge-base --is-ancestor "$commit" origin/main && echo "on main: $ref $commit" || echo "NOT on main: $ref $commit"
   done
   ```

3. Add the tag pattern `plugin-*` to the `release` environment's deployment
   branches and tags (Settings, Environments, `release`). Until it is there,
   the environment rejects the `plugin-publish` job of a plugin tag.
4. Publish a placeholder `0.0.0` of each new package by hand. It holds only a
   manifest with no `stimPlugin` block, so no Stim reads it as a plugin. 2FA
   is on, so each publish prompts for an OTP:

   ```bash
   npm whoami
   for name in exact godot; do
     mkdir -p "/tmp/plugin-$name-placeholder"
     printf '{"name":"@stim-cli/plugin-%s","version":"0.0.0","description":"Placeholder that reserves the name; the first release is 1.0.0.","license":"MIT","repository":{"type":"git","url":"git+https://github.com/appandflow/stim.git","directory":"packages/plugin-%s"}}\n' "$name" "$name" > "/tmp/plugin-$name-placeholder/package.json"
   done
   (cd /tmp/plugin-exact-placeholder && npm publish --access public --otp <code>)
   (cd /tmp/plugin-godot-placeholder && npm publish --access public --otp <another code>)
   ```

5. On each package's npm page (Settings, Trusted publisher), add GitHub
   Actions with organization `appandflow`, repository `stim`, workflow
   `release.yml` and environment `release`, the same as `stim`, and under
   "Allowed actions" allow `npm publish` as well as `npm stage publish`.
6. Within 2 days, push `plugin-<name>-v1.0.0` for each package (RELEASE.md,
   Releasing a plugin, step 3) on a commit of `main` whose manifest carries
   `1.0.0` and that already has the `plugin-publish` job: the tag runs the
   workflow as the tagged commit has it. Push one tag, wait for its run, then
   push the other ([Releasing a plugin](../RELEASE.md#releasing-a-plugin)).
   The run publishes `1.0.0` to `latest` with provenance. If it fails after
   the 2 days, delete the expired trusted publisher, add it again and re-run
   the job.
7. Deprecate each placeholder so installs never pick it:

   ```bash
   npm deprecate '@stim-cli/plugin-exact@0.0.0' 'placeholder; install 1.0.0 or later' --otp <code>
   npm deprecate '@stim-cli/plugin-godot@0.0.0' 'placeholder; install 1.0.0 or later' --otp <another code>
   ```

## Provenance publish rejected (E422)

Every package.json must carry a `repository` field matching this repo; a
provenance publish is REJECTED without it.

## Published tarball lacks README.md

npm reads a package's README from that package's directory and nowhere
else. Every release up to 0.14.0 shipped without one because the only
README lived at the repo root. The smoke-test step checks this; if it
fires, the package directory is missing its README.

An empty `npm view <package> readme` after a release candidate is not this
failure. Observed registry behavior, not documented by npm: the
package-level README is empty when the newest publish went to a dist-tag
other than `latest`, such as `next`. For stim it came back when 1.8.0 went
to `latest`, though some packages newest-published on `latest` still show
it empty. The version entries never carry the README text, so the published
tarball is the only per-version proof.

## Stale or wrong dist-tags

The workflow computes the publish dist-tag itself (RELEASE.md section 1): a
release candidate lands on `next` only when `stim`'s registry
`latest` is already stable; every other publish -- including every publish
before 1.0.0 stable ships -- lands on `latest`. If a dist-tag still ends up
stale or wrong, repair it with `npm dist-tag add|rm` and an OTP.
