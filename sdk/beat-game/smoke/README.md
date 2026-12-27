# Beat-game live smoke worker

`run-live.ts` runs the packed SoulFire SDK and beat-game package in a separate
Node.js process. It is intentionally outside the package tarball so the smoke
test proves that a normal consumer can install and use the published entry
points.

To check local changes from the repository root, run `bun run check`. It
builds the public SDK and checks the runner against source. To verify the
package as a consumer, run `bun run build:client-sdk` and then
`bun run --filter @soulfiremc/beat-game check`. This runs the recovery tests,
builds the package and checks both smoke programs against the built exports.

The worker requires these variables

- `SOULFIRE_SMOKE_BASE_URL`
- `SOULFIRE_SMOKE_TOKEN`
- `SOULFIRE_SMOKE_INSTANCE_ID`
- `SOULFIRE_SMOKE_BOT_IDS`, as one or more comma-separated bot IDs

Optional variables:

- `SOULFIRE_SMOKE_RUN_ID`
- `SOULFIRE_SMOKE_TEAM_ID`
- `SOULFIRE_SMOKE_CHECKPOINT_DIR`
- `SOULFIRE_SMOKE_START_BOTS`, which defaults to `true`
- `SOULFIRE_SMOKE_CRASH_AFTER_CHECKPOINTS`, which exits with status 75 after
  the configured checkpoint count to test hard-crash recovery

Use the same run and team IDs when restarting after an intentional crash. The
JSON checkpoint store then resumes the existing run instead of creating a new
one.

The worker writes newline-delimited JSON events to standard output. If a run
fails, configure CI to retain this output, the checkpoint directory, the
SoulFire log, and the Minecraft world.
