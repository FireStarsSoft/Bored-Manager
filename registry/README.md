# Module registry

`modules.json` in this folder is the catalog of community modules that have been reviewed and are vouched for. The app reads it from the `main` branch of the configured update repo (`settings.update.repo`, default `FireStarsSoft/Bored-Manager`):

```
https://raw.githubusercontent.com/<repo>/main/registry/modules.json
```

and caches the result in `data/registry-cache.json` for 24 hours (Settings -> Modules -> Catalog can force a refetch). See `server/services/registry.ts`.

## Schema

```jsonc
{
  "registryVersion": 1,
  "modules": [
    {
      "id": "hello",
      "name": "Hello",
      "description": "Uptime demo module",
      "author": "Bored Manager",
      "homepage": "https://github.com/FireStarsSoft/Bored-Manager",
      "repo": "FireStarsSoft/Bored-Manager",
      "version": "2.0.0",
      "minAppVersion": "0.1.0",
      "download": "https://github.com/FireStarsSoft/Bored-Manager/releases/download/<tag>/hello-2.0.0.zip",
      "sha256": "<hex sha256 of that exact .zip file>",
      "verifiedAt": "2026-08-13"
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `id` | Must match the module's own `module.json` id. |
| `name`, `description`, `author` | Shown in the catalog. |
| `homepage` | Optional; opened in a new tab from the catalog. |
| `repo` | Optional `owner/repo` the module is developed in, so Settings -> Modules -> Check for updates has somewhere to ask. Discovery only: it has **no** effect on whether an install is verified, and a malformed value is dropped while the rest of the entry is kept. |
| `version` | The version that was reviewed - not necessarily the module's latest. |
| `minAppVersion` | Same meaning as in `module.json`. The app reads an entry without it; the check under "Adding an entry" refuses one. |
| `download` | Direct link to the reviewed archive - a GitHub release asset. |
| `sha256` | Hex SHA-256 of that exact zip file. Verification also binds the id, version and install URL; the hash alone is insufficient. |
| `verifiedAt` | `YYYY-MM-DD` the entry was last reviewed. |

A file that fails to parse, or whose `registryVersion` this app does not speak, is treated as an empty catalog rather than an error - nothing here can make an install fail, only leave it unverified.

## How the app uses this file

- Every install/update hashes the archive. `catalog-verified` requires exactly
  one fresh entry from the configured catalog matching the module id, version,
  source URL and zip hash. Uploaded files have no source URL and cannot earn
  verification, even when their bytes match.
- A stale same-source cache can keep listings visible after a fetch failure,
  but cannot grant verification. Before applying a verified install, the app
  refreshes the catalog and checks that its exact binding is still present;
  a changed, removed or ambiguous entry requires checking the module again.
- Without a catalog match, an archive from a first-party repository receives
  `official-owner` provenance. Other sources receive `unverified-source` and
  require confirmation. Owner trust does not mean that archive was reviewed.
- Settings merges this file with the app's own built-in list of first-party module repositories (`OFFICIAL_MODULES` in `shared/modules.ts`) into one list. Where both name the same `id`, this file wins on the wording and is the only source of the reviewed archive; the built-in list only supplies a repository when the entry here names none. Being in the built-in list never grants verification - that is what `sha256` above is for.
- This is a trust signal, not a security boundary: a module still runs with the same access to the target machine as the app itself. Sha256 only proves the bytes match what was reviewed, nothing is code-signed.

## Adding an entry

Download the published release asset and run `npm run modules:catalog-entry -- <archive.zip> --url <download URL>` on it - on the downloaded file, not on a local build, because `sha256` is computed from the file you give it. Open a pull request adding the object it prints to `modules` above. `tests/unit/server/registry-catalog.test.ts` checks every entry: among other things `download` must be a release asset of a first-party owner, and `minAppVersion` must be present and not above the app's own version. A maintainer reviews the module's code before merging.

The example above illustrates the schema; it does not promise that its download
asset exists. Publish and verify the real archive before listing it. See the
[release procedure](../docs/RELEASE.md#5-catalog-and-lists).
