# Diagram sources

The two diagrams of the README, light and dark, are generated from code in the Excalidraw style:

- `gen.py`: the layout. Edit this file, never the generated ones; it writes the four `.excalidraw` scenes (they open
  on excalidraw.com). Seeds are fixed, so a second run gives the same files.
- `render.py`: exports each scene to a self-contained `.svg` (Excalifont embedded, no external URL) and a 2x `.png`
  preview through headless Chrome.
- `.harness/scripts/diagrams-render.py --stamp NAME`: records in the SVG which scene it was exported from. CI runs the
  same script with `--check` and fails when a scene changed without a new export.

`render.py` needs a folder that is not committed, `$EXCALIDRAW_TOOLS`: `excalidraw.bundle.js` (`exportToSvg` of
Excalidraw 0.18, bundled for the browser) and `fonts/Excalifont/*.woff2`. Build it once, outside the repository:

```sh
tools=$HOME/.cache/excalidraw-tools && mkdir -p "$tools" && cd "$tools"
npm init -y >/dev/null
npm install --no-fund --no-audit --save-exact \
  @excalidraw/excalidraw@0.18.0 react@18.3.1 react-dom@18.3.1 esbuild@0.25.12
printf '%s\n' 'export { exportToSvg } from "@excalidraw/excalidraw";' >entry.js
npx esbuild entry.js --bundle --minify --format=iife --global-name=ExcalidrawLib \
  --define:process.env.NODE_ENV='"production"' --define:import.meta.env='{}' \
  --define:import.meta.url='"http://localhost/"' --loader:.css=empty \
  --outfile=excalidraw.bundle.js
mkdir -p fonts && cp -R node_modules/@excalidraw/excalidraw/dist/prod/fonts/Excalifont fonts/
```

Then, from the root of this repository (`CHROME` is the path of Chrome or Chromium):

```sh
names="functional functional-dark architecture architecture-dark"
python3 docs/diagrams/gen.py
CHROME=<chrome> EXCALIDRAW_TOOLS=$HOME/.cache/excalidraw-tools python3 docs/diagrams/render.py docs/diagrams $names
for n in $names; do python3 .harness/scripts/diagrams-render.py --stamp "$n"; done
python3 .harness/scripts/diagrams-render.py --check
rm docs/diagrams/*.png   # previews: look at them, do not commit them
```

Update a diagram in the same pull request as the code it follows, and draw only what the code does:

| Diagram | Follows |
|---|---|
| `functional` | `plugins/gcp-spend-protection/src/components/`, and in the backend `api/projectsRouter.ts`, `billing/spendScan.ts`, `pubsub/pushRouter.ts`, `budgets/budgetSyncJob.ts`, `requests/notifyJob.ts`; the guardrails in `-common`, `engine/guardrails.ts` |
| `architecture` | the packages of `plugins/`, the wiring in the backend's `plugin.ts`, `templates/`, `schemas/`, `.github/workflows/ci.yml` |
