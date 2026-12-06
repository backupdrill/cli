# Releasing

One npm publish should bring every channel to the same CLI version: the npm package, the agent plugin installed from this repository, and the skill that Pi installs from the npm package.

1. Open a version PR that does all of this in one change:
   - Set `version` in `package.json` to the new version.
   - Change every pinned CLI version in the plugin to that same new version. `git grep -n "backupdrill@" plugin` lists them (`SKILL.md`, `assets/scheduled-backup.yml`, `references/postgres-backup-basics.md`, `plugin/README.md`); every hit must read exactly `backupdrill@<new version>`.
   - Raise the plugin's own versions by one patch: `plugin/.claude-plugin/plugin.json`, `plugin/.cursor-plugin/plugin.json` and `plugin/plugin.json` share one number; `plugin/.tessl-plugin/plugin.json` has its own.
2. Merge `main` into the PR branch so it is up to date, and let review and CI pass on that head. From here until step 3, merge nothing else into `main`.
3. Publish that exact head before merging, from a fresh checkout of its SHA (no local changes, no old `dist/`), under a temporary tag: `npm publish --tag next` (`prepublishOnly` builds and runs the tests). Check that it installs: `npx -y backupdrill@<version> --version`.
4. Merge the PR with a merge commit, pushing nothing to the branch after the publish. The plugin on GitHub now points at a version npm already has, so nobody who updates the plugin in between hits a missing version. Run `git fetch origin` and confirm `git diff <published SHA> origin/main` prints nothing.
5. Make it the default: `npm dist-tag add backupdrill@<version> latest`, then check `npm view backupdrill dist-tags version gitHead`.

The npm package ships `plugin/skills`, which is where Pi gets the skill. Pinning the plugin in a separate PR after the publish leaves Pi on the old pin until another release, so keep the pins in the version PR.
