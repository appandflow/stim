# LLP 0033: Redaction of fingerprint evaluator output

**Type:** Decision
**Status:** Active
**Systems:** Fingerprint, Builds
**Author:** Claude
**Date:** 2026-12-08
**Related:** LLP 0024

[#7075](https://github.com/appandflow/stim/issues/7075) records the
maintainer's choice of option C, "Redact the values of secret-looking names
(TOKEN, KEY, SECRET, PASSWORD and similar) at any length, and other environment
values only at 8 characters or more":
Maintainer decision: "C", 2026-12-08
([comment](https://github.com/appandflow/stim/issues/7075#issuecomment-7519869596)).

## Evaluator output masks secret names and long values

`stim ios`, `stim android` and their `--plan` print the last stderr lines of a
fingerprint evaluator that failed, so an agent can see why, such as an
`app.config.js` that throws on a missing variable. Before printing, Stim
replaces with `***`:

- the value of every environment variable whose name looks like a secret
  (`TOKEN`, `SECRET`, `PASS`, `AUTH`, `CREDENTIAL`, `API_KEY` and the other
  words of `isSecretName` in `core/state/trace.ts`), at any length;
- every other environment value of 8 characters or more.

Masking every value, as Stim did before, turned values such as `1` or `:`
into `***` throughout paths and messages.

The rule covers the environment the evaluator was spawned with and the values
the evaluator loads from the project's `.env` files, which the parent never
sees; the child masks those itself. Variables the evaluator sets for the mode
(`NODE_ENV`, `BABEL_ENV`) are not masked.

A secret shorter than 8 characters under a name that does not look like a
secret is printed. A short value that also appears in ordinary text is masked
there too, when its name looks like a secret.

## Code

- [`redactedEnvValues`](../packages/stim-cli/src/fingerprint/evaluate.ts).
- [The child's `.env` masking](../packages/stim-cli/shim/fp-eval.cjs).
