# Repository Guidelines

## Required Lefthook setup

- Use Lefthook as the default Git hook manager for this repository.
- Before other project work, install the dependencies needed by the hooks.
- From the repository root, run `bunx --no-install lefthook install`.
- Run `bunx --no-install lefthook validate` and `bunx --no-install lefthook check-install` successfully.
- Make sure that Git's effective hook directory contains executable Lefthook hooks, including every configured commit hook.
- If hooks are missing, outdated, disabled, or fail installation checks, refuse all other project work.
- While blocked, only perform the setup and diagnostics needed to install and verify the hooks.
- Never bypass hooks with `--no-verify`, `-n`, environment variables, or configuration changes.
- Let the hooks finish and fix failures before committing or pushing.

## Project Structure & Module Organization

SoulFire is a multi-module Gradle build targeting Java 25. `mod/` holds the Fabric-based bot logic, mixins, and resources in `mod/src/main/resources`, with tests under `mod/src/test/java`. Shared utilities live in `shared/`, protocol definitions in `proto/`, and launchers in `client-launcher/`, `dedicated-launcher/`, and `launcher/`; each publishes jars to its `build/libs`. Auxiliary assets live in `build-data/`, `scripts/`, and `config/` (IDE inspections, lint configs).

## Build, Test, and Development Commands

Use `./gradlew build` for a full compile, remap, and documentation aggregation. Run `./gradlew test` to execute the JUnit 5 suite with production classpaths. `./gradlew :mod:remapJar` emits the Fabric-ready artifact in `mod/build/libs`, while `./gradlew spotlessCheck`/`spotlessApply` enforce formatting.

For the TypeScript in `sdk/`, `e2e/` and `scripts/`, run `bun run check`. It includes `bun run lint:effect`, the type-aware Effect pass from `.oxlint-effect.json`, which must report zero findings. The Effect pass also bans `throw` and `try` statements (`effect-native/no-throw` and `effect-native/no-try`, from the local Oxlint plugin `lint/effect-native.mjs`) and Promise chains with `.then`, `.catch` or `.finally` (`effect-native/no-promise-chain`). Fail with a tagged error, use `Effect.try`, `Effect.tryPromise` or `Effect.ensuring`, and compose Effects. The published SDK keeps its synchronous and Promise APIs: their misuse errors go through `throwPublished` in `sdk/typescript/src/published.ts` and `sdk/beat-game/src/published.ts`. Allow any other exception only where an outside API requires it, with a reason.

## Coding Style & Naming Conventions

`.editorconfig` and Spotless enforce two-space indentation, LF endings, trimmed whitespace, and the license header in `file_header.txt`. Keep imports sorted (``, `javax|java`, then `#`), avoid wildcards, and prefer `var` for locals to match existing code. Packages stay under `com.soulfiremc`, fields use camelCase, constants use `UPPER_SNAKE_CASE`, and method names should remain descriptive verbs. Import the IntelliJ inspection profile in `config/intellij_inspections.xml` before submitting.

Use modern Java 25 features such as `var` and `try-with-resources` where possible, and prefer `List.of()`, `Map.of()`, and `Set.of()` for immutable collections. Favor `StringBuilder` for concatenation in loops, and use `Optional` to avoid nulls.
Also use `_` for unused parameters in lambdas and use `///` Markdown Javadocs instead of the old `/** */` syntax.

## Testing Guidelines

Place tests beside the module you modify, e.g., new mod behavior belongs in `mod/src/test/java`. Write JUnit 5 tests (`@Test`, `@ParameterizedTest`) that mirror production package names and run without live Minecraft servers unless explicitly mocked. Name classes `<Feature>Test` or `<Component>IT`, and fail fast on protocol regressions. Always run `./gradlew test` locally and note the command in your PR description.

## Checking Behaviour in a Real Game

Unit tests check SoulFire against what their author believes Minecraft does. When a fix depends on how the game behaves (what the client sees of an entity, what the server accepts, which packets arrive and when), check that belief first with `e2e/`: it runs SoulFire against a vanilla server in Docker and drives a bot through the TypeScript SDK (see `e2e/README.md`). Then write the unit test from what the game did. A fix you can stage there should fail the scenario without the change and pass with it. Add a scenario to `e2e/tests/` only when it covers something a unit test can't.

## Commit & Pull Request Guidelines

Commits follow Conventional Commits (`fix:`, `feat:`, `ci:`); keep subjects under 72 characters and group logically related changes together. Reference issues in the body, add `BREAKING CHANGE:` notes when behavior shifts, and avoid drive-by reformatting. Pull requests need a clear summary, affected modules, and evidence of testing (command output or screenshots/CLI transcripts when user-facing). Request reviews early for large changes but ensure CI is green before merge.

## Fabric loom sources

After running the `./gradlew genSources` command, the generated sources jar is placed into:
`./.gradle/loom-cache/minecraftMaven/net/minecraft/minecraft-merged-<something>/<minecraftVersion>/minecraft-merged-<something>-<minecraftVersion>-sources.jar`

## Java conventions

- Import Java types instead of using fully qualified class names in code.
- Use PascalCase for Java class names. Preserve the existing package roots.

## Cloudflare tooling

- For `sdk/reference/`, use `cf` for direct Cloudflare CLI commands. Prefer existing package scripts for project workflows.
- For new Cloudflare configuration, prefer `cloudflare.config.ts`. Preserve existing configuration formats during unrelated work.

## Branding and product language

Before naming features or changing user-facing text and visuals, read the [SoulFire brand guidance](https://github.com/soulfiremc-com/brand).
Use its terminology, naming, writing, and visual identity guides.
Keep proposed renames separate from accepted guidance.
Preserve public identifiers until the owning repository approves a migration.
