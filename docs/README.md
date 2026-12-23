# Documentation

These guides describe the current source tree. Check [CHANGELOGS.MD](CHANGELOGS.MD)
for release status; an unreleased SDK addition is not a published release.

| File | Read it when you want to |
|---|---|
| [ARCHITECTURE.md](ARCHITECTURE.md) | understand how the app is put together: the Express/ws server, the RPC, multi-client, polling, modules, history |
| [DEVELOPMENT.md](DEVELOPMENT.md) | set the project up, find where a change belongs, add a block type |
| [MODULES.md](MODULES.md) | know how the app manages modules: lifecycle, catalog, integrity, what an update does to them |
| [MODULE-RULESET.md](MODULE-RULESET.md) | **write a module** — the v2 manifest, `main/index.ts`, every UI block, and every installer check |
| [MODULE-REPO.md](MODULE-REPO.md) | **ship a module from its own repository** — the layout, the vendored SDK, LF, packaging, `release.yml`, and why a release is not optional |
| [DEPLOYMENT.md](DEPLOYMENT.md) | package a release, install it, or understand the update transaction |
| [RELEASE.md](RELEASE.md) | **cut a release** — the prerequisites, then every step in order for the app, a module, an agent or package series, and the catalog |
| [MAINTENANCE.md](MAINTENANCE.md) | keep it healthy between releases: schema versions, the required-file lists, reviewing a community module, reading the logs |
| [CHANGELOGS.MD](CHANGELOGS.MD) | current source changes and the link to published release history |
| [examples/hello/](examples/hello/) | copy a complete, working v2 module as a starting point |
| [module-template/](module-template/) | change a workflow or script that every module repository shares — the source of those copies; see [MODULE-REPO.md](MODULE-REPO.md), section 4 |

The user-facing overview — features, requirements, installation, troubleshooting — is in [../README.MD](../README.MD).

Each module also documents itself, in the `README.md` and `CHANGELOG.md` inside its own folder. Those are readable from inside the app without going to its repository: Settings → Modules → Details.
