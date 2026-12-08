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
  (`SECRET_ENV_NAME` in `core/state/trace.ts`: the trace redaction words such
  as `TOKEN`, `SECRET`, `PASS`, `AUTH`, `CREDENTIAL`, `API_KEY`, plus `KEY` as
  a name segment), at any length;
- every other environment value of 8 characters or more.

Longer values are replaced first, so a short value cannot split a longer one
and leave part of it readable. Masking every value, as Stim did before, turned
values such as `1` or `:` into `***` throughout paths and messages. Long values
such as `PWD` and `HOME` are still masked, so a path in the project prints as
`***/app.config.js`.

The evaluator child masks every write to its stderr, including the error it
exits with and lines the app config logs before it fails, by the same rule and
with the name pattern the parent passes in its control variable. It covers the
values the project's `.env` files load, which the parent never sees. Variables
the evaluator sets for the mode (`NODE_ENV`, `BABEL_ENV`) are not masked unless
the parent's environment had them. The parent masks its spawn environment again.

Limits: a secret shorter than 8 characters under a name that does not look like
a secret is printed, and a value split across two writes to stderr is not
masked.

## Code

- [`redactedEnvValues`](../packages/stim-cli/src/fingerprint/evaluate.ts).
- [The child stderr masking](../packages/stim-cli/shim/fp-eval.cjs).
