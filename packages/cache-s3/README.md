# @stim-cli/cache-s3

This opt-in provider owns the AWS SDK and archive dependencies. Installing
Stim alone does not install it.

If Stim is not installed globally, replace `stim` with `npx stim`.

Install the provider in the project:

```bash
npm install @stim-cli/cache-s3
```

Then select it in `.stim.json`:

```json
{
  "cache": {
    "provider": "@stim-cli/cache-s3",
    "options": {
      "bucket": "stim-cache",
      "endpoint": "https://YOUR_ACCOUNT_ID.r2.cloudflarestorage.com",
      "region": "auto",
      "prefix": "team/cache-v1"
    }
  }
}
```

For AWS S3, omit `endpoint` and use the bucket's region. Other S3-compatible
services can set `forcePathStyle: true` when required. Credentials use the AWS
SDK's standard credential chain. For a named profile in `~/.aws/credentials`,
set `cache.options.profile` to `stim-r2`, or run commands with
`AWS_PROFILE=stim-r2`, for example `AWS_PROFILE=stim-r2 stim ios`. An explicit
cache profile overrides the ambient AWS profile. Credentials never belong in `.stim.json`.
Programmatic Stim clients use their captured environment, including profile files
and `credential_process`. The optional provider resolves credentials and environment-backed request settings
in a cancellable helper process, keeping the calling process environment unchanged.
Captured endpoint settings are pinned for the request, with no fallback to the
calling process's endpoint. Credentials and settings return over private IPC, and
the provider reuses them together with its S3 client until the credentials need
refreshing.

Create a private R2 bucket and an R2 API token with Object Read & Write access
scoped to that bucket. Copy the S3 endpoint shown by Cloudflare; jurisdiction
specific buckets use their own endpoint. See the
[R2 S3 setup guide](https://developers.cloudflare.com/r2/get-started/s3/).

The provider shares completed native `.app`/`.apk` artifacts
through one file transport. Stim checks its local tier first and promotes build
hits locally. Build archives preserve file modes and contained framework links;
downloads verify SHA-256 before becoming reusable. Conditional writes preserve
existing build entries unless overwrite was requested. Use matching native
toolchains for the initial test; the provider does not add toolchain information
to Stim's existing build key.

Archive extraction runs in an owned helper. Cancellation waits for that process
to exit before removing download staging, so extraction cannot keep writing
after the operation settles. A cleanup failure reports the retained directory
and filesystem cause; bounded plans refuse instead of counting it as a miss.

The file transport is also exported as `createS3FileCache()` from
`@stim-cli/cache-s3`, with the `FileCacheCapability` interface exported from
`stim/plugin`. Install `stim` to type-check against these interfaces; it is an optional peer dependency. A cache adapter supplies a compatible key and a completed
file, then owns the downloaded file inside its destination directory. This
also lets native Gradle artifact caching share the completed APK and verification
receipt through this transport when `android.artifactInputs` is declared. Private
input files and environment values stay local. Other Stim home directories are
not automatically synchronized.

Build archives are gzip-compressed tarballs stored under
`<prefix>/builds/<platform>/.tgz/<key>`. Readers still fall back to older
uncompressed entries under `<prefix>/builds/<platform>/<key>` and prefer the
compressed entry when both exist, while older Stim versions sharing the bucket
do not see `.tgz` entries and rebuild. Overwriting a build also removes the
legacy uncompressed entry when the credentials allow deleting it. With
`overwrite: false`, a write-only principal that cannot `HEAD` cannot see a
legacy entry, so a new entry is written next to it and readers prefer the new
name. Native Gradle APKs use `<prefix>/native-android/v1/<key>`. A prefix
defaults to `stim/v1`. Keep incompatible snapshot formats in separate key
namespaces. Retention belongs to the bucket lifecycle configuration; local GC
never removes shared objects. Uploads use a single-object S3 PUT, so entries
larger than S3's 5 GiB limit are not supported. A connection reset retries the
completed file with a fresh stream, up to three PUT attempts with short,
cancellable delays. Conditional writes still preserve an existing entry if the
first upload committed but its reply was lost.
