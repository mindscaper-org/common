# Repository ownership

| Repository | Canonical changes |
| --- | --- |
| [Soundscaper](https://github.com/mindscaper-org/Soundscaper) | Soundscaper editor, native components, and product CI |
| [Framescaper](https://github.com/mindscaper-org/Framescaper) | Framescaper editor and successor, media and OpenFX hosts, and product CI |
| [Lightscaper](https://github.com/mindscaper-org/Lightscaper) | Lightscaper editor, catalog, RAW and photo-native services, and product CI |
| [Motionscaper](https://github.com/mindscaper-org/Motionscaper) | Motionscaper editor, After Effects bridge, media host, and product CI |
| [common](https://github.com/mindscaper-org/common) | Shared source, dependencies, tooling, translation catalogs, and cross-product CI |

`config/module-policy.json` identifies the product-owned source areas. The
shared tree owns the lockfile, shared editor modules, shared tests, and
reproducibility inputs. Product workflows and owner-specific fixtures live in
the product repositories.

## Assemble a workspace

Each checkout has `.scape-workspace.json` with the exact source commits of the
other repositories. The product checkouts also reference the pinned common
commit as a submodule so the assembly tool is available locally.

These commands assemble and install a product workspace.

```sh
git submodule update --init --depth 1 .scape/common
node .scape/common/.github/actions/assemble-workspace/main.mjs
cd .scape/workspace
npm ci
```

Use this command sequence from a `common` checkout.

```sh
node .github/actions/assemble-workspace/main.mjs
cd .scape/workspace
npm ci
```

Pass an output path to the assembler to keep separate workspaces for different
revisions. Make changes in the owning checkout and assemble the revision you
want to qualify. The assembler can reuse pinned Git objects from sibling
checkouts and fetches missing pins from the public repositories.

The assembled workspace preserves the established paths for imports, npm,
architecture and coverage checks, and corresponding-source archives. Its
isolated Git database keeps the owner commit ID and exposes the assembled
source tree for revision-bound builds and audits. GitHub Actions assembles the
runner checkout immediately after checkout. The translation sync workflow uses
the common source checkout directly because it commits translations there.

Update a dependency by recording its full commit ID in `.scape-workspace.json`.
When updating common in a product checkout, commit the matching `.scape/common`
gitlink with the pin. Pins select only the repository’s own tracked files, so the
five owners can update each other without recursively resolving pins. Publish
the dependency commit to its owning repository before pushing the pin update.
Use `git push --recurse-submodules=check` from a product checkout to catch an
unpublished common gitlink before sending the product commit.
Release and CI runners fetch dependency commits by exact SHA from a clean Git
database. Run the receiving product’s qualification after updating a pin.

Quality runs in each product repository. Common runs combined coverage and
cross-product workflows. Framescaper app and handbook publication use
`FRAMESCAPER_ENABLE_DEPLOY` and the repository’s Cloudflare credentials.

The workflow evidence under `evidence/repository-split/` records the public
pre-split definitions from Soundscaper commit `0f67b4b8ba`. Active workflow
definitions live in `.github/workflows/` in their owning repositories.
