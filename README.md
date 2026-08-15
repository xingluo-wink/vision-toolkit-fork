# dsh-vision-toolkit

Native vision engineering for **text-only DeepSeek Harness agents**: image Q&A, OCR,
grounding, UI restoration, pixel diff, managed Artifacts, Web Settings — plus a
**paste-to-inbox bridge** that turns a screenshot pasted into the DSH chat box
into a temporary workspace image the agent can read with `vision_glance`.

> This repository is an independent, MIT-licensed fork of
> [Anionex/dsh-vision-toolkit](https://github.com/Anionex/dsh-vision-toolkit)
> (v0.1.2), which wraps the pinned upstream
> [Anionex/agent-vision-toolkit](https://github.com/Anionex/agent-vision-toolkit)
> snapshot. The fork adds the enhancements listed under
> [Fork additions](#fork-additions) while preserving upstream attribution.

- [中文说明](README.zh.md)

## Fork additions

1. **Paste / drop image inbox** (`Ctrl+V` or drag an image into the composer)
   - The browser client intercepts image files before the native attachment path.
   - The image is validated, normalized to PNG when needed (BMP and other
     browser-decodable formats included), and uploaded to a same-origin route.
   - It is stored under `<workspace>/.dsh-vision-toolkit/inbox/`, referenced in
     the draft, read by `vision_glance`, and deleted after use.
   - Inbox files older than 24 hours are garbage-collected on the next upload.
2. **OpenAI Responses API routing**
   - Models that only serve image input through `/responses` (for example
     `gpt-5.6-luna` and `grok-4.5`) are automatically routed to
     `{baseUrl}/responses`; other models keep using `{baseUrl}/chat/completions`.
3. **Stable User-Agent**
   - The bundled `vision_client.py` sends an explicit `User-Agent`, avoiding
     `HTTP 403` responses from gateways that reject the Python urllib default.
4. **DSH preview compatibility**
   - Web routes register through the `webServer` service name used by current
     DSH Web profiles.

Everything else follows the upstream plugin's architecture: ten `vision_*`
tools, progressive skill-based tool exposure, DSH Credentials, a managed
Python runtime, and Web Settings.

## What it provides

| Tool | Execution | Purpose |
|---|---|---|
| `vision_glance` | Remote vision API | Describe, ask about, OCR, or compare images |
| `vision_ground` | Remote vision API | Locate one target and return a pixel box |
| `vision_detect` | Remote vision API | Inventory elements of a kind with pixel boxes |
| `vision_long_screenshot_ocr` | Local split + remote OCR | OCR tall screenshots with audit artifacts |
| `vision_crop` | Local | Cut a pixel box to a PNG/JPEG Artifact |
| `vision_trace` | Local | Recover a flat graphic as SVG |
| `vision_pixel_diff` | Local | Measure real pixel differences |
| `vision_extract_foreground` | Local | Extract an icon/logo as transparent PNG |
| `vision_dominant_colors` | Local | Measure a palette or score candidate colors |
| `vision_html_screenshot` | Local | Render a local HTML file to PNG |

Remote tools send only the selected image bytes to the vision endpoint you
configure. Local tools never need an API key.

## Requirements

- DeepSeek Harness (`dsh`) with a Web or Headless profile. This fork was tested
  on a `0.1.0-rc.5` preview checkout.
- Node.js `^22.19.0 || >=24.0.0` (same as DSH).
- Python 3.11+ for the managed runtime. Managed mode installs its own isolated
  environment on first boot.
- A vision endpoint that is OpenAI-compatible:
  - `/chat/completions` for most models, or
  - `/responses` for the routed models listed above.

## Installation

Use a local checkout first so you can review the code:

```sh
dsh plugin --profile web add /path/to/dsh-vision-toolkit
dsh plugin --profile headless add /path/to/dsh-vision-toolkit
```

Then restart the running Web profile and refresh the browser with `Ctrl+F5`.

After this repository is published to GitHub/npm, replace the local path with
the package name:

```sh
dsh plugin --profile web add dsh-vision-toolkit
```

## Configuration

### 1. Store the vision API key

The plugin reads a DSH Credential reference named `VISION_API_KEY`
(configurable). Store the key through DSH Credentials, for example by adding
it to the DSH credentials file (`$DSH_HOME/.credentials.yaml`):

```yaml
VISION_API_KEY: sk-your-key
```

The repository itself never contains or requires a real key.

### 2. Choose the provider and model

Open **Settings → Vision Toolkit** in the DSH Web UI:

| Field | Default | Notes |
|---|---|---|
| Base URL | `https://api.inferera.com/v1` | OpenAI-compatible base URL; trailing slash is removed |
| Model | `gemini-3.6-flash` | Multimodal model ID, not display name |
| Credential reference | `VISION_API_KEY` | Name of the DSH Credential, not the key value |
| Output language | `zh` | `zh` or `en` |

Examples of compatible endpoints:

- Any standard OpenAI-compatible provider: `https://api.example.com/v1`
- A provider that serves a vision model only on `/responses`: use the model ID
  (e.g. `gpt-5.6-luna`); the fork routes it automatically.

Save and apply, then click **Test connection**. The test sends only
`GET /models`; it uploads no image.

## Usage

### Normal image workflow

1. Put an image inside the session workspace (or an `allowedDirs` directory).
2. Type `/vision-tools` in a chat session to load the skill, or ask the agent
   to load the `vision-tools` skill.
3. Ask in natural language, for example:

   > Use `vision_glance` to look at `screenshots/bug.png` and tell me the error.
   > OCR this image: `notes.png`.
   > Compare `before.png` and `after.png` with `vision_pixel_diff`.

### Paste-to-inbox workflow

1. Take a screenshot (Windows Snipping Tool, QQ, WeChat, etc.).
2. Click the DSH chat input and press `Ctrl+V` (or drag an image onto the
   composer).
3. The client stores it in `.dsh-vision-toolkit/inbox/` and inserts a ready
   instruction into the draft.
4. Type your question after the inserted text and send.

The agent reads the temporary image and deletes it. Anything older than 24
hours is cleaned up automatically.

## Security and privacy

- API keys live only in DSH Credentials; settings responses, logs, tool
  results, and Artifacts metadata never include key values.
- The inbox route accepts same-origin DSH Web requests only, validates image
  magic bytes, and writes only into `<workspace>/.dsh-vision-toolkit/inbox/`.
- Local tools (`vision_crop`, `vision_trace`, `vision_pixel_diff`,
  `vision_extract_foreground`, `vision_dominant_colors`,
  `vision_html_screenshot`) never upload image content.
- Remote tools upload only the selected image bytes to the configured
  endpoint.
- Do not commit `.env`, `.credentials.yaml`, session logs, or personal
  screenshots. The repository ships none of these.

See [SECURITY.md](SECURITY.md) for reporting guidance.

## Project layout

```
src/                  DSH host plugin and Web backend (TypeScript)
src/client/           Browser client: tool cards, Settings, paste bridge
vendor/               Pinned agent-vision-toolkit snapshot + integrity manifest
runtime/              Managed Python requirements and boot assets
lib/                  Built JavaScript shipped by the package
scripts/              Build, upstream manifest, and portable verification scripts
examples/             UI restoration reference example
tests/                Host and client test suites
docs/                 Upstream documentation carried by the package
```

## Build

Inside a checkout that sits next to a DeepSeek Harness source tree:

```sh
pnpm install
pnpm run build
pnpm run verify:portable
```

The committed `lib/` artifacts let the plugin run without building first.

## Before publishing to npm

1. Repository metadata currently points at
   `https://github.com/xingluo-wink/vision-toolkit-fork`; update it if the
   repository moves.
2. Keep the upstream attribution: `LICENSE`, `vendor/agent-vision-toolkit/LICENSE`,
   and `dsh.visionToolkit` metadata must remain.
3. Re-run `pnpm run verify:portable` after changing metadata.
4. Review `src/client/index.tsx` and `src/web.ts` if you want to adjust the
   Chinese paste-bridge text for a different locale.
5. Remove or update this fork-addition section as appropriate for your release.

## Credits and license

- Upstream DSH integration: [Anionex/dsh-vision-toolkit](https://github.com/Anionex/dsh-vision-toolkit) (MIT)
- Upstream visual toolkit: [Anionex/agent-vision-toolkit](https://github.com/Anionex/agent-vision-toolkit) (MIT)
- This fork: MIT License, see [LICENSE](LICENSE).
