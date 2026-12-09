<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## ui-sdk

Before using ui-sdk, follow the ui-sdk skill if it's installed (`.agents/skills/ui-sdk`), and read `node_modules/@ui-sdk/react/docs/llms.txt`. To build a new component, also search `node_modules/@ui-sdk/react/docs/core.md` by heading, and read `rendering.md` next to it.

`src/app/globals.css` imports only `@ui-sdk/core/layer.css`, not `@ui-sdk/core/web.css`: the default stylesheet targets `[data-slot="…"]`, and the shadcn parts in `src/components/ui` use many of the same slot names (`button`, `input`, `dialog-content`, …), so it would restyle them. Style ui-sdk parts with Tailwind and the tokens in `globals.css` (see `docs/DESIGN.md`).
