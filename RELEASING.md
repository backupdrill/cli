# Releasing

One npm publish should bring every channel to the same CLI version: the npm package, the agent plugin installed from this repository, and the skill that Pi installs from the npm package.

1. Open a version PR that does all of this in one change:
   - Set `version` in `package.json` to the new version.
   - Change every pinned CLI version in the plugin to that same new version. `git grep -nE "backupdrill@[0-9]" plugin` lists them (`SKILL.md`, `assets/scheduled-backup.yml`, `references/postgres-backup-basics.md`, `plugin/README.md`); every hit must read exactly `backupdrill@<new version>`. Leave other `backupdrill@` text alone, such as the plugin install command `/plugin install backupdrill@backupdrill`.
   - Raise the plugin's own versions by one patch: `plugin/.claude-plugin/plugin.json`, `plugin/.cursor-plugin/plugin.json` and `plugin/plugin.json` share one number; `plugin/.tessl-plugin/plugin.json` has its own.
2. Merge `main` into the PR branch so it is up to date, and let review and CI pass on that head. From here until the version PR is merged in step 4, merge nothing else into `main`.
3. Publish that exact head before merging, from a fresh checkout of its SHA (no local changes, no old `dist/`): run `pnpm install --frozen-lockfile`, then `npm publish --tag next` under the temporary tag (`prepublishOnly` builds and runs the tests). Check the registry copy from an empty directory outside the repository with a fresh cache: `cd "$(mktemp -d)" && npx -y --cache "$(mktemp -d)" backupdrill@<version> --version`, which must print the new version. In the same empty directory, check the skill Pi will get: `tar -xzOf "$(npm pack backupdrill@<version>)" package/plugin/skills/supabase-backup/SKILL.md | grep -E "backupdrill@[0-9]"` must show only the new version. If either check fails, stop: don't merge or promote. npm never reuses a version number, so fix the problem, move the package and every pin to a fresh version, and start again from step 1.
4. Check that `main` is still the base the PR was brought up to date with, then merge only the published commit: `gh pr merge <number> --merge --match-head-commit <published SHA>`. The plugin on GitHub now points at a version npm already has, so nobody who updates the plugin in between hits a missing version. Confirm the merge holds exactly what was published: `git fetch origin && git diff --exit-code <published SHA> <merge commit>`.
5. Make it the default: `npm dist-tag add backupdrill@<version> latest`, then check `npm view backupdrill dist-tags version gitHead`.

The npm package ships `plugin/skills`, which is where Pi gets the skill. Pinning the plugin in a separate PR after the publish leaves Pi on the old pin until another release, so keep the pins in the version PR.
