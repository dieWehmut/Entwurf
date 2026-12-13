# Entwurf live image round trip with Codex

Use this opt-in acceptance script in a local Codex session that can generate an image. It runs the built Entwurf HTTP app with a new private store on a random loopback port. It uses the local extension protocol and a supervised Codex tool call. It does not exercise the Windows ChatGPT window, the browser extension UI or a provider API key.

Build the desktop frontend and the `entwurf-web` debug binary and install Playwright Chromium in the desktop workspace. From the repository root run the following command with Node.js 24.

```sh
node apps/desktop/scripts/codex-live-image.mjs --generate-once
```

The browser creates a task, imports a source, submits the image prompt once and waits. The script prints the private output directory. Read that directory's `run.json`, use the exact `prompt` in the session's image generation tool and copy its new PNG to `request/generated.png`. Write a small JSON file with these four fields, then atomically rename it to `request/response.json` inside the same directory.

| Field | Value |
| --- | --- |
| provider | `codex_image_gen` |
| runId | `run_id` from this request |
| promptSha256 | `prompt_sha256` from this request |
| sha256 | Lowercase SHA-256 of the generated PNG |

If generation outlasts the local wait, reuse the same directory with `--resume live-image-XXXXXX` and the actual directory suffix. Resume reopens the project and submits no new generation request. Do not start a second process for a live run.

The script checks the PNG format and digest, waits for a single acceptance of the original task and base version, reloads the UI, decodes the image, and verifies the original download byte for byte. Inspect `receipt.json`, `webui.png` and `download.png`. Keep the private automation store local. Only the project under `store/projects` belongs in a project export.
