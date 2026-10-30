# Stampede

A Herdr plugin that coordinates parallel, worktree-isolated coding agents (see `plan.md`). Currently a scaffold: the CLI only prints its version and the `HERDR_PLUGIN_*` env.

## Build

```sh
npm ci   # or npm install
npm run build   # tsc -> dist/
```

`dist/` is **not committed**. `herdr plugin install` runs the manifest `[[build]]` steps (`npm ci`, `npm run build`); for local dev, `herdr plugin link` does not run builds, so build locally first.

## Develop

```sh
npm run build
herdr plugin link "$(pwd)"
herdr plugin list --json
herdr plugin action invoke <status action id>
herdr plugin unlink community.stampede
```

Actions: `plan` (workspace context) and `status`.
