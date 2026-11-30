# Changelog

## 1.0.0

First public release.

- Collision-free AL object IDs reserved in a registry on a branch of your own Git repository (commit + push, automatic retry).
- IntelliSense suggestion of the next free ID, and the command **Reserve next ID and insert at cursor**.
- GitHub Copilot tools `#allocateObjectId`, `#allocateFieldId` and `#releaseObjectId`.
- JSON CLI (`allocate`, `allocate-field`, `release`, `sync`) for Claude Code, Codex and scripts.
- Sync of the registry from the remote branches you choose, for every app of the repository.
- Automatic release of the IDs of deleted or discarded objects.
- Optional field IDs for tables and table extensions.
- License panel: used and free licensed IDs per object type, from the customer's Business Central license.
- Warning on save when a hand-typed ID is outside the app's `idRanges`.
